// Coinage pallet (People chain): live state + a recent-events scanner.
//
// What Coinage is, in one paragraph (also surfaced in the UI): an *instance* wraps
// an underlying asset (on Polkadot mainnet: dotUSD, Asset Hub asset 7873) into
// anonymous *coins*. A coin has a denomination exponent `value` and is worth
// 2^value × the instance's `asset_unit`. Coins are held by (usually throw-away)
// accounts — `CoinsByOwner` holds at most one coin per account — and every transfer
// bumps the coin's `age`. To break the link between holders, a coin is *loaded* into
// a per-denomination *recycler* (a Members ring collection): the coin is destroyed
// and its key joins the recycler ring. Later anyone in the ring can *unload* a fresh
// coin with a ring-VRF proof, consuming a one-time *alias*, so nobody can tell which
// loaded coin it came from. Unloading needs an *unload token*: people and lite
// people get free ones per period; others buy *paid unload tokens* (their own ring
// collection per period).
//
// Everything here is read-only and every read is individually guarded (the same
// `Reads` idea as live.ts), so a runtime without some entry greys out one figure.

import { AccountId, FixedSizeBinary } from "polkadot-api";
import type { AhApi, AhFeatures, ChainConn, PeopleApi, PeopleFeatures } from "./papi";
import { countKeys, HashCache } from "./chainio";
import { shortHex } from "./format";

// ---------- XCM location view ----------

/** A display-oriented view of an XCM location (an asset id). */
interface LocView {
  /** Compact human string, e.g. "../Para(1000)/Pallet(50)/Index(7873)". */
  display: string;
}

interface AnyEnum {
  type: string;
  value?: unknown;
}

interface RawLocation {
  parents: number;
  interior: AnyEnum;
}

function locView(loc: RawLocation): LocView {
  const interior = loc.interior;
  const junctions: AnyEnum[] =
    interior.type === "Here"
      ? []
      : Array.isArray(interior.value)
        ? (interior.value as AnyEnum[])
        : [interior.value as AnyEnum];
  const parts = junctions.map((j) => {
    switch (j.type) {
      case "Parachain":
        return `Para(${j.value})`;
      case "PalletInstance":
        return `Pallet(${j.value})`;
      case "GeneralIndex":
        return `Index(${j.value})`;
      case "AccountId32": {
        const id = (j.value as { id?: { asHex?: () => string } })?.id;
        return `Account(${shortHex(id?.asHex?.() ?? "0x?")})`;
      }
      case "AccountKey20": {
        const key = (j.value as { key?: { asHex?: () => string } })?.key;
        return `Account(${shortHex(key?.asHex?.() ?? "0x?")})`;
      }
      case "GlobalConsensus":
        return `Consensus(${(j.value as AnyEnum)?.type ?? "?"})`;
      default:
        return j.type;
    }
  });
  const display = `${"../".repeat(loc.parents)}${parts.length ? parts.join("/") : "Here"}`;
  return { display };
}

/** Render nested enum/struct values generically, e.g. an instance creator or an event field. */
function plainDetail(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "bigint" || typeof v === "number" || typeof v === "boolean") return String(v);
  if (typeof v === "string") return v;
  const maybe = v as { asHex?: () => string; type?: string; value?: unknown };
  if (typeof maybe.asHex === "function") return shortHex(maybe.asHex());
  if (typeof maybe.type === "string") {
    const inner = plainDetail(maybe.value);
    return inner ? `${maybe.type}(${inner})` : maybe.type;
  }
  if (Array.isArray(v)) return v.map(plainDetail).join(", ");
  if (typeof v === "object")
    return Object.entries(v as Record<string, unknown>)
      .map(([k, val]) => `${k}=${plainDetail(val)}`)
      .join(" ");
  return String(v);
}

/** Collects per-read failures so the page can list them instead of going blank. */
class Reads {
  readonly warnings: string[] = [];
  async get<T>(label: string, fallback: T, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      this.warnings.push(`${label}: ${(e as Error).message}`);
      return fallback;
    }
  }
}

type Hex = `0x${string}`;
const AT = { at: "finalized" } as const;

// ---------- Identifiers ----------

/** b"coinage/recycler" — the 16-byte prefix of every recycler collection id. The id
 *  continues with the instance id (u32, little-endian) and the denomination byte. */
const RECYCLER_PREFIX = "636f696e6167652f72656379636c6572";
/** b"coinage/paidtkn!" — prefix of paid-unload-token collection ids (+ period u32 LE). */
const PAIDTKN_PREFIX = "636f696e6167652f70616964746b6e21";

function idBytes(hex: string): number[] {
  return hex.replace(/^0x/, "").match(/../g)?.map((h) => Number.parseInt(h, 16)) ?? [];
}
function u32le(b: number[], at: number): number {
  return ((b[at] ?? 0) | ((b[at + 1] ?? 0) << 8) | ((b[at + 2] ?? 0) << 16) | ((b[at + 3] ?? 0) << 24)) >>> 0;
}

