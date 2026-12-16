#!/usr/bin/env node
// Polkadot People metrics snapshot collector. Read-only; never signs.
// See BACKEND.md for the architecture and the storage layout.
//
// Live (one row at both chains' finalized heads):
//   node scripts/snapshot.mjs                          # print the row to stdout
//   node scripts/snapshot.mjs --out data/snapshots     # ... and merge it into a store dir
//   node scripts/snapshot.mjs --row-out rows.ndjson    # ... and/or append it to a file
//
// Backfill (sample past finalized blocks; archive state is needed):
//   node scripts/snapshot.mjs --from 2026-10-08 --step 1h --out data-seed/snapshots
//   node scripts/snapshot.mjs --from 13000000 --to 2026-12-01T00:00Z --step 6h --out ...
//   --from/--to accept an ISO date/time or a People block number. --to defaults to now.
//   --step accepts 15m, 1h, 6h, 1d, 1w. Sample times are aligned to multiples of the step
//   (UTC), each mapped to the last block at or before that time on each chain. Samples the
//   store already has (a row within step/2) are skipped, so an interrupted backfill resumes.
//   --concurrency N (default 4) samples in parallel.
//
//   Backfill never reaches further back than the retention window (it is clamped, with a
//   log line): older rows would be pruned on ingest anyway.
//
// Offline:
//   node scripts/snapshot.mjs --ingest rows.ndjson --out <dir>   # merge rows, no RPC
//   node scripts/snapshot.mjs --rebuild --out <dir>              # re-apply retention, rewrite index
//
// Store options (every write to --out applies them):
//   --retention-days N   keep the last N days of rows (env SNAPSHOT_RETENTION_DAYS, default 30)
//   --max-bytes N        refuse to write a store larger than N bytes (env SNAPSHOT_MAX_BYTES, default 5 MiB)
//   --report-dir <dir>   write README.md (data-branch page), summary.md (job summary) and
//                        message.txt (commit message) describing the store after the write
//
// Endpoints: --people-ws / --ah-ws / --bulletin-ws, or env SNAPSHOT_PEOPLE_WS / SNAPSHOT_AH_WS /
// SNAPSHOT_BULLETIN_WS. Bulletin is optional ("none" disables it); if it is unreachable or a
// read fails, rows are written without their `bul` block instead of failing.
// Exit code is non-zero on any failure; a failed live run writes nothing.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  ingestRows,
  readAllRows,
  readNdjson,
  rebuildStore,
  resolveMaxBytes,
  resolveRetentionDays,
  storeStats,
  validateRow,
} from "./snapshot-store.mjs";

const { values: args } = parseArgs({
  options: {
    out: { type: "string" },
    "row-out": { type: "string" },
    ingest: { type: "string" },
    rebuild: { type: "boolean", default: false },
    from: { type: "string" },
    to: { type: "string" },
    step: { type: "string", default: "1h" },
    concurrency: { type: "string", default: "4" },
    "flush-every": { type: "string", default: "24" },
    "people-ws": { type: "string" },
    "ah-ws": { type: "string" },
    "bulletin-ws": { type: "string" },
    timeout: { type: "string" },
    quiet: { type: "boolean", default: false },
    "retention-days": { type: "string" },
    "max-bytes": { type: "string" },
    "report-dir": { type: "string" },
  },
  strict: true,
});

const log = (...m) => console.error(...m);
const DAY_MS = 86_400_000;
/** Retention and size cap, from flags or env (resolved in main() so bad values fail cleanly). */
let storeOpts;
const iso = (ms) => (ms === null || ms === undefined ? "—" : new Date(ms).toISOString().replace(/:\d\d\.\d{3}Z$/, "Z"));
const kb = (b) => (b < 1024 ? `${b} B` : `${(b / 1024).toFixed(1)} KB`);

/** Merge rows into --out, log what happened, and write the report files if asked. */
function store(rows) {
  const res = ingestRows(args.out, rows, storeOpts);
  const i = res.index;
  log(
    `store ${args.out}: ${i.rows} rows ${iso(i.first)} → ${iso(i.last)} (keeping ${storeOpts.retentionDays} d, cutoff ${iso(i.cutoff)}); ` +
      `+${res.added} new, ${res.pruned} pruned` +
      (res.tooOld ? `, ${res.tooOld} incoming older than the cutoff skipped` : "") +
      (res.written.length ? `; wrote ${res.written.join(",")}` : "") +
      (res.deleted.length ? `; deleted ${res.deleted.join(",")}` : "") +
      (res.changed ? "" : "; no change"),
  );
  if (args["report-dir"]) writeReport(args["report-dir"], res);
  return res;
}

/** README.md for the data branch (store figures only, so it changes only with the data),
 *  summary.md for $GITHUB_STEP_SUMMARY and message.txt for the commit (both add this run's counts). */
