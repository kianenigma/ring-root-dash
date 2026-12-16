// Overview page data: the headline counts and the health checks, read with O(1)
// storage reads only, so what the Overview costs does not grow with the number of
// people, coins or rings on chain.
//
// Every read here is either a plain value (a counter, a sequence number) or a point
// lookup for one of the two fixed people collections (`people`, `people-lite`) at its
// current (filling) ring. No map is enumerated except two tiny fixed-size ones
// (`MembersSubscriber.RingCollectionStates`, one entry per subscribed collection, and
// `MembersNotifier.Subscribers`, one entry per subscriber parachain) and the onboarding
// queue pages of one collection (normally empty; drained every block).
//
//   people joined      PeopleLite.CounterForLitePeople + People.CounterForKeys
//   people in rings    Members.ActiveMembers(collection)
//   waiting            Members.OnboardingQueue(collection, *) + RingKeysStatus(collection, current ring)
//   in sync on AH      Members.Root(collection, current ring).revision
//                      vs MembersSubscriber.RingRoots(generation, collection, current ring)
//   batches in transit MembersNotifier.SealedBatchSequence − MembersSubscriber.ProcessingState
//
// Reads go through the metadata-driven (unsafe) API: the committed descriptors no
// longer decode some of these on mainnet (ProcessingState) or lack them on paseo-next
// (CounterForLitePeople), and a counter missing on a runtime should grey out one
// figure, not throw.

import { FixedSizeBinary } from "polkadot-api";
import type { Connections } from "./papi";
import { KNOWN_IDENTIFIERS } from "./identifiers";

export const PEOPLE_ID = Object.keys(KNOWN_IDENTIFIERS).find((k) => KNOWN_IDENTIFIERS[k] === "people") as string;
export const LITE_ID = Object.keys(KNOWN_IDENTIFIERS).find((k) => KNOWN_IDENTIFIERS[k] === "people-lite") as string;
/** The two people collections, lite first (it is the one that fills up). */
export const PERSON_COLLECTIONS = [LITE_ID, PEOPLE_ID];

// The unsafe API is untyped by design (decoded with the chain's own metadata).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Unsafe = any;

export interface ChainVitals {
  /** `system_chain`, e.g. "Polkadot People". */
  chainName: string;
  specName: string | null;
  specVersion: number | null;
  finalized: number;
  /** Timestamp.Now at the finalized block (ms since epoch), or null. */
  timeMs: number | null;
}

/** One people collection, at its current (filling) ring. */
export interface PersonCollection {
  identifier: string;
  /** Members.ActiveMembers — keys inside built ring roots. */
  activeMembers: number | null;
  /** Members.CurrentRingIndex — the ring new members are added to. */
  currentRingIndex: number;
  onboardingSize: number;
  /** Members waiting in Members.OnboardingQueue. */
  queued: number;
  /** Merged into the current ring but not yet in its root (RingKeysStatus total − included). */
  notIncluded: number;
  appendOnly: boolean;
  /** Members.Root(collection, current ring).revision, or null when the ring has no root yet. */
  currentRevision: number | null;
}

export interface NotifierHealth {
  sealedSeq: bigint | null;
  /** The batch being distributed, if any. */
  batch: { sequence: bigint; sourceTimeS: bigint; remainingSubscribers: number } | null;
  /** Ring changes buffered and not yet sealed (PageUpdatesCount of the write page). */
  pendingUpdates: number | null;
  subscribers: Array<{ paraId: number; lastInitSequence: bigint }>;
}

export interface PeopleHealth extends ChainVitals {
  litePeople: number | null;
  fullPeople: number | null;
  nextPersonalId: bigint | null;
  collections: PersonCollection[];
  notifier: NotifierHealth;
}

export interface AhRingAt {
  identifier: string;
  ringIndex: number;
  /** Highest revision Asset Hub holds for this ring (null = no record at all). */
  revision: number | null;
  /** source_time / source_sequence of the newest record. */
  sourceTimeS: bigint | null;
  sourceSequence: bigint | null;
}

