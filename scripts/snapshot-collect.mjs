// Snapshot collector: read one compact metrics row from Polkadot People + Asset Hub
// at a given pair of blocks. Read-only; never signs or submits anything.
//
// Reads go through polkadot-api's *unsafe* (metadata-driven) API rather than the
// committed `peopleDot`/`ahDot` typed descriptors, on purpose:
//   - mainnet has already drifted from the committed descriptors (e.g. AH
//     `MembersSubscriber.ProcessingState` lost a field and the typed API refuses it
//     as "Incompatible"; `RingCollectionStates` gained `last_batch_received_time`);
//   - backfill reads blocks under *older* runtimes, which the unsafe API decodes
//     with each block's own metadata.
// The descriptors' genesis hashes (.papi/polkadot-api.json) are still used to make
// sure an endpoint really is the chain we think it is.
//
// Failure policy: a storage entry that the runtime at that block simply does not
// have ("Runtime entry ... not found", e.g. before the pallet launched) is treated
// as absent and its fields are omitted. Any other error is retried and then thrown,
// so a run never produces a partial row.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "polkadot-api";
import { getWsProvider } from "polkadot-api/ws-provider";
import { ROW_VERSION } from "./snapshot-store.mjs";

/** Row schema version: defined with the store, which also upgrades older rows. */
export { ROW_VERSION };

export const DEFAULT_PEOPLE_WS = "wss://polkadot-people-rpc.polkadot.io";
export const DEFAULT_AH_WS = "wss://polkadot-asset-hub-rpc.polkadot.io";
/** Optional third chain. "none" (or an empty --bulletin-ws) disables it. */
export const DEFAULT_BULLETIN_WS = "wss://bulletin-rpc.polkadot.io";
const BULLETIN_GENESIS = "0x2761c95259d59e55ae3daf756c1413b46e45a5a2987299f8ef8e5d8e4776cbc4";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Expected genesis hashes, from the papi config (peopleDot / ahDot entries). */
function expectedGenesis() {
  try {
    const cfg = JSON.parse(readFileSync(resolve(ROOT, ".papi/polkadot-api.json"), "utf8"));
    return { people: cfg.entries?.peopleDot?.genesis, ah: cfg.entries?.ahDot?.genesis };
  } catch {
    return { people: undefined, ah: undefined };
  }
}

// ---------------------------------------------------------------------------
// identifiers

// b"pop:polkadot.network/people     " and b"pop:polkadot.network/people-lite"
// (duplicated from src/identifiers.ts; scripts are plain Node and can't import TS).
const KNOWN_IDENTIFIERS = {
  "0x706f703a706f6c6b61646f742e6e6574776f726b2f70656f706c652020202020": "people",
  "0x706f703a706f6c6b61646f742e6e6574776f726b2f70656f706c652d6c697465": "people-lite",
};
const RECYCLER_PREFIX = "0x636f696e6167652f72656379636c6572"; // b"coinage/recycler"
const PAIDTKN_PREFIX = "0x636f696e6167652f70616964746b6e21"; // b"coinage/paidtkn!"

const hexOf = (v) => (typeof v === "string" ? v : v?.asHex ? v.asHex() : String(v)).toLowerCase();

function bytesOf(hex) {
  return (hex.slice(2).match(/../g) ?? []).map((h) => Number.parseInt(h, 16));
}

/** Short stable label for a (non-coinage) collection id: known name, else ASCII, else hex. */
export function collectionLabel(hex) {
  if (KNOWN_IDENTIFIERS[hex]) return KNOWN_IDENTIFIERS[hex];
  const b = bytesOf(hex);
  let end = b.length;
  while (end > 0 && (b[end - 1] === 0 || b[end - 1] === 0x20)) end--;
  let s = "";
  for (let i = 0; i < end; i++) {
    if (b[i] < 0x20 || b[i] > 0x7e) return hex.slice(0, 18);
    s += String.fromCharCode(b[i]);
  }
  return s || hex.slice(0, 18);
}

/** coinage/recycler ids: 16-byte prefix ++ instance (u32 LE) ++ denomination exponent (i8). */
function parseRecycler(hex) {
  const b = bytesOf(hex);
  const instance = (b[16] | (b[17] << 8) | (b[18] << 16) | (b[19] << 24)) >>> 0;
  const exp = b[20] > 127 ? b[20] - 256 : b[20];
  return { instance, exp };
}

