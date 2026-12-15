// Fetch the current (live) state from both chains.
//
// Every storage read goes through `collect()`, which turns a failure into a note
// plus a fallback value instead of rejecting. Runtimes carrying these pallets are
// still moving targets: an entry can gain a key, change shape, or not exist yet on
// a given network. Losing one field should grey out one cell, not blank the panel.

import type { AhApi, AhFeatures, ChainConn, PeopleApi, PeopleFeatures } from "./papi";
import type {
  AhCollectionState,
  AhLive,
  AhRing,
  InTransitRow,
  LiveState,
  NotifierState,
  PeopleLive,
  PeopleRing,
} from "./domain";
import { ringKeyStr } from "./domain";

/** Collects per-chain read failures so the caller can render them as warnings. */
class Reads {
  readonly warnings: string[] = [];

  /** Run `fn`, falling back to `fallback` and recording a note if it throws. */
  async get<T>(label: string, fallback: T, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      this.warnings.push(`${label}: ${(e as Error).message}`);
      return fallback;
    }
  }
}

async function chainName(conn: ChainConn<unknown, unknown>): Promise<string> {
  try {
    return await conn.client._request<string>("system_chain", []);
  } catch {
    return "unknown";
  }
}

export async function fetchPeopleLive(
  conn: ChainConn<PeopleApi, PeopleFeatures>,
): Promise<PeopleLive> {
  const { api } = conn;
  const at = { at: "finalized" } as const;
  const r = new Reads();

  const [
    name,
    head,
    activeEntries,
    ringIndexEntries,
    rootEntries,
    onboardingSizeEntries,
    ringStatusEntries,
    ringsStateEntries,
    queueEntries,
    sealedBatchSequence,
    pageState,
    currentBatch,
    subscriberEntries,
    withBatchEntries,
    pageCountEntries,
    subscribedEntries,
  ] = await Promise.all([
    chainName(conn),
    conn.client.getFinalizedBlock(),
    r.get("Members.ActiveMembers", [], () => api.query.Members.ActiveMembers.getEntries(at)),
    r.get("Members.CurrentRingIndex", [], () => api.query.Members.CurrentRingIndex.getEntries(at)),
    r.get("Members.Root", [], () => api.query.Members.Root.getEntries(at)),
    r.get("Members.OnboardingSize", [], () => api.query.Members.OnboardingSize.getEntries(at)),
    r.get("Members.RingKeysStatus", [], () => api.query.Members.RingKeysStatus.getEntries(at)),
    r.get("Members.RingsState", [], () => api.query.Members.RingsState.getEntries(at)),
    r.get("Members.OnboardingQueue", [], () => api.query.Members.OnboardingQueue.getEntries(at)),
    r.get("MembersNotifier.SealedBatchSequence", 0n, () =>
      api.query.MembersNotifier.SealedBatchSequence.getValue(at),
    ),
    r.get("MembersNotifier.PageState", null, () =>
      api.query.MembersNotifier.PageState.getValue(at),
    ),
    r.get("MembersNotifier.CurrentBatch", undefined, () =>
      api.query.MembersNotifier.CurrentBatch.getValue(at),
    ),
    r.get("MembersNotifier.Subscribers", [], () =>
      api.query.MembersNotifier.Subscribers.getEntries(at),
    ),
    r.get("MembersNotifier.SubscribersWithCurrentBatch", [], () =>
      api.query.MembersNotifier.SubscribersWithCurrentBatch.getEntries(at),
    ),
    r.get("MembersNotifier.PageUpdatesCount", [], () =>
      api.query.MembersNotifier.PageUpdatesCount.getEntries(at),
    ),
    r.get("MembersNotifier.SubscribedCollections", [], () =>
      api.query.MembersNotifier.SubscribedCollections.getEntries(at),
    ),
  ]);

  const activeByCollection = new Map<string, number>();
  for (const e of activeEntries) activeByCollection.set(e.keyArgs[0].asHex(), e.value);

  const ringIndexByCollection = new Map<string, number>();
  for (const e of ringIndexEntries) ringIndexByCollection.set(e.keyArgs[0].asHex(), e.value);

  const onboardingSizeByCollection = new Map<string, number>();
  for (const e of onboardingSizeEntries) onboardingSizeByCollection.set(e.keyArgs[0].asHex(), e.value);

  // Members merged into a ring but not yet built into its root (the cohort-gated bucket).
  const notIncludedByCollection = new Map<string, number>();
  for (const e of ringStatusEntries) {
    const id = e.keyArgs[0].asHex();
    const pending = Math.max(0, e.value.total - e.value.included);
    notIncludedByCollection.set(id, (notIncludedByCollection.get(id) ?? 0) + pending);
  }

  // Members still in the onboarding queue (not yet merged into a ring).
  const queuedByCollection = new Map<string, number>();
  for (const e of queueEntries) {
    const id = e.keyArgs[0].asHex();
    queuedByCollection.set(id, (queuedByCollection.get(id) ?? 0) + e.value.length);
  }

  const appendOnlyByCollection = new Map<string, boolean>();
  for (const e of ringsStateEntries)
    appendOnlyByCollection.set(e.keyArgs[0].asHex(), e.value.type === "AppendOnly");

  const collectionIds = new Set<string>([
    ...activeByCollection.keys(),
    ...ringIndexByCollection.keys(),
    ...onboardingSizeByCollection.keys(),
    ...notIncludedByCollection.keys(),
    ...queuedByCollection.keys(),
  ]);
  const collections = [...collectionIds].map((identifier) => ({
    identifier,
    activeMembers: activeByCollection.get(identifier) ?? 0,
    currentRingIndex: ringIndexByCollection.get(identifier) ?? 0,
    onboardingSize: onboardingSizeByCollection.get(identifier) ?? 0,
    queued: queuedByCollection.get(identifier) ?? 0,
    notIncluded: notIncludedByCollection.get(identifier) ?? 0,
    appendOnly: appendOnlyByCollection.get(identifier) ?? true,
  }));
  const totalActiveMembers = collections.reduce((a, c) => a + c.activeMembers, 0);

  const rings: PeopleRing[] = rootEntries
    .map((e) => ({
      identifier: e.keyArgs[0].asHex(),
      ringIndex: e.keyArgs[1],
      root: e.value.root.asHex(),
      revision: e.value.revision,
    }))
    .sort((a, b) =>
      a.identifier === b.identifier
        ? a.ringIndex - b.ringIndex
        : a.identifier.localeCompare(b.identifier),
    );

  const notifier: NotifierState = {
    sealedBatchSequence,
    writePage: pageState?.write_page ?? 0,
    sendPage: pageState?.send_page ?? 0,
    lastUpdateBlock: pageState?.last_update_block ?? 0,
    currentBatch: currentBatch
      ? {
          sequence: currentBatch.sequence,
          sourceTimeS: currentBatch.source_time,
          sealedAt: currentBatch.sealed_at,
          remainingSubscribers: currentBatch.remaining_subscribers,
        }
      : null,
    subscribers: subscriberEntries
      .map((e) => ({ paraId: e.keyArgs[0], lastInitSequence: e.value.last_init_sequence }))
      .sort((a, b) => a.paraId - b.paraId),
    subscribersWithCurrentBatch: withBatchEntries.map((e) => e.keyArgs[0]).sort((a, b) => a - b),
    pendingUpdatesPerPage: pageCountEntries
      .map((e) => ({ page: e.keyArgs[0], count: e.value }))
      .filter((p) => p.count > 0)
      .sort((a, b) => a.page - b.page),
  };

  return {
    chainName: name,
    finalized: head.number,
    totalActiveMembers,
    collections,
    rings,
    notifier,
    subscribedCollections: subscribedEntries.map((e) => e.keyArgs[0].asHex()).sort(),
    warnings: r.warnings,
  };
}

