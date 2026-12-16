// Client for the metric-snapshot store written by scripts/snapshot.mjs (see BACKEND.md).
//
// DOM-free and UI-free: types for a snapshot row, base-URL resolution, and fetchers
// that load only the partitions a time range needs, cache them in memory, and return
// rows sorted by time. Tolerant by design: a missing partition is skipped (and
// reported), unparseable lines are dropped, rows of the older v1 schema are converted,
// and rows from an unknown future schema version are dropped rather than misread.
//
// Layout under the base URL (rolling retention: only the last `retentionDays` days):
//   index.json        SnapshotIndex
//   YYYY-MM.ndjson    the stored rows of a UTC month (hourly)

/** Highest row schema this client understands. Keep in sync with ROW_VERSION in
 *  scripts/snapshot-store.mjs. Fields may be *added* within a version; a bump
 *  means a breaking change (and an upgrade step in normalizeRow). */
export const SNAPSHOT_SCHEMA_VERSION = 2;

// ---------------------------------------------------------------- row types (v2)

/** People-family ring collection on People (`people`, `people-lite`, ...). */
export interface SnapshotCollection {
  /** Rings with a root (Members.Root entries). */
  r: number;
  /** Sum of ring revisions across rings — grows by one per ring rebuild. */
  rev: number;
  /** Members waiting in Members.OnboardingQueue. */
  q: number;
  /** Members merged into a ring but not yet built into its root (RingKeysStatus total − included). */
  ni: number;
}

/** One Coinage instance. Values are in base units of the wrapped asset (÷ 10^dec). */
export interface SnapshotCoinageInstance {
  /** Wrapped asset symbol / decimals (from People Assets.Metadata), when known. */
  sym?: string;
  dec?: number;
  /** Circulating coins (Coinage.CoinsByOwner entries of this instance). Omitted once
   *  the map is too large to enumerate cheaply (collector KEY_CAP). */
  coins?: number;
  /** Coins held in recyclers (recycler ring members − RecyclersUnloadedCount). */
  rec: number;
  /** Total value of circulating coins (omitted with `coins`). */
  coinVal?: number;
  /** Total value held in recyclers. */
  recVal: number;
  /** TotalValueOfDestroyedCoins. */
  burnt: number;
}

export interface SnapshotRow {
  /** Row schema version. */
  v: number;
  /** Row time = People block timestamp (ms). The time axis for charts. */
  ts: number;
  /** "c" = scheduled/live collection, "b" = backfill. */
  src: "c" | "b";
  /** People block read: number, runtime spec version. */
  p: { n: number; spec?: number };
  /** Asset Hub block read (the last one at or before the People block time for backfill;
   *  the finalized head for live rows): number, timestamp (ms), runtime spec version. */
  a: { n: number; ts?: number; spec?: number };
  /** Person registries: full people with keys (People.CounterForKeys), lite people
   *  (PeopleLite.CounterForLitePeople; rows before 2026-12-16 counted LitePeople entries, the same number). */
  ppl?: { full?: number; lite?: number };
  /** People-family ring collections by label. */
  col: Record<string, SnapshotCollection>;
  /** MembersNotifier.SealedBatchSequence (People). */
  notif?: { seq: number };
  /** MembersSubscriber (Asset Hub): last processed sequence, Σ missing ring indices. */
  sub?: { seq: number; miss?: number };
  /** People → Asset Hub propagation (mirrors computeInTransit in src/live.ts): batches
   *  behind (sealed − processed), Σ ring revisions behind. */
  lag?: { seq: number; revs: number };
  coin?: {
    /** By instance id. */
    inst: Record<string, SnapshotCoinageInstance>;
    /** Accounts holding a coin (one coin per account). */
    holders?: number;
  };
  /** Asset Hub: Pgas.ClaimedGasAliases entries. */
  ah?: { pgas?: number };
  /** Bulletin chain (optional: absent on older rows and when the Bulletin read failed).
   *  Read with bounded point lookups only (see BACKEND.md). */
  bul?: SnapshotBulletin;
}

/** Blocks per Bulletin upload bucket (≈ 1 hour at ~6 s blocks). Bucket k covers
 *  Bulletin blocks [k·BUL_BUCKET_BLOCKS, (k+1)·BUL_BUCKET_BLOCKS − 1]. Keep in sync with
 *  BUL_BUCKET in scripts/snapshot-collect.mjs. */
export const BUL_BUCKET_BLOCKS = 600;