// ---------------------------------------------------------------------------
// read helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** True when the error means "this runtime doesn't have that entry" (not an RPC failure). */
const NOT_FOUND_RE = /Runtime entry Storage\((\w+\.\w+)\) not found/;
function isAbsent(e) {
  return NOT_FOUND_RE.test(String(e?.message ?? e));
}

// At historical (unpinned) blocks papi falls back to archive_v1, and if that fails
// for *any* reason it console.warn()s the real error and rethrows a generic
// BlockNotPinnedError. So "this runtime has no such entry" is only visible in the
// warning. Count those warnings per "Pallet.Entry" (and keep them off the console,
// since they are expected); read() treats a failure as "absent" only if a not-found
// warning for its own entry arrived while it was running. Any other failure is
// retried and then fatal.
const notFoundSeen = new Map();
if (!console.__snapshotHooked) {
  const warn = console.warn.bind(console);
  console.warn = (...a) => {
    const m = NOT_FOUND_RE.exec(String(a[0]?.message ?? a[0]));
    if (m) notFoundSeen.set(m[1], (notFoundSeen.get(m[1]) ?? 0) + 1);
    else warn(...a);
  };
  console.__snapshotHooked = true;
}

const ABSENT = Symbol("absent");

/** Run a read with retries. Returns ABSENT if the runtime lacks the entry.
 *  `label` must end in "Pallet.Entry" for absence detection at archive blocks. */
async function read(label, fn, tries = 4) {
  const entry = /(\w+\.\w+)$/.exec(label)?.[1];
  let last;
  for (let i = 0; i < tries; i++) {
    const seenBefore = notFoundSeen.get(entry) ?? 0;
    try {
      return await fn();
    } catch (e) {
      if (isAbsent(e)) return ABSENT;
      if (e?.name === "BlockNotPinnedError" && (notFoundSeen.get(entry) ?? 0) > seenBefore) return ABSENT;
      last = e;
      await sleep(500 * 2 ** i);
    }
  }
  throw new Error(`${label}: ${last?.message ?? last}`);
}

const present = (v) => v !== ABSENT;
const num = (v) => (typeof v === "bigint" ? Number(v) : v);

// ---------------------------------------------------------------------------
// connections

export async function openChains({ peopleWs = DEFAULT_PEOPLE_WS, ahWs = DEFAULT_AH_WS, bulletinWs = DEFAULT_BULLETIN_WS } = {}) {
  // Every request and byte is counted (SNAPSHOT_METER=1 logs the totals per run).
  const pMeter = { requests: 0, bytesOut: 0, messagesIn: 0, bytesIn: 0 };
  const aMeter = { requests: 0, bytesOut: 0, messagesIn: 0, bytesIn: 0 };
  const people = createClient(meteredProvider(getWsProvider(peopleWs), pMeter));
  const ah = createClient(meteredProvider(getWsProvider(ahWs), aMeter));
  const chains = {
    people: { client: people, api: people.getUnsafeApi(), ws: peopleWs, meter: pMeter },
    ah: { client: ah, api: ah.getUnsafeApi(), ws: ahWs, meter: aMeter },
    close() {
      people.destroy();
      ah.destroy();
    },
  };
  try {
    // SNAPSHOT_ANY_CHAIN=1 skips the genesis check: only for measuring the collector
    // against another network (e.g. paseo-next); never for publishing.
    const exp = process.env.SNAPSHOT_ANY_CHAIN ? {} : expectedGenesis();
    const [pg, ag] = await Promise.all([
      read("people genesis", () => people._request("chain_getBlockHash", [0])),
      read("ah genesis", () => ah._request("chain_getBlockHash", [0])),
    ]);
    if (exp.people && pg !== exp.people) throw new Error(`${peopleWs} is not Polkadot People (genesis ${pg})`);
    if (exp.ah && ag !== exp.ah) throw new Error(`${ahWs} is not Polkadot Asset Hub (genesis ${ag})`);
  } catch (e) {
    chains.close();
    throw e;
  }
  // Bulletin is optional: a failure here is logged and the row is written without `bul`.
  chains.bulletin = bulletinWs && bulletinWs !== "none" ? await openBulletin(bulletinWs) : null;
  if (chains.bulletin) {
    const closeBoth = chains.close;
    const b = chains.bulletin;
    chains.close = () => {
      closeBoth();
      b.client.destroy();
    };
  }
  return chains;
}

// ---------------------------------------------------------------------------
// Bulletin (optional)
//
// Bounded reads only: the cost of a run must not grow with what the Bulletin chain
// stores. No Transactions/Authorizations getEntries or key paging. Each run reads
// single values plus Transactions(block) point lookups for the last two complete
// BUL_BUCKET-block buckets (≈ 1 h each), sequentially in small batches, with an item
// cap per bucket. Totals over days are sums of these buckets across rows.

