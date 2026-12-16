# Polkadot People

A **read-only**, data-dense dashboard for advanced users that tracks the state of the
Polkadot **People** chain and **Asset Hub** — the two chains the Polkadot app depends on for
personhood. It shows how many people have joined, whether their membership rings have
reached Asset Hub, and what the Coinage pallet (anonymous cash) is doing. Polkadot mainnet is
the default network.

It never signs or submits transactions — it only reads storage and events over RPC. Every
figure names the storage item or event it comes from (hover for a plain-language
explanation). Pages: **Overview** (default), **Trends**, **Coinage**, **Bulletin**, **Ring propagation**
and **Propagation history** (plus a summit-only **Stats** page). The URL hash keeps the
original page ids (`#live`, `#history`), so old links still work; a link to the retired
`#setup` page opens the Overview.

**Deep links.** The hash carries the page, the network and (on Trends) the range, e.g.
`#trends?net=polkadot&range=7d` or `#live?net=paseo-next`; `#overview/coinage` scrolls to an
Overview section. The browser tab title names the page and, off Polkadot, the network.

**What a view costs.** The endpoints drawer (click the People → Asset Hub pill) shows the
requests and bytes this tab has used per chain. Reads are kept bounded: no hot path
enumerates a map with one entry per person or per coin.

## Overview page

Live, but cheap: a fixed set of O(1) reads (counters, single values and a few point reads per
people collection), re-run on each new finalized People block while the page is open (one
pass at a time). Nothing on it enumerates a map whose size grows with people or coins.

- **Health line** (under the hero) — one line that lists only the checks that fail or need
  attention, each linking to where to look: People / Asset Hub block age (warn > 3 min,
  bad > 10 min; a normal finalized block is about a minute old), the Asset Hub
  subscription, filling rings in sync on Asset Hub, notifier batches in transit (one in
  flight is normal), missing rings on Asset Hub, onboarding, and Bulletin reachable. When
  everything passes it says so and names the checks.
- **Headline: people who have joined** — `PeopleLite.CounterForLitePeople` +
  `People.CounterForKeys`, with the lite / full split; sparkline and 24 h / 7 d deltas from
  the snapshots (Polkadot only).
- **Identity** — lite and full people, **people in rings** (`Members.ActiveMembers` of the
  two people collections; the difference to "joined" is people not yet in a ring), people
  waiting to be onboarded (`OnboardingQueue` + not-yet-included keys of the filling ring),
  personal ids issued (`People.NextPersonalId`) and the two people collections.
- **People → Asset Hub propagation** — whether each people collection's filling ring has
  reached Asset Hub at the same revision (`Members.Root` vs `MembersSubscriber.RingRoots`,
  point reads), notifier batches sealed on People but not yet applied on Asset Hub, when
  the newest ring update reached Asset Hub, notifier state, missing ring indices, and the
  subscription.
- **Recent activity** — from the hourly snapshots: new people and ring rebuilds over the
  last 24 h, and the batch lag seen at the snapshots. Says how old the newest snapshot is.
  (It used to come from a block scan that started on every load; that is gone.)
- **Coinage** — coins waiting in recyclers, live (same figure as on the Coinage page), and
  coins held by accounts from the newest snapshot, since counting those means reading every
  coin. Refreshed every 5 min.
- **Bulletin storage** — finalized block and age, retention, bytes uploaded in the last
  24 h (from snapshots) and permanent storage used. Shown only while Bulletin is connected.
- **Chains** — finalized height (linked to the explorer), block age and runtime, per chain.

A read that fails on a runtime turns into a listed warning and a dash, not a blank page.

**Members vs people.** A ring member is a *key*. The people collections hold one key per
person; Coinage's recyclers reuse the same ring machinery for coin keys. The Ring
propagation page therefore splits "people in rings" from "coin keys in recycler rings";
its people figure equals the Overview's, and the Coinage page's "waiting in recyclers"
equals the Overview's coins-waiting figure.

## Trends page (snapshot history)

