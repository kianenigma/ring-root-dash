// Polkadot People — endpoint presets and persistence.
//
// A "network" is a pair of RPC endpoints: the People chain (people, lite people,
// members pallet + members-notifier, Coinage) and the Asset Hub chain
// (members-subscriber). The dashboard reads both and correlates them.

export interface Endpoints {
  /** People chain RPC (people, members, members-notifier, Coinage). */
  people: string;
  /** Asset Hub chain RPC (members-subscriber). */
  assetHub: string;
  /** Bulletin chain RPC (TransactionStorage). Optional and independent: an empty or
   *  unreachable endpoint only disables the Bulletin page and its Overview tiles. */
  bulletin?: string;
}

export interface Preset extends Endpoints {
  name: string;
}

/** Presets offered in the UI. The first entry is the default for a fresh browser
 *  (no saved endpoints). Polkadot mainnet leads because it is the network this
 *  dashboard is primarily pointed at; paseo-next comes last as the full-feature
 *  reference network (it is the only one carrying Game/Airdrop/ProofOfInk). */
export const PRESETS: Preset[] = [
  {
    name: "polkadot",
    people: "wss://polkadot-people-rpc.polkadot.io",
    assetHub: "wss://polkadot-asset-hub-rpc.polkadot.io",
    bulletin: "wss://bulletin-rpc.polkadot.io",
  },
  {
    // Fork-test network of Polkadot, dashboard at https://polkadot-test.substrate.dev/.
    // Runtime is pallet-for-pallet identical to mainnet; endpoints come from that
    // deployment's own /api/network manifest.
    name: "polkadot-test",
    people: "wss://polkadot-test.substrate.dev/people",
    assetHub: "wss://polkadot-test.substrate.dev/asset-hub",
    bulletin: "wss://polkadot-test.substrate.dev/bulletin",
  },
  {
    name: "paseo-next",
    people: "wss://paseo-people-next-system-rpc.polkadot.io",
    assetHub: "wss://paseo-asset-hub-next-rpc.polkadot.io",
    bulletin: "wss://paseo-bulletin-next-rpc.polkadot.io",
  },
];

/** Genesis hashes of the Bulletin chains we know (checked on connect). The
 *  polkadot-test fork serves the Polkadot Bulletin genesis. */
export const BULLETIN_GENESIS: Record<string, { name: string; network: "polkadot" | "paseo-next" }> = {
  "0x2761c95259d59e55ae3daf756c1413b46e45a5a2987299f8ef8e5d8e4776cbc4": { name: "Polkadot Bulletin", network: "polkadot" },
  "0x8cfe6717dc4becfda2e13c488a1e2061ff2dfee96e7d031157f72d36716c0a22": { name: "Paseo Bulletin Next", network: "paseo-next" },
};

/** The preset whose People + Asset Hub endpoints match, if any. */
export function presetFor(e: Endpoints): Preset | undefined {
  return PRESETS.find((p) => p.people === e.people && p.assetHub === e.assetHub);
}

/** The (retired) summit network. No longer offered as a preset, but kept so the
 *  summit-only Stats page still unlocks when these endpoints are entered by hand. */
export const SUMMIT_ENDPOINTS: Endpoints = {
  people: "wss://summit-people-rpc.polkadot.io",
  assetHub: "wss://summit-asset-hub-rpc.polkadot.io",
};

/** True when the connected endpoints are the summit network. Matches either the
 *  exact endpoint pair or any endpoint whose host mentions "summit", so a custom
 *  summit RPC still unlocks the Stats page. */
export function isSummit(e: Endpoints): boolean {
  if (e.people === SUMMIT_ENDPOINTS.people && e.assetHub === SUMMIT_ENDPOINTS.assetHub) return true;
  return /summit/i.test(e.people) && /summit/i.test(e.assetHub);
}

/** Start of the summit-stats window: 2026-06-18 09:00 CET (CEST = UTC+2) → 07:00 UTC.
 *  Stats accumulate from here to the chain tip. */
