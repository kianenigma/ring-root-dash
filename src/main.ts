// Polkadot People — app entry: shell, connection management, always-live storage
// subscriptions, and the scans behind the History and Coinage pages.
//
// Pages (the URL hash keeps the original ids so old links keep working):
//   - "overview" (default): adoption headline + health figures for both chains,
//     re-read on every finalized block;
//   - "coinage": Coinage pallet state (live) + a recent-events window that is
//     scanned only once the page is first opened;
//   - "live" (Ring propagation): ring-root state on People and Asset Hub, live;
//   - "history" (Propagation history): accurate full-block scan, auto-starts on connect;
//   - "setup" (Setup checks): initial-setup verification, one snapshot per connect;
//   - "stats": summit-only usage stats.

import "./styles.css";
import {
  applyTheme,
  type Endpoints,
  isSummit,
  loadEndpoints,
  loadTheme,
  papiConsoleUrl,
  PRESETS,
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
import { fetchSetup, type SetupState } from "./setup";
import { renderSetup } from "./setupui";
import { renderAhLive, renderHistory, renderInTransit, renderPeopleLive } from "./ui";
import { escapeHtml } from "./format";
import { fetchOverviewExtras, type OverviewExtras } from "./overview";
import { renderOverview } from "./overviewui";
import {
  blocksForWindow,
  type CoinageEventsWindow,
  type CoinageLive,
  fetchCoinage,
  peopleBlockTime,
  scanCoinageEvents,
} from "./coinage";
import { renderCoinage, renderCoinageEvents } from "./coinageui";
import { fetchSnapshotIndex, fetchSnapshotsDetailed, SnapshotsUnavailableError } from "./snapshots";
import { buildTrends, type GrowthSummary, growthSummary, type RangeKey, rangesFor } from "./trends";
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
  /** Whether history has been auto-started for the current connection. */
  historyAutoStarted: boolean;
  setup: SetupState | null;
  /** Guards against overlapping setup fetches (refresh spam). */
  setupBusy: boolean;
  /** Summit usage stats (summit network only). */
  stats: StatsState | null;
  statsResult: StatsResult | null;
  statsBusy: boolean;
  statsAbort: AbortController | null;
  /** Whether the stats scan has been auto-started for the current connection. */
  statsAutoStarted: boolean;
  /** Throttle for incremental stats syncs triggered by finalized blocks. */
  statsLastSync: number;
  /** Overview-only reads (chain vitals, people counts); null until the first read. */
  overview: OverviewExtras | null;
  overviewBusy: boolean;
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
  page: "overview" | "trends" | "coinage" | "live" | "history" | "setup" | "stats";
  /** Trends page (snapshot history); independent of the RPC connection. */
  trends: TrendsView;
  /** Overview hero growth (people joined) from the last 30 days of snapshots. */
  growth: GrowthSummary | null;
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
  historyAutoStarted: false,
  setup: null,
  setupBusy: false,
  stats: null,
  statsResult: null,
  statsBusy: false,
  statsAbort: null,
  statsAutoStarted: false,
  statsLastSync: 0,
  overview: null,
  overviewBusy: false,
  coinage: null,
  coinageBusy: false,
  coinageLastMs: 0,
  coinageEvents: null,
  coinageEventsStarted: false,
  coinageEventsAbort: null,
  coinageEventsProgress: null,
  coinageTailBusy: false,
  page: "overview",
  trends: { range: "all", ranges: rangesFor(30), status: "idle", result: null, model: null, error: null, nowMs: Date.now(), repo: null },
  growth: null,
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
  coinage: { title: "Coinage", lede: "Anonymous cash on the People chain: instances, denominations, recyclers, unload tokens and recent events. Live." },
  live: { title: "Ring propagation", lede: "Ring roots on People and what Asset Hub has received, re-read on every finalized block, and what is still in transit." },
  history: { title: "Propagation history", lede: "Every block in the window, both chains: register → ring built (People) → received (Asset Hub), with timings." },
  setup: { title: "Setup checks", lede: "Verifies the on-chain state written by the initial-setup scripts and shows the values in use. A snapshot per connect." },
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
      <button id="connect" title="Connect to both endpoints and start live subscriptions. Pages then update on every finalized block — no manual refresh.">Connect</button>
    </div>
  </header>
  <div class="tabbar">
    <div class="tabbar-inner">
      <nav class="tabs" aria-label="Pages">
        <button class="tab active" data-page="overview" title="How many people have joined, and the health of the People chain and Asset Hub at a glance. Live.">Overview</button>
        <button class="tab" data-page="trends" title="Recent history (a rolling window, default 30 days) from hourly snapshots: people joined, rings, propagation lag, Coinage, PGAS.">Trends</button>
        <button class="tab" data-page="coinage" title="The Coinage pallet: anonymous coins, denominations, recyclers, unload tokens and recent events. Live.">Coinage</button>
        <button class="tab" data-page="live" title="Ring-root state on People and Asset Hub, read live on every finalized block, and what is still in transit between them.">Ring propagation</button>
        <button class="tab" data-page="history" title="Accurate full-block scan: register → ring built (People) → received on Asset Hub, with timings.">Propagation history</button>
        <button class="tab" data-page="setup" title="Verify the initial-setup steps (assets, pools, chunks, collections, invites, games, airdrops) and show the live values used.">Setup checks</button>
        <button class="tab hidden" data-page="stats" id="stats-tab" title="Summit usage statistics, accumulated from the start of the summit (2026-06-18 09:00 CET) to the chain tip. Summit network only.">Stats</button>
      </nav>
      <div class="tabbar-status">
        <div id="runtime-chip" class="runtime-chip hidden"></div>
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
        <span class="hist-load-label" title="Each button scans that much more history, going further into the past, and keeps what's already loaded (appended below). The most recent 1h auto-loads on connect. Every block in the range is read on both chains (accurate, not fast).">Load older</span>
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
    <div id="setup-page" class="page hidden">
      ${pageHead("setup")}
      <div class="hist-toolbar">
        <button id="refresh-setup" title="Re-read all setup-related storage from both chains. The Setup page is a snapshot (taken on connect), not a live subscription.">Refresh</button>
        <span id="setup-meta" class="hist-load-label"></span>
      </div>
      <div id="setup-root"></div>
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
      built (People) → received (Asset Hub). Trends read hourly snapshots published to the repository's <code>data</code> branch. Setup checks verify the on-chain state written by
      individuality's scripts/initial-setup and show the values in use.</p>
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
  el.title = `This People runtime (${conns.people.features.family}) does not include ${absent.join(", ")}. Sections that read them are unavailable, not broken.`;
  el.textContent = `not on this runtime: ${absent.join(", ")}`;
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

/** The active tab, read from the URL hash (so a reload restores it). */
function pageFromHash(): AppState["page"] {
  const h = location.hash.replace(/^#/, "");
  if (h === "trends" || h === "coinage" || h === "live" || h === "history" || h === "setup") return h;
  if (h === "stats" && isSummit(state.endpoints)) return "stats";
  return "overview";
}

function setPage(page: AppState["page"]): void {
  state.page = page;
  for (const pg of ["overview", "trends", "coinage", "live", "history", "setup", "stats"] as const)
    document.querySelector(`#${pg}-page`)!.classList.toggle("hidden", pg !== page);
  for (const t of document.querySelectorAll<HTMLElement>(".tab"))
    t.classList.toggle("active", t.getAttribute("data-page") === page);
  // Reflect the tab in the URL (no history entry) so reloading restores it.
  if (location.hash !== `#${page}`) history.replaceState(null, "", `#${page}`);
  // Chart.js can't measure the canvas while its tab is hidden; fix up on reveal.
  if (page === "history") resizeTimingChart();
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
    el.innerHTML = renderPeopleLive(state.people, papiConsoleUrl(state.endpoints.people));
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
  const p = state.people ? `People #${state.people.finalized}` : "People …";
  const a = state.assetHub ? `AH #${state.assetHub.finalized}` : "AH …";
  setStatus(`Live · ${p} · ${a} · ${new Date().toLocaleTimeString(undefined, { hour12: false })}`, "ok");
  setLink("live");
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
  // The Overview's "Recent activity" figures are derived from the history scan.
  renderOverviewSection();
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
    state.growth = growthSummary(rows);
  } catch {
    state.growth = null;
  }
  renderOverviewSection();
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

function renderSetupSection(): void {
  if (searchFocusedIn("#setup-page")) return;
  const el = document.querySelector("#setup-root")!;
  el.innerHTML = state.setup ? renderSetup(state.setup) : "";
  applyTables(el);
  document.querySelector("#setup-meta")!.textContent = state.setup
    ? `Snapshot ${new Date(state.setup.fetchedAt).toLocaleTimeString(undefined, { hour12: false })} · People #${state.setup.people.finalized} · AH #${state.setup.assetHub.finalized}`
    : "";
}

async function doLoadSetup(): Promise<void> {
  if (!state.conns) {
    setStatus("Connect first.", "bad");
    return;
  }
  if (state.setupBusy) return;
  state.setupBusy = true;
  const btn = document.querySelector<HTMLButtonElement>("#refresh-setup")!;
  btn.disabled = true;
  document.querySelector("#setup-meta")!.textContent = "Reading setup storage…";
  try {
    state.setup = await fetchSetup(state.conns);
    renderSetupSection();
  } catch (e) {
    setStatus(`Setup read failed: ${(e as Error).message}`, "bad");
    document.querySelector("#setup-meta")!.textContent = "";
  } finally {
    state.setupBusy = false;
    btn.disabled = false;
  }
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
  if (!state.conns && !state.people && !state.assetHub && !state.growth) return;
  const el = document.querySelector("#overview-root")!;
  el.innerHTML = renderOverview({
    people: state.people,
    assetHub: state.assetHub,
    extras: state.overview,
    coinage: state.coinage,
    history: state.history,
    growth: state.growth,
    nowMs: Date.now(),
  });
  applyTables(el);
}

/** Re-read the Overview-only figures (vitals every time; people counts throttled). */
function refreshOverview(conns: Connections): void {
  if (state.overviewBusy) return;
  state.overviewBusy = true;
  fetchOverviewExtras(conns, state.overview?.counts ?? null)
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

// ---------- Coinage page ----------

/** Coinage state is re-read at most this often (it iterates a few hundred entries). */
const COINAGE_REFRESH_MS = 6_000;
/** Default recent-events window, and the chunk size the scan renders progressively in. */
const COINAGE_EVENTS_WINDOW_MS = 6 * 3_600_000;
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
  fetchCoinage(conns.people, conns.assetHub)
    .then((c) => {
      if (state.conns !== conns) return;
      state.coinage = c;
      state.coinageLastMs = Date.now();
      renderCoinageSection();
      renderOverviewSection();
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

/** Subscribe to each chain's finalized block and re-read storage on every block. */
function startLiveSubscriptions(conns: Connections): void {
  const peopleSub = conns.people.client.finalizedBlock$.subscribe({
    next: () => {
      if (state.peopleBusy) return;
      state.peopleBusy = true;
      refreshOverview(conns);
      refreshCoinage(conns);
      fetchPeopleLive(conns.people)
        .then((p) => {
          state.people = p;
          renderPeople();
          renderOverviewSection();
          liveStatus();
          maybeSyncStatsLive();
        })
        .catch((e) => {
          setLink("down");
          setStatus(`People read failed: ${(e as Error).message}`, "bad");
        })
        .finally(() => {
          state.peopleBusy = false;
        });
    },
    error: (e) => {
      setLink("down");
      setStatus(`People subscription error: ${(e as Error).message}`, "bad");
    },
  });

  const ahSub = conns.assetHub.client.finalizedBlock$.subscribe({
    next: () => {
      if (state.ahBusy) return;
      state.ahBusy = true;
      fetchAhLive(conns.assetHub)
        .then((a) => {
          state.assetHub = a;
          renderAh();
          renderOverviewSection();
          liveStatus();
          maybeSyncStatsLive();
        })
        .catch((e) => {
          setLink("down");
          setStatus(`AH read failed: ${(e as Error).message}`, "bad");
        })
        .finally(() => {
          state.ahBusy = false;
        });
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
  if (!people || !assetHub) {
    setStatus("Both endpoints are required.", "bad");
    return;
  }
  state.endpoints = { people, assetHub };
  saveEndpoints(state.endpoints);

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
  state.historyAutoStarted = false;
  state.setup = null;
  state.overview = null;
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
  renderSetupSection();
  renderStatsSection();
  updateStatsTab();

  setStatus("Connecting…");
  setLink("idle");
  setRuntimeChip(null);
  try {
    const conns = await connect(state.endpoints);
    state.conns = conns;
    setRuntimeChip(conns);
    startLiveSubscriptions(conns);
    // Opened straight onto the Coinage page (e.g. a reload on #coinage): start its scan.
    if (state.page === "coinage") {
      renderCoinageSection();
      startCoinageEvents();
    }
    // Auto-start a 1-hour history scan for this connection (runs in background).
    if (!state.historyAutoStarted) {
      state.historyAutoStarted = true;
      void doLoadHistory(3_600_000);
    }
    // One setup snapshot per connection; the Setup page has a manual refresh.
    void doLoadSetup();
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

      // Learn the overall target once the head time is known (first load). If a cache
      // exists, startup stops at the oldest cached extent (chunk 1's pull-down already
      // reached it) — fill the gap to the tip and stop, per CACHE-2. Otherwise scan the
      // default window below the head. Must mirror scanHistory's first-load target so
      // the loop breaks exactly when chunk 1 has reached it.
      if (targetFloorMs === null) {
        const cachedFloors = [acc.pCachedFromTimeMs, acc.aCachedFromTimeMs].filter(
          (t): t is number => t != null,
        );
        if (cachedFloors.length) {
          targetFloorMs = Math.min(...cachedFloors);
        } else {
          const headFloor = Math.min(
            acc.pHeadTimeMs ?? Number.POSITIVE_INFINITY,
            acc.aHeadTimeMs ?? Number.POSITIVE_INFINITY,
          );
          targetFloorMs = (Number.isFinite(headFloor) ? headFloor : acc.scanFloorMs) - windowMs;
        }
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
  document.querySelector("#refresh-setup")!.addEventListener("click", () => void doLoadSetup());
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
    }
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
    const pg = pageFromHash();
    if (pg !== state.page) setPage(pg);
    window.scrollTo(0, 0);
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
// Reflect the matching preset (if any) in the dropdown on first load.
const matching = PRESETS.find(
  (p) => p.people === state.endpoints.people && p.assetHub === state.endpoints.assetHub,
);
if (matching) document.querySelector<HTMLSelectElement>("#preset")!.value = matching.name;
wire();
setTheme(state.theme);
// Restore the active tab from the URL hash (default: live) so a reload keeps it.
setPage(pageFromHash());
void refreshCacheStat();
void doConnect();
void loadGrowth();
// Snapshots publish hourly; refresh the Overview growth (and an open Trends page) every 10 min.
setInterval(() => {
  void loadGrowth();
  if (state.page === "trends" && state.trends.status !== "loading") void loadTrends(state.trends.range);
}, 600_000);