Charts of the recent past — people joined and per day, rings and rebuilds, onboarding
queue, People → Asset Hub lag, notifier batches, Coinage supply and value, PGAS claims,
Bulletin uploads per day (bytes, items) and permanent storage —
drawn from hourly snapshots that a scheduled GitHub Action
([`snapshot.yml`](.github/workflows/snapshot.yml)) stores on the repo's `data` branch.
The Overview hero's sparkline and 24h / 7-day deltas come from the same rows.

- **Rolling window:** only the last **30 days** are kept (repository variable
  `SNAPSHOT_RETENTION_DAYS` to change it). The range buttons follow it: 24h · 7d · All.
- **Small and bounded:** one compact row per hour (~460 bytes; ~560 with the Bulletin block), about 330–400 KB in total
  (≈ 18 KB gzipped); the `data` branch is a single commit replaced on every run, and a
  run fails rather than push a store over `SNAPSHOT_MAX_BYTES` (default 5 MiB).
- **Size at a glance:** each run's job summary, the `data` branch README, `index.json`,
  and the "stored: N rows · X KB" line on the Trends page.

Architecture, storage layout, row schema, setup and local commands: [BACKEND.md](BACKEND.md).
In `pnpm dev`, the page reads a local seed from `data-seed/snapshots/` (gitignored).

## Coinage page

Starts with a short explainer of the pallet's vocabulary (instance, coin, denomination, age,
recycler, alias, free / paid unload tokens), then shows, live:

- **Instances** (`Coinage.Instances`) — the wrapped asset (on Polkadot: dotUSD, Asset Hub
  asset 7873), the value of a denomination-0 coin, mode, load deposit, the asset's supply on
  People and on Asset Hub, the People chain's sovereign-account reserve on Asset Hub, and
  value destroyed (`TotalValueOfDestroyedCoins`).
- **Denominations and their recyclers** — per denomination: coin value, coins held
  (`CoinsByOwner`) and their value, coins loaded into / unloaded from the recycler
  (`Members.RingKeysStatus`, `Coinage.RecyclersUnloadedCount`) and the value still waiting,
  recycler ring count / revision, and cleanup state (archives, dusting, removed rings).
- **Coins by age**, the pallet **parameters** (constants), **unload tokens** (free tokens used
  per period from `ConsumedFreeUnloadTokens`; paid-token periods and their collections), and
  pot contributions for sponsored instances when there are any.
- **Recent Coinage events** — opening the page scans every People block of the last hour
  (newest first, rendered as it goes; `+1h` / `+6h older` extend it; it then follows new
  blocks). Nothing is scanned until the page is opened; the page's storage reads refresh
  every 30 s. Events are decoded with the chain's own metadata, so a block carrying an event
  from a pallet newer than the generated descriptors does not hide its Coinage events.
  Blocks that still cannot be read are listed rather than skipped silently.

If a network has no Coinage instance the page says so instead of showing empty tables.

## Bulletin page

The Bulletin chain stores files (IPFS-addressed blobs) for a limited time; People grants
the upload allowances over XCM. It has its **own connection** per preset (the drawer's
*Bulletin* field). That connection is optional: it is opened after People/Asset Hub and
never delays or breaks them. A wrong genesis, or no answer within 20 s, shows an
"unavailable" state on this page.

**Bounded reads only.** Bulletin's storage maps (`Transactions`, `Authorizations`,
`TransactionByContentHash`) grow with use. The dashboard never enumerates them: no
`getEntries`, key paging or archive scans. It reads constants, single values, point
lookups by key, a fixed window of recent blocks, and single items on demand, so what a
page view costs does not depend on how much the chain stores. Measured cost is shown at
the bottom of the page.

- **Chain** — genesis check, finalized block and age, block time, runtime, retention
  (`RetentionPeriod`, ≈ 14 days on mainnet), allowance lifetime (`AuthorizationPeriod`),
  item / block limits, fees, and permanent storage used vs its cap.
- **Recent uploads** — `Transactions(block)` for the **last 300 blocks** (≈ 30 min),
  read in batches of 25 keys per request (`+300 older` extends it, up to 3,000 blocks;
  stops at 3,000 items). Tiles (files, bytes, hashing, codec), a per-block strip, and a
  table with size, hashing, codec, CID and removal block. **Peek** fetches one item
  over `bitswap_v1_get` (≤ 512 KiB), checks its SHA-256 against the CID, and shows only
  its detected type and a 256-byte hex/text head. Content is never rendered.