/** Blocks per upload bucket; keep in sync with BUL_BUCKET_BLOCKS in src/snapshots.ts. */
export const BUL_BUCKET = 600;
/** Buckets read per row: the last complete one and the one before (overlap covers a late run). */
const BUL_BUCKETS_PER_ROW = 2;
/** Blocks per Transactions(block) batch: one state_queryStorageAt request each, sent
 *  one after another (polite to the RPC). 1,200 blocks → 24 requests. */
const BUL_BATCH = 50;
/** Items decoded per bucket before the read stops and the bucket is marked partial. */
const BUL_ITEM_CAP = 6000;
const BUL_TIMEOUT_S = 90;

function meteredProvider(p, m) {
  return (onMessage) => {
    const conn = p((msg) => {
      m.messagesIn++;
      m.bytesIn += msg.length;
      onMessage(msg);
    });
    return {
      send: (msg) => {
        m.requests++;
        m.bytesOut += msg.length;
        conn.send(msg);
      },
      disconnect: () => conn.disconnect(),
    };
  };
}

function timeout(promise, secs, what) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, rej) => {
      t = setTimeout(() => rej(new Error(`${what} timed out after ${secs}s`)), secs * 1000);
    }),
  ]).finally(() => clearTimeout(t));
}

/** Open the Bulletin chain, or return null (with a log line) if it is unusable. */
export async function openBulletin(ws) {
  const meter = { requests: 0, bytesOut: 0, messagesIn: 0, bytesIn: 0 };
  // The ws provider keeps re-dialling an endpoint that never connected even after
  // destroy(); once dropped, hand it an inert socket so the retry loop parks.
  let dropped = false;
  const GatedSocket = function (u, p) {
    return dropped ? new EventTarget() : new WebSocket(u, p);
  };
  const inner = meteredProvider(getWsProvider(ws, { websocketClass: GatedSocket, timeout: Infinity }), meter);
  const client = createClient((onMessage) => {
    const c = inner(onMessage);
    return { send: (m) => c.send(m), disconnect: () => ((dropped = true), c.disconnect()) };
  });
  try {
    const g = await timeout(client._request("chain_getBlockHash", [0]), 30, `Bulletin ${ws}`);
    if (ws === DEFAULT_BULLETIN_WS && g !== BULLETIN_GENESIS) throw new Error(`${ws} is not Polkadot Bulletin (genesis ${g})`);
    return { client, api: client.getUnsafeApi(), ws, meter };
  } catch (e) {
    client.destroy();
    console.error(`bulletin: skipped (${e?.message ?? e}); rows are written without "bul"`);
    return null;
  }
}

/**
 * The `bul` block at Bulletin block `at` ({ number, hash }), or undefined on any
 * failure (logged): a Bulletin problem never fails the People/AH row.
 */
export async function readBulletin(chain, at) {
  if (!chain) return undefined;
  const before = { ...chain.meter };
  try {
    return await timeout(readBulletinAt(chain, at), BUL_TIMEOUT_S, "Bulletin read");
  } catch (e) {
    console.error(`bulletin: read at #${at.number} failed (${e?.message ?? e}); row written without "bul"`);
    return undefined;
  } finally {
    const m = chain.meter;
    if (process.env.SNAPSHOT_BUL_METER)
      console.error(`bulletin: #${at.number} cost ${m.requests - before.requests} requests, ${m.bytesIn - before.bytesIn} bytes in`);
  }
}

// TransactionInfo encodes to a fixed 86 bytes (see src/bulletin.ts › decodeTxInfos).
const TX_INFO_LEN = 86;

/** { items, bytes } of a raw SCALE Vec<TransactionInfo>; throws on any layout mismatch. */
function sumTxInfos(hex) {
  const b = Buffer.from(hex.slice(2), "hex");
  const mode = b[0] & 3;
  const [count, off] =
    mode === 0 ? [b[0] >> 2, 1] : mode === 1 ? [b.readUInt16LE(0) >> 2, 2] : mode === 2 ? [b.readUInt32LE(0) >>> 2, 4] : [-1, 0];
  if (count < 0 || b.length !== off + count * TX_INFO_LEN) throw new Error(`unexpected TransactionInfo layout (${b.length} bytes)`);
  let bytes = 0;
  for (let i = 0; i < count; i++) {
    const o = off + i * TX_INFO_LEN;
    if (b[o + 64] > 2) throw new Error(`unknown hashing variant ${b[o + 64]}`);
    bytes += b.readUInt32LE(o + 73);
  }
  return { items: count, bytes };
}