export interface AhHealth extends ChainVitals {
  /** "Active", "Pending", … (the Subscription enum), or null if unreadable. */
  subscription: string | null;
  initSeq: bigint | null;
  generation: number | null;
  /** Last notifier batch applied (MembersSubscriber.ProcessingState). */
  processedSeq: bigint | null;
  collections: Array<{ identifier: string; ringCount: number; missing: number }>;
  /** AH's record of each people collection's current ring. */
  rings: AhRingAt[];
}

export interface OverviewExtras {
  people: PeopleHealth;
  assetHub: AhHealth;
  readAtMs: number;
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

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const big = (v: unknown): bigint | null => (v === null || v === undefined ? null : BigInt(v as bigint));
const hexOf = (v: unknown): string =>
  (typeof v === "string" ? v : (v as { asHex: () => string }).asHex()).toLowerCase();

async function vitals(
  client: Connections["people"]["client"],
  q: Unsafe,
  at: { at: string },
  r: Reads,
  label: string,
): Promise<Omit<ChainVitals, "finalized">> {
  const [name, rv, ts] = await Promise.all([
    client._request<string>("system_chain", []).catch(() => "unknown"),
    client._request<{ specName: string; specVersion: number }>("state_getRuntimeVersion", []).catch(() => null),
    r.get(`${label} Timestamp.Now`, null, () => q.Timestamp.Now.getValue(at)),
  ]);
  return { chainName: name, specName: rv?.specName ?? null, specVersion: rv?.specVersion ?? null, timeMs: num(ts) };
}

async function readPeople(conns: Connections, r: Reads): Promise<PeopleHealth> {
  const client = conns.people.client;
  const q: Unsafe = client.getUnsafeApi().query;
  const head = await client.getFinalizedBlock();
  const at = { at: head.hash };
  const g = (label: string, fallback: Unsafe, fn: () => Promise<Unsafe>): Promise<Unsafe> => r.get(`People ${label}`, fallback, fn);

  const [v, lite, full, nextId, sealed, batch, page, subs] = await Promise.all([
    vitals(client, q, at, r, "People"),
    g("PeopleLite.CounterForLitePeople", null, () => q.PeopleLite.CounterForLitePeople.getValue(at)),
    g("People.CounterForKeys", null, () => q.People.CounterForKeys.getValue(at)),
    g("People.NextPersonalId", null, () => q.People.NextPersonalId.getValue(at)),
    g("MembersNotifier.SealedBatchSequence", null, () => q.MembersNotifier.SealedBatchSequence.getValue(at)),
    g("MembersNotifier.CurrentBatch", undefined, () => q.MembersNotifier.CurrentBatch.getValue(at)),
    g("MembersNotifier.PageState", null, () => q.MembersNotifier.PageState.getValue(at)),
    g("MembersNotifier.Subscribers", [] as Unsafe[], () => q.MembersNotifier.Subscribers.getEntries(at)),
  ]);
  const pendingUpdates =
    page === null
      ? null
      : await g("MembersNotifier.PageUpdatesCount", null, () =>
          q.MembersNotifier.PageUpdatesCount.getValue(page.write_page, at),
        ).then(num);

  const collections = await Promise.all(
    PERSON_COLLECTIONS.map(async (id): Promise<PersonCollection> => {
      const key = FixedSizeBinary.fromHex(id);
      const [active, ringIdx, size, state, queue] = await Promise.all([
        g("Members.ActiveMembers", null, () => q.Members.ActiveMembers.getValue(key, at)),
        g("Members.CurrentRingIndex", 0, () => q.Members.CurrentRingIndex.getValue(key, at)),
        g("Members.OnboardingSize", 0, () => q.Members.OnboardingSize.getValue(key, at)),
        g("Members.RingsState", null, () => q.Members.RingsState.getValue(key, at)),
        // Keyed (collection, page); pages are drained as members are onboarded, so this
        // is empty or a page or two — bounded by the queue, not by the collection.
        g("Members.OnboardingQueue", [] as Unsafe[], () => q.Members.OnboardingQueue.getEntries(key, at)),
      ]);
      const ring = Number(ringIdx ?? 0);
      const [status, root] = await Promise.all([
        g("Members.RingKeysStatus", null, () => q.Members.RingKeysStatus.getValue(key, ring, at)),
        g("Members.Root", null, () => q.Members.Root.getValue(key, ring, at)),
      ]);
      return {
        identifier: id,
        activeMembers: num(active),
        currentRingIndex: ring,
        onboardingSize: Number(size ?? 0),
        queued: (queue as Unsafe[]).reduce((s, e) => s + (e.value?.length ?? 0), 0),
        notIncluded: status ? Math.max(0, Number(status.total) - Number(status.included)) : 0,
        appendOnly: state ? state.type === "AppendOnly" : true,
        currentRevision: root ? Number(root.revision) : null,
      };
    }),
  );

  return {
    ...v,
    finalized: head.number,
    litePeople: num(lite),
    fullPeople: num(full),
    nextPersonalId: big(nextId),
    collections,
    notifier: {
      sealedSeq: big(sealed),
      batch: batch
        ? { sequence: BigInt(batch.sequence), sourceTimeS: BigInt(batch.source_time), remainingSubscribers: Number(batch.remaining_subscribers) }
        : null,
      pendingUpdates,
      subscribers: (subs as Unsafe[])
        .map((e) => ({ paraId: Number(e.keyArgs[0]), lastInitSequence: BigInt(e.value.last_init_sequence) }))
        .sort((a, b) => a.paraId - b.paraId),
    },
  };
}

async function readAh(conns: Connections, people: PeopleHealth, r: Reads): Promise<AhHealth> {
  const client = conns.assetHub.client;
  const q: Unsafe = client.getUnsafeApi().query;
  const head = await client.getFinalizedBlock();
  const at = { at: head.hash };
  const g = (label: string, fallback: Unsafe, fn: () => Promise<Unsafe>): Promise<Unsafe> => r.get(`Asset Hub ${label}`, fallback, fn);
  const [v, sub, proc, gen, states] = await Promise.all([
    vitals(client, q, at, r, "Asset Hub"),
    g("MembersSubscriber.Subscription", null, () => q.MembersSubscriber.Subscription.getValue(at)),
    g("MembersSubscriber.ProcessingState", null, () => q.MembersSubscriber.ProcessingState.getValue(at)),
    g("MembersSubscriber.CurrentGeneration", null, () => q.MembersSubscriber.CurrentGeneration.getValue(at)),
    // One entry per subscribed collection (two today).
    g("MembersSubscriber.RingCollectionStates", [] as Unsafe[], () => q.MembersSubscriber.RingCollectionStates.getEntries(at)),
  ]);
  const generation = num(gen);
  const rings = await Promise.all(
    people.collections
      .filter((c) => c.currentRevision !== null)
      .map(async (c): Promise<AhRingAt> => {
        const recs: Unsafe[] | null =
          generation === null
            ? null
            : await g("MembersSubscriber.RingRoots", null, () =>
                q.MembersSubscriber.RingRoots.getValue(generation, FixedSizeBinary.fromHex(c.identifier), c.currentRingIndex, at),
              );
        const last = recs && recs.length ? recs[recs.length - 1] : null;
        return {
          identifier: c.identifier,
          ringIndex: c.currentRingIndex,
          revision: recs && recs.length ? recs.reduce((m, x) => Math.max(m, Number(x.revision)), -1) : null,
          sourceTimeS: last ? BigInt(last.source_time) : null,
          sourceSequence: last ? BigInt(last.source_sequence) : null,
        };
      }),
  );
  return {
    ...v,
    finalized: head.number,
    subscription: sub ? String(sub.type) : null,
    initSeq: sub?.type === "Active" ? big(sub.value?.initialized_at_sequence) : null,
    generation,
    processedSeq: proc ? big(proc.last_processed_sequence) : null,
    collections: (states as Unsafe[]).map((e) => ({
      identifier: hexOf(e.keyArgs[0]),
      ringCount: Number(e.value.ring_count),
      missing: e.value.missing_indices.length,
    })),
    rings,
  };
}

/** Read the Overview's figures: a fixed number of O(1) reads on each chain. */
export async function fetchOverviewExtras(conns: Connections): Promise<OverviewExtras> {
  const r = new Reads();
  const people = await readPeople(conns, r);
  const assetHub = await readAh(conns, people, r);
  return { people, assetHub, readAtMs: Date.now(), warnings: r.warnings };
}