- **Uploads over time** (Polkadot only) — 24 h / 7 d / retention-period totals and the
  bytes due to leave the chain in the next 14 days, summed from the snapshot rows'
  Bulletin buckets (see BACKEND.md).
- **Look up** — one CID (or content hash) via `TransactionByContentHash`, or one
  account's allowance via `Authorizations`, with the event that granted it.
- **People link** — on demand, the allowance events of the last 200 blocks, and how many
  arrived from the People chain (`MessageQueue.Processed` origin `Sibling(People)`).

Chain-wide totals (all items held, size histogram, every allowance, top uploaders) would
need whole-map reads, so the page does not show them. It lists what it leaves out, and
why, at the bottom.

## Ring propagation page

Live while open — its tables are re-read at most every 30 s, and only while this page is
showing (other pages do not pay for them). (This was the original "Live" page;
the project started as a tool to debug
[paritytech/individuality#1060](https://github.com/paritytech/individuality/issues/1060),
"intermittent ring root propagation lag from People to AH".)

- **People** — **people in rings** (`ActiveMembers` of the people collections) and,
  separately, **coin keys in recycler rings** (Coinage recyclers reuse the ring machinery,
  one key per coin). Collections, rings and ring roots are grouped the same way (people /
  coinage / other). Ring roots are shown by their first 18 hex characters (they share a
  long common tail); hover for the full value. Per-collection ring indices,
  **cohort/onboarding state** (cohort size, members awaiting onboarding, and a banner when
  members are stuck below the cohort size), current ring roots + revisions, and the full
  members-notifier state: `SealedBatchSequence`, `PageState`, pending updates per page, the
  active `CurrentBatch`, subscribers, and which already received the current batch.
- **Asset Hub** — subscription status, subscriber `ProcessingState`, per-collection
  `RingCollectionStates` (ring count, next index, **missing indices** + replay attempts,
  deleted indices), and the latest received ring root per ring with its `source_time`.
- **In transit** — People's current ring revisions vs Asset Hub's highest applied
  revision, per ring (restricted to collections AH actually subscribes to).

## Propagation history page

**Scanned only on request.** Nothing is scanned on connect or on other pages. Opening this
page scans the **last 10 minutes** (blocks already in the local cache are replayed, not
re-read); everything older is behind the **Load older** buttons. Blocks are read 6 at a time
per chain, and member → collection attribution uses point lookups
(`Members.Members(collection, key)`) for the keys seen in the window rather than reading the
whole member map.

The two chains are scanned to the **same wall-clock floor**, so after the first load the
People and Asset Hub ranges are guaranteed **contiguous and time-matched**. You can then load
**+1m / +10m / +1h / +6h / +1d / +1w** more, each extending further into the past **from the
earliest block currently shown** (re-using the cache, fetching only what's missing). Loads larger than **10 minutes** are scanned in **10-minute chunks and rendered
progressively** — results (and the cache) update after each chunk instead of waiting for the
whole window, so a `+1w` fills in as it goes. Each chunk is committed atomically, so **Stop**
(or a failure) keeps every fully-scanned chunk and discards only the one in flight. A
progress indicator shows the current chunk and block position. (`+1w` is hundreds of
thousands of blocks per chain and can take a long while — but you see data the whole time.)

It reconstructs the three-stage pipeline for every member of an **AH-subscribed collection**
(coinage and other never-propagated collections are excluded):

1. **register** — `Members.MemberAdded` on People
2. **ring built** — `Members.RingBuilt` on People (the member's cohort is onboarded)
3. **received** — the ring's record appears/updates on Asset Hub

and shows:

- **Propagation times over scanned window** (chart, top of page) — a [Chart.js](https://www.chartjs.org/)
  line chart, one point per registration at its register time, with three series: `reg→onboard`,
  `onboard→AH`, and `total` (durations). A dashed marker shows the `SLOW_LAG_MS` threshold; the
  axis always includes it so it stays visible. It's an **overview, not an exact plot** —
  overlapping points (same spot on a coarse grid) are dropped, so a week of data stays light.
  **Scroll to zoom, drag to pan** (both axes, via
  [`chartjs-plugin-zoom`](https://github.com/chartjs/chartjs-plugin-zoom)); **reset zoom** refits,
  and **⤢ full screen** opens it in a whole-screen modal (Esc to close). Extends as you load more
  history.
- **Registrations → Asset Hub** — per registration: `reg→onboard` (queue + cohort gating +
  OCW build) and `onboard→AH` (propagation), with the end-to-end total flagged **slow** at
  ≥2 minutes (`SLOW_LAG_MS`). This is the headline: *a person registered but reported to AH
  late*.
- **Ring lifecycle** — per ring: built on People → received on AH + propagation delay.
- **Event timeline** — every relevant event from both chains in time order.

Everything is labeled by both **block number and timestamp**; every block number deep-links
into the PAPI explorer for the right chain. Each of the three tables has a **⤓ CSV** button
(links stripped, full values kept) and a frozen header row while scrolling.

### How history is scanned

Accuracy over speed: the scanner reads `System.Events` at **every block** in the window on
both chains (concurrency is only for throughput — no block is skipped, so no event is
missed). Timestamps are read at event blocks, and AH ring receipts are reconstructed by
reading `RingRoots` at each AH update block.

Windows are **timestamp-based, not block-count-based**. People and Asset Hub run at
different block rates, so a fixed block count per chain would drift their scanned time-spans
apart — and a People build whose Asset Hub receipt fell in the un-scanned gap would show a
permanent false "pending". Instead each load picks one shared wall-clock floor (`previous
floor − window`) and binary-searches *each* chain for the first block at/after it, so both
chains always cover the exact same time span (the faster chain simply scrapes more blocks).
Because the full result is **re-derived from the entire accumulated dataset on every load**
(not per-increment), a later load that fills in the Asset Hub side automatically upgrades an
earlier "pending" to "received". A full day is tens of thousands of blocks per chain and can
take several minutes — use 1h/6h for a quick look, and watch results stream in.

### Local block cache

Scanned blocks are cached in the browser's **IndexedDB** so an overlapping range — even in a
later session — replays from disk instead of re-querying the chain. For each block the cache
stores only the *parsed contribution* (relevant events + the ring revisions read at it);
blocks with nothing relevant store no row but are still recorded as scanned (via a coverage
range), so empty blocks are skipped too. Filtering/attribution is re-applied from current
state on replay, so cached facts stay correct even if subscriptions or membership change.

- **Scope** — keyed by each chain's **genesis hash**, so one network's data is never served
  for another, and the same chain shares its cache across different RPC URLs.
- **Coverage** — `+1d`/`+1w` scan the same ranges as before; they just skip the network read
  for any already-cached block. Aborting a scan leaves its range *uncached* (re-scanned next
  time), never partially marked.
- **Stats + Clear** — the Propagation-history toolbar shows the cached block count and an approximate
  (origin-wide) size, with a **Clear cache** button that deletes the whole database.
- **Export / Import** — **Export** downloads the whole cache (all networks) as a JSON file
  to share; **Import** merges a file back in. Merging is always safe because only finalized
  (immutable) blocks are cached, so two caches of the same chain can only agree — coverage
  ranges are unioned and block rows are put by `[genesis, chain, block]`. A file from a
  different `SCHEMA_VERSION` (or non-cache JSON) is rejected rather than misread.
- **Invalidation** — the store is versioned by a `SCHEMA_VERSION`; bumping it (e.g. when we
  start extracting new data) drops and recreates the database automatically — no migrations.
  Any read/write error degrades to a cache miss and never breaks scanning.

## Networks

Three presets (editable in the UI; the last endpoints are saved to `localStorage`):

| Preset          | People                                           | Asset Hub                                       | Bulletin (optional)                          |
| --------------- | ------------------------------------------------ | ----------------------------------------------- | -------------------------------------------- |
| `polkadot`      | `wss://polkadot-people-rpc.polkadot.io`          | `wss://polkadot-asset-hub-rpc.polkadot.io`      | `wss://bulletin-rpc.polkadot.io`             |
| `polkadot-test` | `wss://polkadot-test.substrate.dev/people`       | `wss://polkadot-test.substrate.dev/asset-hub`   | `wss://polkadot-test.substrate.dev/bulletin` |
| `paseo-next`    | `wss://paseo-people-next-system-rpc.polkadot.io` | `wss://paseo-asset-hub-next-rpc.polkadot.io`    | `wss://paseo-bulletin-next-rpc.polkadot.io`  |

`polkadot` is the default. `polkadot-test` is the fork-test network behind
<https://polkadot-test.substrate.dev/> (its endpoints come from that deployment's own
`/api/network` manifest); its runtime is pallet-for-pallet identical to mainnet. The
retired `summit` network is no longer a preset, and its RPCs no longer answer, so the
summit-only Stats tab stays hidden.

Bulletin on `polkadot-test` is a fork of mainnet Bulletin (same genesis, so it is labelled
Polkadot Bulletin). Measured on 2026-12-15, its `RetentionPeriod` was 100,000,000 blocks and
its node answered `bitswap_v1_get` with "Node is major syncing", so Peek fails there with
that message. Clearing the Bulletin field turns the connection off.

### Two runtime families

The individuality pallets ship on two runtimes that are **not** type-identical, so the
dashboard carries a descriptor set for each:

- `people` / `ah` — paseo-next (`next-*-paseo`). A superset: it also has `Game`,
  `Airdrop`, `ProofOfInk`, `Honour`, `MobRule`, `Score`.
- `peopleDot` / `ahDot` — Polkadot mainnet (`people-polkadot` / `statemint`), which is
  what `polkadot-test` serves too.

For every pallet the dashboard reads, the two families are byte-identical, so `PeopleApi`
and `AhApi` are plain unions and each core read typechecks against both. On connect the
chain's own metadata picks the set (probing `Game` on People, `Psm` on Asset Hub), which
also works for hand-entered endpoints.

**Missing pallets degrade, they don't break.** Optional pallets are detected once per
connection, and a header chip names what this runtime lacks. Every live read is individually wrapped, so a
storage entry that changed shape greys out one cell rather than blanking the panel.

### Ring root generations

`MembersSubscriber.RingRoots` on Asset Hub is keyed `[generation, collection, ringIndex]`,
alongside `MembersSubscriber.CurrentGeneration`. A generation bump (a resubscription)
restarts revisions, so the Live page reads only the current generation, and the history
scanner keeps only the highest generation present at each block.

## Develop / build

```bash
pnpm install          # also runs `papi` to wire up generated descriptors
pnpm dev              # local dev server
pnpm build            # static bundle in dist/ (deploy this anywhere static)
pnpm typecheck
```

To regenerate the typed descriptors (e.g. after a runtime upgrade), refresh both
families and re-run codegen:

```bash
pnpm papi:people      # people    <- paseo-next People
pnpm papi:ah          # ah        <- paseo-next Asset Hub
pnpm papi:people-dot  # peopleDot <- Polkadot People
pnpm papi:ah-dot      # ahDot     <- Polkadot Asset Hub
pnpm papi:regen
```

Built with [polkadot-api (PAPI)](https://papi.how) and Vite. Type-safe end to end.

The interface typeface is [Archivo](https://github.com/Omnibus-Type/Archivo) (variable width
and weight, Latin subset, ~90 KB), self-hosted from `src/fonts/` under the SIL Open Font
License 1.1 (`src/fonts/OFL.txt`), so the static build makes no third-party requests.

## Deploy

Every push to `main` is built and published to GitHub Pages by
[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml). The live site is currently
at <https://kianenigma.github.io/ring-root-dash/> (the URL follows the repository name).

One-time setup: in the repo's **Settings → Pages**, set **Source** to **GitHub Actions**.
The build is fully offline — `pnpm install` regenerates the PAPI descriptors from the
committed `.papi/metadata/*.scale` files, so no RPC access is needed in CI.
