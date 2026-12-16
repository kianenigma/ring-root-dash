// PAPI client + typed API construction, across two runtime families.
//
// The individuality pallets ship on two different runtimes that are *not* type
// identical:
//
//   - `people` / `ah`           — paseo-next (`next-*-paseo`). The development
//                                 network, and a superset: it additionally carries
//                                 Game, Airdrop, ProofOfInk, Honour, MobRule, Score.
//   - `peopleDot` / `ahDot`     — Polkadot mainnet (`people-polkadot` / `statemint`),
//                                 which is also what the polkadot-test fork serves.
//
// For every pallet the dashboard actually reads, the two families are byte-identical
// (verified entry by entry against live metadata), so `PeopleApi` / `AhApi` are plain
// unions: TypeScript resolves the shared members and every core read typechecks
// unchanged. What the union *won't* let you touch is a pallet that only one family
// has — which is exactly the boundary we want to be explicit about. Use
// `extendedPeople()` to reach those, and render an "unavailable" state when it
// returns null.

import { ah, ahDot, people, peopleDot } from "@polkadot-api/descriptors";
import { createClient, type PolkadotClient, type TypedApi } from "polkadot-api";
import { getWsProvider } from "polkadot-api/ws-provider/web";
import type { Endpoints } from "./config";
import { type Meter, metered, newMeter } from "./chainio";

/** The paseo-next People runtime: everything mainnet has, plus the game/PoI pallets. */
export type ExtendedPeopleApi = TypedApi<typeof people>;
/** The Polkadot People runtime (also served by the polkadot-test fork). */
export type DotPeopleApi = TypedApi<typeof peopleDot>;
export type PeopleApi = ExtendedPeopleApi | DotPeopleApi;

export type ExtendedAhApi = TypedApi<typeof ah>;
export type DotAhApi = TypedApi<typeof ahDot>;
export type AhApi = ExtendedAhApi | DotAhApi;

/** Which descriptor family a connected chain was matched to. */
export type RuntimeFamily = "paseo-next" | "polkadot";

/**
 * Optional pallets the dashboard reads but that are absent from some runtimes.
 * Computed once per connection from the chain's own metadata, so a section can say
 * "not deployed here" instead of throwing a decode error per storage entry.
 */
export interface PeopleFeatures {
  family: RuntimeFamily;
  /** Game pallet (current game, schedules, phase durations, play deposit). */
  game: boolean;
  /** Airdrop pallet (events, supported assets, OCW action schedule). */
  airdrop: boolean;
  /** ProofOfInk pallet (design families, invites). */
  proofOfInk: boolean;
}

export interface AhFeatures {
  family: RuntimeFamily;
}

export interface ChainConn<Api, Features> {
  client: PolkadotClient;
  /** Every request and byte on this chain's socket since it opened. */
  meter: Meter;
  api: Api;
  features: Features;
}

export interface Connections {
  people: ChainConn<PeopleApi, PeopleFeatures>;
  assetHub: ChainConn<AhApi, AhFeatures>;
}

/** Names of the pallets a connection is missing, for the "degraded" header chip. */
export function missingPallets(f: PeopleFeatures): string[] {
  const out: string[] = [];
  if (!f.game) out.push("Game");
  if (!f.airdrop) out.push("Airdrop");
  if (!f.proofOfInk) out.push("ProofOfInk");
  return out;
}

/**
 * Narrow a People api to the extended (paseo-next) runtime, or null when the chain
 * is a Polkadot-family runtime without the game/PoI pallets. Callers must handle
 * null — that is the graceful-degradation boundary.
 */
export function extendedPeople(conn: ChainConn<PeopleApi, PeopleFeatures>): ExtendedPeopleApi | null {
  return conn.features.family === "paseo-next" ? (conn.api as ExtendedPeopleApi) : null;
}

/**
 * True when the chain's own metadata carries a storage entry that decodes against
 * the descriptor. PAPI reports `Incompatible` (rather than throwing) when the pallet
 * or entry is missing from the runtime, which is exactly the probe we want. Any
 * unexpected failure is treated as "absent" so detection can never break a connect.
 */
function hasEntry(
  probe: { getCompatibilityLevel: (token: never) => number },
  token: unknown,
): boolean {
  try {
    return probe.getCompatibilityLevel(token as never) > 0;
  } catch {
    return false;
  }
}

/**
 * Decide which descriptor family a People chain belongs to, and which optional
 * pallets it carries. Both typed APIs are cheap lazy proxies, so building the
 * extended one purely to probe costs nothing.
 */
async function peopleFeaturesOf(client: PolkadotClient): Promise<PeopleFeatures> {
  const extApi = client.getTypedApi(people);
  const token = await extApi.compatibilityToken;
  const game = hasEntry(extApi.query.Game.GameIndex, token);
  const airdrop = hasEntry(extApi.query.Airdrop.Events, token);
  const proofOfInk = hasEntry(extApi.query.ProofOfInk.DesignFamilies, token);
  // Game is the discriminator: it exists only on the paseo-next family.
  return { family: game ? "paseo-next" : "polkadot", game, airdrop, proofOfInk };
}

/**
 * Same for Asset Hub. `Psm` exists only on the Polkadot family, so its presence
 * picks the descriptor set. Every AH pallet the dashboard reads is in both, so this
 * only affects type fidelity, never availability.
 */
async function ahFeaturesOf(client: PolkadotClient): Promise<AhFeatures> {
  const dotApi = client.getTypedApi(ahDot);
  const token = await dotApi.compatibilityToken;
  return { family: hasEntry(dotApi.query.Psm.MintingFee, token) ? "polkadot" : "paseo-next" };
}

export async function connect(endpoints: Endpoints): Promise<Connections> {
  const peopleMeter = newMeter();
  const ahMeter = newMeter();
  const peopleClient = createClient(metered(getWsProvider(endpoints.people), peopleMeter));
  const ahClient = createClient(metered(getWsProvider(endpoints.assetHub), ahMeter));
  try {
    const [peopleFeatures, ahFeatures] = await Promise.all([
      peopleFeaturesOf(peopleClient),
      ahFeaturesOf(ahClient),
    ]);
    return {
      people: {
        client: peopleClient,
        meter: peopleMeter,
        api:
          peopleFeatures.family === "paseo-next"
            ? peopleClient.getTypedApi(people)
            : peopleClient.getTypedApi(peopleDot),
        features: peopleFeatures,
      },
      assetHub: {
        client: ahClient,
        meter: ahMeter,
        api:
          ahFeatures.family === "paseo-next"
            ? ahClient.getTypedApi(ah)
            : ahClient.getTypedApi(ahDot),
        features: ahFeatures,
      },
    };
  } catch (e) {
    // Never leak sockets when runtime detection fails (bad endpoint, no metadata).
    peopleClient.destroy();
    ahClient.destroy();
    throw e;
  }
}

export function disconnect(conns: Connections): void {
  conns.people.client.destroy();
  conns.assetHub.client.destroy();
}
