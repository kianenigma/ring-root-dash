// Snapshot store: the on-disk layout the static site reads (see BACKEND.md).
//
//   <dir>/index.json       { layout, schema, updated, retentionDays, cutoff, rows, bytes,
//                            first, last, partitions: [{ key, file, rows, first, last, bytes }] }
//   <dir>/YYYY-MM.ndjson   the rows whose `ts` falls in that UTC month, sorted by ts
//
// Rolling retention: only rows newer than (newest row − retentionDays) are kept. Every
// ingest prunes older rows and deletes partition files that end up empty, so the store
// holds about `retentionDays` of hourly rows and never grows past that.
//
// Rows are deduplicated by People block number (`p.n`). Rows of an older schema are
// upgraded (upgradeRow) when read, so the store is rewritten in the current shape.
// Only files whose bytes change are written, each via temp file + rename; re-ingesting
// rows the store already has changes nothing. A store that would exceed `maxBytes` is
// refused before anything is written. This module has no dependencies and needs no RPC.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

/** Bump when the file layout (not the row shape) changes. 2 = rolling retention, no daily/latest files. */
export const LAYOUT_VERSION = 2;
/** Row schema version written by the collector. Keep in sync with SNAPSHOT_SCHEMA_VERSION in src/snapshots.ts. */
export const ROW_VERSION = 2;
export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

const DAY_MS = 86_400_000;
const PARTITION_RE = /^(\d{4}-\d{2})\.ndjson$/;
/** Files of layout 1 that layout 2 no longer writes; removed on ingest. */
const LEGACY_FILES = ["daily.ndjson", "latest.json"];

export const monthKey = (ts) => new Date(ts).toISOString().slice(0, 7);

/** Retention in days from a CLI value, else SNAPSHOT_RETENTION_DAYS, else 30. */
export function resolveRetentionDays(cli, env = process.env) {
  const raw = cli ?? (env.SNAPSHOT_RETENTION_DAYS || undefined);
  if (raw === undefined || raw === "") return DEFAULT_RETENTION_DAYS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`bad retention "${raw}" (positive number of days)`);
  return n;
}

/** Size cap in bytes from a CLI value, else SNAPSHOT_MAX_BYTES, else 5 MiB. */
export function resolveMaxBytes(cli, env = process.env) {
  const raw = cli ?? (env.SNAPSHOT_MAX_BYTES || undefined);
  if (raw === undefined || raw === "") return DEFAULT_MAX_BYTES;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`bad max bytes "${raw}" (positive number)`);
  return n;
}

export class StoreTooLargeError extends Error {}

// ---------------------------------------------------------------- rows

const sumValues = (o) => (o ? Object.values(o).reduce((s, v) => s + (Number.isFinite(v) ? v : 0), 0) : undefined);
/** Drop undefined fields (and empty objects they leave behind are the caller's business). */
const clean = (o) => JSON.parse(JSON.stringify(o));

/**
 * Upgrade a row of an older schema to the current one. v1 → v2 keeps only what the
 * Trends page, the Overview sparkline and basic debugging use (see BACKEND.md).
 * Rows already at ROW_VERSION (or unknown shapes) are returned unchanged.
 */
export function upgradeRow(r) {
  if (!r || typeof r !== "object" || r.v !== 1) return r;
  const out = {
    v: 2,
    ts: r.ts,
    src: r.src,
    p: { n: r.p?.n, spec: r.p?.spec },
    a: { n: r.a?.n, ts: r.a?.ts, spec: r.a?.spec },
  };
  if (r.ppl && (r.ppl.full !== undefined || r.ppl.lite !== undefined)) out.ppl = { full: r.ppl.full, lite: r.ppl.lite };
  out.col = {};
  for (const [label, c] of Object.entries(r.col ?? {})) out.col[label] = { r: c.r, rev: c.rev, q: c.q, ni: c.ni };
  if (r.notif) out.notif = { seq: r.notif.seq };
  if (r.sub) out.sub = { seq: r.sub.seq, miss: r.sub.col ? sumValues(Object.fromEntries(Object.entries(r.sub.col).map(([k, c]) => [k, c.miss]))) : undefined };
  if (r.lag) out.lag = { seq: r.lag.seq, revs: r.lag.revs };
  if (r.coin) {
    const inst = {};
    for (const [id, i] of Object.entries(r.coin.inst ?? {}))
      inst[id] = { sym: i.sym, dec: i.dec, coins: sumValues(i.coins) ?? 0, rec: sumValues(i.rec) ?? 0, coinVal: i.coinVal, recVal: i.recVal, burnt: i.burnt };
    out.coin = { inst, holders: r.coin.holders };
  }
  if (r.ah?.pgas !== undefined) out.ah = { pgas: r.ah.pgas };
  return clean(out);
}