export interface SnapshotBulletinBucket {
  /** Bucket index (see BUL_BUCKET_BLOCKS). */
  k: number;
  /** Items and bytes stored in the bucket's blocks (Σ Transactions(block)). */
  i: number;
  b: number;
  /** 1 when the item cap stopped the read: i/b are a lower bound. */
  p?: number;
}

export interface SnapshotBulletin {
  /** Bulletin block read, and its runtime spec version. */
  n: number;
  spec?: number;
  /** DataRenewal.PermanentStorageUsed (bytes). */
  perm?: number;
  /** The last complete upload buckets before `n` (normally two; overlapping rows
   *  repeat a bucket, which readers de-duplicate by `k`). */
  up?: SnapshotBulletinBucket[];
}

/** A well-formed `bul` block, or undefined (a malformed one is dropped, never the row). */
function normalizeBul(x: unknown): SnapshotBulletin | undefined {
  const o = obj(x);
  if (!o || !isNum(o.n) || o.n <= 0) return undefined;
  const up = Array.isArray(o.up)
    ? (o.up as unknown[])
        .map(obj)
        .filter((u): u is Obj => !!u && isNum(u.k) && isNum(u.i) && isNum(u.b))
        .map((u) => ({ k: u.k as number, i: u.i as number, b: u.b as number, ...(u.p ? { p: 1 } : {}) }))
    : undefined;
  return {
    n: o.n,
    ...(isNum(o.spec) ? { spec: o.spec } : {}),
    ...(isNum(o.perm) ? { perm: o.perm } : {}),
    ...(up ? { up } : {}),
  };
}

// ---------------------------------------------------------------- index types

export interface SnapshotPartition {
  key: string; // "YYYY-MM"
  file: string;
  rows: number;
  first: number | null;
  last: number | null;
  bytes: number;
}

export interface SnapshotIndex {
  layout: number;
  schema: number;
  updated: string;
  /** Rolling retention: rows older than `last − retentionDays` are pruned (layout ≥ 2). */
  retentionDays?: number;
  /** Oldest timestamp kept (ms), i.e. last − retentionDays (layout ≥ 2). */
  cutoff?: number | null;
  rows: number;
  /** Σ partition bytes (layout ≥ 2). */
  bytes?: number;
  first: number | null;
  last: number | null;
  partitions: SnapshotPartition[];
}

// ---------------------------------------------------------------- base URL

type Env = Record<string, string | boolean | undefined>;
// Read Vite's build-time env without depending on vite/client types. Vite replaces
// `import.meta.env` statically at build time.
const ENV: Env = (import.meta as unknown as { env?: Env }).env ?? {};

const DEFAULT_BRANCH = "data";
const DEFAULT_DIR = "snapshots";

/**
 * Where the snapshot files live, with a trailing slash, or null when unconfigured.
 *
 * Resolution order:
 *  1. `override` argument (e.g. a query-string parameter the UI chooses to honour);
 *  2. `VITE_SNAPSHOTS_BASE_URL` (build env; deploy.yml passes the SNAPSHOTS_BASE_URL
 *     repository variable — use it for a bucket or a CDN);
 *  3. `VITE_GITHUB_REPOSITORY` ("owner/repo", injected by deploy.yml from
 *     github.repository) → raw.githubusercontent.com/<owner>/<repo>/<branch>/snapshots/,
 *     branch from `VITE_SNAPSHOTS_BRANCH` (default "data");
 *  4. dev server only: `/data-seed/snapshots/` (the locally generated backfill seed).
 */
export function snapshotsBaseUrl(override?: string | null): string | null {
  const withSlash = (u: string) => (u.endsWith("/") ? u : `${u}/`);
  const str = (k: string) => {
    const v = ENV[k];
    return typeof v === "string" && v.trim() ? v.trim() : null;
  };
  if (override && override.trim()) return withSlash(override.trim());
  const explicit = str("VITE_SNAPSHOTS_BASE_URL");
  if (explicit) return withSlash(explicit);
  const repo = str("VITE_GITHUB_REPOSITORY");
  if (repo && /^[\w.-]+\/[\w.-]+$/.test(repo)) {
    const branch = str("VITE_SNAPSHOTS_BRANCH") ?? DEFAULT_BRANCH;
    return `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${DEFAULT_DIR}/`;
  }
  if (ENV.DEV === true) return "/data-seed/snapshots/";
  return null;
}

export class SnapshotsUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotsUnavailableError";
  }
}

// ---------------------------------------------------------------- row normalisation

const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj | undefined => (x && typeof x === "object" ? (x as Obj) : undefined);
const sum = (x: unknown): number | undefined => {
  const o = obj(x);
  return o ? Object.values(o).reduce<number>((s, v) => s + (isNum(v) ? v : 0), 0) : undefined;
};