/** Σ items/bytes of Transactions(block) over `blocks` at `hash`: one raw request,
 *  falling back to metadata-driven decoding (one operation per key) if needed. */
async function sumTxBatch(chain, blocks, hash) {
  const TS = chain.api.query.TransactionStorage;
  const keys = await Promise.all(blocks.map((b) => TS.Transactions.getKey(b)));
  try {
    const res = await chain.client._request("state_queryStorageAt", [keys, hash]);
    let items = 0;
    let bytes = 0;
    for (const set of res ?? [])
      for (const [, v] of set.changes) {
        if (!v) continue;
        const x = sumTxInfos(v);
        items += x.items;
        bytes += x.bytes;
      }
    return { items, bytes };
  } catch (e) {
    const vals = await read("Bulletin TransactionStorage.Transactions", () => TS.Transactions.getValues(blocks.map((b) => [b]), { at: hash }));
    if (!present(vals)) return null;
    let items = 0;
    let bytes = 0;
    for (const v of vals) for (const t of v ?? []) {
      items++;
      bytes += t.size;
    }
    return { items, bytes };
  }
}

async function readBulletinAt(chain, { number, hash }) {
  const q = chain.api.query;
  const atH = { at: hash };
  const r = (label, fn) => read(`Bulletin ${label}`, fn);
  const [lru, perm] = await Promise.all([
    r("System.LastRuntimeUpgrade", () => q.System.LastRuntimeUpgrade.getValue(atH)),
    r("DataRenewal.PermanentStorageUsed", () => q.DataRenewal.PermanentStorageUsed.getValue(atH)),
  ]);
  const out = { n: number };
  if (present(lru) && lru) out.spec = lru.spec_version;
  if (present(perm) && perm !== undefined) out.perm = num(perm);
  // Last complete bucket: the newest k with (k + 1)·BUL_BUCKET − 1 ≤ number.
  const last = Math.floor((number + 1) / BUL_BUCKET) - 1;
  const up = [];
  for (let k = last - BUL_BUCKETS_PER_ROW + 1; k <= last; k++) {
    if (k < 0) continue;
    let items = 0;
    let bytes = 0;
    let partial = false;
    for (let b = k * BUL_BUCKET; b < (k + 1) * BUL_BUCKET; b += BUL_BATCH) {
      const blocks = [];
      for (let x = b; x < Math.min(b + BUL_BATCH, (k + 1) * BUL_BUCKET); x++) blocks.push(x);
      const sum = await sumTxBatch(chain, blocks, hash);
      if (!sum) return out; // runtime without TransactionStorage at this block
      items += sum.items;
      bytes += sum.bytes;
      if (items >= BUL_ITEM_CAP) {
        partial = true;
        break;
      }
    }
    up.push(partial ? { k, i: items, b: bytes, p: 1 } : { k, i: items, b: bytes });
  }
  if (up.length) out.up = up;
  return out;
}

/** Finalized head of a chain as { number, hash }. */
export async function finalizedOf(chain) {
  const b = await read("finalized head", () => chain.client.getFinalizedBlock());
  return { number: b.number, hash: b.hash };
}

export async function hashAt(chain, n) {
  const h = await read(`hash of #${n}`, () => chain.client._request("chain_getBlockHash", [n]));
  if (!h) throw new Error(`no block #${n}`);
  return h;
}

export async function timestampAt(chain, hash) {
  const ts = await read("Timestamp.Now", () => chain.api.query.Timestamp.Now.getValue({ at: hash }));
  if (!present(ts)) throw new Error("Timestamp.Now missing");
  return Number(ts);
}

// ---------------------------------------------------------------------------
// People
//
// Only what a v2 row stores is read (see BACKEND.md › Row schema): what the Trends
// page and the Overview sparkline chart, plus block identity for debugging.

// Cost: the People row no longer reads any map with one entry per person or per coin.
//   - PeopleLite.LitePeople (one entry per person) -> CounterForLitePeople.
//   - Members.Root / OnboardingQueue are read per people-family collection (and any
//     other subscribed one) instead of whole: coinage recycler rings carry no people
//     and are not charted per ring. Root stays O(people rings), ~2.6 KB per ring.
//   - Coinage.CoinsByOwner has no counter: its keys are counted first with one capped
//     state_getKeysPaged; the entries (needed for value per instance) are read only
//     when there are fewer than KEY_CAP, otherwise the coins-held fields are omitted.
// Members.Collections / RingKeysStatus are O(rings) with small values and stay
// whole-map reads (RingKeysStatus gives the recycler "loaded" counts).

