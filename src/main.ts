// Polkadot People — app entry: shell, connection management, always-live storage
// subscriptions, and the scans behind the History and Coinage pages.
//
// Pages (the URL hash keeps the original ids so old links keep working):
//   - "overview" (default): adoption headline + health figures for both chains,
//     re-read on every finalized block;
//   - "coinage": Coinage pallet state (live) + a recent-events window that is
//     scanned only once the page is first opened;
//   - "live" (Ring propagation): ring-root state on People and Asset Hub, live;
//   - "history" (Propagation history): accurate full-block scan, started only when the
//     page is opened (or a "Load older" button is pressed) — never in the background;
//   - "bulletin": the Bulletin chain (file store), over its own optional connection;
//   - "stats": summit-only usage stats.
//
// A retired "#setup" link (the old Setup checks page) falls through to Overview.

import "./styles.css";
import {
  applyTheme,
  type Endpoints,
  isSummit,
  loadEndpoints,
  loadTheme,
  papiConsoleUrl,
  PRESETS,
  presetFor,
  saveEndpoints,
  saveTheme,
  type ThemePref,
} from "./config";
import { computeInTransit, fetchAhLive, fetchPeopleLive } from "./live";
import type { AhLive, HistoryResult, PeopleLive } from "./domain";
import { deriveHistory, type HistoryAcc, scanHistory, type Progress } from "./history";
import { connect, type Connections, disconnect, missingPallets } from "./papi";
import { cacheStats, clearCache, exportCache, importCache } from "./cache";
import {
  deriveStats,
  type StatsProgress,
  type StatsResult,
  type StatsState,
  syncStats,
} from "./stats";
import { renderStats } from "./statsui";
import { clearStatsCache } from "./statscache";
import {
  closeStatsFullscreen,
  destroyMetricCharts,
  drawFlowChart,
  drawMetricChart,
  openStatsFullscreen,
  resetFullscreenZoom,
  resetStatsZoom,
} from "./statschart";
import {
  closeTimingChartModal,
  drawTimingChart,
  openTimingChartModal,
  resetZoom,
  resizeTimingChart,
} from "./chart";
import { historyCsv, type HistoryTable } from "./csv";
import { renderAhLive, renderHistory, renderInTransit, renderPeopleLive } from "./ui";
import { escapeHtml } from "./format";
import { fetchOverviewExtras, type OverviewExtras } from "./overview";
import { renderOverview } from "./overviewui";
import {
  blocksForWindow,
  type CoinageEventsWindow,
  type CoinageLive,
  type CoinageSummary,
  fetchCoinage,
  fetchCoinageSummary,
  peopleBlockTime,
  scanCoinageEvents,
} from "./coinage";
import { renderCoinage, renderCoinageEvents } from "./coinageui";
import {
  type BulletinChain,
  type BulletinConn,
  type BulletinFile,
  type BulletinLink,
  connectBulletin,
  EVENTS_WINDOW_BLOCKS,
  type EventsWindow,
  fetchBulletinChain,
  lookupAccount,
  lookupCid,
  mergeWindows,
  peek,
  RECENT_WINDOW_BLOCKS,
  type RecentWindow,
  scanAuthEvents,
  scanRecentUploads,
} from "./bulletin";
import { type BulletinView, peekKey, type PeekState, renderBulletin } from "./bulletinui";
import { bulletinBuckets } from "./trends";
import type { SnapshotRow } from "./snapshots";
import { fetchSnapshotIndex, fetchSnapshotsDetailed, SnapshotsUnavailableError } from "./snapshots";
import {
  buildTrends,
  type GrowthSummary,
  growthSummary,
  type RangeKey,
  rangesFor,
  type RecentActivity,
  recentActivity,
} from "./trends";
import {
  closeTrendFullscreen,
  drawTrendCharts,
  openTrendFullscreen,
  renderTrends,
  resetTrendFullscreenZoom,
  trendTitle,
  type TrendsView,
} from "./trendsui";

interface Sub {
  unsubscribe: () => void;
}

interface BulletinState {
  link: BulletinLink;
  chain: BulletinChain | null;
  chainBusy: boolean;
  chainLastMs: number;
  recent: RecentWindow | null;
  recentProgress: string | null;
  recentError: string | null;
  recentStarted: boolean;
  recentAbort: AbortController | null;
  events: EventsWindow | null;
  eventsProgress: string | null;
  eventsAbort: AbortController | null;
  cidLookup: BulletinView["cidLookup"];
  accountLookup: BulletinView["accountLookup"];
  peeks: Map<string, PeekState>;
  peopleParaId: number | null;
  peopleLtsPeriodS: number | null;
  sub: Sub | null;
}

function freshBulletin(link: BulletinLink): BulletinState {
  return {
    link,
    chain: null,
    chainBusy: false,
    chainLastMs: 0,
    recent: null,
    recentProgress: null,
    recentError: null,
    recentStarted: false,
    recentAbort: null,
    events: null,
    eventsProgress: null,
    eventsAbort: null,
    cidLookup: { input: "", busy: false, result: null },
    accountLookup: { input: "", busy: false, result: null },
    peeks: new Map(),
    peopleParaId: null,
    peopleLtsPeriodS: null,
    sub: null,
  };
}

interface AppState {
  endpoints: Endpoints;
  conns: Connections | null;
  people: PeopleLive | null;
  assetHub: AhLive | null;
  history: HistoryResult | null;
  /** Accumulated raw scan data; each load extends it further into the past. */
  historyAcc: HistoryAcc | null;
  subs: Sub[];
  /** Guards against overlapping reads when blocks arrive faster than a fetch. */
  peopleBusy: boolean;
  ahBusy: boolean;
  historyAbort: AbortController | null;
  /** Whether the first history load has run for the current connection (it starts
   *  when the Propagation history page is first opened). */
  historyStarted: boolean;
  /** Summit usage stats (summit network only). */
  stats: StatsState | null;
  statsResult: StatsResult | null;
  statsBusy: boolean;
  statsAbort: AbortController | null;
  /** Whether the stats scan has been auto-started for the current connection. */
  statsAutoStarted: boolean;
  /** Throttle for incremental stats syncs triggered by finalized blocks. */
  statsLastSync: number;
  /** Overview reads (counters, filling rings, vitals; all O(1)); null until the first read. */
  overview: OverviewExtras | null;
  overviewBusy: boolean;
  /** Coins waiting in recyclers, for the Overview (re-read every few minutes). */
  coinageSummary: CoinageSummary | null;
  coinageSummaryBusy: boolean;
  /** Ring propagation page reads (whole ring tables): when they were last started. */
  peopleLastMs: number;
  ahLastMs: number;
  /** Latest finalized heads seen on each subscription (status line). */
  headP: number | null;
  headA: number | null;
  /** Asset Hub's own parachain id (ParachainInfo), to name it among notifier subscribers. */
  ahParaId: number | null;
  /** Coinage pallet state (feeds the Coinage page and the Overview's Coinage figures). */
  coinage: CoinageLive | null;
  coinageBusy: boolean;
  coinageLastMs: number;
  /** Recent Coinage events window; scanned only once the Coinage page is opened. */
  coinageEvents: CoinageEventsWindow | null;
  coinageEventsStarted: boolean;
  /** Abort for the older-history (backwards) events scan, while one runs. */
  coinageEventsAbort: AbortController | null;
  coinageEventsProgress: string | null;
  /** Guards the forward (new blocks) events scan. */
  coinageTailBusy: boolean;
  page: "overview" | "trends" | "coinage" | "bulletin" | "live" | "history" | "stats";
  /** Bulletin chain: a separate, optional connection that never blocks the others. */
  bul: BulletinState;
  /** Last 30 days of snapshot rows (Overview growth + Bulletin upload totals). */
  snapRows: SnapshotRow[] | null;
  /** Trends page (snapshot history); independent of the RPC connection. */
  trends: TrendsView;
  /** Overview hero growth (people joined) from the last 30 days of snapshots. */
  growth: GrowthSummary | null;
  /** Overview "Recent activity" (last day / week) from the same snapshots. */
  activity: RecentActivity | null;
  /** Per-table collapse/filter state, keyed by table id; survives live re-renders. */
  tableUi: Map<string, { collapsed: boolean; filter: string }>;
  /** Colour theme preference (persisted); "system" follows the OS. */
  theme: ThemePref;
}

const state: AppState = {
  endpoints: loadEndpoints(),
  conns: null,
  people: null,
  assetHub: null,
  history: null,
  historyAcc: null,
  subs: [],
  peopleBusy: false,
  ahBusy: false,
  historyAbort: null,
  historyStarted: false,
  stats: null,
  statsResult: null,
  statsBusy: false,
  statsAbort: null,
  statsAutoStarted: false,
  statsLastSync: 0,
  overview: null,
  overviewBusy: false,
  coinageSummary: null,
  coinageSummaryBusy: false,
  peopleLastMs: 0,
  ahLastMs: 0,
  headP: null,
  headA: null,
  ahParaId: null,
  coinage: null,
  coinageBusy: false,
  coinageLastMs: 0,
  coinageEvents: null,
  coinageEventsStarted: false,
  coinageEventsAbort: null,
  coinageEventsProgress: null,
  coinageTailBusy: false,
  page: "overview",
  bul: freshBulletin({ status: "off" }),
  snapRows: null,
  trends: { range: "all", ranges: rangesFor(30), status: "idle", result: null, model: null, error: null, nowMs: Date.now(), repo: null },
  growth: null,
  activity: null,
  tableUi: new Map(),
  theme: loadTheme(),
};

// Apply the stored theme before the first paint, so a dark-theme reload never
// flashes the light palette.
applyTheme(state.theme);

const app = document.querySelector<HTMLDivElement>("#app")!;

/** The three theme choices, in the order they appear in the header. */
const THEME_OPTIONS: Array<{ value: ThemePref; label: string; icon: string; title: string }> = [
  { value: "system", label: "Auto", icon: "◐", title: "Follow the operating system" },
  { value: "light", label: "Light", icon: "☀", title: "Always light" },
  { value: "dark", label: "Dark", icon: "☾", title: "Always dark" },
];

/** One-line page intros, shown under each page title. */
const PAGE_HEADS: Record<string, { title: string; lede: string }> = {
  coinage: { title: "Coinage", lede: "Anonymous cash on the People chain: instances, denominations, recyclers, unload tokens and recent events. Re-read every 30 seconds while this page is open." },
  live: { title: "Ring propagation", lede: "Every ring root on People and what Asset Hub has received, and what is still in transit. Re-read every 30 seconds while this page is open (the Overview checks the filling rings on every block)." },
  history: { title: "Propagation history", lede: "Every block in the window, both chains: register → ring built (People) → received (Asset Hub), with timings. Scanned only on request: opening this page loads the last 10 minutes." },
  stats: { title: "Summit stats", lede: "Usage statistics accumulated from the summit start to the chain tip. Summit network only." },
};

