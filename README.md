# Snapshot data (machine-written)

Written hourly by `.github/workflows/snapshot.yml` on the default branch. Do not edit by
hand: every run replaces this branch with a **single commit** holding only the last
30 days of rows. Layout and schema: BACKEND.md on the default branch.

| | |
| --- | --- |
| Rows | 503 in 2 partition file(s) |
| Bytes on disk | 237,615 (232.0 KB), index + partitions |
| Gzipped | 16,468 (16.1 KB), per file, as served |
| Oldest row | 2026-11-26T19:00Z |
| Newest row | 2026-12-26T18:12Z |
| Retention | last 30 days (`SNAPSHOT_RETENTION_DAYS`) |
| Size cap | 5,242,880 bytes (`SNAPSHOT_MAX_BYTES`) |

- `snapshots/index.json`: retention, row counts, bytes, partition list
- `snapshots/YYYY-MM.ndjson`: the stored rows of a UTC month, one JSON object per line