export const STATS_START_MS = Date.UTC(2026, 5, 18, 7, 0, 0);

/** Deep link to the PAPI dev console (dev.papi.how) connected to a given endpoint.
 *  Format: https://dev.papi.how/explorer[/<block>]#networkId=custom&endpoint=<url-encoded-wss>
 *  Pass `block` (number or hash) to deep-link a specific block; omit it for the
 *  console root.
 *
 *  networkId MUST be "custom": the console honors the `endpoint` param only for the
 *  custom network. Any recognizable label (e.g. a derived "paseo_asset_hub_next")
 *  makes the console load its own built-in chain by that id and ignore `endpoint`,
 *  which is how a paseo endpoint ended up showing mainnet Asset Hub. */
export function papiConsoleUrl(endpoint: string, block?: number | string): string {
  const path = block === undefined ? "" : `/${block}`;
  return `https://dev.papi.how/explorer${path}#networkId=custom&endpoint=${encodeURIComponent(endpoint)}`;
}

// localStorage keys keep the project's original "ring-root-dashboard" prefix on
// purpose: renaming them would silently drop every user's saved endpoints/theme.
const STORAGE_KEY = "ring-root-dashboard.endpoints";

export function loadEndpoints(): Endpoints {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Endpoints>;
      if (parsed.people && parsed.assetHub) {
        const e: Endpoints = { people: parsed.people, assetHub: parsed.assetHub };
        // Saved before the Bulletin endpoint existed: take the matching preset's.
        e.bulletin = typeof parsed.bulletin === "string" ? parsed.bulletin : (presetFor(e)?.bulletin ?? "");
        return e;
      }
    }
  } catch {
    // ignore malformed storage; fall back to default preset
  }
  return { people: PRESETS[0].people, assetHub: PRESETS[0].assetHub, bulletin: PRESETS[0].bulletin };
}

export function saveEndpoints(e: Endpoints): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(e));
}

// ---------------- Theme ----------------

/** "system" follows the OS; "light"/"dark" pin it regardless of the OS setting. */
export type ThemePref = "system" | "light" | "dark";

const THEME_KEY = "ring-root-dashboard.theme";

export function loadTheme(): ThemePref {
  try {
    const raw = localStorage.getItem(THEME_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") return raw;
  } catch {
    // Storage can be unavailable (private mode, blocked cookies) — fall through.
  }
  return "system";
}

export function saveTheme(t: ThemePref): void {
  try {
    localStorage.setItem(THEME_KEY, t);
  } catch {
    // A theme that doesn't persist is better than a crash.
  }
}

/** Reflect the preference onto <html>. `system` removes the attribute so the
 *  `prefers-color-scheme` rules in styles.css take over again. */
export function applyTheme(t: ThemePref): void {
  const root = document.documentElement;
  if (t === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", t);
}

/** Default history window to scan, in milliseconds (1 hour — kept short so the
 *  initial scan is fast; use the "Load older" buttons to extend further back). */
export const HISTORY_WINDOW_MS = 60 * 60 * 1000;

/** Block age above which a chain is flagged. Measured on 2026-12-16 (30 samples, 6 s
 *  apart, per chain): the finalized block of Polkadot People and Asset Hub was 42–78 s
 *  old (median 59 s), paseo-next 34–47 s (median 41 s) — a parachain block is final
 *  only after its relay-chain inclusion is. So a minute is normal; three minutes is a
 *  real stall, ten an outage. */
export const AGE_WARN_MS = 3 * 60_000;
export const AGE_BAD_MS = 10 * 60_000;

/** Propagation lag (People build -> AH applied) above which a row is flagged slow. */
export const SLOW_LAG_MS = 2 * 60 * 1000;

/**
 * Safety caps for the historical binary-search scan, so a pathological chain
 * (e.g. a ring rebuilt every block) cannot issue unbounded RPC reads. When a cap
 * is hit the UI reports it explicitly rather than silently truncating.
 */
export const MAX_REVISIONS_PER_RING = 150;
export const MAX_TARGETED_SCAN_BLOCKS = 1200;