export async function fetchAhLive(conn: ChainConn<AhApi, AhFeatures>): Promise<AhLive> {
  const { api } = conn;
  const at = { at: "finalized" } as const;
  const r = new Reads();

  const [name, head, subscription, processing, stateEntries, generation] = await Promise.all([
    chainName(conn),
    conn.client.getFinalizedBlock(),
    r.get("MembersSubscriber.Subscription", null, () =>
      api.query.MembersSubscriber.Subscription.getValue(at),
    ),
    r.get("MembersSubscriber.ProcessingState", null, () =>
      api.query.MembersSubscriber.ProcessingState.getValue(at),
    ),
    r.get("MembersSubscriber.RingCollectionStates", [], () =>
      api.query.MembersSubscriber.RingCollectionStates.getEntries(at),
    ),
    r.get("MembersSubscriber.CurrentGeneration", null, () =>
      api.query.MembersSubscriber.CurrentGeneration.getValue(at),
    ),
  ]);

  // RingRoots is keyed [generation, collection, ringIndex]. Reading every generation
  // would mix stale roots from before the last resubscription into the live view, so
  // ask for just the current one.
  const ringEntries = await r.get("MembersSubscriber.RingRoots", [], () =>
    generation === null
      ? api.query.MembersSubscriber.RingRoots.getEntries(at)
      : api.query.MembersSubscriber.RingRoots.getEntries(generation, at),
  );

  const subscriptionStr = !subscription
    ? "unknown"
    : subscription.type === "Active"
      ? `Active (init seq ${subscription.value.initialized_at_sequence})`
      : subscription.type;

  const collections: AhCollectionState[] = stateEntries
    .map((e) => ({
      identifier: e.keyArgs[0].asHex(),
      ringCount: e.value.ring_count,
      nextRingIndex: e.value.next_ring_index,
      nextScanIndex: e.value.next_scan_index ?? null,
      missingIndices: e.value.missing_indices.map(([index, attempts]) => ({ index, attempts })),
      deletedIndices: [...e.value.deleted_indices],
    }))
    .sort((a, b) => a.identifier.localeCompare(b.identifier));

  // keyArgs are [generation, collection, ringIndex] — the generation is uniform here
  // (we queried one) and is reported separately, so only the last two identify a ring.
  const rings: AhRing[] = ringEntries
    .map((e) => ({
      identifier: e.keyArgs[1].asHex(),
      ringIndex: e.keyArgs[2],
      records: e.value.map((rec) => ({
        root: rec.root.asHex(),
        revision: rec.revision,
        sourceTimeS: rec.source_time,
        sourceSequence: rec.source_sequence,
      })),
    }))
    .sort((a, b) =>
      a.identifier === b.identifier
        ? a.ringIndex - b.ringIndex
        : a.identifier.localeCompare(b.identifier),
    );

  return {
    chainName: name,
    finalized: head.number,
    subscription: subscriptionStr,
    generation,
    warnings: r.warnings,
    processing: {
      lastProcessedSequence: processing?.last_processed_sequence ?? 0n,
      // Removed from the mainnet runtime (still present on paseo-next); 0 = not available.
      lastBatchReceivedTimeS:
        (processing as { last_batch_received_time?: bigint } | undefined)
          ?.last_batch_received_time ?? 0n,
      lastReplayRequestTimeS: processing?.last_replay_request_time ?? 0n,
    },
    collections,
    rings,
  };
}