/** A map without a counter is enumerated only if it has fewer keys than this. */
export const KEY_CAP = 1000;

/**
 * Count the keys under a storage prefix with one state_getKeysPaged of `cap` keys
 * (nodes serve at most 1000 per call). Returns the count, or null when it reaches
 * `cap` (or the node refuses the legacy call): bounded whatever the map's size.
 */
async function countKeys(chain, label, entry, hash, cap = KEY_CAP) {
  let prefix;
  try {
    prefix = await entry.getKey();
  } catch {
    return ABSENT; // the runtime has no such entry
  }
  try {
    const keys = await read(label, () => chain.client._request("state_getKeysPaged", [prefix, cap, null, hash]));
    if (!present(keys)) return ABSENT;
    return keys.length >= cap ? null : keys.length;
  } catch (e) {
    console.error(`${label}: key count failed (${e.message}); field omitted`);
    return null;
  }
}

async function readPeople(chain, hash) {
  const q = chain.api.query;
  const at = { at: hash };
  const r = (label, fn) => read(`People ${label}`, fn);

  const [
    ts,
    lru,
    collections,
    ringStatus,
    fullKeys,
    litePeople,
    sealedSeq,
    subscribers,
    subscribedCols,
    instances,
    coinKeys,
    unloaded,
    destroyed,
    assetMeta,
  ] = await Promise.all([
    r("Timestamp.Now", () => q.Timestamp.Now.getValue(at)),
    r("System.LastRuntimeUpgrade", () => q.System.LastRuntimeUpgrade.getValue(at)),
    r("Members.Collections", () => q.Members.Collections.getEntries(at)),
    r("Members.RingKeysStatus", () => q.Members.RingKeysStatus.getEntries(at)),
    r("People.CounterForKeys", () => q.People.CounterForKeys.getValue(at)),
    r("PeopleLite.CounterForLitePeople", () => q.PeopleLite.CounterForLitePeople.getValue(at)),
    r("MembersNotifier.SealedBatchSequence", () => q.MembersNotifier.SealedBatchSequence.getValue(at)),
    r("MembersNotifier.Subscribers", () => q.MembersNotifier.Subscribers.getEntries(at)),
    r("MembersNotifier.SubscribedCollections", () => q.MembersNotifier.SubscribedCollections.getEntries(at)),
    r("Coinage.Instances", () => q.Coinage.Instances.getEntries(at)),
    countKeys(chain, "People Coinage.CoinsByOwner", q.Coinage.CoinsByOwner, hash),
    r("Coinage.RecyclersUnloadedCount", () => q.Coinage.RecyclersUnloadedCount.getEntries(at)),
    r("Coinage.TotalValueOfDestroyedCoins", () => q.Coinage.TotalValueOfDestroyedCoins.getEntries(at)),
    r("Assets.Metadata", () => q.Assets.Metadata.getEntries(at)),
  ]);
  const kind = (hex) => (hex.startsWith(RECYCLER_PREFIX) ? "rec" : hex.startsWith(PAIDTKN_PREFIX) ? "tkn" : "col");
  // People-family collections (plus any other subscribed one, for the lag figure).
  const subscribed = new Set();
  if (present(subscribedCols)) for (const e of subscribedCols) subscribed.add(hexOf(e.keyArgs[0]));
  if (subscribed.size === 0 && present(subscribers))
    for (const e of subscribers) for (const [id] of e.value.collections ?? []) subscribed.add(hexOf(id));
  const peopleCols = present(collections)
    ? collections.map((e) => e.keyArgs[0]).filter((k) => kind(hexOf(k)) === "col" || subscribed.has(hexOf(k)))
    : [];
  const perCol = (label, fn) =>
    present(collections)
      ? Promise.all(peopleCols.map((k) => r(label, () => fn(k)))).then((xs) => (xs.some((x) => !present(x)) ? ABSENT : xs.flat()))
      : ABSENT;
  const [roots, queue, coins] = await Promise.all([
    perCol("Members.Root", (k) => q.Members.Root.getEntries(k, at)),
    perCol("Members.OnboardingQueue", (k) => q.Members.OnboardingQueue.getEntries(k, at)),
    typeof coinKeys === "number" ? r("Coinage.CoinsByOwner", () => q.Coinage.CoinsByOwner.getEntries(at)) : ABSENT,
  ]);
  if (!present(ts)) throw new Error("People Timestamp.Now missing");

  const out = {
    block: { ts: Number(ts), spec: present(lru) && lru ? lru.spec_version : undefined },
  };

  // ---- Members: split collections into people-family vs coinage.
  const col = {}; // label -> stats (people-family collections only)
  const recyclers = new Map(); // `${inst}:${exp}` -> { inst, exp, loaded }
  const labelOf = new Map(); // hex -> label
  const colOf = (hex) => {
    let l = labelOf.get(hex);
    if (l === undefined) {
      l = collectionLabel(hex);
      labelOf.set(hex, l);
    }
    return (col[l] ??= {});
  };
  const recOf = (hex) => {
    const { instance, exp } = parseRecycler(hex);
    const k = `${instance}:${exp}`;
    let v = recyclers.get(k);
    if (!v) recyclers.set(k, (v = { inst: instance, exp, loaded: 0 }));
    return v;
  };

  if (present(collections))
    for (const e of collections) {
      const hex = hexOf(e.keyArgs[0]);
      if (kind(hex) === "col") colOf(hex);
    }
  if (present(ringStatus))
    for (const e of ringStatus) {
      const hex = hexOf(e.keyArgs[0]);
      const k = kind(hex);
      if (k === "col") {
        const c = colOf(hex);
        c.ni = (c.ni ?? 0) + Math.max(0, e.value.total - e.value.included);
      } else if (k === "rec") recOf(hex).loaded += e.value.total;
    }
  const peopleRev = new Map(); // `${hex}/${ring}` -> revision
  if (present(roots))
    for (const e of roots) {
      const hex = hexOf(e.keyArgs[0]);
      peopleRev.set(`${hex}/${e.keyArgs[1]}`, e.value.revision);
      if (kind(hex) !== "col") continue;
      const c = colOf(hex);
      c.r = (c.r ?? 0) + 1;
      c.rev = (c.rev ?? 0) + e.value.revision;
    }
  if (present(queue))
    for (const e of queue) {
      const hex = hexOf(e.keyArgs[0]);
      if (kind(hex) === "col") {
        const c = colOf(hex);
        c.q = (c.q ?? 0) + e.value.length;
      }
    }
  // Fill zeros for collections that exist, so series don't have holes.
  for (const c of Object.values(col)) {
    c.r ??= 0;
    c.rev ??= 0;
    c.q ??= 0;
    c.ni ??= 0;
  }
  out.col = col;

  // ---- People / PeopleLite registries.
  const ppl = {};
  if (present(fullKeys)) ppl.full = num(fullKeys);
  if (present(litePeople)) ppl.lite = num(litePeople);
  if (Object.keys(ppl).length) out.ppl = ppl;

  // ---- MembersNotifier.
  if (present(sealedSeq)) out.notif = { seq: num(sealedSeq) };

  // ---- Coinage: per instance, totals only (coin counts and values, in asset base units).
  if (present(instances)) {
    const metaByLoc = new Map();
    if (present(assetMeta))
      for (const e of assetMeta) {
        let sym = "";
        try {
          sym = e.value.symbol.asText();
        } catch {
          /* non-UTF8 symbol */
        }
        metaByLoc.set(stableJson(e.keyArgs[0]), { sym, dec: e.value.decimals });
      }
    const unloadedBy = new Map(); // `${inst}:${exp}` -> count
    if (present(unloaded))
      for (const e of unloaded) {
        const [inst, exp] = e.keyArgs[0];
        const k = `${inst}:${exp}`;
        unloadedBy.set(k, (unloadedBy.get(k) ?? 0) + e.value);
      }
    const destroyedBy = new Map();
    if (present(destroyed)) for (const e of destroyed) destroyedBy.set(e.keyArgs[0], e.value);

    const inst = {};
    const units = {};
    for (const e of instances) {
      const id = e.keyArgs[0];
      units[id] = Number(BigInt(e.value.asset_unit));
      const meta = metaByLoc.get(stableJson(e.value.asset_id));
      inst[id] = {
        ...(meta ? { sym: meta.sym, dec: meta.dec } : {}),
        // Circulating coins (CoinsByOwner) and their value in asset base units; left
        // out when CoinsByOwner has more than KEY_CAP keys.
        ...(present(coins) ? { coins: 0, coinVal: 0 } : {}),
        rec: 0, // coins held in recyclers (loaded − unloaded)
        recVal: 0, // value held in recyclers, asset base units
        burnt: num(destroyedBy.get(id) ?? 0n),
      };
    }
    // A coin of exponent e is worth unit·2^e base units.
    const valueOf = (unit, exp) => (exp >= 0 ? Number(BigInt(unit) << BigInt(exp)) : unit / 2 ** -exp);
    if (present(coins))
      for (const e of coins) {
        const i = inst[e.value.instance_id];
        if (!i) continue;
        i.coins++;
        i.coinVal += valueOf(units[e.value.instance_id], e.value.value);
      }
    for (const [k, rc] of recyclers) {
      const i = inst[rc.inst];
      if (!i) continue;
      const held = Math.max(0, rc.loaded - (unloadedBy.get(k) ?? 0));
      i.rec += held;
      i.recVal += valueOf(units[rc.inst], rc.exp) * held;
    }
    out.coin = { inst, holders: present(coins) ? coins.length : undefined };
  }

  return { out, peopleRev, subscribed };
}

