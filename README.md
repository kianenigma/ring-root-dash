# Snapshot data (machine-written)

Written hourly by `.github/workflows/snapshot.yml` on the default branch. Do not edit by
hand: every run replaces this branch with a **single commit** holding only the last
30 days of rows. Layout and schema: BACKEND.md on the default branch.

| | |
| --- | --- |
| Rows | 651 in 2 partition file(s) |
| Bytes on disk | 301,920 (294.8 KB), index + partitions |
| Gzipped | 17,491 (17.1 KB), per file, as served |
| Oldest row | 2026-11-19T09:00Z |
| Newest row | 2026-12-19T08:06Z |
| Retention | last 30 days (`SNAPSHOT_RETENTION_DAYS`) |
| Size cap | 5,242,880 bytes (`SNAPSHOT_MAX_BYTES`) |

- `snapshots/index.json`: retention, row counts, bytes, partition list
- `snapshots/YYYY-MM.ndjson`: the stored rows of a UTC month, one JSON object per line