/** v1 rows (layout 1 stores, stale caches, mirrors) → the v2 shape. Mirrors upgradeRow
 *  in scripts/snapshot-store.mjs. v1 kept per-denomination maps and per-collection
 *  subscriber state where v2 keeps totals. */
function upgradeV1(r: Obj): Obj {
  const sub = obj(r.sub);
  const subCols = obj(sub?.col);
  const coin = obj(r.coin);
  const inst: Obj = {};
  for (const [id, raw] of Object.entries(obj(coin?.inst) ?? {})) {
    const i = obj(raw) ?? {};
    inst[id] = { ...i, coins: sum(i.coins) ?? 0, rec: sum(i.rec) ?? 0 };
  }
  return {
    ...r,
    v: 2,
    sub: sub
      ? { seq: sub.seq, miss: subCols ? Object.values(subCols).reduce<number>((s, c) => s + (isNum(obj(c)?.miss) ? (obj(c)!.miss as number) : 0), 0) : undefined }
      : undefined,
    coin: coin ? { ...coin, inst } : undefined,
  };
}

/**
 * Validate and upgrade a raw parsed row to the current SnapshotRow shape, or null
 * if it is unusable. v1 rows are converted; rows from a newer (unknown, breaking)
 * version are rejected.
 */
export function normalizeRow(raw: unknown): SnapshotRow | null {
  let r = obj(raw);
  if (!r) return null;
  const v = isNum(r.v) ? r.v : 1;
  if (v > SNAPSHOT_SCHEMA_VERSION || v < 1) return null;
  if (v === 1) r = upgradeV1(r);
  const p = obj(r.p);
  const a = obj(r.a);
  if (!isNum(r.ts) || !p || !a || !isNum(p.n) || !isNum(a.n)) return null;
  const bul = normalizeBul(r.bul);
  const row: SnapshotRow = {
    ...(r as unknown as SnapshotRow),
    v: SNAPSHOT_SCHEMA_VERSION,
    src: r.src === "b" ? "b" : "c",
    col: (obj(r.col) as SnapshotRow["col"] | undefined) ?? {},
  };
  if (bul) row.bul = bul;
  else delete row.bul;
  return row;
}

function parseNdjson(text: string): { rows: SnapshotRow[]; dropped: number } {
  const rows: SnapshotRow[] = [];
  let dropped = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      dropped++;
      continue;
    }
    const row = normalizeRow(parsed);
    if (row) rows.push(row);
    else dropped++;
  }
  return { rows, dropped };
}

// ---------------------------------------------------------------- fetching + cache