function stableJson(v) {
  return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x?.asHex ? x.asHex() : x));
}

// ---------------------------------------------------------------------------
// Asset Hub

async function readAh(chain, hash) {
  const q = chain.api.query;
  const at = { at: hash };
  const r = (label, fn) => read(`AH ${label}`, fn);
  const [ts, lru, processing, generation, states, pgas] = await Promise.all([
    r("Timestamp.Now", () => q.Timestamp.Now.getValue(at)),
    r("System.LastRuntimeUpgrade", () => q.System.LastRuntimeUpgrade.getValue(at)),
    r("MembersSubscriber.ProcessingState", () => q.MembersSubscriber.ProcessingState.getValue(at)),
    r("MembersSubscriber.CurrentGeneration", () => q.MembersSubscriber.CurrentGeneration.getValue(at)),
    r("MembersSubscriber.RingCollectionStates", () => q.MembersSubscriber.RingCollectionStates.getEntries(at)),
    // No counter: count keys up to KEY_CAP (keys only, no values); omitted above it.
    countKeys(chain, "AH Pgas.ClaimedGasAliases", q.Pgas.ClaimedGasAliases, hash),
  ]);
  if (!present(ts)) throw new Error("AH Timestamp.Now missing");
  // RingRoots is keyed [generation, collection, ring]; only the current generation is
  // live, and only the collections AH tracks (RingCollectionStates) are read.
  const roots =
    present(generation) && generation !== undefined && present(states)
      ? await Promise.all(
          states.map((e) => r("MembersSubscriber.RingRoots", () => q.MembersSubscriber.RingRoots.getEntries(generation, e.keyArgs[0], at))),
        ).then((xs) => (xs.some((x) => !present(x)) ? ABSENT : xs.flat()))
      : ABSENT;

  const out = { block: { ts: Number(ts), spec: present(lru) && lru ? lru.spec_version : undefined } };
  const ahRev = new Map(); // `${hex}/${ring}` -> highest applied revision
  if (present(processing)) {
    const sub = { seq: num(processing?.last_processed_sequence ?? 0n) };
    if (present(states)) sub.miss = states.reduce((s, e) => s + e.value.missing_indices.length, 0);
    if (present(roots))
      for (const e of roots) {
        const hi = e.value.reduce((m, rec) => Math.max(m, rec.revision), -1);
        ahRev.set(`${hexOf(e.keyArgs[1])}/${e.keyArgs[2]}`, hi);
      }
    out.sub = sub;
  }
  if (present(pgas) && pgas !== null) out.ext = { pgas };
  return { out, ahRev, hasRoots: present(roots) };
}

