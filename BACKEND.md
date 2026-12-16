# Snapshot backend ("a backend without a server")

The dashboard is a static site: everything it shows comes from what the browser reads
over RPC at the moment. To chart **recent trends** (people, ring rebuilds, propagation
lag, Coinage supply, Bulletin uploads), a scheduled GitHub Actions job takes an hourly
**metrics snapshot** of Polkadot People + Asset Hub (and, optionally, the Bulletin
chain) and stores it on an orphan `data` branch of
this repository. The site downloads those files directly from
`raw.githubusercontent.com`. There is no server, database, or paid service, and the
default setup needs no secrets.

The store is deliberately small and does not grow:

- **Rolling retention.** Only the last `SNAPSHOT_RETENTION_DAYS` days of hourly rows
  are kept (default **30**). Every run prunes older rows.
- **Minimal rows.** A row holds only what the Trends page and the Overview sparkline
  chart, plus block identity (about 460 bytes, plus about 100 for the Bulletin block).
- **One commit.** The `data` branch is a single commit that every run replaces, so the
  git history does not accumulate either.
- **Size cap.** A run fails instead of pushing if the store would exceed
  `SNAPSHOT_MAX_BYTES` (default 5 MiB). A full 30-day store is about 330 KB (18 KB
  gzipped).

```
 ┌──────────────── GitHub Actions (hourly cron, :17) ───────────────┐
 │ scripts/snapshot.mjs                                             │
 │   ├─ wss://polkadot-people-rpc.polkadot.io      ┐ finalized      │
 │   ├─ wss://polkadot-asset-hub-rpc.polkadot.io   ┘ heads, read-only│
 │   └─ wss://bulletin-rpc.polkadot.io   (optional; never fails a run)│
 │        → one validated row  ($RUNNER_TEMP/rows.ndjson)           │
 │ scripts/snapshot-publish.sh                                      │
 │   fetch tip → merge row, prune > N days → one orphan commit      │
 │   → push --force-with-lease=<tip> (retry on race) → job summary  │
 │   (optional) aws s3 sync → R2 / B2 bucket                        │
 └───────────────────────────────┬──────────────────────────────────┘
                                 ▼
   branch `data` (1 commit):  README.md  snapshots/index.json  snapshots/YYYY-MM.ndjson
                                 ▼  https://raw.githubusercontent.com/<owner>/<repo>/data/snapshots/…
   static site (GitHub Pages):  src/snapshots.ts → fetchSnapshots({ from, to })
```

Files:

| File | Role |
| --- | --- |
| `scripts/snapshot.mjs` | CLI: live snapshot, backfill, offline ingest/rebuild. |
| `scripts/snapshot-collect.mjs` | Chain reads → one row (polkadot-api). |
| `scripts/snapshot-store.mjs` | The on-disk layout: merge, retention, row upgrade, index, size cap. Has no dependencies. |
| `scripts/snapshot-publish.sh` | Replaces the `data` branch with one commit holding the merged store, with race-safe retries. |
| `.github/workflows/snapshot.yml` | Hourly schedule, plus manual runs (snapshot or backfill). |
| `src/snapshots.ts` | Typed, DOM-free browser client: row types, base URL, `fetchSnapshots`. |
| `.github/workflows/deploy.yml` | Passes `VITE_GITHUB_REPOSITORY` (and the optional `VITE_SNAPSHOTS_BASE_URL`) to the build. |

## Options considered