function pageHead(id: keyof typeof PAGE_HEADS): string {
  const h = PAGE_HEADS[id];
  return `<div class="page-head"><div><h2 class="page-title">${h.title}</h2><p class="page-lede">${h.lede}</p></div></div>`;
}

function shell(): string {
  const presetOptions = PRESETS.map((p) => `<option value="${p.name}">${p.name}</option>`).join("");
  return `
  <header class="top">
    <div class="top-inner">
      <a class="brand" href="#overview" title="Polkadot People — a community dashboard, not an official Polkadot site.">
        <span class="brand-mark" aria-hidden="true"><span></span></span>
        <span class="brand-text"><span class="brand-name">Polkadot People</span><span class="brand-tag">community dashboard · read-only</span></span>
      </a>
      <button type="button" class="conn-toggle" id="conn-toggle" aria-expanded="false" aria-controls="conn-drawer" title="Show or edit the two RPC endpoints. Ring roots built on People are notified to Asset Hub over XCM; the line animates while live blocks arrive.">
        <span class="pipeline" id="pipeline">
          <span class="pipe-node pipe-people"><i></i>People</span>
          <span class="link-line" aria-hidden="true"></span>
          <span class="pipe-node pipe-ah"><i></i>Asset Hub</span>
        </span>
        <span class="conn-caret" aria-hidden="true">▾</span>
      </button>
      <div class="top-tools">
        <label class="preset-pick" title="Switch the People + Asset Hub endpoint pair. Choose a preset, or open the endpoints panel for a custom network."><span class="preset-label">Network</span>
          <select id="preset"><option value="">custom</option>${presetOptions}</select>
        </label>
        <div class="theme-pick" role="group" aria-label="Colour theme" title="Colour theme. 'Auto' follows your operating system; Light and Dark pin it.">
          ${THEME_OPTIONS.map(
            (t) =>
              `<button type="button" class="theme-opt" data-theme-opt="${t.value}" aria-pressed="false" title="${t.title}"><span aria-hidden="true">${t.icon}</span><span class="visually-hidden">${t.label}</span></button>`,
          ).join("")}
        </div>
      </div>
    </div>
    <div class="conn-drawer hidden" id="conn-drawer">
      <label class="ep ep-people" title="People chain RPC (members pallet + members-notifier). Rings are built here."><span class="ep-name"><i></i>People chain RPC</span><input id="ep-people" value="${escapeHtml(state.endpoints.people)}" placeholder="wss://…" spellcheck="false" /></label>
      <span class="ep-arrow" aria-hidden="true" title="Ring roots built on People are notified to Asset Hub over XCM.">ring roots →</span>
      <label class="ep ep-ah" title="Asset Hub chain RPC (members-subscriber). Ring roots are received here."><span class="ep-name"><i></i>Asset Hub RPC</span><input id="ep-ah" value="${escapeHtml(state.endpoints.assetHub)}" placeholder="wss://…" spellcheck="false" /></label>
      <label class="ep ep-bulletin" title="Bulletin chain RPC (optional). Feeds only the Bulletin page and its Overview tiles; leave empty to skip. If it is unreachable, the other pages are unaffected."><span class="ep-name"><i></i>Bulletin RPC <small>optional</small></span><input id="ep-bulletin" value="${escapeHtml(state.endpoints.bulletin ?? "")}" placeholder="wss://… (empty = off)" spellcheck="false" /></label>
      <button id="connect" title="Connect to both endpoints and start live subscriptions. Pages then update on every finalized block — no manual refresh.">Connect</button>
      <p class="drawer-note" id="rpc-meter" title="Every JSON-RPC request and byte this tab has exchanged with each endpoint since it connected (including subscriptions and the runtime metadata download). Only the open page reads storage.">RPC use this session: not connected</p>
      <p class="drawer-note hidden" id="runtime-chip"></p>
    </div>
  </header>
  <div class="tabbar">
    <div class="tabbar-inner">
      <nav class="tabs" aria-label="Pages">
        <button class="tab active" data-page="overview" title="How many people have joined, and the health of the People chain and Asset Hub at a glance. Live.">Overview</button>
        <button class="tab" data-page="trends" title="Recent history (a rolling window, default 30 days) from hourly snapshots: people joined, rings, propagation lag, Coinage, PGAS.">Trends</button>
        <button class="tab" data-page="coinage" title="The Coinage pallet: anonymous coins, denominations, recyclers, unload tokens and recent events. Live.">Coinage</button>
        <button class="tab" data-page="bulletin" title="The Bulletin chain, Polkadot's file-storage chain: settings, recent uploads, lookups and where storage allowances come from. Separate, optional connection.">Bulletin</button>
        <button class="tab" data-page="live" title="Ring-root state on People and Asset Hub, read live on every finalized block, and what is still in transit between them.">Ring propagation</button>
        <button class="tab" data-page="history" title="Accurate full-block scan: register → ring built (People) → received on Asset Hub, with timings.">Propagation history</button>
        <button class="tab hidden" data-page="stats" id="stats-tab" title="Summit usage statistics, accumulated from the start of the summit (2026-06-18 09:00 CET) to the chain tip. Summit network only.">Stats</button>
      </nav>
      <div class="tabbar-status">
        <div id="status" class="status"></div>
      </div>
    </div>
  </div>
  <main>
    <div id="overview-page" class="page">
      <div id="overview-root"><div class="empty-state big">Connecting…</div></div>
    </div>
    <div id="trends-page" class="page hidden">
      <div id="trends-root"></div>
    </div>
    <div id="coinage-page" class="page hidden">
      ${pageHead("coinage")}
      <div id="coinage-root"></div>
      <div id="coinage-events"></div>
    </div>
    <div id="bulletin-page" class="page hidden">
      <div id="bulletin-root"></div>
    </div>
    <div id="live-page" class="page hidden">
      ${pageHead("live")}
      <div class="grid">
        <div id="people"></div>
        <div id="ah"></div>
      </div>
      <div id="intransit"></div>
    </div>
    <div id="history-page" class="page hidden">
      ${pageHead("history")}
      <div class="hist-toolbar">
        <span class="hist-load-label" title="Each button scans that much more history, going further into the past, and keeps what's already loaded. Opening this page loads the last 10 minutes; nothing is scanned before you open it. Every block in the range is read on both chains (accurate, not fast); blocks already in the local cache are replayed without a network read.">Load older</span>
        <span class="btn-group">
        <button class="load-history" data-window="60000" title="Scan 1 more minute of older history.">+1m</button>
        <button class="load-history" data-window="600000" title="Scan 10 more minutes of older history.">+10m</button>
        <button class="load-history" data-window="3600000" title="Scan 1 more hour of older history.">+1h</button>
        <button class="load-history" data-window="21600000" title="Scan 6 more hours of older history.">+6h</button>
        <button class="load-history" data-window="86400000" title="Scan 1 more day of older history.">+1d</button>
        <button class="load-history" data-window="604800000" title="Scan 1 more week of older history. This reads every block on both chains over a week (~300k blocks/chain) and can take a long while — use Stop to cancel.">+1w</button>
        </span>
        <button id="stop-history" class="hidden" title="Abort the in-progress history scan.">Stop</button>
        <span id="progress" class="progress hidden"></span>
        <span class="toolbar-gap"></span>
        <span id="cache-stat" class="cache-stat" title="Local IndexedDB cache of scanned blocks, keyed per chain (genesis). Blocks already cached are replayed from disk instead of re-querying the chain, so re-loading an overlapping range is instant. 'blocks' is how many blocks are cached across all networks; size is an approximate, origin-wide figure reported by the browser.">cache: …</span>
        <span class="btn-group">
        <button id="export-cache" title="Download the whole local block cache (all networks) as a JSON file you can share.">Export</button>
        <button id="import-cache" title="Merge a previously exported cache JSON into your local cache. Only finalized (immutable) blocks are cached, so merging never conflicts. A file from a different schema version is rejected.">Import</button>
        </span>
        <input id="cache-file" type="file" accept="application/json,.json" class="hidden" />
        <button id="clear-cache" title="Delete the entire local block cache (IndexedDB) for all networks. The next scan re-fetches from the chain.">Clear cache</button>
      </div>
      <div id="history-root"></div>
    </div>
    <div id="stats-page" class="page hidden">
      ${pageHead("stats")}
      <div class="hist-toolbar">
        <button id="refresh-stats" title="Clear the stats cache and re-scan the whole summit window from chain — a full fresh reload (slower, but guarantees every chart is current and in sync).">Refresh</button>
        <span id="stats-progress" class="progress hidden"></span>
      </div>
      <div id="stats-root"></div>
    </div>
  </main>
  <footer>
    <div class="footer-inner">
      <p><b>Polkadot People</b> is a community dashboard: read-only, no transactions are ever signed or submitted. It is not an official Polkadot or Parity site.</p>
      <p>Overview, Coinage and Ring propagation subscribe to each chain's finalized-block stream. Propagation history scans every
      block in the window on both chains (accurate, not fast) and reconstructs: register (People) → ring
      built (People) → received (Asset Hub). Trends read hourly snapshots published to the repository's <code>data</code> branch.</p>
    </div>
  </footer>
  <div id="chart-modal" class="modal hidden" role="dialog" aria-modal="true" aria-label="Propagation times, full screen">
    <div class="modal-bar">
      <span class="modal-title">Propagation times over scanned window</span>
      <button id="chart-modal-reset" title="Reset pan/zoom to fit all data">reset zoom</button>
      <button id="chart-modal-close" title="Close (Esc)">✕ close</button>
    </div>
    <div class="modal-canvas-wrap"><canvas id="chart-modal-canvas"></canvas></div>
  </div>
  <div id="stats-chart-modal" class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="stats-chart-title">
    <div class="modal-bar">
      <span class="modal-title" id="stats-chart-title">Chart</span>
      <button id="stats-chart-reset" title="Reset pan/zoom to fit all data">reset zoom</button>
      <button id="stats-chart-close" title="Close (Esc)">✕ close</button>
    </div>
    <div class="modal-canvas-wrap"><canvas id="stats-chart-canvas"></canvas></div>
  </div>`;
}

function setStatus(msg: string, kind: "" | "ok" | "bad" = ""): void {
  const el = document.querySelector<HTMLDivElement>("#status")!;
  el.className = `status ${kind}`;
  el.textContent = msg;
}

