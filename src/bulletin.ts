// Bulletin chain: an optional, separate connection plus bounded reads.
//
// The Bulletin chain (paritytech/polkadot-bulletin-chain, para 1010 on Polkadot) stores
// data blobs through TransactionStorage.store, keeps them for RetentionPeriod blocks
// (about 14 days) and serves them over IPFS Bitswap. Its main user is the People chain,
// which grants storage allowances over XCM.
//
// Hard rule for this module: the cost of every read is independent of how much data
// the chain stores. There is no whole-map read and no key enumeration of a map that
// grows with usage (Transactions, Authorizations, TransactionByContentHash, Renewals).
// What is read instead:
//   - single values and constants (RetentionPeriod, PermanentStorageUsed, fees, limits);
//   - point lookups: Transactions(block) for a fixed window of recent blocks (batched,
//     with an item cap), Authorizations(account) for one account,
//     TransactionByContentHash(hash) for one CID;
//   - System.Events for a fixed, user-requested window of blocks (capped);
//   - bitswap_v1_get for one item, on demand, below a size limit.
// Every request and byte on the Bulletin socket is counted (`Meter`), so the page can
// show that its cost does not depend on the store's size.
//
// The connection is deliberately not part of `connect()` in papi.ts: a dead Bulletin
// node must only grey out the Bulletin page, never the People / Asset Hub pages.

import { AccountId, Binary, createClient, type PolkadotClient } from "polkadot-api";
import { getWsProvider } from "polkadot-api/ws-provider";
import { BULLETIN_GENESIS } from "./config";

type Provider = Parameters<typeof createClient>[0];
type Hex = `0x${string}`;
// The unsafe (metadata-driven) API: the Bulletin runtime has no committed descriptors,
// so every read decodes with the chain's own metadata and absent entries reject.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type UnsafeApi = any;

// ---------------------------------------------------------------- limits

/** Recent-uploads window: blocks read per load, and the most a session may extend to. */
export const RECENT_WINDOW_BLOCKS = 300;
export const RECENT_MAX_BLOCKS = 3_000;
/** Blocks per Transactions(block) batch request (one state_queryStorageAt call). A
 *  full block holds at most MaxBlockTransactions (512) items of 86 bytes, so the worst
 *  case is ~1.1 MB for a batch; a normal one is a few hundred bytes. */
const RECENT_BATCH = 25;
/** Stop a window load once it has decoded this many items (the window is then cut). */
export const RECENT_ITEM_CAP = 3_000;
/** People-link events window: blocks per request click, and the session maximum. */
export const EVENTS_WINDOW_BLOCKS = 200;
export const EVENTS_MAX_BLOCKS = 2_000;
/** Peek: never fetch an item larger than this. */
export const PEEK_MAX_BYTES = 512 * 1024;
/** Bytes shown from a peeked item. */
export const PEEK_HEAD_BYTES = 256;
/** Give up connecting after this long. */
const CONNECT_TIMEOUT_MS = 20_000;

// ---------------------------------------------------------------- metering

/** Traffic on the Bulletin socket since the connection opened. */
export interface Meter {
  /** JSON-RPC messages sent (requests, including subscription set-up). */
  requests: number;
  bytesOut: number;
  /** Messages and bytes received (responses and subscription notifications). */
  messagesIn: number;
  bytesIn: number;
}