function writeReport(dir, res) {
  const s = storeStats(args.out);
  mkdirSync(dir, { recursive: true });
  const table = [
    "| | |",
    "| --- | --- |",
    `| Rows | ${s.rows.toLocaleString("en-US")} in ${s.partitions} partition file(s) |`,
    `| Bytes on disk | ${s.diskBytes.toLocaleString("en-US")} (${kb(s.diskBytes)}), index + partitions |`,
    `| Gzipped | ${s.gzipBytes.toLocaleString("en-US")} (${kb(s.gzipBytes)}), per file, as served |`,
    `| Oldest row | ${iso(s.first)} |`,
    `| Newest row | ${iso(s.last)} |`,
    `| Retention | last ${s.retentionDays} days (\`SNAPSHOT_RETENTION_DAYS\`) |`,
    `| Size cap | ${storeOpts.maxBytes.toLocaleString("en-US")} bytes (\`SNAPSHOT_MAX_BYTES\`) |`,
  ];
  const run = [`| Rows added this run | ${res.added} |`, `| Rows pruned this run | ${res.pruned}${res.deleted.length ? ` (deleted ${res.deleted.join(", ")})` : ""} |`];
  writeFileSync(
    join(dir, "README.md"),
    `# Snapshot data (machine-written)

Written hourly by \`.github/workflows/snapshot.yml\` on the default branch. Do not edit by
hand: every run replaces this branch with a **single commit** holding only the last
${s.retentionDays} days of rows. Layout and schema: BACKEND.md on the default branch.

${table.join("\n")}

- \`snapshots/index.json\`: retention, row counts, bytes, partition list
- \`snapshots/YYYY-MM.ndjson\`: the stored rows of a UTC month, one JSON object per line
`,
  );
  writeFileSync(join(dir, "summary.md"), `### Snapshot store\n\n${[...table, ...run].join("\n")}\n`);
  writeFileSync(
    join(dir, "message.txt"),
    `snapshots: ${s.rows} rows, ${kb(s.diskBytes)} (${kb(s.gzipBytes)} gz), ${iso(s.first)} → ${iso(s.last)}, keep ${s.retentionDays}d\n\n` +
      `+${res.added} added, ${res.pruned} pruned this run${res.deleted.length ? `; deleted ${res.deleted.join(", ")}` : ""}.\n` +
      `Single-commit branch: each run replaces this commit (see BACKEND.md).\n`,
  );
}

function parseDuration(s) {
  const m = /^(\d+(?:\.\d+)?)\s*(m|h|d|w)$/.exec(String(s).trim());
  if (!m) throw new Error(`bad duration "${s}" (use e.g. 15m, 1h, 6h, 1d, 1w)`);
  return Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 }[m[2]];
}