/**
 * Keep `bul` only if well formed. It is optional (older rows and rows whose Bulletin
 * read failed have none), and a malformed one is dropped rather than failing the row.
 */
function sanitizeBul(row) {
  const b = row.bul;
  if (b === undefined) return;
  const ok =
    b && typeof b === "object" && Number.isInteger(b.n) && b.n > 0 &&
    (b.up === undefined || (Array.isArray(b.up) && b.up.every((u) => u && Number.isInteger(u.k) && Number.isFinite(u.i) && Number.isFinite(u.b))));
  if (!ok) {
    console.warn(`warning: dropping malformed "bul" from row at People #${row.p?.n}`);
    delete row.bul;
  }
}

/** Reject anything that is not a complete, plausible current-schema row. */
export function validateRow(row) {
  const bad = (m) => {
    throw new Error(`invalid snapshot row: ${m}`);
  };
  if (!row || typeof row !== "object") bad("not an object");
  if (row.v !== ROW_VERSION) bad(`v ${row.v} (expected ${ROW_VERSION})`);
  if (!Number.isFinite(row.ts) || row.ts < Date.UTC(2020, 0, 1) || row.ts > Date.now() + 3600e3) bad(`ts ${row.ts}`);
  for (const c of ["p", "a"]) if (!row[c] || !Number.isInteger(row[c].n) || row[c].n <= 0) bad(`${c}.n`);
  if (!Number.isFinite(row.a.ts)) bad("a.ts");
  if (!row.col || typeof row.col !== "object") bad("col");
  sanitizeBul(row);
  return row;
}

// ---------------------------------------------------------------- files

export function readNdjson(file) {
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A corrupt line is dropped rather than poisoning the partition.
      console.warn(`warning: dropping unparseable line in ${file}`);
    }
  }
  return out;
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

const toNdjson = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
const readText = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

const partitionFiles = (dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => PARTITION_RE.test(f)).sort() : []);

// ---------------------------------------------------------------- ingest

/**
 * Merge `incoming` rows into the store at `dir`, apply retention, and rewrite what changed.
 *
 * The retention cutoff is relative to the **newest row** (stored or incoming), not the
 * clock: if the hourly job stalls for weeks, the last `retentionDays` of data survive
 * instead of being pruned away, and re-running an ingest is deterministic.
 *
 * Throws (before writing anything) if a row is invalid or the store would exceed maxBytes.
 */
