// Overview page data: the headline adoption numbers plus a few "vital signs" per
// chain that the Ring propagation page does not already read.
//
// Most Overview figures are derived from state the app already keeps live
// (PeopleLive / AhLive from live.ts, CoinageLive from coinage.ts, and the History
// scan when it has run). This module adds only what is missing:
//
//   - per-chain vitals: finalized height, its on-chain timestamp (→ block age) and
//     the runtime spec — cheap, read on every finalized block;
//   - people counts: lite people, full people, registered consumers/usernames.
//     These walk whole maps that grow with adoption (thousands of entries; tens of
//     thousands on paseo-next), so they are key-counted rather than decoded once
//     large, and re-read at most every COUNTS_REFRESH_MS rather than on every block.
//
// Every read is individually guarded: an entry missing on some runtime becomes a
// warning and a "—", never a blank page.

import type { AhApi, AhFeatures, ChainConn, Connections, PeopleApi, PeopleFeatures } from "./papi";
import { countKeys } from "./chainio";

const AT = { at: "finalized" } as const;

/** Heavy map-iteration counts are refreshed at most this often. */
export const COUNTS_REFRESH_MS = 30_000;

export interface ChainVitals {
  /** `system_chain`, e.g. "Polkadot People". */
  chainName: string;
  /** Runtime spec name + version (state_getRuntimeVersion). */
  specName: string | null;
  specVersion: number | null;
  finalized: number;
  /** Timestamp.Now at the finalized block (ms since epoch), or null. */
  timeMs: number | null;
}

export interface PeopleCounts {
  /** Resources.Consumers — every account registered as a person of any kind. */
  consumers: number | null;
  /** Consumers by credibility: "Lite" vs "Person" (a full person). */
  consumersLite: number | null;
  consumersPerson: number | null;
  /** Consumers that also hold a full-person username (every consumer has a lite one). */
  fullUsernames: number | null;
  /** PeopleLite.LitePeople — lite people, and how they were attested. */
  litePeople: number | null;
  litePeopleByMethod: Array<{ method: string; count: number }>;
  /** People.People — full (proof-of-personhood) individuals recognised. */
  fullPeople: number | null;
  /** True when a key count stopped at COUNT_CAP (the figure is a lower bound). */
  capped: boolean;
  /** People.NextPersonalId — personal ids handed out so far. */
  nextPersonalId: bigint | null;
  /** Whether the two people collections have been created. */
  peopleCollectionCreated: boolean | null;
  liteCollectionCreated: boolean | null;
  /** When these counts were read (wall clock, ms). */
  readAtMs: number;
  /** Reads that failed while counting (kept with the counts they belong to). */
  warnings: string[];
}

export interface OverviewExtras {
  people: ChainVitals;
  assetHub: ChainVitals;
  counts: PeopleCounts | null;
  warnings: string[];
}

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

async function vitals(
  conn: ChainConn<PeopleApi, PeopleFeatures> | ChainConn<AhApi, AhFeatures>,
  r: Reads,
  label: string,
): Promise<ChainVitals> {
  const client = conn.client;
  const api = conn.api as PeopleApi | AhApi;
  const [name, head, rv, ts] = await Promise.all([
    client._request<string>("system_chain", []).catch(() => "unknown"),
    client.getFinalizedBlock(),
    client
      ._request<{ specName: string; specVersion: number }>("state_getRuntimeVersion", [])
      .catch(() => null),
    r.get(`${label} Timestamp.Now`, null as bigint | null, () => api.query.Timestamp.Now.getValue(AT)),
  ]);
  return {
    chainName: name,
    specName: rv?.specName ?? null,
    specVersion: rv?.specVersion ?? null,
    finalized: head.number,
    timeMs: ts === null ? null : Number(ts),
  };
}

/** Maps up to this size are decoded (for the lite/full split, methods, usernames);
 *  larger ones are only key-counted. Mainnet holds a few thousand people today;
 *  paseo-next already holds tens of thousands. */
export const DETAIL_LIMIT = 20_000;
/** Key counting stops here; the UI then shows "≥ cap". */
export const COUNT_CAP = 1_000_000;