/** Apply a theme preference: persist it, reflect it on <html>, light up the matching
 *  header button, and redraw the charts (Chart.js bakes colours in at draw time, so
 *  it cannot pick up the new CSS variables on its own). */
function setTheme(t: ThemePref): void {
  state.theme = t;
  saveTheme(t);
  applyTheme(t);
  for (const b of document.querySelectorAll<HTMLElement>(".theme-opt")) {
    const on = b.getAttribute("data-theme-opt") === t;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  }
  redrawAllCharts();
}

/** Name the pallets the connected People runtime does not carry, so the sections that
 *  read them read as "unavailable here" rather than silently empty. */
function setRuntimeChip(conns: Connections | null): void {
  const el = document.querySelector<HTMLDivElement>("#runtime-chip")!;
  const absent = conns ? missingPallets(conns.people.features) : [];
  if (!conns || absent.length === 0) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.classList.remove("hidden");
  el.title = "These pallets exist only on the paseo-next runtime. Nothing on these pages reads them on this network; they are listed for completeness.";
  el.textContent = `Runtime: ${conns.people.features.family}; ${absent.join(", ")} are not deployed here (expected on Polkadot).`;
}

function fmtKB(b: number): string {
  return b < 1_000_000 ? `${Math.round(b / 1000)} kB` : `${(b / 1_000_000).toFixed(1)} MB`;
}

/** The drawer's running total of RPC traffic per endpoint (refreshed with the status). */
function renderMeter(): void {
  const el = document.querySelector<HTMLElement>("#rpc-meter");
  if (!el || !state.conns) return;
  const part = (name: string, m: { requests: number; bytesIn: number } | null | undefined) =>
    m ? `${name} ${m.requests.toLocaleString("en-US")} requests · ${fmtKB(m.bytesIn)}` : "";
  el.textContent = `RPC use this session — ${[
    part("People", state.conns.people.meter),
    part("Asset Hub", state.conns.assetHub.meter),
    part("Bulletin", bulletinConn()?.meter),
  ]
    .filter(Boolean)
    .join(" · ")}`;
}

/** The header pipeline's link between the two chains: animating while live blocks
 *  arrive, red once a chain read or subscription has failed, plain otherwise. */
function setDrawer(open: boolean): void {
  document.querySelector("#conn-drawer")!.classList.toggle("hidden", !open);
  document.querySelector("#conn-toggle")!.setAttribute("aria-expanded", String(open));
}

function setLink(kind: "idle" | "live" | "down"): void {
  const el = document.querySelector<HTMLDivElement>("#pipeline")!;
  el.classList.toggle("live", kind === "live");
  el.classList.toggle("down", kind === "down");
}

function setProgress(p: Progress | null): void {
  const el = document.querySelector<HTMLDivElement>("#progress")!;
  if (!p) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.classList.remove("hidden");
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  el.textContent = `${p.phase}… ${p.done}/${p.total} (${pct}%) · ${p.events} events`;
}

// ---------- Deep links ----------
//
// The URL hash is `#<page>[/<section>][?net=<preset>&range=<trends range>]`, e.g.
// `#trends?net=polkadot&range=7d` or `#overview/chains?net=paseo-next`, so a view can
// be shared. Old links (`#live`, `#history`, plain `#trends`) still work; a link
// without `net` keeps whatever network this browser last used.

interface HashState {
  page: AppState["page"];
  section: string | null;
  params: URLSearchParams;
}

function parseHash(): HashState {
  const raw = location.hash.replace(/^#/, "");
  const [path, query = ""] = raw.split("?");
  const [h, section = null] = path.split("/");
  const params = new URLSearchParams(query);
  const page: AppState["page"] =
    h === "trends" || h === "coinage" || h === "bulletin" || h === "live" || h === "history"
      ? h
      : h === "stats" && isSummit(state.endpoints)
        ? "stats"
        : "overview";
  return { page, section, params };
}

/** The active tab, read from the URL hash (so a reload restores it). */
function pageFromHash(): AppState["page"] {
  return parseHash().page;
}

/** Rewrite the hash for the current view (no history entry): page, network, and the
 *  Trends range when on Trends. Keeps a section anchor only when asked to. */
function writeHash(section: string | null = null): void {
  const params = new URLSearchParams();
  const preset = presetFor(state.endpoints);
  if (preset) params.set("net", preset.name);
  if (state.page === "trends") params.set("range", state.trends.range);
  const q = params.toString();
  const h = `#${state.page}${section ? `/${section}` : ""}${q ? `?${q}` : ""}`;
  if (location.hash !== h) history.replaceState(null, "", h);
  const titles: Record<AppState["page"], string> = {
    overview: "Overview",
    trends: "Trends",
    coinage: "Coinage",
    bulletin: "Bulletin",
    live: "Ring propagation",
    history: "Propagation history",
    stats: "Summit stats",
  };
  document.title = `${titles[state.page]} · Polkadot People${preset && preset.name !== "polkadot" ? ` (${preset.name})` : ""}`;
}

/** Apply a `net=` deep link: switch to that preset (and connect) when it differs. */
function applyNetParam(params: URLSearchParams, connectNow: boolean): void {
  const preset = PRESETS.find((p) => p.name === params.get("net"));
  if (!preset || presetFor(state.endpoints)?.name === preset.name) return;
  state.endpoints = { people: preset.people, assetHub: preset.assetHub, bulletin: preset.bulletin ?? "" };
  document.querySelector<HTMLInputElement>("#ep-people")!.value = preset.people;
  document.querySelector<HTMLInputElement>("#ep-ah")!.value = preset.assetHub;
  document.querySelector<HTMLInputElement>("#ep-bulletin")!.value = preset.bulletin ?? "";
  document.querySelector<HTMLSelectElement>("#preset")!.value = preset.name;
  if (connectNow) void doConnect();
}

function setPage(page: AppState["page"]): void {
  state.page = page;
  for (const pg of ["overview", "trends", "coinage", "bulletin", "live", "history", "stats"] as const)
    document.querySelector(`#${pg}-page`)!.classList.toggle("hidden", pg !== page);
  for (const t of document.querySelectorAll<HTMLElement>(".tab")) {
    const on = t.getAttribute("data-page") === page;
    t.classList.toggle("active", on);
    if (on) t.setAttribute("aria-current", "page");
    else t.removeAttribute("aria-current");
  }
  // Reflect the tab (and network) in the URL (no history entry) so reloading restores it.
  writeHash();
  // Chart.js can't measure the canvas while its tab is hidden; fix up on reveal.
  if (page === "history") {
    resizeTimingChart();
    startHistory();
  }
  // Bring the newly visible page's live figures up to date straight away.
  if (state.conns) refreshForPage(state.conns, true);
  if (page === "stats") redrawStatsCharts();
  // Overview / Coinage only re-render while visible, so bring them up to date on reveal.
  if (page === "overview") renderOverviewSection();
  if (page === "trends") {
    if (state.trends.status === "idle") void loadTrends(state.trends.range);
    else renderTrendsSection();
  }
  if (page === "coinage") {
    renderCoinageSection();
    startCoinageEvents();
  }
  if (page === "bulletin") {
    renderBulletinSection();
    startBulletinRecent();
  }
}

/** True if a table-search input inside `containerSel` currently has focus.
 *  We skip live re-rendering that container so typing a filter isn't interrupted. */
function searchFocusedIn(containerSel: string): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !active.classList.contains("table-search")) return false;
  return !!active.closest(containerSel);
}

function renderPeople(): void {
  if (searchFocusedIn("#people")) return;
  if (state.people) {
    const el = document.querySelector("#people")!;
    el.innerHTML = renderPeopleLive(state.people, papiConsoleUrl(state.endpoints.people), state.ahParaId);
    applyTables(el);
  }
  renderInTransitIfReady();
}
function renderAh(): void {
  if (searchFocusedIn("#ah")) return;
  if (state.assetHub) {
    const el = document.querySelector("#ah")!;
    el.innerHTML = renderAhLive(state.assetHub, papiConsoleUrl(state.endpoints.assetHub));
    applyTables(el);
  }
  renderInTransitIfReady();
}
function renderInTransitIfReady(): void {
  if (!state.people || !state.assetHub) return;
  if (searchFocusedIn("#intransit")) return;
  const live = { people: state.people, assetHub: state.assetHub, fetchedAt: Date.now() };
  const el = document.querySelector("#intransit")!;
  el.innerHTML = renderInTransit(computeInTransit(live));
  applyTables(el);
}

// ---------- Collapsible / searchable tables ----------

function tableState(id: string) {
  let s = state.tableUi.get(id);
  if (!s) {
    s = { collapsed: false, filter: "" };
    state.tableUi.set(id, s);
  }
  return s;
}

/** Show/hide rows by the `data-ident` attribute and update the count badge. */
function filterTable(tbl: Element, query: string): void {
  const q = query.trim().toLowerCase();
  let total = 0;
  let shown = 0;
  for (const row of tbl.querySelectorAll<HTMLTableRowElement>("tbody tr")) {
    const ident = row.getAttribute("data-ident");
    if (ident === null) continue; // skip the "no data" placeholder row
    total++;
    const match = q === "" || ident.includes(q);
    row.style.display = match ? "" : "none";
    if (match) shown++;
  }
  const count = tbl.querySelector(".tbl-count");
  if (count) count.textContent = q === "" ? `${total}` : `${shown} / ${total}`;
}

/** Re-apply persisted collapse + filter state to every table inside `root`. */
function applyTables(root: ParentNode): void {
  for (const tbl of root.querySelectorAll<HTMLElement>(".tbl")) {
    const id = tbl.getAttribute("data-table-id");
    if (!id) continue;
    const st = tableState(id);
    tbl.classList.toggle("collapsed", st.collapsed);
    const input = tbl.querySelector<HTMLInputElement>(".table-search");
    if (input && input.value !== st.filter) input.value = st.filter;
    filterTable(tbl, st.filter);
  }
}

function liveStatus(): void {
  const p = state.headP !== null ? `People #${state.headP.toLocaleString("en-US")}` : "People …";
  const a = state.headA !== null ? `AH #${state.headA.toLocaleString("en-US")}` : "AH …";
  setStatus(`Live · ${p} · ${a} · ${new Date().toLocaleTimeString(undefined, { hour12: false })}`, "ok");
  // One heartbeat on the status dot per update (restart the CSS animation).
  const el = document.querySelector<HTMLDivElement>("#status")!;
  void el.offsetWidth;
  el.classList.add("beat");
  setLink("live");
  renderMeter();
}