| Option | Credentials | Browser read (CORS) | Freshness | Limits / pain | Verdict |
| --- | --- | --- | --- | --- | --- |
| **Orphan `data` branch, read via raw.githubusercontent.com** | none (`GITHUB_TOKEN`) | `Access-Control-Allow-Origin: *` | `max-age=300` (≤5 min stale) | Public repos only. raw has undocumented per-IP rate limits. Bounded by retention + single commit. | **Chosen**: free, no setup, auditable. |
| Same branch via jsDelivr (`cdn.jsdelivr.net/gh/…@data`) | none | yes | branch refs cached `s-maxage=43200` (12 h), browser `max-age=604800` | Stale for hours unless purged through the API. 20 MB/file and 50 MB/package caps. | Good for past (immutable) months only; not worth the complexity now. |
| Commit data into `main` | none | yes (raw) | 5 min | Every hourly commit would trigger `deploy.yml` and CI, and pollute history | No. |
| Bake data into the Pages artifact (rebuild hourly) | none | same origin | per deploy | Needs prior data from somewhere anyway. Hourly Pages deploys (soft limit 10/h) couple data to site releases. | No. |
| GitHub Release assets | none | **no CORS** on asset downloads | n/a | Unusable from a browser | No. |
| Actions artifacts | token to download | no | n/a | Auth required, expire (≤90 d) | No. |
| Gist | PAT secret | raw gist: yes | cached | Needs a personal token, API truncates big files, one owner's account | No. |
| **S3-compatible bucket**: Cloudflare R2 (10 GB free, no egress fees) or Backblaze B2 (10 GB free) | access key secrets | configure bucket CORS | you set `Cache-Control` | Account + secrets + CORS + public URL setup. r2.dev URLs are rate-limited, so use a custom domain for real traffic. | **Optional mirror**, already wired up behind secrets. Use it for a private repo or heavy traffic. |
| Hosted DB (Supabase, Turso, Firebase free tiers) | keys exposed in the client, or a proxy | yes | live | Free tiers pause when inactive, need a schema and auth model | Overkill for an append-only time series. |