// ---------------------------------------------------------------------------
// row assembly

/**
 * Read one snapshot row (schema v2) with People at `peopleHash` and AH at `ahHash`.
 * `src` is "c" (cron/live) or "b" (backfill).
 */
export async function collectRow(chains, { people: pBlock, ah: aBlock, bulletin: bBlock }, src = "c") {
  const [p, a, bul] = await Promise.all([
    readPeople(chains.people, pBlock.hash),
    readAh(chains.ah, aBlock.hash),
    bBlock ? readBulletin(chains.bulletin, bBlock) : undefined,
  ]);

  const row = {
    v: ROW_VERSION,
    ts: p.out.block.ts,
    src,
    p: { n: pBlock.number, spec: p.out.block.spec },
    a: { n: aBlock.number, ts: a.out.block.ts, spec: a.out.block.spec },
  };
  if (p.out.ppl) row.ppl = p.out.ppl;
  row.col = p.out.col;
  if (p.out.notif) row.notif = p.out.notif;
  if (a.out.sub) row.sub = a.out.sub;

  // Propagation: People's ring revisions vs AH's highest applied, for subscribed
  // collections (mirrors computeInTransit in src/live.ts).
  if (row.notif && row.sub && a.hasRoots && p.subscribed.size > 0) {
    let behindRevs = 0;
    for (const [key, rev] of p.peopleRev) {
      if (!p.subscribed.has(key.split("/")[0])) continue;
      const ah = a.ahRev.has(key) ? a.ahRev.get(key) : null;
      behindRevs += ah === null ? rev + 1 : Math.max(0, rev - ah);
    }
    row.lag = { seq: Math.max(0, row.notif.seq - row.sub.seq), revs: behindRevs };
  }
  if (p.out.coin) row.coin = p.out.coin;
  if (a.out.ext) row.ah = a.out.ext;
  if (bul) row.bul = bul;
  return JSON.parse(JSON.stringify(row)); // drop undefined fields
}