export interface SnapshotFetchOptions {
  /** Base URL; defaults to snapshotsBaseUrl(). */
  baseUrl?: string | null;
  /** Custom fetch (tests, Node). */
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

export interface FetchSnapshotsOptions extends SnapshotFetchOptions {
  /** Inclusive range, ms or Date. Defaults: the whole store. */
  from?: number | Date;
  to?: number | Date;
}

export interface SnapshotFetchResult {
  rows: SnapshotRow[];
  /** Files that were requested. */
  files: string[];
  /** Files listed in the index that could not be loaded (skipped). */
  missing: string[];
  /** Lines dropped as unparseable or of an unsupported schema version. */
  dropped: number;
  index: SnapshotIndex;
}

/** How long the index stays cached in memory. */
const INDEX_TTL_MS = 60_000;

interface CacheEntry<T> {
  at: number;
  sig: string;
  value: Promise<T>;
}
const indexCache = new Map<string, CacheEntry<SnapshotIndex>>();
const fileCache = new Map<string, CacheEntry<{ rows: SnapshotRow[]; dropped: number } | null>>();

/** Forget everything cached in memory (e.g. after changing the base URL). */
export function clearSnapshotCache(): void {
  indexCache.clear();
  fileCache.clear();
}

function resolveBase(opts: SnapshotFetchOptions): string {
  const base = opts.baseUrl === undefined ? snapshotsBaseUrl() : opts.baseUrl ? snapshotsBaseUrl(opts.baseUrl) : null;
  if (!base) {
    throw new SnapshotsUnavailableError(
      "Snapshot history is not configured (no VITE_SNAPSHOTS_BASE_URL / VITE_GITHUB_REPOSITORY at build time).",
    );
  }
  return base;
}

async function getText(
  url: string,
  opts: SnapshotFetchOptions,
  cache: RequestCache = "default",
): Promise<string | null> {
  const f = opts.fetch ?? fetch;
  const res = await f(url, { signal: opts.signal, cache });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return res.text();
}

/** Load index.json (cached for a minute). */
export async function fetchSnapshotIndex(opts: SnapshotFetchOptions = {}): Promise<SnapshotIndex> {
  const base = resolveBase(opts);
  const now = Date.now();
  const hit = indexCache.get(base);
  if (hit && now - hit.at < INDEX_TTL_MS) return hit.value;
  // Minute bucket in the query: a fresh CDN key at most once a minute.
  const url = `${base}index.json?t=${Math.floor(now / INDEX_TTL_MS)}`;
  const value = getText(url, opts, "no-cache").then((text) => {
    // An HTML body is a static host's SPA fallback page, i.e. no index there.
    if (text === null || text.trimStart().startsWith("<"))
      throw new SnapshotsUnavailableError(`No snapshot index at ${base}index.json`);
    const idx = JSON.parse(text) as SnapshotIndex;
    if (!Array.isArray(idx.partitions)) throw new Error(`Malformed snapshot index at ${url}`);
    return idx;
  });
  indexCache.set(base, { at: now, sig: "", value });
  value.catch(() => indexCache.delete(base));
  return value;
}

/** Load one ndjson file, cached in memory until its index signature changes. */
function loadFile(base: string, file: string, sig: string, opts: SnapshotFetchOptions) {
  const key = base + file;
  const hit = fileCache.get(key);
  if (hit && hit.sig === sig) return hit.value;
  // The signature (row count + last ts) doubles as a cache-buster, so a CDN copy
  // older than the index is bypassed as soon as the partition changes.
  const url = `${base}${file}?v=${encodeURIComponent(sig)}`;
  const value = getText(url, opts).then((text) => (text === null ? null : parseNdjson(text)));
  fileCache.set(key, { at: Date.now(), sig, value });
  value.catch(() => fileCache.delete(key));
  return value;
}

const toMs = (d: number | Date | undefined): number | undefined =>
  d === undefined ? undefined : d instanceof Date ? d.getTime() : d;

/** Rows in [from, to], plus what was loaded and skipped. */
export async function fetchSnapshotsDetailed(opts: FetchSnapshotsOptions = {}): Promise<SnapshotFetchResult> {
  const base = resolveBase(opts);
  const index = await fetchSnapshotIndex({ ...opts, baseUrl: base });
  const from = toMs(opts.from) ?? index.first ?? 0;
  const to = toMs(opts.to) ?? Date.now();
  const targets = index.partitions
    .filter((p) => p.rows > 0 && (p.last ?? 0) >= from && (p.first ?? 0) <= to)
    // Rows + first + last: a pruned-at-the-front partition changes signature too.
    .map((p) => ({ file: p.file, sig: `${p.rows}-${p.first}-${p.last}` }));

  const loaded = await Promise.all(targets.map((t) => loadFile(base, t.file, t.sig, opts)));
  const missing: string[] = [];
  let dropped = 0;
  const byBlock = new Map<number, SnapshotRow>();
  loaded.forEach((res, i) => {
    if (!res) {
      missing.push(targets[i].file);
      return;
    }
    dropped += res.dropped;
    for (const r of res.rows) if (r.ts >= from && r.ts <= to) byBlock.set(r.p.n, r);
  });
  const rows = [...byBlock.values()].sort((x, y) => x.ts - y.ts || x.p.n - y.p.n);
  return { rows, files: targets.map((t) => t.file), missing, dropped, index };
}

/** Snapshot rows in [from, to], sorted by time. See FetchSnapshotsOptions. */
export async function fetchSnapshots(opts: FetchSnapshotsOptions = {}): Promise<SnapshotRow[]> {
  return (await fetchSnapshotsDetailed(opts)).rows;
}

// ---------------------------------------------------------------- small helpers for charts

/** Value of `coin.inst[id]` amounts in whole asset units (base units ÷ 10^dec). */
export function coinageUnits(inst: SnapshotCoinageInstance, baseUnits: number): number {
  return baseUnits / 10 ** (inst.dec ?? 0);
}

/** Build a [ts, value] series from rows, skipping rows where `pick` returns undefined/null. */
export function series(
  rows: readonly SnapshotRow[],
  pick: (r: SnapshotRow) => number | null | undefined,
): [number, number][] {
  const out: [number, number][] = [];
  for (const r of rows) {
    const v = pick(r);
    if (typeof v === "number" && Number.isFinite(v)) out.push([r.ts, v]);
  }
  return out;
}