/**
 * Count people. Totals come from key counts (no value decoding) of
 * Resources.Consumers, PeopleLite.LitePeople and People.People; the breakdowns
 * (credibility split, attestation methods, full usernames) decode the maps and are
 * only computed while they hold at most DETAIL_LIMIT entries.
 */
export async function fetchPeopleCounts(conn: ChainConn<PeopleApi, PeopleFeatures>): Promise<PeopleCounts> {
  const api = conn.api;
  const client = conn.client;
  const r = new Reads();
  const none = null as { count: number; capped: boolean } | null;
  const [consumersN, liteN, fullN, nextId, peopleCreated, liteCreated] = await Promise.all([
    r.get("Resources.Consumers (count)", none, () => countKeys(client, "Resources", "Consumers", COUNT_CAP)),
    r.get("PeopleLite.LitePeople (count)", none, () => countKeys(client, "PeopleLite", "LitePeople", COUNT_CAP)),
    r.get("People.People (count)", none, () => countKeys(client, "People", "People", COUNT_CAP)),
    r.get("People.NextPersonalId", null as bigint | null, () => api.query.People.NextPersonalId.getValue(AT)),
    r.get("People.PeopleCollectionCreated", null as boolean | null, () =>
      api.query.People.PeopleCollectionCreated.getValue(AT),
    ),
    r.get("PeopleLite.LitePeopleCollectionCreated", null as boolean | null, () =>
      api.query.PeopleLite.LitePeopleCollectionCreated.getValue(AT),
    ),
  ]);
  const small = (c: { count: number } | null) => c !== null && c.count <= DETAIL_LIMIT;
  const [consumers, lite] = await Promise.all([
    small(consumersN)
      ? r.get("Resources.Consumers", null, () => api.query.Resources.Consumers.getEntries(AT))
      : Promise.resolve(null),
    small(liteN)
      ? r.get("PeopleLite.LitePeople", null, () => api.query.PeopleLite.LitePeople.getEntries(AT))
      : Promise.resolve(null),
  ]);

  let consumersLite: number | null = null;
  let consumersPerson: number | null = null;
  let fullUsernames: number | null = null;
  if (consumers) {
    consumersLite = 0;
    consumersPerson = 0;
    fullUsernames = 0;
    for (const e of consumers) {
      if (e.value.credibility.type === "Person") consumersPerson++;
      else consumersLite++;
      if (e.value.full_username !== undefined) fullUsernames++;
    }
  }
  const byMethod = new Map<string, number>();
  for (const e of lite ?? []) byMethod.set(e.value.method.type, (byMethod.get(e.value.method.type) ?? 0) + 1);

  return {
    // Entries (when decoded) are read at the finalized block, key counts at the best
    // block; prefer the decoded length so the split always adds up to the total.
    consumers: consumers ? consumers.length : (consumersN?.count ?? null),
    consumersLite,
    consumersPerson,
    fullUsernames,
    litePeople: lite ? lite.length : (liteN?.count ?? null),
    litePeopleByMethod: [...byMethod.entries()].map(([method, count]) => ({ method, count })),
    fullPeople: fullN?.count ?? null,
    capped: [consumersN, liteN, fullN].some((c) => c?.capped),
    nextPersonalId: nextId,
    peopleCollectionCreated: peopleCreated,
    liteCollectionCreated: liteCreated,
    readAtMs: Date.now(),
    warnings: r.warnings,
  };
}

/**
 * Read both chains' vitals, and the people counts when `prevCounts` is missing or
 * older than COUNTS_REFRESH_MS (otherwise the previous counts are carried over).
 */
export async function fetchOverviewExtras(
  conns: Connections,
  prevCounts: PeopleCounts | null,
): Promise<OverviewExtras> {
  const r = new Reads();
  const stale = !prevCounts || Date.now() - prevCounts.readAtMs >= COUNTS_REFRESH_MS;
  const [people, assetHub, counts] = await Promise.all([
    vitals(conns.people, r, "People"),
    vitals(conns.assetHub, r, "Asset Hub"),
    stale ? fetchPeopleCounts(conns.people) : Promise.resolve(prevCounts),
  ]);
  return { people, assetHub, counts, warnings: [...r.warnings, ...(counts?.warnings ?? [])] };
}