function renderHistorySection(): void {
  // Don't wipe a history search box mid-type during progressive updates.
  if (searchFocusedIn("#history-page")) return;
  const el = document.querySelector("#history-root")!;
  el.innerHTML = state.history ? renderHistory(state.history, state.endpoints) : "";
  applyTables(el);
  // The chart is a canvas hydrated by Chart.js, so it must be (re)drawn after the
  // panel's innerHTML is swapped in (or torn down when there's no history).
  drawTimingChart(el, state.history);
}

/** Redraw every chart on the page. Chart.js resolves colours from CSS variables once,
 *  at construction, so a theme change needs an explicit rebuild — nothing else does. */
function redrawAllCharts(): void {
  renderHistorySection();
  if (state.statsResult) redrawStatsCharts();
  renderTrendsSection();
}

// ---------- Trends page + Overview growth (snapshot store) ----------

const SNAPSHOT_ENV = (import.meta as unknown as { env?: Record<string, string | boolean | undefined> }).env ?? {};
const REPO = typeof SNAPSHOT_ENV.VITE_GITHUB_REPOSITORY === "string" && SNAPSHOT_ENV.VITE_GITHUB_REPOSITORY ? SNAPSHOT_ENV.VITE_GITHUB_REPOSITORY : null;
/** `?snapshots=<base url>` points the client at another snapshot store (testing, mirrors). */
const SNAPSHOT_OVERRIDE = new URLSearchParams(location.search).get("snapshots");
const snapshotBase = (): { baseUrl?: string } => (SNAPSHOT_OVERRIDE ? { baseUrl: SNAPSHOT_OVERRIDE } : {});

function renderTrendsSection(): void {
  if (state.page !== "trends") return;
  const el = document.querySelector("#trends-root")!;
  state.trends.nowMs = Date.now();
  state.trends.repo = REPO;
  // Keep an open data table open across re-renders.
  const open = [...el.querySelectorAll<HTMLElement>("[data-trend-card] details[open]")].map((d) =>
    d.closest<HTMLElement>("[data-trend-card]")!.getAttribute("data-trend-card"),
  );
  el.innerHTML = renderTrends(state.trends);
  for (const id of open) el.querySelector(`[data-trend-card="${id}"] details`)?.setAttribute("open", "");
  drawTrendCharts(el, state.trends.model);
}

let trendsSeq = 0;
async function loadTrends(range: RangeKey): Promise<void> {
  const seq = ++trendsSeq;
  const t = state.trends;
  t.range = range;
  t.status = "loading";
  if (state.page === "trends") writeHash();
  renderTrendsSection();
  try {
    // The range options follow the store's retention (index.json); an option that no
    // longer exists (retention lowered) falls back to everything stored.
    const index = await fetchSnapshotIndex(snapshotBase());
    t.ranges = rangesFor(index.retentionDays);
    const spec = t.ranges.find((r) => r.key === range) ?? t.ranges[t.ranges.length - 1];
    t.range = spec.key;
    const now = Date.now();
    const res = await fetchSnapshotsDetailed({
      ...snapshotBase(),
      from: spec.ms === null ? undefined : now - spec.ms,
      to: now,
    });
    if (seq !== trendsSeq) return;
    if (!res.index.rows) {
      t.status = "empty";
      t.result = null;
      t.model = null;
    } else {
      t.status = "ready";
      t.result = res;
      t.model = buildTrends(res.rows);
    }
    t.error = null;
  } catch (e) {
    if (seq !== trendsSeq) return;
    if (e instanceof SnapshotsUnavailableError) {
      t.status = "empty";
      t.model = null;
      t.result = null;
    } else t.status = "error";
    t.error = (e as Error).message;
  }
  renderTrendsSection();
}

/** Overview hero: people-joined growth over the last 30 days of hourly snapshots (or
 *  the whole store, when it keeps less). Silent on failure — the hero shows no sparkline. */
async function loadGrowth(): Promise<void> {
  try {
    const rows = (await fetchSnapshotsDetailed({ ...snapshotBase(), from: Date.now() - 30 * 86_400_000 })).rows;
    state.snapRows = rows;
  } catch {
    state.snapRows = null;
  }
  applySnapshotsToOverview();
}

/** The snapshots describe Polkadot mainnet only, so the Overview uses them (hero
 *  sparkline and deltas, recent activity, coins held) only on the polkadot preset —
 *  never as a stand-in for another network's numbers. */
function snapshotsMatchNetwork(): boolean {
  return presetFor(state.endpoints)?.name === "polkadot";
}

function applySnapshotsToOverview(): void {
  const rows = snapshotsMatchNetwork() ? state.snapRows : null;
  state.growth = rows ? growthSummary(rows) : null;
  state.activity = rows ? recentActivity(rows) : null;
  renderOverviewSection();
  renderBulletinSection();
}

/** Open the full-screen chart modal with a snapshot of the current history. */
function openChartModal(): void {
  if (!state.history) {
    setStatus("No history loaded yet — run a scan first.", "bad");
    return;
  }
  const modal = document.querySelector<HTMLDivElement>("#chart-modal")!;
  modal.classList.remove("hidden");
  // Draw after the modal is visible so Chart.js can measure the now-sized canvas.
  const canvas = document.querySelector<HTMLCanvasElement>("#chart-modal-canvas")!;
  openTimingChartModal(canvas, state.history);
}

function fmtBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${Math.round(b / 1024)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
  return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** Refresh the cache stat readout in the History toolbar (block count + ≈ size). */
async function refreshCacheStat(): Promise<void> {
  const el = document.querySelector<HTMLSpanElement>("#cache-stat");
  if (!el) return;
  try {
    const s = await cacheStats();
    if (!s.available) {
      el.textContent = "cache: unavailable";
      return;
    }
    const size = s.bytes != null ? ` · ≈${fmtBytes(s.bytes)}` : "";
    el.textContent = `cache: ${s.blocks.toLocaleString()} blocks${size}`;
  } catch {
    el.textContent = "cache: unavailable";
  }
}

function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Trigger a client-side download of CSV text (with a UTF-8 BOM so Excel reads hex/labels). */
function downloadCsv(filename: string, content: string): void {
  downloadBlob(filename, new Blob(["﻿" + content], { type: "text/csv;charset=utf-8;" }));
}

function downloadJson(filename: string, obj: unknown): void {
  downloadBlob(filename, new Blob([JSON.stringify(obj)], { type: "application/json" }));
}

// ---------- Summit Stats page ----------

function setStatsProgress(p: StatsProgress | null): void {
  const el = document.querySelector<HTMLDivElement>("#stats-progress")!;
  if (!p) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.classList.remove("hidden");
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  el.textContent = `${p.phase}… ${p.done}/${p.total} (${pct}%)`;
}

/** (Re)draw all metric charts from the current result (after innerHTML swaps or tab reveal). */
function redrawStatsCharts(): void {
  if (!state.statsResult) return;
  const el = document.querySelector("#stats-root")!;
  const startMs = state.statsResult.startMs;
  for (const m of state.statsResult.metrics) drawMetricChart(el, m, startMs);
  drawFlowChart(el, "count", state.statsResult.recyclerFlow, startMs);
  drawFlowChart(el, "value", state.statsResult.recyclerFlow, startMs);
}

/** Human title for a stats chart key (for the full-screen modal header). */
function statsChartTitle(key: string): string {
  if (key === "flow:count") return "Recycler flow — event count";
  if (key === "flow:value") return "Recycler flow — value (CASH)";
  const mk = key.replace(/^metric:/, "");
  return state.statsResult?.metrics.find((m) => m.key === mk)?.label ?? "Chart";
}

function renderStatsSection(): void {
  if (searchFocusedIn("#stats-page")) return;
  const el = document.querySelector("#stats-root")!;
  if (!state.statsResult) {
    el.innerHTML = "";
    destroyMetricCharts();
    return;
  }
  el.innerHTML = renderStats(state.statsResult);
  redrawStatsCharts();
}

/** Show/hide the summit-only Stats tab; bounce off the page if it's no longer summit. */
function updateStatsTab(): void {
  const summit = isSummit(state.endpoints);
  document.querySelector("#stats-tab")!.classList.toggle("hidden", !summit);
  if (!summit && state.page === "stats") setPage("overview");
}

/** Scan the summit window and render. `full` re-scans from scratch (cache replays the
 *  unchanged part); otherwise it extends the existing scan to the new tip (live update). */
async function doLoadStats(full: boolean): Promise<void> {
  if (!state.conns || !isSummit(state.endpoints)) return;
  if (state.statsBusy) return;
  state.statsBusy = true;
  const conns = state.conns;
  const abort = new AbortController();
  state.statsAbort = abort;
  const btn = document.querySelector<HTMLButtonElement>("#refresh-stats")!;
  if (full) btn.disabled = true;
  try {
    const prev = full ? null : state.stats;
    if (full) {
      state.stats = null;
      state.statsResult = null;
      renderStatsSection();
    }
    // Progressive render only matters for the long first (uncached) scan.
    const onPartial = full
      ? (s: StatsState) => {
          state.stats = s;
          state.statsResult = deriveStats(s, true);
          renderStatsSection();
        }
      : undefined;
    const next = await syncStats(
      conns,
      prev,
      full ? setStatsProgress : () => {},
      abort.signal,
      Date.now(),
      onPartial,
    );
    state.stats = next;
    state.statsResult = deriveStats(next, false);
    renderStatsSection();
    state.statsLastSync = Date.now();
  } catch (e) {
    if ((e as Error).name !== "AbortError")
      setStatus(`Stats scan failed: ${(e as Error).message}`, "bad");
  } finally {
    state.statsBusy = false;
    state.statsAbort = null;
    if (full) setStatsProgress(null);
    btn.disabled = false;
  }
}

/** Extend the stats scan to the new tip on a finalized block, throttled. */
function maybeSyncStatsLive(): void {
  if (!isSummit(state.endpoints) || !state.stats || state.statsBusy) return;
  if (Date.now() - state.statsLastSync < 6000) return;
  void doLoadStats(false);
}

// ---------- Overview page ----------

function renderOverviewSection(): void {
  if (state.page !== "overview") return;
  if (searchFocusedIn("#overview-page")) return;
  if (!state.conns && !state.overview && !state.growth) return;
  const el = document.querySelector("#overview-root")!;
  const rows = snapshotsMatchNetwork() ? state.snapRows : null;
  el.innerHTML = renderOverview({
    extras: state.overview,
    coinage: state.coinageSummary,
    growth: state.growth,
    activity: state.activity,
    latestRow: rows && rows.length ? rows[rows.length - 1] : null,
    bulletin: state.bul.link.status === "ready" ? { chain: state.bul.chain, buckets: bulletinSnapBuckets() } : null,
    bulletinLink: state.bul.link.status,
    endpoints: state.endpoints,
    nowMs: Date.now(),
  });
  applyTables(el);
}

/** Re-read the Overview's figures: a fixed handful of O(1) reads per chain. */
function refreshOverview(conns: Connections): void {
  if (state.overviewBusy) return;
  state.overviewBusy = true;
  fetchOverviewExtras(conns)
    .then((x) => {
      if (state.conns !== conns) return; // reconnected meanwhile
      state.overview = x;
      renderOverviewSection();
    })
    .catch((e) => setStatus(`Overview read failed: ${(e as Error).message}`, "bad"))
    .finally(() => {
      state.overviewBusy = false;
    });
}

/** Overview Coinage figure (coins waiting in recyclers), every few minutes. */
function refreshCoinageSummary(conns: Connections): void {
  const last = state.coinageSummary?.readAtMs ?? 0;
  if (state.coinageSummaryBusy || Date.now() - last < COINAGE_SUMMARY_REFRESH_MS) return;
  state.coinageSummaryBusy = true;
  fetchCoinageSummary(conns.people)
    .then((c) => {
      if (state.conns !== conns) return;
      state.coinageSummary = c;
      renderOverviewSection();
    })
    .catch((e) => setStatus(`Coinage read failed: ${(e as Error).message}`, "bad"))
    .finally(() => {
      state.coinageSummaryBusy = false;
    });
}

// ---------- Coinage page ----------

/** Coinage page state is re-read at most this often, and only while the page is open
 *  (it reads every recycler ring and, when there are few, every coin). */
const COINAGE_REFRESH_MS = 30_000;
/** The Overview's coins-waiting figure is re-read at most this often. */
const COINAGE_SUMMARY_REFRESH_MS = 5 * 60_000;
/** Default recent-events window (scanned when the Coinage page is first opened), and the
 *  chunk size the scan renders progressively in. +1h / +6h extend it on request. */
const COINAGE_EVENTS_WINDOW_MS = 3_600_000;
const COINAGE_EVENTS_CHUNK = 600;

function renderCoinageSection(): void {
  if (state.page !== "coinage") return;
  if (searchFocusedIn("#coinage-root")) return;
  const el = document.querySelector("#coinage-root")!;
  el.innerHTML = state.coinage
    ? renderCoinage(state.coinage, Date.now())
    : state.conns
      ? `<div class="empty-state big">Reading Coinage state…</div>`
      : "";
  applyTables(el);
  renderCoinageEventsSection();
}

function renderCoinageEventsSection(): void {
  if (state.page !== "coinage") return;
  if (searchFocusedIn("#coinage-events")) return;
  const el = document.querySelector("#coinage-events")!;
  el.innerHTML = state.coinageEventsStarted
    ? renderCoinageEvents(
        { window: state.coinageEvents, progress: state.coinageEventsProgress },
        state.coinage,
        state.endpoints.people,
      )
    : "";
  applyTables(el);
  // Older-scan buttons are disabled while a backwards scan runs.
  for (const b of el.querySelectorAll<HTMLButtonElement>(".coinage-older")) b.disabled = !!state.coinageEventsAbort;
}

function refreshCoinage(conns: Connections): void {
  if (state.coinageBusy || Date.now() - state.coinageLastMs < COINAGE_REFRESH_MS) return;
  state.coinageBusy = true;
  state.coinageLastMs = Date.now();
  fetchCoinage(conns.people, conns.assetHub)
    .then((c) => {
      if (state.conns !== conns) return;
      state.coinage = c;
      state.coinageLastMs = Date.now();
      renderCoinageSection();
      void extendCoinageEventsToTip(conns, c.finalized);
    })
    .catch((e) => setStatus(`Coinage read failed: ${(e as Error).message}`, "bad"))
    .finally(() => {
      state.coinageBusy = false;
    });
}

/** Merge a scanned block range into the events window (kept newest first). Ranges
 *  never overlap: older scans go below `fromBlock`, tail scans above `toBlock`. */
function mergeCoinageEvents(
  from: number,
  to: number,
  r: { events: CoinageEventsWindow["events"]; failed: number[] },
): void {
  const w = state.coinageEvents;
  if (!w) {
    state.coinageEvents = { fromBlock: from, toBlock: to, fromTimeMs: null, toTimeMs: null, ...r };
    return;
  }
  w.events = [...w.events, ...r.events].sort((a, b) => b.block - a.block);
  w.failed = [...w.failed, ...r.failed].sort((a, b) => a - b);
  w.fromBlock = Math.min(w.fromBlock, from);
  w.toBlock = Math.max(w.toBlock, to);
}

async function refreshCoinageWindowTimes(conns: Connections): Promise<void> {
  const w = state.coinageEvents;
  if (!w) return;
  const [f, t] = await Promise.all([
    peopleBlockTime(conns.people, w.fromBlock).catch(() => null),
    peopleBlockTime(conns.people, w.toBlock).catch(() => null),
  ]);
  if (state.coinageEvents !== w) return;
  w.fromTimeMs = f;
  w.toTimeMs = t;
}

/** Scan `windowMs` of People blocks below the current window (or below the tip on the
 *  first run), newest chunk first, re-rendering after every chunk. */
async function scanCoinageOlder(windowMs: number): Promise<void> {
  const conns = state.conns;
  if (!conns || state.coinageEventsAbort) return;
  const abort = new AbortController();
  state.coinageEventsAbort = abort;
  try {
    const top = state.coinageEvents
      ? state.coinageEvents.fromBlock - 1
      : (await conns.people.client.getFinalizedBlock()).number;
    // First scan on this connection: probe the newest block before committing to
    // thousands of reads. Endpoints without historical-state RPCs fail every block
    // (after retries), which would otherwise take minutes to find out.
    if (!state.coinageEvents) {
      const probe = await scanCoinageEvents(conns.people, top, top, () => {}, abort.signal);
      if (state.conns !== conns) return;
      if (probe.failed.length) {
        state.coinageEvents = {
          fromBlock: top,
          toBlock: top,
          fromTimeMs: null,
          toTimeMs: null,
          events: [],
          failed: probe.failed,
          unreadable: true,
        };
        return;
      }
    }
    const count = await blocksForWindow(conns.people, top, windowMs);
    const floor = Math.max(1, top - count + 1);
    const total = (top - floor + 1).toLocaleString();
    let hi = top;
    while (hi >= floor) {
      if (abort.signal.aborted || state.conns !== conns) break;
      const lo = Math.max(floor, hi - COINAGE_EVENTS_CHUNK + 1);
      const done = top - hi;
      state.coinageEventsProgress = `Scanning People blocks… ${done.toLocaleString()}/${total}`;
      renderCoinageEventsSection();
      const r = await scanCoinageEvents(
        conns.people,
        lo,
        hi,
        (d) => {
          state.coinageEventsProgress = `Scanning People blocks… ${(done + d).toLocaleString()}/${total}`;
          const el = document.querySelector("#coinage-events .progress");
          if (el) el.textContent = state.coinageEventsProgress;
        },
        abort.signal,
      );
      if (state.conns !== conns) return;
      mergeCoinageEvents(lo, hi, r);
      await refreshCoinageWindowTimes(conns);
      renderCoinageEventsSection();
      hi = lo - 1;
    }
  } catch (e) {
    if ((e as Error).name !== "AbortError") setStatus(`Coinage events scan failed: ${(e as Error).message}`, "bad");
  } finally {
    if (state.coinageEventsAbort === abort) {
      state.coinageEventsAbort = null;
      state.coinageEventsProgress = null;
      renderCoinageEventsSection();
    }
  }
}

/** Keep the events window glued to the tip: scan blocks finalized since its top. */
async function extendCoinageEventsToTip(conns: Connections, head: number): Promise<void> {
  const w = state.coinageEvents;
  if (!w || w.unreadable || state.coinageTailBusy || head <= w.toBlock) return;
  state.coinageTailBusy = true;
  try {
    const from = w.toBlock + 1;
    const r = await scanCoinageEvents(conns.people, from, head, () => {}, new AbortController().signal);
    if (state.conns !== conns || state.coinageEvents !== w) return;
    mergeCoinageEvents(from, head, r);
    await refreshCoinageWindowTimes(conns);
    renderCoinageEventsSection();
  } catch {
    // Transient; the next refresh retries from the same top.
  } finally {
    state.coinageTailBusy = false;
  }
}

/** First visit to the Coinage page on this connection: scan the default window. */
function startCoinageEvents(): void {
  if (!state.conns || state.coinageEventsStarted) return;
  state.coinageEventsStarted = true;
  void scanCoinageOlder(COINAGE_EVENTS_WINDOW_MS);
}

function teardownSubs(): void {
  for (const s of state.subs) {
    try {
      s.unsubscribe();
    } catch {
      // already gone
    }
  }
  state.subs = [];
}

/** Ring propagation reads whole ring tables (every ring of every collection), so they
 *  run only while that page is open, and at most this often. */
const RING_TABLES_REFRESH_MS = 30_000;

function refreshPeopleTables(conns: Connections, force = false): void {
  if (state.peopleBusy || (!force && Date.now() - state.peopleLastMs < RING_TABLES_REFRESH_MS)) return;
  state.peopleBusy = true;
  state.peopleLastMs = Date.now();
  fetchPeopleLive(conns.people)
    .then((p) => {
      if (state.conns !== conns) return;
      state.people = p;
      renderPeople();
    })
    .catch((e) => {
      setLink("down");
      setStatus(`People read failed: ${(e as Error).message}`, "bad");
    })
    .finally(() => {
      state.peopleBusy = false;
    });
}

function refreshAhTables(conns: Connections, force = false): void {
  if (state.ahBusy || (!force && Date.now() - state.ahLastMs < RING_TABLES_REFRESH_MS)) return;
  state.ahBusy = true;
  state.ahLastMs = Date.now();
  fetchAhLive(conns.assetHub)
    .then((a) => {
      if (state.conns !== conns) return;
      state.assetHub = a;
      renderAh();
    })
    .catch((e) => {
      setLink("down");
      setStatus(`AH read failed: ${(e as Error).message}`, "bad");
    })
    .finally(() => {
      state.ahBusy = false;
    });
}

/**
 * Do the reads the visible page needs. Nothing is read for a page that is not on
 * screen: the Overview's O(1) figures follow every People block, the Ring propagation
 * tables every RING_TABLES_REFRESH_MS, the Coinage page every COINAGE_REFRESH_MS.
 */
function refreshForPage(conns: Connections, force = false): void {
  switch (state.page) {
    case "overview":
      refreshOverview(conns);
      refreshCoinageSummary(conns);
      break;
    case "live":
      refreshPeopleTables(conns, force);
      refreshAhTables(conns, force);
      break;
    case "coinage":
      if (force) state.coinageLastMs = 0;
      refreshCoinage(conns);
      break;
    default:
      break;
  }
}

/** Follow each chain's finalized head; every new People block triggers the visible
 *  page's reads (Asset Hub is read in the same pass, at its own finalized head). */
function startLiveSubscriptions(conns: Connections): void {
  const peopleSub = conns.people.client.finalizedBlock$.subscribe({
    next: (b) => {
      state.headP = b.number;
      liveStatus();
      refreshForPage(conns);
      maybeSyncStatsLive();
    },
    error: (e) => {
      setLink("down");
      setStatus(`People subscription error: ${(e as Error).message}`, "bad");
    },
  });
  const ahSub = conns.assetHub.client.finalizedBlock$.subscribe({
    next: (b) => {
      state.headA = b.number;
      liveStatus();
    },
    error: (e) => {
      setLink("down");
      setStatus(`AH subscription error: ${(e as Error).message}`, "bad");
    },
  });
  state.subs.push(peopleSub, ahSub);
}

async function doConnect(): Promise<void> {
  const people = document.querySelector<HTMLInputElement>("#ep-people")!.value.trim();
  const assetHub = document.querySelector<HTMLInputElement>("#ep-ah")!.value.trim();
  const bulletin = document.querySelector<HTMLInputElement>("#ep-bulletin")!.value.trim();
  if (!people || !assetHub) {
    setStatus("Both endpoints are required.", "bad");
    return;
  }
  state.endpoints = { people, assetHub, bulletin };
  saveEndpoints(state.endpoints);
  document.querySelector<HTMLSelectElement>("#preset")!.value = presetFor(state.endpoints)?.name ?? "";
  writeHash();
  // The Bulletin connection is independent: it is not awaited, and its failure only
  // changes the Bulletin page (and hides the Overview's Bulletin tiles).
  void doConnectBulletin(bulletin);

  teardownSubs();
  if (state.conns) {
    disconnect(state.conns);
    state.conns = null;
  }
  // Clear stale state (it belongs to the previous network).
  state.people = null;
  state.assetHub = null;
  // Abort any in-flight history scan first: it is reading the endpoints we just tore
  // down, and `doLoadHistory` refuses to start while one is running — so without this
  // a reconnect would leave the previous network's scan alive and rendering its
  // results, and silently skip the scan for the network we just switched to. Drop the
  // reference straight away: abort() rejects the scan asynchronously, so waiting for
  // its own cleanup would still block the new scan a few lines below.
  state.historyAbort?.abort();
  state.historyAbort = null;
  state.history = null;
  state.historyAcc = null;
  state.historyStarted = false;
  state.overview = null;
  state.coinageSummary = null;
  state.peopleLastMs = 0;
  state.ahLastMs = 0;
  state.headP = null;
  state.headA = null;
  state.ahParaId = null;
  state.coinage = null;
  state.coinageLastMs = 0;
  state.coinageEventsAbort?.abort();
  state.coinageEventsAbort = null;
  state.coinageEventsProgress = null;
  state.coinageEvents = null;
  state.coinageEventsStarted = false;
  state.statsAbort?.abort();
  state.stats = null;
  state.statsResult = null;
  state.statsAutoStarted = false;
  state.statsLastSync = 0;
  destroyMetricCharts();
  document.querySelector("#people")!.innerHTML = "";
  document.querySelector("#ah")!.innerHTML = "";
  document.querySelector("#intransit")!.innerHTML = "";
  document.querySelector("#overview-root")!.innerHTML = `<div class="empty-state big">Connecting…</div>`;
  document.querySelector("#coinage-root")!.innerHTML = "";
  document.querySelector("#coinage-events")!.innerHTML = "";
  renderHistorySection();
  renderStatsSection();
  updateStatsTab();

  setStatus("Connecting…");
  setLink("idle");
  setRuntimeChip(null);
  try {
    const conns = await connect(state.endpoints);
    state.conns = conns;
    // Expose the socket meters for measuring (and for the curious, from the console).
    (window as unknown as { __rpcMeter: unknown }).__rpcMeter = {
      people: conns.people.meter,
      assetHub: conns.assetHub.meter,
      get bulletin() {
        return bulletinConn()?.meter ?? null;
      },
    };
    setRuntimeChip(conns);
    void readPeopleBulletinInfo(conns);
    // One O(1) read: lets the notifier's subscriber list say "Asset Hub" on any network.
    void (conns.assetHub.client.getUnsafeApi().query.ParachainInfo.ParachainId.getValue() as Promise<number>)
      .then((id) => {
        if (state.conns !== conns) return;
        state.ahParaId = Number(id);
        if (state.people) renderPeople();
      })
      .catch(() => {});
    startLiveSubscriptions(conns);
    // Reads for the page that is open right now; the rest wait until their page is.
    refreshForPage(conns, true);
    // Opened straight onto the Coinage page (e.g. a reload on #coinage): start its scan.
    if (state.page === "coinage") {
      renderCoinageSection();
      startCoinageEvents();
    }
    // Opened straight onto Propagation history: that is an explicit request for it.
    if (state.page === "history") startHistory();
    applySnapshotsToOverview();
    // Summit only: auto-start the usage-stats scan (background, progressive).
    if (isSummit(state.endpoints) && !state.statsAutoStarted) {
      state.statsAutoStarted = true;
      void doLoadStats(true);
    }
  } catch (e) {
    setLink("down");
    setRuntimeChip(null);
    setDrawer(true);
    setStatus(`Connect failed: ${(e as Error).message}`, "bad");
  }
}

/** The first load when the Propagation history page is opened: the last 10 minutes
 *  (≈ 100 blocks per chain). Anything older is one "Load older" click away, and
 *  replays from the local cache when it is there. */
const HISTORY_FIRST_MS = 600_000;

/** First visit to Propagation history on this connection: load the default window. */
function startHistory(): void {
  if (!state.conns || state.historyStarted) return;
  state.historyStarted = true;
  void doLoadHistory(HISTORY_FIRST_MS);
}

/** Progressive-render granularity: a load larger than this is split into chunks of
 *  this much *time*, re-deriving + re-rendering (and persisting to cache) after each.
 *  Loads at or below this run as a single chunk (unchanged behaviour). */
const HISTORY_CHUNK_MS = 600_000; // 10 minutes

async function doLoadHistory(windowMs: number): Promise<void> {
  if (!state.conns) {
    setStatus("Connect first.", "bad");
    return;
  }
  if (state.historyAbort) return; // a scan is already running
  const conns = state.conns;
  const stopBtn = document.querySelector<HTMLButtonElement>("#stop-history")!;
  const loadBtns = [...document.querySelectorAll<HTMLButtonElement>(".load-history")];
  const extending = state.historyAcc !== null;
  const abort = new AbortController();
  state.historyAbort = abort;
  stopBtn.classList.remove("hidden");
  for (const b of loadBtns) b.disabled = true;
  if (!extending) {
    // First load: blank stale data; chunks then fill it in progressively.
    state.history = null;
    renderHistorySection();
  }
  setProgress({ phase: "Starting", done: 0, total: 1, events: 0 });

  const chunkMs = Math.min(HISTORY_CHUNK_MS, windowMs);
  const totalChunks = Math.max(1, Math.ceil(windowMs / chunkMs));
  // Time floor this load must reach: `windowMs` below where scanning currently stands.
  // Known up front for an extend; for a first load we learn the head time after the
  // first chunk (and the cache may already carry us past it in one shot).
  let targetFloorMs: number | null =
    extending && state.historyAcc ? state.historyAcc.scanFloorMs - windowMs : null;

  // Re-render is throttled so cache-fast chunks don't thrash the DOM; the final state
  // is always forced. deriveHistory recomputes from the whole accumulator each time.
  let lastRenderMs = 0;
  const render = (force: boolean): void => {
    if (!state.historyAcc) return;
    const now = Date.now();
    if (!force && now - lastRenderMs < 400) return;
    lastRenderMs = now;
    state.history = deriveHistory(state.historyAcc);
    renderHistorySection();
    // The cache is written every chunk, so keep the block-count / size readout live.
    void refreshCacheStat();
  };

  try {
    for (let i = 0; i < totalChunks; i++) {
      if (abort.signal.aborted) throw new DOMException("aborted", "AbortError");
      const prevP = state.historyAcc?.pMinScanned ?? Number.POSITIVE_INFINITY;
      const prevA = state.historyAcc?.aMinScanned ?? Number.POSITIVE_INFINITY;
      const chunkNo = i + 1;
      const acc = await scanHistory(
        conns.people,
        conns.assetHub,
        (p) =>
          setProgress({
            phase: totalChunks > 1 ? `Loading ${chunkNo}/${totalChunks} · ${p.phase}` : p.phase,
            done: p.done,
            total: p.total,
            events: p.events,
          }),
        abort.signal,
        chunkMs,
        state.historyAcc ?? undefined,
      );
      state.historyAcc = acc;
      render(false);

      // Learn the overall target once the head time is known (first load): the
      // requested window below the head, whatever the cache holds (the cache only
      // replays blocks inside the window, it never widens it).
      if (targetFloorMs === null) {
        const headFloor = Math.min(
          acc.pHeadTimeMs ?? Number.POSITIVE_INFINITY,
          acc.aHeadTimeMs ?? Number.POSITIVE_INFINITY,
        );
        targetFloorMs = (Number.isFinite(headFloor) ? headFloor : acc.scanFloorMs) - windowMs;
      }
      // Stop early if both chains hit genesis (nothing new scanned), or we/the cache
      // have already covered the requested window.
      const stuck = acc.pMinScanned >= prevP && acc.aMinScanned >= prevA;
      if (stuck || acc.scanFloorMs <= targetFloorMs) break;
    }
    render(true);
    if (state.history)
      setStatus(
        `History: ${state.history.registrations.length} registrations, ${state.history.rings.length} ring builds · People back to #${state.history.people.fromBlock}, AH back to #${state.history.assetHub.fromBlock}.`,
        "ok",
      );
  } catch (e) {
    render(true); // show whatever fully-scanned chunks accumulated
    if ((e as Error).name === "AbortError") setStatus("History scan stopped.", "");
    else setStatus(`History scan failed: ${(e as Error).message}`, "bad");
  } finally {
    // Only tear down the UI if this scan is still the current one. A reconnect
    // aborts the previous scan and starts a new one immediately, so the loser's
    // cleanup must not re-enable the buttons or clear the winner's controller.
    if (state.historyAbort === abort) {
      setProgress(null);
      stopBtn.classList.add("hidden");
      for (const b of loadBtns) b.disabled = false;
      state.historyAbort = null;
    }
    void refreshCacheStat();
  }
}

// ---------- Bulletin page ----------

/** Snapshot upload buckets, only when they describe the connected Bulletin chain: the
 *  collector reads Polkadot mainnet, so they are shown on the polkadot preset only. */
function bulletinSnapBuckets() {
  const conn = state.bul.link.status === "ready" ? state.bul.link.conn : null;
  if (!conn || conn.known?.network !== "polkadot" || presetFor(state.endpoints)?.name !== "polkadot" || !state.snapRows) return null;
  const b = bulletinBuckets(state.snapRows);
  return b.length ? b : null;
}

function bulletinConn(): BulletinConn | null {
  return state.bul.link.status === "ready" ? state.bul.link.conn : null;
}

function renderBulletinSection(): void {
  if (state.page !== "bulletin") return;
  const root = document.querySelector<HTMLElement>("#bulletin-root")!;
  // Don't wipe a lookup field or a table filter mid-typing.
  const active = document.activeElement;
  if (active instanceof HTMLInputElement && root.contains(active)) return;
  const b = state.bul;
  root.innerHTML = renderBulletin({
    link: b.link,
    chain: b.chain,
    recent: b.recent,
    recentProgress: b.recentProgress,
    recentError: b.recentError,
    events: b.events,
    eventsProgress: b.eventsProgress,
    cidLookup: b.cidLookup,
    accountLookup: b.accountLookup,
    peeks: b.peeks,
    buckets: bulletinSnapBuckets(),
    peopleParaId: b.peopleParaId,
    peopleLtsPeriodS: b.peopleLtsPeriodS,
    meter: bulletinConn()?.meter ?? null,
    nowMs: Date.now(),
  });
  applyTables(root);
}

/** People-side facts the Bulletin page uses: People's para id (to recognise its XCM)
 *  and the long-term-storage period. Two single reads; absent entries are fine. */
async function readPeopleBulletinInfo(conns: Connections): Promise<void> {
  const unsafe = conns.people.client.getUnsafeApi() as unknown as {
    constants: { Resources?: { LongTermStoragePeriodDuration?: () => Promise<bigint | number> } };
  };
  const [para, lts] = await Promise.all([
    conns.people.api.query.ParachainInfo.ParachainId.getValue({ at: "finalized" }).catch(() => null),
    (unsafe.constants.Resources?.LongTermStoragePeriodDuration?.() ?? Promise.resolve(null)).catch(() => null),
  ]);
  if (state.conns !== conns) return;
  state.bul.peopleParaId = para;
  state.bul.peopleLtsPeriodS = lts === null ? null : Number(lts);
  renderBulletinSection();
}

function teardownBulletin(): void {
  const b = state.bul;
  b.sub?.unsubscribe();
  b.recentAbort?.abort();
  b.eventsAbort?.abort();
  if (b.link.status === "ready") b.link.conn.client.destroy();
}

let bulletinSeq = 0;
async function doConnectBulletin(url: string): Promise<void> {
  const seq = ++bulletinSeq;
  const keep = { peopleParaId: state.bul.peopleParaId, peopleLtsPeriodS: state.bul.peopleLtsPeriodS };
  teardownBulletin();
  state.bul = { ...freshBulletin(url ? { status: "connecting", url } : { status: "off" }), ...keep };
  renderBulletinSection();
  renderOverviewSection();
  if (!url) return;
  try {
    const conn = await connectBulletin(url);
    if (seq !== bulletinSeq) {
      conn.client.destroy();
      return;
    }
    state.bul.link = { status: "ready", conn };
    state.bul.sub = conn.client.finalizedBlock$.subscribe({
      next: () => refreshBulletinChain(conn),
      error: (e) => {
        if (seq !== bulletinSeq) return;
        state.bul.link = { status: "unavailable", url, reason: `subscription failed: ${(e as Error).message}` };
        renderBulletinSection();
        renderOverviewSection();
      },
    });
    refreshBulletinChain(conn);
    if (state.page === "bulletin") startBulletinRecent();
  } catch (e) {
    if (seq !== bulletinSeq) return;
    state.bul.link = { status: "unavailable", url, reason: (e as Error).message };
  }
  renderBulletinSection();
  renderOverviewSection();
}

/** Chain card: every finalized block while the Bulletin page or the Overview is open,
 *  otherwise at most once a minute. */
function refreshBulletinChain(conn: BulletinConn): void {
  const b = state.bul;
  const visible = state.page === "bulletin" || state.page === "overview";
  if (b.chainBusy || (!visible && Date.now() - b.chainLastMs < 60_000)) return;
  b.chainBusy = true;
  fetchBulletinChain(conn)
    .then((c) => {
      if (bulletinConn() !== conn) return;
      b.chain = c;
      b.chainLastMs = Date.now();
      renderBulletinSection();
      renderOverviewSection();
    })
    .catch(() => {
      // Transient; the next block retries. A dead socket surfaces through the subscription.
    })
    .finally(() => {
      b.chainBusy = false;
    });
}

function startBulletinRecent(): void {
  if (!bulletinConn() || state.bul.recentStarted) return;
  state.bul.recentStarted = true;
  void loadBulletinRecent("newest");
}

/** Read RECENT_WINDOW_BLOCKS blocks: the newest ones, or the ones below the window. */
async function loadBulletinRecent(which: "newest" | "older"): Promise<void> {
  const conn = bulletinConn();
  const b = state.bul;
  if (!conn || b.recentAbort) return;
  const abort = new AbortController();
  b.recentAbort = abort;
  b.recentError = null;
  b.recentProgress = "Reading blocks…";
  renderBulletinSection();
  try {
    const fin = await conn.client.getFinalizedBlock();
    const top = which === "older" && b.recent ? b.recent.fromBlock - 1 : fin.number;
    const w = await scanRecentUploads(conn, fin.hash, fin.number, top, RECENT_WINDOW_BLOCKS, (d, t) => {
      b.recentProgress = `Reading blocks… ${d}/${t}`;
      const el = document.querySelector("#bulletin-root .bul-block .progress");
      if (el) el.textContent = b.recentProgress;
    }, abort.signal);
    if (bulletinConn() !== conn) return;
    b.recent = which === "older" && b.recent ? mergeWindows(b.recent, w) : w;
    if (which === "newest") b.peeks.clear();
  } catch (e) {
    if ((e as Error).name !== "AbortError") b.recentError = (e as Error).message;
  } finally {
    if (state.bul === b) {
      b.recentAbort = null;
      b.recentProgress = null;
      renderBulletinSection();
    }
  }
}

async function scanBulletinEvents(): Promise<void> {
  const conn = bulletinConn();
  const b = state.bul;
  if (!conn || b.eventsAbort) return;
  const abort = new AbortController();
  b.eventsAbort = abort;
  b.eventsProgress = "Reading events…";
  renderBulletinSection();
  try {
    const top = b.events ? b.events.fromBlock - 1 : (await conn.client.getFinalizedBlock()).number;
    const w = await scanAuthEvents(conn, top, EVENTS_WINDOW_BLOCKS, b.peopleParaId, (d, t) => {
      b.eventsProgress = `Reading events… ${d}/${t} blocks`;
      const el = document.querySelectorAll("#bulletin-root .progress");
      el[el.length - 1] && (el[el.length - 1].textContent = b.eventsProgress);
    }, abort.signal);
    if (bulletinConn() !== conn) return;
    b.events = b.events
      ? { fromBlock: w.fromBlock, toBlock: b.events.toBlock, events: [...b.events.events, ...w.events], failed: [...b.events.failed, ...w.failed] }
      : w;
  } catch (e) {
    if ((e as Error).name !== "AbortError") setStatus(`Bulletin events scan failed: ${(e as Error).message}`, "bad");
  } finally {
    if (state.bul === b) {
      b.eventsAbort = null;
      b.eventsProgress = null;
      renderBulletinSection();
    }
  }
}

function findBulletinFile(key: string): BulletinFile | null {
  const b = state.bul;
  const r = b.cidLookup.result;
  if (r && "file" in r && peekKey(r.file) === key) return r.file;
  return b.recent?.files.find((f) => peekKey(f) === key) ?? null;
}

async function doPeek(key: string): Promise<void> {
  const conn = bulletinConn();
  const f = findBulletinFile(key);
  const b = state.bul;
  if (!conn || !f || b.peeks.get(key)?.state === "loading") return;
  b.peeks.set(key, { state: "loading" });
  renderBulletinSection();
  try {
    b.peeks.set(key, { state: "done", result: await peek(conn, f) });
  } catch (e) {
    b.peeks.set(key, { state: "error", error: (e as Error).message });
  }
  renderBulletinSection();
}

async function doBulletinLookup(kind: "cid" | "account", input: string): Promise<void> {
  const conn = bulletinConn();
  const b = state.bul;
  if (!conn) return;
  const slot = kind === "cid" ? b.cidLookup : b.accountLookup;
  slot.input = input;
  slot.busy = true;
  slot.result = null;
  (document.activeElement as HTMLElement | null)?.blur();
  renderBulletinSection();
  try {
    if (kind === "cid") b.cidLookup.result = await lookupCid(conn, input);
    else b.accountLookup.result = await lookupAccount(conn, input, b.chain?.authorizationPeriod ?? null, b.peopleParaId);
  } catch (e) {
    slot.result = { error: (e as Error).message };
  } finally {
    slot.busy = false;
    renderBulletinSection();
  }
}

function wire(): void {
  document.querySelector("#connect")!.addEventListener("click", () => void doConnect());
  for (const b of document.querySelectorAll<HTMLElement>(".theme-opt"))
    b.addEventListener("click", () => setTheme(b.getAttribute("data-theme-opt") as ThemePref));
  // While on "system", follow the OS if it flips mid-session.
  window
    .matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", () => state.theme === "system" && redrawAllCharts());
  for (const b of document.querySelectorAll<HTMLElement>(".load-history"))
    b.addEventListener("click", () => void doLoadHistory(Number(b.getAttribute("data-window"))));
  document.querySelector("#stop-history")!.addEventListener("click", () => state.historyAbort?.abort());
  document.querySelector("#refresh-stats")!.addEventListener("click", () => {
    // True fresh reload: drop the on-disk stats cache so nothing is replayed, then
    // re-scan the whole window from chain. Keeps every chart in sync.
    void (async () => {
      if (state.statsBusy) return;
      await clearStatsCache();
      await doLoadStats(true);
    })();
  });
  document.querySelector("#clear-cache")!.addEventListener("click", () => {
    void (async () => {
      await clearCache();
      await refreshCacheStat();
      setStatus("Local block cache cleared.", "ok");
    })();
  });

  document.querySelector("#export-cache")!.addEventListener("click", () => {
    void (async () => {
      const data = await exportCache();
      if (!data || (data.blocks.length === 0 && data.coverage.length === 0)) {
        setStatus("Cache is empty — nothing to export.", "bad");
        return;
      }
      downloadJson("polkadot-people-cache.json", { ...data, exportedAt: Date.now() });
      setStatus(`Exported cache: ${data.blocks.length.toLocaleString()} block row(s).`, "ok");
    })();
  });

  const cacheFile = document.querySelector<HTMLInputElement>("#cache-file")!;
  document.querySelector("#import-cache")!.addEventListener("click", () => cacheFile.click());
  cacheFile.addEventListener("change", () => {
    void (async () => {
      const file = cacheFile.files?.[0];
      if (!file) return;
      try {
        const res = await importCache(JSON.parse(await file.text()));
        if (!res.ok) setStatus(`Import failed: ${res.reason}`, "bad");
        else setStatus(`Imported ${res.blocksAdded.toLocaleString()} block row(s) into the cache.`, "ok");
        await refreshCacheStat();
      } catch (e) {
        setStatus(`Import failed: ${(e as Error).message}`, "bad");
      } finally {
        cacheFile.value = ""; // allow re-importing the same file
      }
    })();
  });

  for (const tab of document.querySelectorAll<HTMLElement>(".tab"))
    tab.addEventListener("click", () => setPage(tab.getAttribute("data-page") as AppState["page"]));

  document.querySelector<HTMLSelectElement>("#preset")!.addEventListener("change", (ev) => {
    const name = (ev.target as HTMLSelectElement).value;
    const preset = PRESETS.find((p) => p.name === name);
    if (preset) {
      document.querySelector<HTMLInputElement>("#ep-people")!.value = preset.people;
      document.querySelector<HTMLInputElement>("#ep-ah")!.value = preset.assetHub;
      document.querySelector<HTMLInputElement>("#ep-bulletin")!.value = preset.bulletin ?? "";
      // Picking a network in the header switches to it (the drawer is for custom URLs).
      void doConnect();
    } else setDrawer(true);
  });

  // Delegated handlers for the chart's "reset zoom" / "full screen" buttons (they
  // are re-rendered with the panel, so listen on the persistent #app root).
  app.addEventListener("click", (ev) => {
    const t = ev.target as HTMLElement;
    if (t.closest(".chart-reset")) resetZoom();
    else if (t.closest(".chart-fullscreen")) openChartModal();
  });

  const modal = document.querySelector<HTMLDivElement>("#chart-modal")!;
  const closeModal = (): void => {
    modal.classList.add("hidden");
    closeTimingChartModal();
  };
  document.querySelector("#chart-modal-close")!.addEventListener("click", closeModal);
  document.querySelector("#chart-modal-reset")!.addEventListener("click", () => resetZoom());

  // Stats charts: full-screen + reset zoom (delegated — charts re-render each update).
  const statsModal = document.querySelector<HTMLDivElement>("#stats-chart-modal")!;
  const statsCanvas = document.querySelector<HTMLCanvasElement>("#stats-chart-canvas")!;
  const closeStatsModal = (): void => {
    statsModal.classList.add("hidden");
    closeStatsFullscreen();
    closeTrendFullscreen();
  };
  app.addEventListener("click", (ev) => {
    const fs = (ev.target as HTMLElement).closest<HTMLElement>(".chart-fs");
    if (fs) {
      const key = fs.getAttribute("data-chart");
      if (!key) return;
      statsModal.classList.remove("hidden");
      if (key.startsWith("trend:")) {
        document.querySelector("#stats-chart-title")!.textContent = trendTitle(key.slice(6)) ?? "Chart";
        if (!openTrendFullscreen(statsCanvas, key.slice(6))) closeStatsModal();
      } else {
        document.querySelector("#stats-chart-title")!.textContent = statsChartTitle(key);
        if (!openStatsFullscreen(statsCanvas, key)) closeStatsModal();
      }
      return;
    }
    const rz = (ev.target as HTMLElement).closest<HTMLElement>(".chart-zoom-reset");
    if (rz) resetStatsZoom(rz.getAttribute("data-chart") ?? "");
  });
  document.querySelector("#stats-chart-close")!.addEventListener("click", closeStatsModal);
  document.querySelector("#stats-chart-reset")!.addEventListener("click", () => {
    resetFullscreenZoom();
    resetTrendFullscreenZoom();
  });

  // Trends range filter (re-rendered with the page → delegated).
  app.addEventListener("click", (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>("[data-range]");
    if (b) void loadTrends(b.getAttribute("data-range") as RangeKey);
  });

  // Endpoint drawer under the header pipeline.
  const connToggle = document.querySelector<HTMLButtonElement>("#conn-toggle")!;
  connToggle.addEventListener("click", () => setDrawer(connToggle.getAttribute("aria-expanded") !== "true"));

  // Deep links: follow hash changes (brand link, back/forward, pasted #page links).
  window.addEventListener("hashchange", () => {
    const h = parseHash();
    applyNetParam(h.params, true);
    const range = h.params.get("range") as RangeKey | null;
    if (h.page === "trends" && range && range !== state.trends.range) {
      state.trends.range = range;
      if (state.page === "trends") void loadTrends(range);
    }
    if (h.page !== state.page) setPage(h.page);
    if (h.section) {
      document.querySelector(`#ov-${CSS.escape(h.section)}`)?.scrollIntoView({ block: "start" });
      writeHash();
    } else window.scrollTo(0, 0);
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    if (!modal.classList.contains("hidden")) closeModal();
    if (!statsModal.classList.contains("hidden")) closeStatsModal();
  });

  // Coinage events: "+1h/+6h older" and Stop (re-rendered with the panel → delegated).
  app.addEventListener("click", (ev) => {
    const t = ev.target as HTMLElement;
    const older = t.closest<HTMLElement>(".coinage-older");
    if (older) {
      if (state.coinageEvents?.unreadable) return;
      void scanCoinageOlder(Number(older.getAttribute("data-window")));
      return;
    }
    if (t.closest("#coinage-stop")) state.coinageEventsAbort?.abort();
  });

  // Bulletin page controls (re-rendered with the page → delegated).
  app.addEventListener("click", (ev) => {
    const t = ev.target as HTMLElement;
    const pk = t.closest<HTMLElement>("[data-peek]");
    if (pk) return void doPeek(pk.getAttribute("data-peek") ?? "");
    const cp = t.closest<HTMLElement>("[data-copy]");
    if (cp) {
      const text = cp.getAttribute("data-copy") ?? "";
      void navigator.clipboard?.writeText(text).then(
        () => setStatus("CID copied to the clipboard.", "ok"),
        () => setStatus("Could not copy (clipboard blocked).", "bad"),
      );
      return;
    }
    if (t.closest(".bul-older")) return void loadBulletinRecent("older");
    if (t.closest(".bul-reload")) {
      state.bul.recent = null;
      return void loadBulletinRecent("newest");
    }
    if (t.closest(".bul-events")) return void scanBulletinEvents();
    if (t.closest("#bul-events-stop")) state.bul.eventsAbort?.abort();
  });
  app.addEventListener("submit", (ev) => {
    const form = (ev.target as HTMLElement).closest<HTMLFormElement>("form[data-lookup]");
    if (!form) return;
    ev.preventDefault();
    const q = (form.elements.namedItem("q") as HTMLInputElement | null)?.value.trim() ?? "";
    if (q) void doBulletinLookup(form.getAttribute("data-lookup") === "account" ? "account" : "cid", q);
  });
  app.addEventListener("input", (ev) => {
    const input = ev.target as HTMLInputElement;
    const form = input.closest<HTMLFormElement>("form[data-lookup]");
    if (!form) return;
    if (form.getAttribute("data-lookup") === "account") state.bul.accountLookup.input = input.value;
    else state.bul.cidLookup.input = input.value;
  });

  // Delegated handler for the per-table CSV export buttons (History page).
  app.addEventListener("click", (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLElement>(".export-btn");
    if (!btn) return;
    const key = btn.getAttribute("data-export") as HistoryTable | null;
    if (!key) return;
    if (!state.history) {
      setStatus("No history loaded yet — run a scan first.", "bad");
      return;
    }
    const { filename, content } = historyCsv(state.history, key);
    downloadCsv(filename, content);
  });

  // Delegated handlers for table collapse/search. Attached to the persistent #app
  // root so they survive the per-block innerHTML swaps of the panels.
  app.addEventListener("click", (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLElement>(".collapse-btn");
    if (!btn) return;
    const id = btn.getAttribute("data-target");
    if (!id) return;
    const st = tableState(id);
    st.collapsed = !st.collapsed;
    const tbl = app.querySelector(`.tbl[data-table-id="${id}"]`);
    tbl?.classList.toggle("collapsed", st.collapsed);
  });

  app.addEventListener("input", (ev) => {
    const input = ev.target as HTMLElement;
    if (!input.classList.contains("table-search")) return;
    const id = input.getAttribute("data-target");
    if (!id) return;
    const value = (input as HTMLInputElement).value;
    tableState(id).filter = value;
    const tbl = input.closest(".tbl");
    if (tbl) filterTable(tbl, value);
  });
}

app.innerHTML = shell();
// A shared link may name the network (`?net=`) and the Trends range (`?range=`).
const initialHash = parseHash();
applyNetParam(initialHash.params, false);
{
  const r = initialHash.params.get("range");
  if (r === "24h" || r === "7d" || r === "30d" || r === "90d" || r === "all") state.trends.range = r;
}
// Reflect the matching preset (if any) in the dropdown on first load.
const matching = presetFor(state.endpoints);
if (matching) document.querySelector<HTMLSelectElement>("#preset")!.value = matching.name;
wire();
setTheme(state.theme);
// Restore the active tab from the URL hash (default: live) so a reload keeps it.
setPage(pageFromHash());
void refreshCacheStat();
// Chart.js measures and paints text once; redraw when the self-hosted font arrives.
void document.fonts?.ready.then(() => redrawAllCharts());
void doConnect();
void loadGrowth();
// Snapshots publish hourly; refresh the Overview growth (and an open Trends page) every 10 min.
setInterval(() => {
  void loadGrowth();
  if (state.page === "trends" && state.trends.status !== "loading") void loadTrends(state.trends.range);
}, 600_000);