export async function fetchLiveState(
  people: ChainConn<PeopleApi, PeopleFeatures>,
  assetHub: ChainConn<AhApi, AhFeatures>,
): Promise<LiveState> {
  const [p, a] = await Promise.all([fetchPeopleLive(people), fetchAhLive(assetHub)]);
  return { people: p, assetHub: a, fetchedAt: Date.now() };
}

/** Compare People's current ring revisions against AH's highest applied revision.
 *  Restricted to collections AH actually subscribes to — other People collections
 *  (e.g. coinage/recycler) are not meant to propagate and would only add noise.
 *
 *  The notifier's own `SubscribedCollections` is authoritative when present; the
 *  set observed on AH is the fallback for runtimes that lack it. */
export function computeInTransit(live: LiveState): InTransitRow[] {
  const subscribedCollections = new Set<string>(
    live.people.subscribedCollections.length > 0
      ? live.people.subscribedCollections
      : [
          ...live.assetHub.collections.map((c) => c.identifier),
          ...live.assetHub.rings.map((r) => r.identifier),
        ],
  );

  const ahHighest = new Map<string, number>();
  for (const r of live.assetHub.rings) {
    const hi = r.records.reduce((m, rec) => Math.max(m, rec.revision), -1);
    ahHighest.set(ringKeyStr(r), hi);
  }

  return live.people.rings
    .filter((pr) => subscribedCollections.has(pr.identifier))
    .map((pr) => {
      const key = ringKeyStr(pr);
      const ahRev = ahHighest.has(key) ? (ahHighest.get(key) as number) : null;
      const behindBy = ahRev === null ? pr.revision + 1 : pr.revision - ahRev;
      return {
        identifier: pr.identifier,
        ringIndex: pr.ringIndex,
        peopleRevision: pr.revision,
        ahRevision: ahRev,
        behindBy,
      };
    })
    .sort((a, b) => b.behindBy - a.behindBy);
}