Why the data branch: it is the only option that is free, needs **zero credentials**
(the workflow's own `GITHUB_TOKEN` with `contents: write`), lives in the same repo, and
is served with CORS and a short (5 min) cache. The client only
knows a **base URL**, so moving to a bucket later is a configuration change.

## Storage layout

The `data` branch holds `README.md` (the size table, so the branch page on GitHub shows
it) and, under `snapshots/`:

| Path | Content |
| --- | --- |
| `index.json` | `{ layout, schema, updated, retentionDays, cutoff, rows, bytes, first, last, partitions: [{key, file, rows, first, last, bytes}] }` |
| `YYYY-MM.ndjson` | The stored rows whose `ts` is in that UTC month, sorted by `ts`, one JSON object per line |

Sample `index.json` (the local 30-day seed):

```json
{
 "layout": 2, "schema": 2, "updated": "2026-12-15T20:56:12.203Z",
 "retentionDays": 30, "cutoff": 1794776112000,
 "rows": 720, "bytes": 331495, "first": 1794776400000, "last": 1797368112000,
 "partitions": [
  { "key": "2026-11", "file": "2026-11.ndjson", "rows": 363, "first": 1794776400000, "last": 1796079600000, "bytes": 165965 },
  { "key": "2026-12", "file": "2026-12.ndjson", "rows": 357, "first": 1796083200000, "last": 1797368112000, "bytes": 165530 }
 ]
}
```

- **Retention.** Every write (hourly ingest, backfill, `--rebuild`) keeps only rows with
  `ts ≥ newest row − retentionDays`, deletes partition files that end up empty, and
  records `retentionDays` and `cutoff` in `index.json`. The cutoff is relative to the
  **newest stored row**, not the clock. If the job stalls for weeks, the last window of
  data survives instead of being pruned to nothing. It also makes every ingest
  deterministic. Backfill is clamped to `head − retentionDays` and logs when it clamps.
- **Changing the retention.** Set the repository **variable**
  `SNAPSHOT_RETENTION_DAYS` (*Settings → Secrets and variables → Actions → Variables*).
  If it is unset, the workflow uses 30. Locally, use `--retention-days N` or the env var.
  Lowering it prunes on the next run. Raising it doesn't bring back pruned rows; run a
  backfill to fill the longer window. The Trends range buttons follow `retentionDays`
  from `index.json` (e.g. 30 → 24h · 7d · All (30d)).
- **Merge.** Rows are deduplicated by People block number. Rows of an older schema are
  upgraded when read, so the whole store is in the current shape. Only files whose
  bytes change are written, each through temp file + rename.
- **Idempotent.** Re-ingesting rows the store already has changes no bytes (`index.json`
  ignores its `updated` stamp when nothing else changed), so no commit is pushed.
- **Size.** About 460 bytes per row: a full 30-day hourly store is **≈ 330 KB on disk,
  ≈ 18 KB gzipped** (720 rows, 2 partitions; measured on the seed).
- **Size cap.** `SNAPSHOT_MAX_BYTES` (default 5,242,880; repository variable or
  `--max-bytes`). If the index plus partitions would exceed it, the script throws
  **before writing anything**. The publish step fails with a GitHub error annotation and
  nothing is pushed. That only happens through a bug or a big retention increase. Then
  raise the cap or lower the retention.

### Single-commit history

`snapshot-publish.sh` never adds commits on top of the branch. Each run:

1. fetches the current tip (depth 1) and extracts its files;
2. ingests the new rows (merge + prune + cap check) and regenerates `README.md`;
3. builds a tree of exactly those files and a **parentless** commit (`git commit-tree`);
4. pushes it with `--force-with-lease=refs/heads/data:<tip it started from>` (an empty
   expected value when the branch doesn't exist yet).

The lease is a compare-and-swap. If anything moved the branch in between, the push is
rejected, and the attempt is redone from the new tip with the same rows. So a concurrent
writer's rows are kept, not overwritten (up to 6 attempts, jittered backoff). If the
tree equals the tip's tree, nothing is pushed.

**Caveat: garbage collection.** Replaced commits become unreachable, but GitHub
garbage-collects unreachable objects on its own schedule, not immediately. Until then
they still count toward the repository's stored size, and a known SHA may still be
fetchable for a while. With about 330 KB of mostly identical text per commit, this is
negligible. There is no API to force GC; GitHub Support can run it on request. Forks
and open pull requests never reference the `data` branch, so nothing pins old commits.

### Where to see the size

- **Each workflow run**: the job summary has a table: rows, bytes on disk, gzipped
  bytes, oldest/newest row, retention, size cap, rows added and pruned this run.
- **The `data` branch** on GitHub: its `README.md` shows the same store figures, and the
  commit message carries them plus the run's added/pruned counts.
- **`index.json`**: `rows`, `bytes`, per-partition `bytes`, `retentionDays`, `first`,
  `last`.
- **The site**: the Trends page shows `stored: N rows · X KB · keeping last N days`.

### Read URL scheme

```
https://raw.githubusercontent.com/<owner>/<repo>/data/snapshots/index.json
https://raw.githubusercontent.com/<owner>/<repo>/data/snapshots/2026-12.ndjson
```

`src/snapshots.ts › snapshotsBaseUrl()` resolves the base URL in this order:

1. An explicit `override` argument, if the UI chooses to pass one.
2. `VITE_SNAPSHOTS_BASE_URL` at build time. `deploy.yml` sets it from the repository
   **variable** `SNAPSHOTS_BASE_URL`, which is empty unless you set it.
3. `VITE_GITHUB_REPOSITORY` (`owner/repo`) at build time. `deploy.yml` sets it from
   `github.repository`, so **renaming the repo needs no code change**. The branch is
   `VITE_SNAPSHOTS_BRANCH` (default `data`).
4. On the Vite dev server only: `/data-seed/snapshots/`, the local backfill seed.

Caching in the client: `index.json` is fetched with `cache: "no-cache"` and a
one-minute bucket in the query string, and memoised for 60 s. Partitions are memoised
in memory and fetched with `?v=<rows>-<first>-<last>`, so a partition is downloaded
again only when the index says it changed (appended to or pruned). That also gets past
a stale CDN copy. A partition that 404s is skipped and listed in `missing`. Unparseable
rows, and rows from a newer breaking schema, are dropped and counted. v1 rows are
converted (`normalizeRow`).

## Row schema (v2)

Every number is a plain JSON number. Keys are short. Fields a runtime doesn't have at
that block (e.g. before a pallet launched) are **omitted**, never faked. The canonical,
commented type is `SnapshotRow` in `src/snapshots.ts`. A row holds only what a chart
reads, plus block identity for debugging:

| Field | Meaning (source) | Used by |
| --- | --- | --- |
| `v` | Row schema version (2) | client, store |
| `ts` | Row time = People block `Timestamp.Now` (ms). The chart x-axis. | all charts |
| `src` | `"c"` scheduled/live, `"b"` backfill | debugging |
| `p` | People block read: `{ n, spec }` (number, runtime spec version) | dedup key, debugging |
| `a` | Asset Hub block read: `{ n, ts, spec }` | debugging (sampling skew) |
| `ppl` | `full` = `People.CounterForKeys`, `lite` = `PeopleLite.CounterForLitePeople` (same number the old `LitePeople` entry count gave) | People joined, New people per day, Overview sparkline + deltas |
| `col[label]` | Per people-family collection (`people`, `people-lite`): `r` rings with a root, `rev` Σ ring revisions (rebuild counter), `q` members in OnboardingQueue, `ni` merged but not yet in a built root | Rings, Ring rebuilds per day, Waiting to be onboarded |
| `notif.seq` | `MembersNotifier.SealedBatchSequence` | Notifier batches per day |
| `sub` | AH MembersSubscriber: `seq` last processed sequence, `miss` Σ missing ring indices | Missing ring indices |
| `lag` | People → AH propagation for subscribed collections (as `computeInTransit` in `src/live.ts`): `seq` notifier seq − AH processed seq, `revs` Σ revisions behind | Propagation lag |
| `coin` | Coinage. `inst[id]` = `{ sym, dec, coins, rec, coinVal, recVal, burnt }`: circulating coins (`CoinsByOwner`; `coins`, `coinVal` and `holders` are **omitted** once the map has `KEY_CAP` = 1,000 keys or more, see *Read cost*), coins held in recyclers (ring members − `RecyclersUnloadedCount`), their total values and `TotalValueOfDestroyedCoins`, all in **asset base units** (divide by `10^dec`). `holders` = coin-holding accounts | Coins, Value, Coin holders |
| `ah.pgas` | `Pgas.ClaimedGasAliases` key count (omitted at `KEY_CAP` keys or more) | PGAS claims |
| `bul` | **Optional**: Bulletin chain at its finalized block. `n` block, `spec` runtime, `perm` = `DataRenewal.PermanentStorageUsed` (bytes), `up` = the last two complete upload buckets `[{ k, i, b, p? }]` (see below). Absent when Bulletin was unreachable, disabled, or its read failed. | Data uploaded to Bulletin per day, Items per day, Permanent storage; Overview "uploaded in last 24h"; Bulletin page "Uploads over time" |

**Bulletin upload buckets.** Bulletin's per-block `TransactionStorage.Transactions`
map grows with use, so the collector never enumerates it. Instead, block numbers are
cut into fixed **600-block buckets** (bucket `k` = blocks `600k … 600k+599`, about one
hour). Each row reads the last two *complete* buckets at its Bulletin block with
point lookups only: 1,200 keys in 24 batched `state_queryStorageAt` requests of 50 keys,
sent one after another, summing `i` items and `b` bytes (`size` of each
`TransactionInfo`). A bucket stops at 6,000 items and is then marked `p: 1` (partial).
Readers dedupe buckets by `k` across rows and sum them, so the totals over a day are
exact as long as no two consecutive runs are more than about one hour late, and a
missed bucket shows as a gap, not a zero. The cost does not depend on how much data the
chain stores. Measured per run (steady state, metadata cached): mainnet 24 requests /
143 KB in, paseo-next (≈22 GB stored) 28 requests / 170 KB in.

Collection labels: `people` and `people-lite` are the well-known identifiers. Other
collections use their ASCII identifier, or a hex prefix if it isn't printable. Coinage
collections (`coinage/recycler…`, `coinage/paidtkn!…`) are counted under `coin`, not
`col`.

**What v2 dropped from v1** (no chart, sparkline or UI read them, and they had no
clear debugging value; the collector no longer reads that storage): block hashes
`p.h`/`a.h` and the duplicate `p.ts`; `memTotal`; `ppl.nextId`; per-collection `m`,
`revMax`, `ri`, `ob`, `sus`; `notif.wp/sp/lub/pend/batch/rem/subs`;
`sub.active/gen/rings` and per-collection `sub.col` (only the summed `miss` stays);
`lag.rings/max/dt`; per-denomination `coin.inst[].coins/rec/recRings` maps (now
totals), `unit`, `mode`; `coin.locked/archives/paidTkn`; `ah.alias`. The average row
went from about 1,290 bytes (last 30 days of v1) to about 460.

**Versioning rules.** Adding a field keeps `v` (as `bul` did: old rows simply lack
it, and a malformed `bul` is dropped by `validateRow`/`normalizeRow` without dropping
the row); consumers must treat every field
except `v/ts/src/p/a/col` as optional. Renaming a field or changing its meaning bumps
`v`, with an upgrade step in both `upgradeRow()` (`scripts/snapshot-store.mjs`, which
rewrites stored rows on the next ingest) and `normalizeRow()` (`src/snapshots.ts`, for
stale copies). Rows of an unknown newer version are dropped by the client. `index.json`
carries `layout` (file layout version: 2 = retention, no `daily.ndjson`/`latest.json`)
and `schema` (row version). The first v2 run on a layout-1 branch upgrades every row,
prunes to the window, and deletes `daily.ndjson` and `latest.json`.

### Read cost

The collector must not get more expensive as the chain fills up. Per storage item:

| Read | How | Grows with |
| --- | --- | --- |
| `ppl.lite` | `PeopleLite.CounterForLitePeople` (was: every `LitePeople` entry, 1.6 MB on mainnet, out of memory on paseo-next) | nothing |
| `col.r/rev`, `lag.revs` | `Members.Root` **per people collection** (was: the whole map, recycler rings included); AH `RingRoots(generation, collection)` per collection AH tracks | people rings (~2.6 KB per ring of up to a few hundred people) |
| `col.q` | `Members.OnboardingQueue` per people collection | the queue (normally empty) |
| `col.ni`, recycler `rec` | `Members.RingKeysStatus`, whole map | rings (~0.4 KB each) |
| `coin.coins/coinVal/holders` | one `state_getKeysPaged` of 1,000 keys on `Coinage.CoinsByOwner`; entries read only if fewer than 1,000 | capped: at most 1,000 keys plus the entries below the cap; above it the fields are omitted |
| `ah.pgas` | same key count on `Pgas.ClaimedGasAliases` (keys only) | capped |

There is no counter for `CoinsByOwner` or `ClaimedGasAliases`, and the Coinage pallet
account's balance does not track coin value, so above the cap those fields stop rather
than grow the run. Old rows keep them; the charts show a gap.

Measured per row (People / Asset Hub, requests and KB received, metadata cached):

| | before | after |
| --- | --- | --- |
| Polkadot | 15 req / 1,807 KB · 6 req / 50 KB | 18 req / 219 KB · 7 req / 42 KB |
| paseo-next | out of memory (whole `CoinsByOwner` and `LitePeople`) | 17 req / 763 KB · 7 req / 325 KB |

A whole session (connect + metadata) adds about 0.9 MB on People and 1.5 MB on Asset Hub.
`SNAPSHOT_METER=1` logs these numbers per run; `SNAPSHOT_ANY_CHAIN=1` skips the
Polkadot genesis check so the collector can be measured against another network (never
publish such a row).

### Why the collector uses polkadot-api's unsafe API

The collector uses `client.getUnsafeApi()`, which decodes with each block's own
metadata, instead of the committed `peopleDot`/`ahDot` typed descriptors. Mainnet has
already drifted from those descriptors: the typed API rejects AH
`MembersSubscriber.ProcessingState` as *Incompatible*, and `RingCollectionStates`
has gained a field. Backfill also reads blocks under older runtimes. The descriptors'
genesis hashes (`.papi/polkadot-api.json`) are still checked, so a misconfigured
endpoint fails fast.

## Failure handling

- **RPC failure**: each read is retried 4× with backoff, and the live run has a 300 s
  overall timeout. On failure the script exits non-zero **before** writing anything,
  so no partial row is ever written. The publish step then finds no rows and pushes
  nothing, and the run shows as failed. "Entry not found in this runtime" is the
  only error that is *not* a failure: the field is omitted instead.
- **Bulletin**: optional. If the endpoint is unreachable (30 s connect timeout), has an
  unexpected genesis, or a read fails or exceeds 90 s, the row is written **without**
  `bul` and the run still succeeds. `--bulletin-ws none` (or
  `SNAPSHOT_BULLETIN_WS=none`) disables it.
- **Validation**: every row is checked (`validateRow`: version, plausible timestamp,
  both block numbers, AH timestamp, `col`) before it can be stored.
- **Size cap**: see `SNAPSHOT_MAX_BYTES` above. The run fails and nothing is pushed.
- **Concurrent runs**: `concurrency: snapshot-data` (never cancelled) serialises all
  runs of this workflow.
- **Push races** (e.g. a manual push to `data`): the `--force-with-lease` push is
  rejected, and `snapshot-publish.sh` re-fetches the remote tip, re-ingests the same
  rows (idempotent), and pushes again: up to 6 attempts with jittered backoff. This was
  tested locally against a bare repo. A `pre-push` hook made a second publisher replace
  the branch between fetch and push. The first push was rejected ("incorrect old
  value"), then succeeded on attempt 2 with both sets of rows, and the branch still had
  one commit.
- **Backfill interruption**: rows are flushed every 24 samples. A re-run skips sample
  times that already have a row within `step/2`. In CI, complete rows gathered before
  a failure are still published.

## Owner setup

1. **Merge to the default branch.** Scheduled workflows only run from the default
   branch. Nothing else is needed for the default path: the workflow requests
   `permissions: contents: write` itself. If an organisation policy caps
   `GITHUB_TOKEN` at read-only, allow write in *Settings → Actions → General →
   Workflow permissions*.
2. If you use **branch protection or rulesets** that match `data` (or `*`), let
   `github-actions[bot]` push to it.
3. **Seed history** (optional; otherwise the window fills up hourly). Either:
   - *Actions → Snapshot metrics → Run workflow* with any `from` (it is clamped to the
     retention window) and `step = 1h`. About 720 samples take 6–8 min, and the run is
     resumable. Or
   - push the local seed if you have one (`data-seed/` is gitignored):
     ```sh
     cat data-seed/snapshots/20??-??.ndjson > /tmp/seed.ndjson
     DATA_DIR=/tmp/data-wt scripts/snapshot-publish.sh /tmp/seed.ndjson
     ```
4. **Redeploy the site** (push to `main` or run *Deploy to GitHub Pages*), so the build
   picks up `VITE_GITHUB_REPOSITORY`.
5. Optional repository **variables** (*Settings → Secrets and variables → Actions →
   Variables*): `SNAPSHOT_RETENTION_DAYS` (days kept, default 30),
   `SNAPSHOT_MAX_BYTES` (size cap, default 5242880), `SNAPSHOTS_BASE_URL` (the site
   reads from there instead), `SNAPSHOT_PEOPLE_WS` / `SNAPSHOT_AH_WS` /
   `SNAPSHOT_BULLETIN_WS` (other RPC endpoints; they must be **archive** nodes for
   backfill; `SNAPSHOT_BULLETIN_WS=none` turns the Bulletin block off).

**Private repository caveat:** raw.githubusercontent.com needs a token for private
repos, so the browser cannot read the branch. Use the bucket mirror (below) and set
`SNAPSHOTS_BASE_URL`. GitHub Pages on a private repo also needs a paid plan.

**Inactivity caveat:** in public repos, GitHub disables scheduled workflows after
**60 days without repository activity** and emails the owner first. It is not
documented whether the workflow's own `GITHUB_TOKEN` pushes to `data` count as
activity; assume they don't. Re-enable from the Actions tab or with
`gh workflow enable snapshot.yml`. Any human commit resets the clock. Cron runs can
also be **delayed** at busy times, or occasionally skipped. The workflow uses minute
:17 to avoid the top-of-hour rush. Rows carry real block timestamps, so gaps are
visible, not hidden.

## Switching to (or adding) a bucket

The workflow already contains a mirror step. It runs only when the secret
`SNAPSHOT_S3_BUCKET` is set, and uploads with the preinstalled AWS CLI.

| Secret | Cloudflare R2 | Backblaze B2 |
| --- | --- | --- |
| `SNAPSHOT_S3_BUCKET` | bucket name | bucket name |
| `SNAPSHOT_S3_ENDPOINT` | `https://<account-id>.r2.cloudflarestorage.com` | `https://s3.<region>.backblazeb2.com` |
| `SNAPSHOT_S3_ACCESS_KEY_ID` / `SNAPSHOT_S3_SECRET_ACCESS_KEY` | R2 API token (Object Read & Write, this bucket) | application key (this bucket) |
| `SNAPSHOT_S3_REGION` | omit (`auto`) | e.g. `us-west-004` |

Then:

1. Make the bucket publicly readable. For R2, use a custom domain; the `r2.dev` URL is
   rate-limited and meant for development. For B2, use a public bucket.
2. Add a CORS rule allowing `GET` from your Pages origin (or `*`).
3. Set the repository variable `SNAPSHOTS_BASE_URL` to
   `https://<public-host>/snapshots/` and redeploy.

The mirror uploads new and changed partitions first (`Cache-Control: max-age=300`),
then `index.json` (`max-age=60`), and finally deletes bucket files the branch no longer
has: pruned partitions, and layout-1 `daily.ndjson`/`latest.json` (`aws s3 sync
--delete`). This order means a reader never sees an index that points at a missing
file. The data branch stays the source of truth. To stop using the mirror, delete the
variable.

Free-tier figures, as published by the providers (check before relying on them):
R2 has 10 GB storage, 1M writes and 10M reads per month, and no egress fees. B2 has
10 GB free storage, with free egress up to 3× storage. This dataset stays at about
330 KB, with 720 runs a month (about 3 PUTs each), well inside both.

## Costs and limits of the default path

- **Actions minutes**: standard runners are free for public repos. In a private repo,
  each hourly run (install plus about 5 s of RPC reads) bills 1–2 minutes, so roughly
  720–1,440 of the 2,000 free minutes a month. If that's tight, drop to every 2–3 hours.
- **Repo size**: the `data` branch is one commit of about 330 KB, plus replaced
  commits until GitHub garbage-collects them (see above). raw.githubusercontent.com
  has no documented quota, but per-IP rate limiting exists. A chart session makes 2–3
  requests (index + 1–2 partitions).
- **RPC**: about 25 requests (≈ 260 KB) per live run against the public Parity endpoints
  (see *Read cost*),
  plus about 28 small requests to Bulletin (bounded, see *Bulletin upload buckets*).

## Running locally

Node ≥ 22 (built-in WebSocket). Run from the repo root after `pnpm install`.

```sh
# One live row to stdout (read-only):
node scripts/snapshot.mjs

# …and merge it into a local store, and/or append to an ndjson file:
node scripts/snapshot.mjs --out /tmp/store --row-out /tmp/rows.ndjson

# Backfill: --from/--to = ISO date/time or People block number; --step 15m|1h|6h|1d|1w
# (--from is clamped to the retention window)
node scripts/snapshot.mjs --from 2026-10-08 --step 1h --concurrency 6 --out data-seed/snapshots
node scripts/snapshot.mjs --from 13000000 --to 2026-12-01T00:00Z --step 6h --out /tmp/store

# Offline: merge rows / re-apply retention, upgrade rows and rewrite the index
node scripts/snapshot.mjs --ingest /tmp/rows.ndjson --out /tmp/store
node scripts/snapshot.mjs --rebuild --out /tmp/store

# Store options (every write applies them; env SNAPSHOT_RETENTION_DAYS / SNAPSHOT_MAX_BYTES):
node scripts/snapshot.mjs --rebuild --out /tmp/store --retention-days 7 --max-bytes 2000000
# …and write README.md / summary.md / message.txt describing the store:
node scripts/snapshot.mjs --rebuild --out /tmp/store --report-dir /tmp/report

# Other endpoints:
node scripts/snapshot.mjs --people-ws wss://… --ah-ws wss://… --bulletin-ws wss://…
node scripts/snapshot.mjs --bulletin-ws none          # rows without the Bulletin block
SNAPSHOT_BUL_METER=1 node scripts/snapshot.mjs        # log Bulletin requests/bytes per row
SNAPSHOT_METER=1 node scripts/snapshot.mjs            # log People / AH requests/bytes per row
SNAPSHOT_ANY_CHAIN=1 SNAPSHOT_METER=1 node scripts/snapshot.mjs \
  --people-ws wss://paseo-people-next-system-rpc.polkadot.io \
  --ah-ws wss://paseo-asset-hub-next-rpc.polkadot.io   # measure on another network
```

Backfill samples aligned times (multiples of the step, UTC). For each one, it finds
the last block at or before that time on **each** chain by interpolation search on
`Timestamp.Now`, then reads the row there. It runs at about 2 samples/s with
concurrency 6.

### How far back public RPC state goes

Measured on 2026-12-15. Both `polkadot-people-rpc.polkadot.io` and
`polkadot-asset-hub-rpc.polkadot.io` expose `archive_v1_*` and served historical
state far beyond what a pruned node keeps:

- People: block 1,000 (2024-07-18) was readable.
- Asset Hub: block 5,000,000 (2023-11-12) was readable. Block 100,000 was not
  decodable by polkadot-api, which looks like an ancient-metadata limit rather than
  pruning.

On People, the `Members` pallet first appears at block **9,598,315
(2026-09-10 11:08 UTC)**. The first member (`Members.ActiveMembers` entry) appears at
block **10,709,658 (2026-10-08 08:56 UTC)**, so 2026-10-08 is the useful lower bound
for backfill (if it is still inside the retention window). Earlier rows are still written: fields of pallets that didn't exist yet
are omitted, never zero-filled. The collector detects this even at archive blocks,
where polkadot-api hides "entry not found" behind a generic `BlockNotPinnedError`
(see `read()` in `scripts/snapshot-collect.mjs`). Public endpoints are best-effort:
if one stops serving archive state, point `--people-ws/--ah-ws` at an archive node.