/** (instance, denomination) of a recycler collection id, or null for any other id. */
export function parseRecyclerId(hex: string): { instance: number; value: number } | null {
  if (!hex.replace(/^0x/, "").toLowerCase().startsWith(RECYCLER_PREFIX)) return null;
  const b = idBytes(hex);
  return { instance: u32le(b, 16), value: b[20] ?? 0 };
}
/** Period of a paid-unload-token collection id, or null for any other id. */
export function parsePaidTokenId(hex: string): number | null {
  if (!hex.replace(/^0x/, "").toLowerCase().startsWith(PAIDTKN_PREFIX)) return null;
  return u32le(idBytes(hex), 16);
}

// ---------- Domain ----------

export interface CoinageConstants {
  minimumExponent: number;
  maximumExponent: number;
  recyclerRingExponent: string;
  paidUnloadTokenRingExponent: string;
  minimumExponentForOutputUnloadFee: number;
  maxSplitOutputs: number;
  maxConsolidation: number;
  maxBatchUnpaidLoad: number;
  /** Seconds per free-unload-token period (people / lite people). */
  unloadTokenPeriodS: number;
  offchainWorkerInterval: number;
  /** Base seconds a coin is locked after a failed dispatch (doubles per retry). */
  coinFailureLockPeriodS: bigint;
  palletAccount: string;
}

export interface CoinageInstance {
  id: number;
  /** Underlying asset, as a compact XCM location string. */
  asset: string;
  /** Pallet-assets id on Asset Hub when the location is `../Para(AH)/Pallet(50)/Index(n)`. */
  ahAssetId: number | null;
  symbol: string | null;
  decimals: number | null;
  /** Underlying planck per 2^0 coin. */
  assetUnit: bigint;
  mode: string;
  /** Live load deposit (Sponsored instances): "price × count in asset", or null. */
  loadDeposit: string | null;
  creator: string | null;
  /** Coinage.TotalValueOfDestroyedCoins — planck; null when absent. */
  destroyed: bigint | null;
  /** Underlying asset on People: total supply + holder count (Assets.Asset). */
  peopleSupply: bigint | null;
  peopleHolders: number | null;
  /** Underlying asset on Asset Hub (Assets.Asset(ahAssetId)). */
  ahSupply: bigint | null;
  ahHolders: number | null;
  /** People chain's sovereign account balance of the asset on Asset Hub — the
   *  reserve that backs the asset's supply on People. */
  peopleReserveOnAh: bigint | null;
}

export interface Denomination {
  instance: number;
  /** Denomination exponent: a coin is worth 2^value × asset_unit. */
  value: number;
  /** Collection identifier of this denomination's recycler (0x-hex). */
  identifier: string;
  /** Coins of this denomination currently held by accounts (CoinsByOwner), or
   *  null when there are too many coins to decode (see CoinageLive.coinsCapped). */
  circulating: number | null;
  /** Keys ever loaded into the recycler's rings (Σ RingKeysStatus.total). */
  loaded: number;
  /** Aliases already unloaded (Σ RecyclersUnloadedCount). */
  unloaded: number;
  /** Members.ActiveMembers of the recycler collection (keys in built ring roots). */
  ringMembers: number;
  /** Number of rings, and the root revision of the ring being filled (each rebuild
   *  bumps it). */
  rings: number;
  maxRevision: number | null;
  /** Coinage.RecyclersLastRemovedRingIndex (null = none removed yet). */
  lastRemovedRing: number | null;
  archivedRings: number;
  archivedRemaining: number;
  dustingRings: number;
}

export interface PaidTokenPeriod {
  period: number;
  identifier: string | null;
  members: number;
  rings: number;
  consumed: number;
  nextRingToClean: number | null;
  dusting: boolean;
}

export interface CoinageLive {
  finalized: number;
  /** People chain Timestamp.Now at the read block (ms). */
  timeMs: number | null;
  constants: CoinageConstants | null;
  nextInstanceId: number | null;
  instances: CoinageInstance[];
  denominations: Denomination[];
  /** Total coins held by accounts (CoinsByOwner entries); a lower bound when capped. */
  coins: number | null;
  /** True when CoinsByOwner has more than COIN_DETAIL_LIMIT entries: it was only
   *  key-counted, so per-denomination counts, values and ages are unavailable. */
  coinsCapped: boolean;
  /** Coin count per age (age bumps on every transfer). */
  ageHistogram: Array<{ age: number; count: number }>;
  /** Coinage.LockedCoins entries (owners temporarily locked after a failed dispatch). */
  lockedCoins: number;
  /** Current free-unload-token period (Timestamp / period length) and use per period. */
  freePeriod: number | null;
  freeConsumedByPeriod: Array<{ period: number; count: number }>;
  paidPeriods: PaidTokenPeriod[];
  /** Coinage.PaidUnloadTokenMembers — paid tokens bought and not yet used. */
  paidMembers: number;
  potContributions: Array<{ instance: number; funder: string; currency: string; amount: bigint }>;
  warnings: string[];
}