function metered(p: Provider, m: Meter): Provider {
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

/** Difference of two meter readings (what one action cost). */
export function meterDelta(after: Meter, before: Meter): Meter {
  return {
    requests: after.requests - before.requests,
    bytesOut: after.bytesOut - before.bytesOut,
    messagesIn: after.messagesIn - before.messagesIn,
    bytesIn: after.bytesIn - before.bytesIn,
  };
}

// ---------------------------------------------------------------- connection

export interface BulletinConn {
  client: PolkadotClient;
  api: UnsafeApi;
  url: string;
  genesis: string;
  /** Known chain for this genesis, or null for an unrecognised Bulletin-like chain. */
  known: { name: string; network: "polkadot" | "paseo-next" } | null;
  meter: Meter;
}

export type BulletinLink =
  | { status: "off" }
  | { status: "connecting"; url: string }
  | { status: "unavailable"; url: string; reason: string }
  | { status: "ready"; conn: BulletinConn };

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<T>((_, rej) => {
      t = setTimeout(() => rej(new Error(`${what} did not answer within ${Math.round(ms / 1000)} s`)), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

/**
 * Open the Bulletin connection and check that it really is a Bulletin chain: a known
 * genesis, or at least a runtime with TransactionStorage. Rejects (after closing the
 * socket) on timeout, a wrong chain, or a runtime without the pallet.
 */
export async function connectBulletin(url: string): Promise<BulletinConn> {
  if (!/^wss?:\/\//.test(url)) throw new Error("not a ws:// or wss:// URL");
  const meter: Meter = { requests: 0, bytesOut: 0, messagesIn: 0, bytesIn: 0 };
  // The ws provider keeps re-dialling a URL that never connected even after the client
  // is destroyed (polkadot-api ws-provider 0.7). Gate the socket class: once this
  // connection is dropped, a re-dial gets an inert socket that never fires, so the
  // retry loop parks instead of hammering a dead endpoint. Our own CONNECT_TIMEOUT_MS
  // replaces the provider's per-attempt timeout.
  let dropped = false;
  const GatedSocket = function (u: string, p?: string | string[]) {
    return dropped ? new EventTarget() : new WebSocket(u, p);
  } as unknown as typeof WebSocket;
  const provider = metered(getWsProvider(url, { websocketClass: GatedSocket, timeout: Infinity }), meter);
  const client = createClient((onMessage) => {
    const c = provider(onMessage);
    return {
      send: (m: string) => c.send(m),
      disconnect: () => {
        dropped = true;
        c.disconnect();
      },
    };
  });
  try {
    const api = client.getUnsafeApi();
    const [genesis] = await withTimeout(
      Promise.all([
        client._request<string>("chain_getBlockHash", [0]),
        // Rejects with "Runtime entry … not found" when the pallet is missing.
        api.query.TransactionStorage.RetentionPeriod.getValue() as Promise<unknown>,
      ]),
      CONNECT_TIMEOUT_MS,
      url,
    );
    return { client, api, url, genesis, known: BULLETIN_GENESIS[genesis] ?? null, meter };
  } catch (e) {
    client.destroy();
    const msg = (e as Error).message ?? String(e);
    throw new Error(/not found/i.test(msg) ? "this chain has no TransactionStorage pallet, so it is not a Bulletin chain" : msg);
  }
}

// ---------------------------------------------------------------- chain card

export interface BulletinChain {
  chainName: string | null;
  specName: string | null;
  specVersion: number | null;
  finalized: number;
  hash: string;
  /** Timestamp.Now at the finalized block (ms). */
  timeMs: number | null;
  /** Average block time over the last BLOCK_TIME_SPAN blocks (ms), or null. */
  blockTimeMs: number | null;
  paraId: number | null;
  /** TransactionStorage.RetentionPeriod (blocks). */
  retention: number | null;
  /** Constants. */
  authorizationPeriod: number | null;
  maxTxSize: number | null;
  maxBlockTx: number | null;
  /** DataRenewal: permanent storage used vs its cap (bytes). */
  permUsed: bigint | null;
  permMax: bigint | null;
  /** Fees: null = not set (storing is free for an authorized account). */
  byteFee: bigint | null;
  entryFee: bigint | null;
  warnings: string[];
}

const BLOCK_TIME_SPAN = 100;

/** Constants and slow-moving values, read once per connection. */
interface ChainStatic {
  chainName: string | null;
  paraId: number | null;
  authorizationPeriod: number | null;
  maxTxSize: number | null;
  maxBlockTx: number | null;
  permMax: bigint | null;
}
const statics = new WeakMap<BulletinConn, Promise<ChainStatic>>();
const blockTimes = new WeakMap<BulletinConn, { at: number; ms: number | null }>();

async function guard<T>(warnings: string[], label: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    warnings.push(`${label}: ${(e as Error).message}`);
    return null;
  }
}

function staticOf(conn: BulletinConn, warnings: string[]): Promise<ChainStatic> {
  let p = statics.get(conn);
  if (!p) {
    const C = conn.api.constants;
    p = Promise.all([
      guard(warnings, "system_chain", () => conn.client._request<string>("system_chain", [])),
      guard(warnings, "ParachainInfo.ParachainId", () => conn.api.query.ParachainInfo.ParachainId.getValue()),
      guard(warnings, "TransactionStorage.AuthorizationPeriod", () => C.TransactionStorage.AuthorizationPeriod()),
      guard(warnings, "TransactionStorage.MaxTransactionSize", () => C.TransactionStorage.MaxTransactionSize()),
      guard(warnings, "TransactionStorage.MaxBlockTransactions", () => C.TransactionStorage.MaxBlockTransactions()),
      guard(warnings, "DataRenewal.MaxPermanentStorageSize", () => C.DataRenewal.MaxPermanentStorageSize()),
    ]).then(([chainName, paraId, ap, mts, mbt, pmax]) => ({
      chainName: (chainName as string | null) ?? null,
      paraId: (paraId as number | null) ?? null,
      authorizationPeriod: ap as number | null,
      maxTxSize: mts as number | null,
      maxBlockTx: mbt as number | null,
      permMax: pmax === null ? null : BigInt(pmax as bigint),
    }));
    statics.set(conn, p);
  }
  return p;
}

/** Hash of block `n` (legacy RPC; one small request). */
async function hashAt(conn: BulletinConn, n: number): Promise<Hex | null> {
  return (await conn.client._request<string | null>("chain_getBlockHash", [n])) as Hex | null;
}

/** Average block time over the last BLOCK_TIME_SPAN blocks, re-measured every 10 min. */
async function blockTime(conn: BulletinConn, head: number, headTs: number | null): Promise<number | null> {
  const hit = blockTimes.get(conn);
  if (hit && Date.now() - hit.at < 600_000) return hit.ms;
  let ms: number | null = null;
  if (headTs !== null && head > BLOCK_TIME_SPAN) {
    const h = await hashAt(conn, head - BLOCK_TIME_SPAN);
    if (h) {
      const t = Number(await conn.api.query.Timestamp.Now.getValue({ at: h }));
      if (t > 0 && headTs > t) ms = (headTs - t) / BLOCK_TIME_SPAN;
    }
  }
  blockTimes.set(conn, { at: Date.now(), ms });
  return ms;
}

/** The chain card: a handful of single values at the finalized block. */
export async function fetchBulletinChain(conn: BulletinConn): Promise<BulletinChain> {
  const warnings: string[] = [];
  const fin = await conn.client.getFinalizedBlock();
  const at = { at: fin.hash };
  const Q = conn.api.query;
  const [st, now, rv, retention, permUsed, byteFee, entryFee] = await Promise.all([
    staticOf(conn, warnings),
    guard(warnings, "Timestamp.Now", () => Q.Timestamp.Now.getValue(at)),
    guard(warnings, "state_getRuntimeVersion", () =>
      conn.client._request<{ specName: string; specVersion: number }>("state_getRuntimeVersion", [fin.hash]),
    ),
    guard(warnings, "TransactionStorage.RetentionPeriod", () => Q.TransactionStorage.RetentionPeriod.getValue(at)),
    guard(warnings, "DataRenewal.PermanentStorageUsed", () => Q.DataRenewal.PermanentStorageUsed.getValue(at)),
    guard(warnings, "TransactionStorage.ByteFee", () => Q.TransactionStorage.ByteFee.getValue(at)),
    guard(warnings, "TransactionStorage.EntryFee", () => Q.TransactionStorage.EntryFee.getValue(at)),
  ]);
  const timeMs = now === null ? null : Number(now);
  const bt = await blockTime(conn, fin.number, timeMs).catch(() => null);
  return {
    chainName: st.chainName,
    specName: (rv as { specName?: string } | null)?.specName ?? null,
    specVersion: (rv as { specVersion?: number } | null)?.specVersion ?? null,
    finalized: fin.number,
    hash: fin.hash,
    timeMs,
    blockTimeMs: bt,
    paraId: st.paraId,
    retention: retention === null ? null : Number(retention),
    authorizationPeriod: st.authorizationPeriod,
    maxTxSize: st.maxTxSize,
    maxBlockTx: st.maxBlockTx,
    permUsed: permUsed === null || permUsed === undefined ? null : BigInt(permUsed as bigint),
    permMax: st.permMax,
    byteFee: byteFee === null || byteFee === undefined ? null : BigInt(byteFee as bigint),
    entryFee: entryFee === null || entryFee === undefined ? null : BigInt(entryFee as bigint),
    warnings,
  };
}

// ---------------------------------------------------------------- CIDs

const B32 = "abcdefghijklmnopqrstuvwxyz234567";

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let v = 0;
  let out = "";
  for (const b of bytes) {
    v = ((v << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += B32[(v >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(v << (5 - bits)) & 31];
  return out;
}

function unbase32(s: string): Uint8Array | null {
  const out: number[] = [];
  let bits = 0;
  let v = 0;
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) return null;
    v = ((v << 5) | i) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((v >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

function varint(n: number): number[] {
  const o: number[] = [];
  while (n >= 0x80) {
    o.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  o.push(n);
  return o;
}

function readVarint(b: Uint8Array, at: number): [number, number] | null {
  let v = 0;
  let mul = 1;
  for (let i = at; i < b.length && i < at + 9; i++) {
    v += (b[i] & 0x7f) * mul;
    if ((b[i] & 0x80) === 0) return [v, i + 1];
    mul *= 128;
  }
  return null;
}

/** Multihash codes the Bulletin chain can produce, by TransactionInfo.hashing. */
const MULTIHASH: Record<string, number> = { Sha2_256: 0x12, Blake2b256: 0xb220, Keccak256: 0x1b };
const HASHING_OF: Record<number, string> = { 0x12: "Sha2_256", 0xb220: "Blake2b256", 0x1b: "Keccak256" };

export const CODEC_NAME: Record<number, string> = { 0x55: "raw", 0x70: "dag-pb" };

const fromHex = (hex: string): Uint8Array =>
  Uint8Array.from((hex.replace(/^0x/, "").match(/../g) ?? []).map((h) => Number.parseInt(h, 16)));
const toHex = (b: Uint8Array): Hex => `0x${[...b].map((x) => x.toString(16).padStart(2, "0")).join("")}` as Hex;

/** CIDv1 (base32, "b" prefix) of a stored item: 0x01 ++ varint(codec) ++ multihash. */
export function cidOf(codec: number, hashing: string, contentHash: string): string | null {
  const mh = MULTIHASH[hashing];
  if (mh === undefined) return null;
  const digest = fromHex(contentHash);
  return `b${base32(Uint8Array.from([1, ...varint(codec), ...varint(mh), digest.length, ...digest]))}`;
}

export interface ParsedCid {
  codec: number;
  hashing: string;
  contentHash: Hex;
}

/** Parse a base32 CIDv1 ("b…") or a bare 0x content hash; null if it is neither. */
export function parseCid(input: string): ParsedCid | { contentHash: Hex } | null {
  const s = input.trim();
  if (/^0x[0-9a-fA-F]{64}$/.test(s)) return { contentHash: s.toLowerCase() as Hex };
  if (!/^b[a-z2-7]+$/.test(s)) return null;
  const b = unbase32(s.slice(1));
  if (!b || b[0] !== 1) return null;
  const codec = readVarint(b, 1);
  if (!codec) return null;
  const mh = readVarint(b, codec[1]);
  if (!mh) return null;
  const len = b[mh[1]];
  const digest = b.slice(mh[1] + 1, mh[1] + 1 + len);
  if (digest.length !== len || len !== 32) return null;
  return { codec: codec[0], hashing: HASHING_OF[mh[0]] ?? `0x${mh[0].toString(16)}`, contentHash: toHex(digest) };
}

// ---------------------------------------------------------------- stored items

export interface BulletinFile {
  block: number;
  /** Index within the block's Transactions entry. */
  index: number;
  size: number;
  contentHash: Hex;
  hashing: string;
  codec: number;
  cid: string | null;
  /** Chunks the item was split into for storage proofs. */
  chunks: number | null;
}

interface RawTxInfo {
  content_hash: { asHex: () => string } | string;
  hashing: { type: string };
  cid_codec: bigint | number;
  size: number;
  block_chunks?: number;
}

function toFile(block: number, index: number, t: RawTxInfo): BulletinFile {
  const contentHash = (typeof t.content_hash === "string" ? t.content_hash : t.content_hash.asHex()).toLowerCase() as Hex;
  const codec = Number(t.cid_codec);
  const hashing = t.hashing?.type ?? "?";
  return { block, index, size: t.size, contentHash, hashing, codec, cid: cidOf(codec, hashing, contentHash), chunks: t.block_chunks ?? null };
}

// TransactionInfo has a fixed 86-byte encoding: chunk_root [32] · content_hash [32] ·
// hashing enum [1] · cid_codec u64 [8] · size u32 [4] · extrinsic_index u32 [4] ·
// block_chunks u32 [4] · meta [1] (the pallet documents meta as a one-byte tail field).
// Reading the raw value with one legacy state_queryStorageAt call per batch keeps a
// window to a handful of requests (PAPI's getValues issues one operation per key). The
// decoder is strict: any length or enum mismatch throws, and the caller falls back to
// PAPI's metadata-driven decoding for that batch.
const TX_INFO_LEN = 86;
const HASHING_BY_INDEX = ["Blake2b256", "Sha2_256", "Keccak256"];

/** Decode a SCALE Vec<TransactionInfo>; throws if the bytes do not fit the layout. */
export function decodeTxInfos(hex: string): RawTxInfo[] {
  const b = fromHex(hex);
  const mode = b[0] & 3;
  let count: number;
  let off: number;
  if (mode === 0) [count, off] = [b[0] >> 2, 1];
  else if (mode === 1) [count, off] = [(b[0] | (b[1] << 8)) >> 2, 2];
  else if (mode === 2) [count, off] = [((b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 2), 4];
  else throw new Error("unexpected compact length");
  if (b.length !== off + count * TX_INFO_LEN) throw new Error(`unexpected TransactionInfo layout (${b.length} bytes for ${count} items)`);
  const u32 = (at: number) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
  const out: RawTxInfo[] = [];
  for (let i = 0; i < count; i++) {
    const o = off + i * TX_INFO_LEN;
    const hashing = HASHING_BY_INDEX[b[o + 64]];
    if (!hashing) throw new Error(`unknown hashing variant ${b[o + 64]}`);
    const codecLo = u32(o + 65);
    const codecHi = u32(o + 69);
    out.push({
      content_hash: toHex(b.subarray(o + 32, o + 64)),
      hashing: { type: hashing },
      cid_codec: codecHi * 2 ** 32 + codecLo,
      size: u32(o + 73),
      block_chunks: u32(o + 81),
    });
  }
  return out;
}

const txKeyCache = new WeakMap<BulletinConn, Map<number, string>>();

/** Transactions(block) for each block in `blocks`, at `atHash`, in ONE request. */
async function readTxBatch(conn: BulletinConn, blocks: number[], atHash: string): Promise<Array<RawTxInfo[] | undefined>> {
  let cache = txKeyCache.get(conn);
  if (!cache) txKeyCache.set(conn, (cache = new Map()));
  const keys: string[] = [];
  for (const b of blocks) {
    let k = cache.get(b);
    if (!k) {
      k = (await conn.api.query.TransactionStorage.Transactions.getKey(b)) as string;
      if (cache.size > 5000) cache.clear();
      cache.set(b, k);
    }
    keys.push(k);
  }
  try {
    const res = await conn.client._request<Array<{ changes: Array<[string, string | null]> }>>("state_queryStorageAt", [keys, atHash]);
    const byKey = new Map<string, string | null>();
    for (const set of res ?? []) for (const [k, v] of set.changes) byKey.set(k.toLowerCase(), v);
    return keys.map((k) => {
      const v = byKey.get(k.toLowerCase());
      return v ? decodeTxInfos(v) : undefined;
    });
  } catch {
    // Legacy RPC unavailable, or a layout the strict decoder does not know: let PAPI
    // decode with the runtime's own metadata (one operation per key).
    return (await conn.api.query.TransactionStorage.Transactions.getValues(
      blocks.map((b) => [b]),
      { at: atHash },
    )) as Array<RawTxInfo[] | undefined>;
  }
}

export interface RecentWindow {
  /** Oldest and newest block read (inclusive). */
  fromBlock: number;
  toBlock: number;
  /** State the window was read at. */
  atBlock: number;
  atHash: string;
  /** Newest first. */
  files: BulletinFile[];
  /** Blocks that hold at least one item: block → { items, bytes }. */
  perBlock: Array<{ block: number; items: number; bytes: number }>;
  items: number;
  bytes: number;
  /** Set when RECENT_ITEM_CAP stopped the load: blocks below this were not read. */
  cutAt: number | null;
}

/**
 * Point-look-up Transactions(block) for `count` blocks ending at `top`, newest first,
 * in batches of RECENT_BATCH, at the state of `atHash`. Stops (and reports `cutAt`)
 * once RECENT_ITEM_CAP items are decoded, so a run of full blocks cannot blow up a
 * load. Cost: ⌈count / RECENT_BATCH⌉ requests, whatever the chain holds elsewhere.
 */
export async function scanRecentUploads(
  conn: BulletinConn,
  atHash: string,
  atBlock: number,
  top: number,
  count: number,
  onProgress: (done: number, total: number) => void,
  signal: AbortSignal,
): Promise<RecentWindow> {
  const lo = Math.max(1, top - count + 1);
  const files: BulletinFile[] = [];
  const perBlock: RecentWindow["perBlock"] = [];
  let cutAt: number | null = null;
  let hi = top;
  while (hi >= lo) {
    if (signal.aborted) throw new DOMException("aborted", "AbortError");
    const from = Math.max(lo, hi - RECENT_BATCH + 1);
    const blocks: number[] = [];
    for (let b = hi; b >= from; b--) blocks.push(b);
    const values = await readTxBatch(conn, blocks, atHash);
    values.forEach((v, i) => {
      if (!v || !v.length) return;
      const b = blocks[i];
      let bytes = 0;
      v.forEach((t, k) => {
        files.push(toFile(b, k, t));
        bytes += t.size;
      });
      perBlock.push({ block: b, items: v.length, bytes });
    });
    onProgress(top - from + 1, top - lo + 1);
    hi = from - 1;
    if (files.length >= RECENT_ITEM_CAP && hi >= lo) {
      cutAt = from;
      break;
    }
  }
  files.sort((a, b) => b.block - a.block || b.index - a.index);
  return {
    fromBlock: cutAt ?? lo,
    toBlock: top,
    atBlock,
    atHash,
    files,
    perBlock,
    items: files.length,
    bytes: files.reduce((s, f) => s + f.size, 0),
    cutAt,
  };
}

/** Merge an older window below an existing one. */
export function mergeWindows(newer: RecentWindow, older: RecentWindow): RecentWindow {
  return {
    ...newer,
    fromBlock: older.fromBlock,
    files: [...newer.files, ...older.files],
    perBlock: [...newer.perBlock, ...older.perBlock],
    items: newer.items + older.items,
    bytes: newer.bytes + older.bytes,
    cutAt: older.cutAt,
  };
}

// ---------------------------------------------------------------- lookups

/** One item by CID or content hash: TransactionByContentHash → Transactions(block). */
export async function lookupCid(
  conn: BulletinConn,
  input: string,
): Promise<{ file: BulletinFile } | { error: string }> {
  const parsed = parseCid(input);
  if (!parsed) return { error: "Enter a base32 CIDv1 (starting with b…) or a 0x content hash of 32 bytes." };
  const fin = await conn.client.getFinalizedBlock();
  const TS = conn.api.query.TransactionStorage;
  const loc = (await TS.TransactionByContentHash.getValue(Binary.fromHex(parsed.contentHash), { at: fin.hash })) as
    | [number, number]
    | undefined;
  if (!loc) return { error: `No item with this content hash is stored at block #${fin.number.toLocaleString("en-US")} (never uploaded, or expired and removed).` };
  const [block, index] = loc;
  const v = (await readTxBatch(conn, [block], fin.hash))[0];
  const t = v?.[index];
  if (!t) return { error: `TransactionByContentHash points at #${block}/${index}, but Transactions(${block}) has no such item.` };
  return { file: toFile(block, index, t) };
}

export interface AccountAuth {
  address: string;
  /** null when the account has no authorization. */
  auth: {
    transactions: number;
    transactionsAllowance: number;
    bytes: bigint;
    bytesAllowance: bigint;
    expiration: number;
  } | null;
  finalized: number;
  /** Where the authorization came from, read from the events of its grant block
   *  (expiration − AuthorizationPeriod). */
  grant: { block: number; origin: string; event: string } | null;
}

/** Authorizations(Account(address)) and the origin of its grant (two point reads). */
export async function lookupAccount(
  conn: BulletinConn,
  address: string,
  authorizationPeriod: number | null,
  peopleParaId: number | null,
): Promise<AccountAuth> {
  const addr = address.trim();
  AccountId().enc(addr); // throws on a malformed address
  const fin = await conn.client.getFinalizedBlock();
  const v = (await conn.api.query.TransactionStorage.Authorizations.getValue(
    { type: "Account", value: addr },
    { at: fin.hash },
  )) as
    | { extent: { transactions: number; transactions_allowance: number; bytes: bigint; bytes_allowance: bigint }; expiration: number }
    | undefined;
  const auth = v
    ? {
        transactions: v.extent.transactions,
        transactionsAllowance: v.extent.transactions_allowance,
        bytes: BigInt(v.extent.bytes),
        bytesAllowance: BigInt(v.extent.bytes_allowance),
        expiration: v.expiration,
      }
    : null;
  let grant: AccountAuth["grant"] = null;
  if (auth && authorizationPeriod !== null) {
    const b = auth.expiration - authorizationPeriod;
    const ev = await authEventsAt(conn, b, peopleParaId).catch(() => null);
    const mine = ev?.find((e) => e.who === addr) ?? ev?.[0];
    grant = mine ? { block: b, origin: mine.origin, event: mine.kind } : { block: b, origin: "no authorization event at that block", event: "" };
  }
  return { address: addr, auth, finalized: fin.number, grant };
}

// ---------------------------------------------------------------- authorization events

export interface AuthEvent {
  block: number;
  kind: string;
  who: string;
  transactions: number | null;
  bytes: bigint | null;
  /** "People (para 1004)", "Sibling(n)", "signed extrinsic", … */
  origin: string;
  fromPeople: boolean;
}

type RawEvent = { phase: { type: string; value?: unknown }; event: { type: string; value: { type: string; value?: Record<string, unknown> } } };

/**
 * Authorization events at one block, each attributed to its origin. An authorization
 * that arrived over XCM is emitted while MessageQueue processes the message, so it is
 * followed (same phase) by MessageQueue.Processed naming the sending chain.
 */
async function authEventsAt(conn: BulletinConn, block: number, peopleParaId: number | null): Promise<AuthEvent[]> {
  const h = await hashAt(conn, block);
  if (!h) throw new Error(`no block #${block}`);
  const recs = (await conn.api.query.System.Events.getValue({ at: h })) as RawEvent[];
  const out: AuthEvent[] = [];
  recs.forEach((r, i) => {
    if (r.event.type !== "TransactionStorage") return;
    const kind = r.event.value.type;
    if (!/Authorized|AuthorizationRefreshed/.test(kind)) return;
    const p = r.event.value.value ?? {};
    let origin = r.phase.type === "ApplyExtrinsic" ? "signed extrinsic" : r.phase.type;
    let fromPeople = false;
    for (let j = i + 1; j < recs.length; j++) {
      const n = recs[j];
      if (n.phase.type !== r.phase.type) break;
      if (n.event.type === "MessageQueue" && n.event.value.type === "Processed") {
        const o = (n.event.value.value?.origin ?? {}) as { type?: string; value?: unknown };
        const para = typeof o.value === "number" ? o.value : null;
        fromPeople = para !== null && para === peopleParaId;
        origin = fromPeople ? `People (para ${para})` : `${o.type ?? "?"}${para !== null ? `(${para})` : ""} via XCM`;
        break;
      }
    }
    const who = p.who as { asHex?: () => string } | string | undefined;
    out.push({
      block,
      kind,
      who: typeof who === "string" ? who : who?.asHex?.() ?? (kind.startsWith("Preimage") ? "preimage" : "?"),
      transactions: typeof p.transactions === "number" ? p.transactions : null,
      bytes: p.bytes === undefined ? null : BigInt(p.bytes as bigint),
      origin,
      fromPeople,
    });
  });
  return out;
}

export interface EventsWindow {
  fromBlock: number;
  toBlock: number;
  events: AuthEvent[];
  failed: number[];
}

/**
 * Read System.Events at every block in [top − count + 1, top] (4 at a time, two small
 * requests per block) and keep authorization events. Bounded by `count`, which the
 * caller takes from EVENTS_WINDOW_BLOCKS.
 */
export async function scanAuthEvents(
  conn: BulletinConn,
  top: number,
  count: number,
  peopleParaId: number | null,
  onProgress: (done: number, total: number) => void,
  signal: AbortSignal,
): Promise<EventsWindow> {
  const lo = Math.max(1, top - count + 1);
  const events: AuthEvent[] = [];
  const failed: number[] = [];
  let next = top;
  let done = 0;
  const total = top - lo + 1;
  const worker = async (): Promise<void> => {
    while (next >= lo) {
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      const b = next--;
      let ok = false;
      for (let i = 0; i < 3 && !ok; i++) {
        try {
          events.push(...(await authEventsAt(conn, b, peopleParaId)));
          ok = true;
        } catch {
          await new Promise((r) => setTimeout(r, 200 * (i + 1)));
        }
      }
      if (!ok) failed.push(b);
      done++;
      if (done % 20 === 0 || done === total) onProgress(done, total);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  events.sort((a, b) => b.block - a.block);
  return { fromBlock: lo, toBlock: top, events, failed: failed.sort((a, b) => a - b) };
}

// ---------------------------------------------------------------- Peek

export interface PeekResult {
  cid: string;
  /** Bytes returned by bitswap_v1_get. */
  length: number;
  /** Expected size from TransactionInfo. */
  expected: number;
  type: string;
  /** First PEEK_HEAD_BYTES bytes. */
  head: Uint8Array;
  /** sha-256 check for Sha2_256 items: true/false, null when not checkable here. */
  hashOk: boolean | null;
  ms: number;
}

/**
 * Sniff a content type from magic bytes. Only a label is derived: the content itself
 * is never rendered (no HTML, SVG or image from chain data reaches the DOM).
 */
export function sniff(b: Uint8Array, codec: number): string {
  if (codec === 0x70) return "DAG-PB manifest (links to chunks)";
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 8 && b[0] === 0x89 && ascii(1, 4) === "PNG") return "PNG image";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "JPEG image";
  if (ascii(0, 4) === "GIF8") return "GIF image";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "WebP image";
  if (ascii(4, 8) === "ftyp") return `ISO media (${ascii(8, 12).trim()})`;
  if (ascii(0, 5) === "%PDF-") return "PDF document";
  if (ascii(0, 4) === "wOF2") return "WOFF2 font";
  if (ascii(0, 4) === "wOFF") return "WOFF font";
  if (b[0] === 0x00 && ascii(1, 4) === "asm") return "WebAssembly";
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return "ZIP archive";
  if (b[0] === 0x1f && b[1] === 0x8b) return "gzip";
  if (b[0] === 0x28 && b[1] === 0xb5 && b[2] === 0x2f && b[3] === 0xfd) return "zstd";
  const sample = b.subarray(0, 512);
  let text = sample.length > 0;
  for (const c of sample) if (!(c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127) || c >= 0x80)) text = false;
  if (text) {
    const s = new TextDecoder("utf-8", { fatal: false }).decode(sample).trimStart().toLowerCase();
    if (s.startsWith("<svg") || (s.startsWith("<?xml") && s.includes("<svg"))) return "SVG (text, not rendered)";
    if (s.startsWith("<!doctype html") || s.startsWith("<html")) return "HTML (text, not rendered)";
    if (s.startsWith("<")) return "XML / markup (text)";
    if (s.startsWith("{") || s.startsWith("[")) return "JSON-like text";
    return "text";
  }
  return "binary (no known header: possibly encrypted or compressed)";
}

/** Fetch one item over bitswap_v1_get, on demand, refusing anything over PEEK_MAX_BYTES. */
export async function peek(conn: BulletinConn, f: BulletinFile): Promise<PeekResult> {
  if (!f.cid) throw new Error("no CID for this hashing algorithm");
  if (f.size > PEEK_MAX_BYTES) throw new Error(`item is ${f.size.toLocaleString("en-US")} bytes, over the ${PEEK_MAX_BYTES / 1024} KB peek limit`);
  const t0 = performance.now();
  const hex = await withTimeout(conn.client._request<string>("bitswap_v1_get", [f.cid]), 30_000, "bitswap_v1_get");
  const bytes = fromHex(hex);
  let hashOk: boolean | null = null;
  if (f.hashing === "Sha2_256" && crypto?.subtle) {
    const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
    hashOk = toHex(d) === f.contentHash.toLowerCase();
  }
  return {
    cid: f.cid,
    length: bytes.length,
    expected: f.size,
    type: sniff(bytes, f.codec),
    head: bytes.slice(0, PEEK_HEAD_BYTES),
    hashOk,
    ms: Math.round(performance.now() - t0),
  };
}