/** Live snapshot: both chains at their finalized heads. */
export async function collectLatest(chains) {
  const [people, ah, bulletin] = await Promise.all([
    finalizedOf(chains.people),
    finalizedOf(chains.ah),
    chains.bulletin ? finalizedOf(chains.bulletin).catch((e) => console.error(`bulletin: no finalized head (${e.message})`)) : undefined,
  ]);
  return collectRow(chains, { people, ah, bulletin: bulletin ?? undefined }, "c");
}

// ---------------------------------------------------------------------------
// time -> block search (for backfill)

/**
 * Locate the last block with timestamp <= targetMs, via interpolation search
 * with a bisection fallback. Points are cached per chain across calls.
 */
export function makeBlockLocator(chain, head) {
  // n -> { hash, ts }. ts is -Infinity for a block whose state can't be decoded
  // (genesis-era runtimes): it then counts as "older than any target", so the search
  // bisects up to the first readable block instead of failing.
  const cache = new Map();
  async function point(n) {
    let v = cache.get(n);
    if (!v) {
      const hash = await hashAt(chain, n);
      const ts = await read(`#${n} Timestamp.Now`, () => chain.api.query.Timestamp.Now.getValue({ at: hash }));
      v = { hash, ts: present(ts) && ts !== undefined ? Number(ts) : -Infinity };
      cache.set(n, v);
    }
    return v;
  }
  return async function blockAtTime(targetMs) {
    // Bracket from the cache when possible.
    let lo = 1;
    let hi = head.number;
    for (const n of cache.keys()) {
      const { ts } = cache.get(n);
      if (ts <= targetMs && n > lo) lo = n;
      if (ts > targetMs && n < hi) hi = n;
    }
    let hiP = await point(hi);
    if (hiP.ts <= targetMs) return { number: hi, hash: hiP.hash, ts: hiP.ts };
    // No lower bracket cached yet: step back from `hi` assuming fast (2 s) blocks,
    // which overshoots into the past (older blocks were slower), doubling until the
    // probe lands at or before the target. Avoids probing genesis-era blocks.
    if (lo === 1) {
      let back = Math.max(16, Math.ceil(((hiP.ts - targetMs) / 2000) * 1.05));
      for (;;) {
        const n = Math.max(1, hi - back);
        const p = await point(n);
        if (p.ts <= targetMs || n === 1) {
          lo = n;
          break;
        }
        hi = n;
        hiP = p;
        back *= 2;
      }
    }
    let loP = await point(lo);
    if (loP.ts > targetMs) throw new Error(`target ${new Date(targetMs).toISOString()} predates block #${lo}`);
    let i = 0;
    while (hi - lo > 1) {
      // Interpolate for the first few steps (block times are near-constant), then bisect.
      let mid =
        i++ < 6 && Number.isFinite(loP.ts)
          ? lo + Math.round(((targetMs - loP.ts) / (hiP.ts - loP.ts)) * (hi - lo))
          : lo + Math.floor((hi - lo) / 2);
      mid = Math.min(hi - 1, Math.max(lo + 1, mid));
      const m = await point(mid);
      if (m.ts <= targetMs) {
        lo = mid;
        loP = m;
      } else {
        hi = mid;
        hiP = m;
      }
    }
    if (!Number.isFinite(loP.ts))
      throw new Error(`no readable state at or before ${new Date(targetMs).toISOString()} (block #${lo})`);
    return { number: lo, hash: loP.hash, ts: loP.ts };
  };
}