/** CoinsByOwner is decoded (per-denomination counts, ages) only up to this many
 *  entries (five key pages to find out); paseo-next holds 300k+ coins, so there it is
 *  only reported as "more than". Read only while the Coinage page is open. */
export const COIN_DETAIL_LIMIT = 5_000;

/** Value of `count` coins of exponent `value` in underlying planck. */
export function coinPlanck(inst: Pick<CoinageInstance, "assetUnit">, value: number, count = 1): bigint {
  return inst.assetUnit * (1n << BigInt(value)) * BigInt(count);
}

/** Totals across denominations of one instance, in planck. */
export function instanceTotals(live: CoinageLive, inst: CoinageInstance) {
  let circulatingValue: bigint | null = live.coinsCapped ? null : 0n;
  let heldValue = 0n;
  let held = 0;
  let circulating: number | null = live.coinsCapped ? null : 0;
  for (const d of live.denominations) {
    if (d.instance !== inst.id) continue;
    const h = Math.max(0, d.loaded - d.unloaded);
    held += h;
    heldValue += coinPlanck(inst, d.value, h);
    if (circulating !== null && circulatingValue !== null && d.circulating !== null) {
      circulating += d.circulating;
      circulatingValue += coinPlanck(inst, d.value, d.circulating);
    }
  }
  return { circulating, circulatingValue, held, heldValue };
}

// ---------- Live read ----------

function enumName(e: { type: string } | undefined | null): string {
  return e?.type ?? "—";
}
function asText(b: unknown): string | null {
  try {
    return (b as { asText: () => string }).asText();
  } catch {
    return null;
  }
}