export function ingestRows(dir, incoming, { retentionDays = DEFAULT_RETENTION_DAYS, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const fresh = incoming.map((r) => validateRow(upgradeRow(r)));
  mkdirSync(dir, { recursive: true });

  const byBlock = new Map();
  let invalidStored = 0;
  for (const f of partitionFiles(dir))
    for (const raw of readNdjson(join(dir, f))) {
      try {
        const r = validateRow(upgradeRow(raw));
        byBlock.set(r.p.n, r);
      } catch (e) {
        invalidStored++;
        console.warn(`warning: dropping stored row in ${f}: ${e.message}`);
      }
    }
  const storedBlocks = new Set(byBlock.keys());
  for (const r of fresh) byBlock.set(r.p.n, r);
  const all = [...byBlock.values()].sort((x, y) => x.ts - y.ts || x.p.n - y.p.n);

  const newest = all.at(-1)?.ts ?? null;
  const cutoff = newest === null ? null : newest - retentionDays * DAY_MS;
  const kept = cutoff === null ? [] : all.filter((r) => r.ts >= cutoff);
  const dropped = all.length - kept.length;
  const freshBlocks = new Set(fresh.map((r) => r.p.n));
  const tooOld = fresh.filter((r) => r.ts < cutoff).length;
  const pruned = all.filter((r) => r.ts < cutoff && storedBlocks.has(r.p.n) && !freshBlocks.has(r.p.n)).length;
  const added = kept.filter((r) => !storedBlocks.has(r.p.n)).length;

  // ---- new partition texts
  const byMonth = new Map();
  for (const r of kept) {
    const k = monthKey(r.ts);
    if (!byMonth.has(k)) byMonth.set(k, []);
    byMonth.get(k).push(r);
  }
  const parts = [...byMonth.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, rows]) => {
      const text = toNdjson(rows);
      return { key, file: `${key}.ndjson`, rows: rows.length, first: rows[0].ts, last: rows.at(-1).ts, bytes: Buffer.byteLength(text), text };
    });

  const prevIndex = readJson(join(dir, "index.json"));
  const index = {
    layout: LAYOUT_VERSION,
    schema: ROW_VERSION,
    updated: new Date().toISOString(),
    retentionDays,
    cutoff,
    rows: kept.length,
    bytes: parts.reduce((s, p) => s + p.bytes, 0),
    first: kept[0]?.ts ?? null,
    last: newest,
    partitions: parts.map(({ text: _t, ...meta }) => meta),
  };
  // Keep index.json byte-identical when nothing but the clock changed, so an ingest
  // that changes no data produces no git diff (and no commit).
  const same = prevIndex && JSON.stringify({ ...prevIndex, updated: 0 }) === JSON.stringify({ ...index, updated: 0 });
  const indexText = same ? readText(join(dir, "index.json")) : JSON.stringify(index, null, 1) + "\n";

  const total = index.bytes + Buffer.byteLength(indexText);
  if (total > maxBytes)
    throw new StoreTooLargeError(
      `store would be ${total} bytes (${kept.length} rows), over the ${maxBytes}-byte cap (SNAPSHOT_MAX_BYTES); ` +
        `nothing written. Lower SNAPSHOT_RETENTION_DAYS or raise SNAPSHOT_MAX_BYTES if this growth is expected.`,
    );

  // ---- write what changed, delete what is gone
  const written = [];
  for (const p of parts) {
    const file = join(dir, p.file);
    if (readText(file) !== p.text) {
      writeAtomic(file, p.text);
      written.push(p.file);
    }
  }
  const keep = new Set(parts.map((p) => p.file));
  const deleted = [];
  for (const f of [...partitionFiles(dir).filter((f) => !keep.has(f)), ...LEGACY_FILES.filter((f) => existsSync(join(dir, f)))]) {
    unlinkSync(join(dir, f));
    deleted.push(f);
  }
  if (!same) writeAtomic(join(dir, "index.json"), indexText);

  return {
    index: same ? prevIndex : index,
    added,
    pruned,
    tooOld,
    dropped,
    invalidStored,
    written,
    deleted,
    changed: written.length > 0 || deleted.length > 0 || !same,
  };
}

/** Re-apply retention / upgrade / index to the partitions on disk (ingest of nothing). */
export function rebuildStore(dir, opts) {
  return ingestRows(dir, [], opts);
}

/** Size figures of the store at `dir`, for reports (bytes on disk and gzipped, all files). */
export function storeStats(dir) {
  const index = readJson(join(dir, "index.json"));
  let diskBytes = 0;
  let gzipBytes = 0;
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f === "index.json" || PARTITION_RE.test(f)) : [];
  for (const f of files) {
    const buf = readFileSync(join(dir, f));
    diskBytes += statSync(join(dir, f)).size;
    gzipBytes += gzipSync(buf, { level: 6 }).length;
  }
  return {
    rows: index?.rows ?? 0,
    files: files.length,
    partitions: index?.partitions?.length ?? 0,
    dataBytes: index?.bytes ?? 0,
    diskBytes,
    gzipBytes,
    first: index?.first ?? null,
    last: index?.last ?? null,
    retentionDays: index?.retentionDays ?? null,
  };
}

/** All rows across partitions, sorted (for backfill resume and verification tooling). */
export function readAllRows(dir) {
  return partitionFiles(dir)
    .flatMap((f) => readNdjson(join(dir, f)))
    .sort((x, y) => x.ts - y.ts);
}