function writeRowsOut(rows) {
  if (args["row-out"] && rows.length) appendFileSync(args["row-out"], rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function withTimeout(promise, secs, what) {
  if (!secs) return promise;
  let t;
  return Promise.race([
    promise,
    new Promise((_, rej) => {
      t = setTimeout(() => rej(new Error(`${what} timed out after ${secs}s`)), secs * 1000);
    }),
  ]).finally(() => clearTimeout(t));
}

async function open() {
  const { openChains } = await import("./snapshot-collect.mjs");
  return openChains({
    peopleWs: args["people-ws"] || process.env.SNAPSHOT_PEOPLE_WS || undefined,
    ahWs: args["ah-ws"] || process.env.SNAPSHOT_AH_WS || undefined,
    bulletinWs: args["bulletin-ws"] ?? (process.env.SNAPSHOT_BULLETIN_WS || undefined),
  });
}

// ---------------------------------------------------------------------------

async function runLive() {
  const { collectLatest } = await import("./snapshot-collect.mjs");
  const chains = await open();
  try {
    const snap = () => ({ p: { ...chains.people.meter }, a: { ...chains.ah.meter } });
    // Metering: load both runtimes' metadata first so the row's own cost is separable.
    if (process.env.SNAPSHOT_METER)
      await Promise.all([chains.people.api.query.Timestamp.Now.getValue(), chains.ah.api.query.Timestamp.Now.getValue()]);
    const before = snap();
    const row = validateRow(await collectLatest(chains));
    if (process.env.SNAPSHOT_METER) {
      const after = snap();
      const line = (k, name) =>
        `${name}: ${after[k].requests - before[k].requests} requests, ${kb(after[k].bytesIn - before[k].bytesIn)} in for the row ` +
        `(session incl. connect + metadata: ${after[k].requests} requests, ${kb(after[k].bytesIn)} in)`;
      log(`meter: ${line("p", "People")}`);
      log(`meter: ${line("a", "Asset Hub")}`);
    }
    // Only now, with a complete validated row in hand, touch any output.
    writeRowsOut([row]);
    if (args.out) store([row]);
    if (!args.quiet) console.log(JSON.stringify(row));
  } finally {
    chains.close();
  }
}

async function resolveTime(spec, chains) {
  if (/^\d+$/.test(spec)) {
    const { hashAt, timestampAt } = await import("./snapshot-collect.mjs");
    return timestampAt(chains.people, await hashAt(chains.people, Number(spec)));
  }
  const t = Date.parse(spec);
  if (Number.isNaN(t)) throw new Error(`bad --from/--to "${spec}" (ISO date or People block number)`);
  return t;
}

async function runBackfill() {
  const { collectRow, finalizedOf, makeBlockLocator } = await import("./snapshot-collect.mjs");
  const step = parseDuration(args.step);
  const concurrency = Math.max(1, Number(args.concurrency) || 4);
  const flushEvery = Math.max(1, Number(args["flush-every"]) || 24);
  const chains = await open();
  try {
    const [pHead, aHead] = await Promise.all([finalizedOf(chains.people), finalizedOf(chains.ah)]);
    const locP = makeBlockLocator(chains.people, pHead);
    const locA = makeBlockLocator(chains.ah, aHead);
    const bHead = chains.bulletin ? await finalizedOf(chains.bulletin).catch(() => null) : null;
    const locB = bHead ? makeBlockLocator(chains.bulletin, bHead) : null;
    let from = await resolveTime(args.from, chains);
    const headTs = Math.min((await locP(Date.now() + 3600e3)).ts, (await locA(Date.now() + 3600e3)).ts);
    const to = Math.min(args.to ? await resolveTime(args.to, chains) : headTs, headTs);
    // Rows older than the retention window would be pruned on ingest: don't read them.
    const windowStart = headTs - storeOpts.retentionDays * DAY_MS;
    if (from < windowStart) {
      log(
        `backfill: --from ${iso(from)} is older than the ${storeOpts.retentionDays}-day retention window; ` +
          `clamped to ${iso(windowStart)} (SNAPSHOT_RETENTION_DAYS / --retention-days)`,
      );
      from = windowStart;
    }
    if (to < from) {
      log(`backfill: nothing to do, --to ${iso(to)} is before the retention window`);
      return;
    }

    // Aligned sample times, skipping ones the store already covers.
    const have = args.out && existsSync(`${args.out}/index.json`) ? readAllRows(args.out).map((r) => r.ts).sort((a, b) => a - b) : [];
    const covered = (t) => {
      let lo = 0;
      let hi = have.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (have[mid] < t) lo = mid + 1;
        else hi = mid;
      }
      return [have[lo - 1], have[lo]].some((x) => x !== undefined && Math.abs(x - t) <= step / 2);
    };
    const targets = [];
    for (let t = Math.ceil(from / step) * step; t <= to; t += step) if (!covered(t)) targets.push(t);
    log(
      `backfill ${new Date(from).toISOString()} → ${new Date(to).toISOString()} step ${args.step}: ` +
        `${targets.length} samples to read (concurrency ${concurrency})`,
    );

    let pending = [];
    let done = 0;
    const started = Date.now();
    const flush = () => {
      if (!pending.length) return;
      const rows = pending.sort((x, y) => x.ts - y.ts);
      pending = [];
      writeRowsOut(rows);
      if (args.out) store(rows);
      else if (!args["row-out"] && !args.quiet) for (const r of rows) console.log(JSON.stringify(r));
    };

    let next = 0;
    const worker = async () => {
      while (next < targets.length) {
        const t = targets[next++];
        const [people, ah, bulletin] = await Promise.all([locP(t), locA(t), locB ? locB(t).catch(() => undefined) : undefined]);
        const row = validateRow(await collectRow(chains, { people, ah, bulletin }, "b"));
        pending.push(row);
        done++;
        if (pending.length >= flushEvery) flush();
        if (done % 10 === 0 || done === targets.length) {
          const rate = done / ((Date.now() - started) / 1000);
          log(`  ${done}/${targets.length}  at ${new Date(row.ts).toISOString()}  (${rate.toFixed(2)}/s)`);
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: concurrency }, worker));
    } finally {
      flush(); // keep every complete row gathered so far, even if a later sample failed
    }
  } finally {
    chains.close();
  }
}

async function main() {
  storeOpts = { retentionDays: resolveRetentionDays(args["retention-days"]), maxBytes: resolveMaxBytes(args["max-bytes"]) };
  if (args.rebuild) {
    if (!args.out) throw new Error("--rebuild needs --out <dir>");
    const res = rebuildStore(args.out, storeOpts);
    log(`rebuilt: ${res.index.rows} rows in ${res.index.partitions.length} partitions, ${res.pruned} pruned`);
    if (args["report-dir"]) writeReport(args["report-dir"], res);
    return;
  }
  if (args.ingest) {
    if (!args.out) throw new Error("--ingest needs --out <dir>");
    if (!existsSync(args.ingest) || !readFileSync(args.ingest, "utf8").trim()) throw new Error(`nothing to ingest in ${args.ingest}`);
    store(readNdjson(args.ingest));
    return;
  }
  if (args.from) return runBackfill();
  return withTimeout(runLive(), Number(args.timeout ?? 300), "snapshot");
}

main().then(
  () => process.exit(0),
  (e) => {
    log(`snapshot failed: ${e?.stack ?? e}`);
    // A GitHub Actions error annotation, so the reason shows on the run page.
    if (process.env.GITHUB_ACTIONS) console.log(`::error title=snapshot failed::${String(e?.message ?? e).replace(/\r?\n/g, " ")}`);
    process.exit(1);
  },
);