export async function fetchCoinage(
  people: ChainConn<PeopleApi, PeopleFeatures>,
  assetHub: ChainConn<AhApi, AhFeatures>,
): Promise<CoinageLive> {
  const api = people.api;
  const ah = assetHub.api;
  const r = new Reads();
  const C = api.constants.Coinage;
  const Q = api.query.Coinage;

  const [
    head,
    now,
    constants,
    nextInstanceId,
    instanceEntries,
    destroyedEntries,
    collectionCreated,
    lastRemoved,
    unloadedCounts,
    dusting,
    archives,
    coinCount,
    lockedEntries,
    freeConsumed,
    paidCreated,
    paidConsumed,
    paidDusting,
    paidNextClean,
    paidMembers,
    potEntries,
    activeEntries,
    ringStatusEntries,
    peoplePara,
    ahPara,
  ] = await Promise.all([
    people.client.getFinalizedBlock(),
    r.get("Timestamp.Now", null as bigint | null, () => api.query.Timestamp.Now.getValue(AT)),
    r.get("Coinage constants", null as CoinageConstants | null, async () => ({
      minimumExponent: await C.MinimumExponent(),
      maximumExponent: await C.MaximumExponent(),
      recyclerRingExponent: enumName(await C.RecyclerRingExponent()),
      paidUnloadTokenRingExponent: enumName(await C.PaidUnloadTokenRingExponent()),
      minimumExponentForOutputUnloadFee: await C.MinimumExponentForOutputUnloadFee(),
      maxSplitOutputs: await C.MaxSplitOutputs(),
      maxConsolidation: await C.MaxConsolidation(),
      maxBatchUnpaidLoad: await C.MaxBatchUnpaidLoad(),
      unloadTokenPeriodS: await C.UnloadTokenTimePeriodPeopleLitePeople(),
      offchainWorkerInterval: await C.OffchainWorkerInterval(),
      coinFailureLockPeriodS: await C.CoinFailureLockPeriod(),
      palletAccount: await C.pallet_account(),
    })),
    r.get("Coinage.NextInstanceId", null as number | null, () => Q.NextInstanceId.getValue(AT)),
    r.get("Coinage.Instances", [], () => Q.Instances.getEntries(AT)),
    r.get("Coinage.TotalValueOfDestroyedCoins", [], () => Q.TotalValueOfDestroyedCoins.getEntries(AT)),
    r.get("Coinage.RecyclerCollectionCreated", [], () => Q.RecyclerCollectionCreated.getEntries(AT)),
    r.get("Coinage.RecyclersLastRemovedRingIndex", [], () => Q.RecyclersLastRemovedRingIndex.getEntries(AT)),
    r.get("Coinage.RecyclersUnloadedCount", [], () => Q.RecyclersUnloadedCount.getEntries(AT)),
    r.get("Coinage.RecyclersDusting", [], () => Q.RecyclersDusting.getEntries(AT)),
    r.get("Coinage.RecyclersArchives", [], () => Q.RecyclersArchives.getEntries(AT)),
    r.get("Coinage.CoinsByOwner (count)", null as { count: number; capped: boolean } | null, () =>
      countKeys(people.client, "Coinage", "CoinsByOwner", COIN_DETAIL_LIMIT + 1),
    ),
    r.get("Coinage.LockedCoins", [], () => Q.LockedCoins.getEntries(AT)),
    r.get("Coinage.ConsumedFreeUnloadTokens", [], () => Q.ConsumedFreeUnloadTokens.getEntries(AT)),
    r.get("Coinage.PaidTokenCollectionsCreated", [], () => Q.PaidTokenCollectionsCreated.getEntries(AT)),
    r.get("Coinage.PaidUnloadTokenConsumed", [], () => Q.PaidUnloadTokenConsumed.getEntries(AT)),
    r.get("Coinage.PaidUnloadTokenDusting", [], () => Q.PaidUnloadTokenDusting.getEntries(AT)),
    r.get("Coinage.PaidUnloadTokenNextRingToClean", [], () => Q.PaidUnloadTokenNextRingToClean.getEntries(AT)),
    r.get("Coinage.PaidUnloadTokenMembers", [], () => Q.PaidUnloadTokenMembers.getEntries(AT)),
    r.get("Coinage.PotContributions", [], () => Q.PotContributions.getEntries(AT)),
    r.get("Members.ActiveMembers", [], () => api.query.Members.ActiveMembers.getEntries(AT)),
    r.get("Members.RingKeysStatus", [], () => api.query.Members.RingKeysStatus.getEntries(AT)),
    r.get("ParachainInfo.ParachainId (People)", null as number | null, () =>
      api.query.ParachainInfo.ParachainId.getValue(AT),
    ),
    r.get("ParachainInfo.ParachainId (Asset Hub)", null as number | null, () =>
      ah.query.ParachainInfo.ParachainId.getValue(AT),
    ),
  ]);

  // ---- Instances + underlying asset (People and Asset Hub views of it) ----
  const destroyedBy = new Map<number, bigint>();
  for (const e of destroyedEntries) destroyedBy.set(e.keyArgs[0], e.value);

  const instances: CoinageInstance[] = await Promise.all(
    instanceEntries.map(async (e) => {
      const id = e.keyArgs[0];
      const rec = e.value;
      const loc = locView(rec.asset_id as never);
      // Asset Hub's pallet-assets (index 50) id, when the location points there.
      const j = rec.asset_id.interior;
      const junctions = (Array.isArray(j.value) ? j.value : [j.value]) as Array<{ type: string; value: unknown }>;
      const onAh =
        ahPara !== null &&
        rec.asset_id.parents === 1 &&
        junctions[0]?.type === "Parachain" &&
        Number(junctions[0].value) === ahPara &&
        junctions[1]?.type === "PalletInstance" &&
        Number(junctions[1].value) === 50 &&
        junctions[2]?.type === "GeneralIndex";
      const ahAssetId = onAh ? Number(junctions[2].value) : null;

      const [meta, peopleAsset, ahAsset, reserve] = await Promise.all([
        r.get(`Assets.Metadata (instance ${id})`, null, () => api.query.Assets.Metadata.getValue(rec.asset_id, AT)),
        r.get(`Assets.Asset (instance ${id})`, null, () => api.query.Assets.Asset.getValue(rec.asset_id, AT)),
        ahAssetId === null
          ? Promise.resolve(null)
          : r.get(`Asset Hub Assets.Asset(${ahAssetId})`, null, () => ah.query.Assets.Asset.getValue(ahAssetId, AT)),
        ahAssetId === null || peoplePara === null
          ? Promise.resolve(null)
          : r.get(`Asset Hub Assets.Account(${ahAssetId}, People sovereign)`, null, () =>
              ah.query.Assets.Account.getValue(ahAssetId, siblingSovereign(peoplePara), AT),
            ),
      ]);
      const dep = rec.current_load_deposit;
      return {
        id,
        asset: loc.display,
        ahAssetId,
        symbol: meta ? asText(meta.symbol) : null,
        decimals: meta ? meta.decimals : null,
        assetUnit: rec.asset_unit,
        mode: enumName(rec.mode),
        loadDeposit: dep ? `${dep.price} × ${dep.count} in ${locView(dep.asset_id as never).display}` : null,
        creator: rec.creator !== undefined ? plainDetail(rec.creator) : null,
        destroyed: destroyedBy.get(id) ?? null,
        peopleSupply: peopleAsset ? peopleAsset.supply : null,
        peopleHolders: peopleAsset ? peopleAsset.accounts : null,
        ahSupply: ahAsset ? ahAsset.supply : null,
        ahHolders: ahAsset ? ahAsset.accounts : null,
        peopleReserveOnAh: reserve ? reserve.balance : ahAssetId !== null && peoplePara !== null ? 0n : null,
      };
    }),
  );
  instances.sort((a, b) => a.id - b.id);

  // ---- Coins in circulation ----
  const coinsCapped = coinCount !== null && coinCount.count > COIN_DETAIL_LIMIT;
  const coinEntries =
    coinCount !== null && !coinsCapped
      ? await r.get("Coinage.CoinsByOwner", [], () => Q.CoinsByOwner.getEntries(AT))
      : [];
  const circulating = new Map<string, number>();
  const ages = new Map<number, number>();
  for (const e of coinEntries) {
    const c = e.value;
    const k = `${c.instance_id}:${c.value}`;
    circulating.set(k, (circulating.get(k) ?? 0) + 1);
    ages.set(c.age, (ages.get(c.age) ?? 0) + 1);
  }

  // ---- Recyclers (one Members collection per instance + denomination) ----
  const ringsById = new Map<string, Array<{ ring: number; total: number }>>();
  for (const e of ringStatusEntries) {
    const id = e.keyArgs[0].asHex();
    if (!parseRecyclerId(id) && parsePaidTokenId(id) === null) continue;
    const list = ringsById.get(id) ?? [];
    list.push({ ring: e.keyArgs[1], total: e.value.total });
    ringsById.set(id, list);
  }
  const activeById = new Map<string, number>();
  for (const e of activeEntries) activeById.set(e.keyArgs[0].asHex(), e.value);

  const unloadedBy = new Map<string, number>(); // "inst:value" -> Σ over rings
  for (const e of unloadedCounts) {
    const [inst, value] = e.keyArgs[0];
    const k = `${inst}:${value}`;
    unloadedBy.set(k, (unloadedBy.get(k) ?? 0) + e.value);
  }
  const lastRemovedBy = new Map<string, number>();
  for (const e of lastRemoved) lastRemovedBy.set(`${e.keyArgs[0]}:${e.keyArgs[1]}`, e.value);
  const archivedBy = new Map<string, { rings: number; remaining: number }>();
  for (const e of archives) {
    const [inst, value] = e.keyArgs[0];
    const k = `${inst}:${value}`;
    const a = archivedBy.get(k) ?? { rings: 0, remaining: 0 };
    a.rings++;
    a.remaining += e.value.remaining;
    archivedBy.set(k, a);
  }
  const dustingBy = new Map<string, number>();
  for (const e of dusting) {
    const [inst, value] = e.keyArgs[0];
    const k = `${inst}:${value}`;
    dustingBy.set(k, (dustingBy.get(k) ?? 0) + 1);
  }

  // Denominations: every created recycler collection, plus any denomination seen
  // only in circulation (defensive — should not happen).
  const denomKeys = new Set<string>(collectionCreated.map((e) => `${e.keyArgs[0]}:${e.keyArgs[1]}`));
  for (const k of circulating.keys()) denomKeys.add(k);
  const denominations: Denomination[] = [...denomKeys]
    .map((k) => {
      const [instance, value] = k.split(":").map(Number);
      const identifier = recyclerId(instance, value);
      const rings = ringsById.get(identifier) ?? [];
      const arch = archivedBy.get(k);
      return {
        instance,
        value,
        identifier,
        circulating: coinsCapped || coinCount === null ? null : (circulating.get(k) ?? 0),
        loaded: rings.reduce((s, x) => s + x.total, 0),
        unloaded: unloadedBy.get(k) ?? 0,
        ringMembers: activeById.get(identifier) ?? 0,
        rings: rings.length,
        maxRevision: null as number | null,
        lastRemovedRing: lastRemovedBy.has(k) ? (lastRemovedBy.get(k) as number) : null,
        archivedRings: arch?.rings ?? 0,
        archivedRemaining: arch?.remaining ?? 0,
        dustingRings: dustingBy.get(k) ?? 0,
      };
    })
    .sort((a, b) => a.instance - b.instance || a.value - b.value);

  // Revision of each recycler's filling ring: two point reads per denomination instead
  // of the whole Members.Root map (which holds every ring of every collection).
  await Promise.all(
    denominations.map(async (d) => {
      const key = FixedSizeBinary.fromHex(d.identifier) as never;
      const idx = await r.get(`Members.CurrentRingIndex(2^${d.value})`, 0, () => api.query.Members.CurrentRingIndex.getValue(key, AT));
      const root = await r.get(`Members.Root(2^${d.value})`, undefined, () => api.query.Members.Root.getValue(key, idx, AT));
      d.maxRevision = root ? root.revision : null;
    }),
  );

  // ---- Unload tokens ----
  const timeMs = now === null ? null : Number(now);
  const freePeriod =
    timeMs !== null && constants && constants.unloadTokenPeriodS > 0
      ? Math.floor(timeMs / 1000 / constants.unloadTokenPeriodS)
      : null;
  const freeBy = new Map<number, number>();
  for (const e of freeConsumed) freeBy.set(e.keyArgs[0], (freeBy.get(e.keyArgs[0]) ?? 0) + 1);

  // Paid-token periods are keyed by a 4-byte big-endian period; the collection id
  // carries the same period little-endian.
  const periodOf = (b: { asHex: () => string }) => Number.parseInt(b.asHex().slice(2), 16);
  const paidConsumedBy = new Map<number, number>();
  for (const e of paidConsumed) {
    const p = periodOf(e.keyArgs[0]);
    paidConsumedBy.set(p, (paidConsumedBy.get(p) ?? 0) + 1);
  }
  const paidNextBy = new Map<number, number>();
  for (const e of paidNextClean) paidNextBy.set(periodOf(e.keyArgs[0]), e.value);
  const paidDustSet = new Set(paidDusting.map((e) => periodOf(e.keyArgs[0])));
  const paidIdByPeriod = new Map<number, string>();
  for (const e of activeEntries) {
    const p = parsePaidTokenId(e.keyArgs[0].asHex());
    if (p !== null) paidIdByPeriod.set(p, e.keyArgs[0].asHex());
  }
  const periods = new Set<number>([
    ...paidCreated.map((e) => periodOf(e.keyArgs[0])),
    ...paidConsumedBy.keys(),
    ...paidDustSet,
  ]);
  const paidPeriods: PaidTokenPeriod[] = [...periods]
    .sort((a, b) => b - a)
    .map((period) => {
      const identifier = paidIdByPeriod.get(period) ?? paidTokenId(period);
      return {
        period,
        identifier,
        members: activeById.get(identifier) ?? 0,
        rings: ringsById.get(identifier)?.length ?? 0,
        consumed: paidConsumedBy.get(period) ?? 0,
        nextRingToClean: paidNextBy.has(period) ? (paidNextBy.get(period) as number) : null,
        dusting: paidDustSet.has(period),
      };
    });

  return {
    finalized: head.number,
    timeMs,
    constants,
    nextInstanceId,
    instances,
    denominations,
    coins: coinsCapped ? (coinCount?.count ?? null) : coinCount === null ? null : coinEntries.length,
    coinsCapped,
    ageHistogram: [...ages.entries()].map(([age, count]) => ({ age, count })).sort((a, b) => a.age - b.age),
    lockedCoins: lockedEntries.length,
    freePeriod,
    freeConsumedByPeriod: [...freeBy.entries()]
      .map(([period, count]) => ({ period, count }))
      .sort((a, b) => b.period - a.period),
    paidPeriods,
    paidMembers: paidMembers.length,
    potContributions: potEntries.map((e) => ({
      instance: e.keyArgs[0],
      funder: e.keyArgs[1],
      currency: locView(e.keyArgs[2] as never).display,
      amount: e.value,
    })),
    warnings: r.warnings,
  };
}

function hex(bytes: number[]): string {
  return `0x${bytes.map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
/** The recycler collection id for (instance, value): prefix ++ u32 LE ++ value byte, zero-padded. */
function recyclerId(instance: number, value: number): string {
  const b = idBytes(RECYCLER_PREFIX);
  b.push(instance & 0xff, (instance >>> 8) & 0xff, (instance >>> 16) & 0xff, (instance >>> 24) & 0xff, value & 0xff);
  while (b.length < 32) b.push(0);
  return hex(b);
}
/** The paid-token collection id for a period: prefix ++ u32 LE, zero-padded. */
function paidTokenId(period: number): string {
  const b = idBytes(PAIDTKN_PREFIX);
  b.push(period & 0xff, (period >>> 8) & 0xff, (period >>> 16) & 0xff, (period >>> 24) & 0xff);
  while (b.length < 32) b.push(0);
  return hex(b);
}

/** SS58 (generic prefix 0) of a sibling parachain's sovereign account:
 *  b"sibl" ++ para_id (u32 LE), zero-padded to 32 bytes. */
function siblingSovereign(paraId: number): string {
  const b = [0x73, 0x69, 0x62, 0x6c, paraId & 0xff, (paraId >>> 8) & 0xff, (paraId >>> 16) & 0xff, (paraId >>> 24) & 0xff];
  while (b.length < 32) b.push(0);
  return accountIdCodec.dec(new Uint8Array(b));
}

/** SS58 codec with the generic prefix (0 = Polkadot), re-exported by polkadot-api. */
const accountIdCodec = AccountId(0);

// ---------- Recent events ----------

/** One Coinage event found in the scanned window. */
export interface CoinageEvent {
  block: number;
  timeMs: number | null;
  /** Event variant, e.g. "CoinTransferred". */
  kind: string;
  instance: number | null;
  /** Denomination exponent, when the event carries one. */
  value: number | null;
  /** Number of coins the event moved (input/output/loaded counts), when known. */
  coins: number | null;
  /** Remaining fields, rendered plainly. */
  detail: string;
}

export interface CoinageEventsWindow {
  fromBlock: number;
  toBlock: number;
  fromTimeMs: number | null;
  toTimeMs: number | null;
  /** Newest first. */
  events: CoinageEvent[];
  /** Blocks whose events could not be read after retries (reported, not hidden). */
  failed: number[];
  /** Set when even the newest block's events could not be read: the endpoint does
   *  not serve historical block state, so no window can be scanned at all. */
  unreadable?: boolean;
}

type RawEvent = { event: { type: string; value: { type: string; value?: unknown } } };

/** Retry a flaky historical read with a short back-off. Reads at non-pinned blocks
 *  go through the archive RPCs, which intermittently fail on public endpoints. */
async function withRetry<T>(fn: () => Promise<T>, attempts = 5): Promise<T | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch {
      if (i === attempts - 1) return null;
      await new Promise((res) => setTimeout(res, 150 * (i + 1)));
    }
  }
  return null;
}

const hashCaches = new WeakMap<object, HashCache>();
function hashCacheFor(conn: ChainConn<PeopleApi, PeopleFeatures>): HashCache {
  let c = hashCaches.get(conn.client);
  if (!c) {
    c = new HashCache(conn.client);
    hashCaches.set(conn.client, c);
  }
  return c;
}

/** Fields that are shown in their own columns rather than in `detail`. */
const COLUMN_FIELDS = new Set(["instance_id", "value", "input_value", "output_value"]);

function toEvent(block: number, timeMs: number | null, kind: string, payload: unknown): CoinageEvent {
  const p = (payload ?? {}) as Record<string, unknown>;
  const num = (k: string) => (typeof p[k] === "number" ? (p[k] as number) : null);
  const value = num("value") ?? num("input_value") ?? num("output_value");
  const coins =
    num("input_count") ?? num("output_count") ?? num("loaded_coin_count") ?? num("count") ?? (value !== null ? 1 : null);
  const detail = Object.entries(p)
    .filter(([k]) => !COLUMN_FIELDS.has(k))
    .map(([k, v]) => `${k}=${plainDetail(v)}`)
    .join(" ");
  const extra =
    num("input_value") !== null && num("output_value") !== null
      ? `in 2^${num("input_value")} → out 2^${num("output_value")} `
      : "";
  return { block, timeMs, kind, instance: num("instance_id"), value, coins, detail: extra + detail };
}

/**
 * Read System.Events at every block in [from, to] on People and keep the Coinage
 * events. Every block is read (concurrency is for throughput only), timestamps are
 * read only at blocks that had a Coinage event. Blocks that fail after retries are
 * returned in `failed` so the UI can say the window has holes.
 */
export async function scanCoinageEvents(
  conn: ChainConn<PeopleApi, PeopleFeatures>,
  from: number,
  to: number,
  onProgress: (done: number, total: number) => void,
  signal: AbortSignal,
  concurrency = 8,
): Promise<{ events: CoinageEvent[]; failed: number[] }> {
  const hashes = hashCacheFor(conn);
  // System.Events is decoded with the chain's own metadata (the "unsafe" API), not
  // the generated descriptors: a block carrying an event from a pallet newer than
  // the descriptors (on Polkadot People, ValidatorCollators.BlocksReported every
  // 300 blocks) would otherwise fail to decode as a whole and drop its Coinage events.
  const eventsApi = conn.client.getUnsafeApi().query.System.Events as unknown as {
    getValue: (o: { at: Hex }) => Promise<RawEvent[]>;
  };
  const events: CoinageEvent[] = [];
  const failed: number[] = [];
  const total = Math.max(0, to - from + 1);
  let next = from;
  let done = 0;
  const worker = async (): Promise<void> => {
    while (next <= to) {
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      const n = next++;
      const h = (await withRetry(() => hashes.hashAt(n))) as Hex | null;
      const recs = h
        ? await withRetry(() => eventsApi.getValue({ at: h }))
        : null;
      if (!recs) failed.push(n);
      else {
        const mine = recs.filter((x) => x.event.type === "Coinage");
        if (mine.length) {
          const ts = await withRetry(() => conn.api.query.Timestamp.Now.getValue({ at: h as Hex }));
          const t = ts === null ? null : Number(ts);
          for (const x of mine) events.push(toEvent(n, t, x.event.value.type, x.event.value.value));
        }
      }
      done++;
      if (done % 25 === 0 || done === total) onProgress(done, total);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, total)) }, worker));
  events.sort((a, b) => b.block - a.block);
  return { events, failed: failed.sort((a, b) => a - b) };
}

/** Estimate the People block number that is `windowMs` before the finalized head,
 *  from the head's and a reference block's timestamps (block time can change). */
export async function blocksForWindow(
  conn: ChainConn<PeopleApi, PeopleFeatures>,
  head: number,
  windowMs: number,
): Promise<number> {
  const hashes = hashCacheFor(conn);
  const ref = Math.max(1, head - 300);
  const [hh, hr] = await Promise.all([hashes.hashAt(head), hashes.hashAt(ref)]);
  const tsAt = async (h: string | null) =>
    h ? Number(await conn.api.query.Timestamp.Now.getValue({ at: h as Hex })) : null;
  const [th, tr] = await Promise.all([tsAt(hh).catch(() => null), tsAt(hr).catch(() => null)]);
  // Fall back to 6 s blocks if timestamps can't be read.
  const perBlock = th !== null && tr !== null && head > ref && th > tr ? (th - tr) / (head - ref) : 6000;
  return Math.max(1, Math.round(windowMs / perBlock));
}

/** Timestamp of a People block (ms), or null. */
export async function peopleBlockTime(
  conn: ChainConn<PeopleApi, PeopleFeatures>,
  n: number,
): Promise<number | null> {
  const h = await hashCacheFor(conn).hashAt(n);
  if (!h) return null;
  const t = await withRetry(() => conn.api.query.Timestamp.Now.getValue({ at: h as Hex }));
  return t === null ? null : Number(t);
}

// ---------- Overview summary (bounded) ----------

/** What the Overview shows about Coinage: coins waiting in recyclers and their value.
 *  Same definition as the Coinage page (loaded − unloaded, per denomination). */
export interface CoinageSummary {
  instance: { id: number; symbol: string | null; decimals: number | null; assetUnit: bigint } | null;
  /** Σ (RingKeysStatus.total − RecyclersUnloadedCount) over the instance's recyclers. */
  waiting: number;
  waitingValue: bigint;
  /** Σ RingKeysStatus.total: coin keys ever loaded into the live recycler rings. */
  loaded: number;
  denominations: number;
  readAtMs: number;
  warnings: string[];
}

/**
 * Coins waiting in recyclers, read per recycler collection: `RecyclerCollectionCreated`
 * (one entry per denomination, a small fixed set), `RingKeysStatus(recycler, *)` per
 * denomination (old recycler rings are removed by the pallet's cleanup, so this is
 * bounded by the live rings, not by history) and `RecyclersUnloadedCount`. It never
 * touches `CoinsByOwner`, which grows with every coin.
 */
export async function fetchCoinageSummary(people: ChainConn<PeopleApi, PeopleFeatures>): Promise<CoinageSummary> {
  const api = people.api;
  const r = new Reads();
  const [instEntries, created, unloadedCounts] = await Promise.all([
    r.get("Coinage.Instances", [], () => api.query.Coinage.Instances.getEntries(AT)),
    r.get("Coinage.RecyclerCollectionCreated", [], () => api.query.Coinage.RecyclerCollectionCreated.getEntries(AT)),
    r.get("Coinage.RecyclersUnloadedCount", [], () => api.query.Coinage.RecyclersUnloadedCount.getEntries(AT)),
  ]);
  const first = [...instEntries].sort((a, b) => a.keyArgs[0] - b.keyArgs[0])[0];
  let instance: CoinageSummary["instance"] = null;
  if (first) {
    const meta = await r.get("Assets.Metadata", null, () => api.query.Assets.Metadata.getValue(first.value.asset_id, AT));
    instance = {
      id: first.keyArgs[0],
      symbol: meta ? asText(meta.symbol) : null,
      decimals: meta ? meta.decimals : null,
      assetUnit: first.value.asset_unit,
    };
  }
  const unloadedBy = new Map<string, number>();
  for (const e of unloadedCounts) {
    const [inst, value] = e.keyArgs[0];
    unloadedBy.set(`${inst}:${value}`, (unloadedBy.get(`${inst}:${value}`) ?? 0) + e.value);
  }
  const denoms = created.map((e) => ({ inst: e.keyArgs[0], value: e.keyArgs[1] })).filter((d) => !instance || d.inst === instance.id);
  const loadedBy = await Promise.all(
    denoms.map((d) =>
      r
        .get(`Members.RingKeysStatus(recycler 2^${d.value})`, [], () =>
          api.query.Members.RingKeysStatus.getEntries(FixedSizeBinary.fromHex(recyclerId(d.inst, d.value)) as never, AT),
        )
        .then((es) => es.reduce((s, e) => s + e.value.total, 0)),
    ),
  );
  let waiting = 0;
  let waitingValue = 0n;
  let loaded = 0;
  denoms.forEach((d, i) => {
    const held = Math.max(0, loadedBy[i] - (unloadedBy.get(`${d.inst}:${d.value}`) ?? 0));
    loaded += loadedBy[i];
    waiting += held;
    if (instance) waitingValue += coinPlanck(instance, d.value, held);
  });
  return { instance, waiting, waitingValue, loaded, denominations: denoms.length, readAtMs: Date.now(), warnings: r.warnings };
}
