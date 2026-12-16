// Pure render helpers: produce HTML strings from domain data. Event wiring lives
// in main.ts. BigInts are stringified; hex is shortened for readability.
//
// Tooltips: column headers, card labels and key/value rows carry a `title` from
// the TIPS glossary; shortened hex cells carry their full value as a `title`.

import { type Endpoints, papiConsoleUrl, SLOW_LAG_MS } from "./config";
import {
  type AhLive,
  type CohortStatus,
  cohortStatus,
  type HistoryResult,
  type InTransitRow,
  type PeopleCollection,
  type PeopleLive,
  type RecyclingResult,
  type RegistrationDelay,
  type RingLifecycle,
  type TimedEvent,
} from "./domain";
import { timingChartHtml } from "./chart";
import { escapeHtml, fmtAgo, fmtDuration, fmtTime, shortHex } from "./format";
import { identifierLabel } from "./identifiers";
import { TIPS } from "./tips";

/** A <th> with a tooltip. */
export function th(label: string, tip: string): string {
  return `<th title="${tip}">${label}</th>`;
}
/** A ring-root cell. Roots are 288-byte commitments whose last bytes are the same for
 *  every ring (a fixed part of the encoding), so "head…tail" made different rings look
 *  identical. Show a longer head only; the full value is the tooltip. */
function rootCell(full: string): string {
  return `<td class="mono" title="${full}">${full.slice(0, 18)}…</td>`;
}

/** Parachains we can name in plain words (same id on Polkadot and Paseo). */
const PARA_NAMES: Record<number, string> = { 1000: "Asset Hub" };
export function paraLabel(id: number, ahParaId: number | null = null): string {
  const name = id === ahParaId ? "Asset Hub" : PARA_NAMES[id];
  return name ? `${name} (para ${id})` : `para ${id}`;
}

export type CollectionKind = "people" | "recycler" | "paid" | "other";
/** Which family a ring collection belongs to: the two people collections, Coinage
 *  recyclers (one per coin denomination), Coinage paid unload tokens, or other. */
export function collectionKind(id: string): CollectionKind {
  const label = identifierLabel(id);
  if (label === "people" || label === "people-lite") return "people";
  if (label.startsWith("coinage/recycler")) return "recycler";
  if (label.startsWith("coinage/paidtkn")) return "paid";
  return "other";
}

/** A collection-identifier cell: friendly label, full hex as tooltip. */
export function identCell(full: string): string {
  return `<td class="ident" title="${full}">${escapeHtml(identifierLabel(full))}</td>`;
}
/** Row attribute used by the per-table search to filter by identifier (label + hex). */
export function identAttr(full: string): string {
  return ` data-ident="${escapeHtml(`${identifierLabel(full)} ${full}`.toLowerCase())}"`;
}

export interface TableSpec {
  /** Stable id used to persist collapse/filter state across live re-renders. */
  id: string;
  title: string;
  tip?: string;
  /** Header cells, e.g. `${th(..)}${th(..)}`. */
  head: string;
  /** Body rows; each `<tr>` that should be searchable carries `data-ident`. */
  rows: string;
  /** Column count for the empty-state row. */
  cols: number;
  /** Show the slim identifier search bar. */
  searchable?: boolean;
  /** Render the body in a scroll area with a frozen (sticky) header row. */
  scroll?: boolean;
  /** If set, show a "⤓ CSV" button carrying this key; the download is wired in main.ts. */
  exportKey?: string;
}

/**
 * A titled table with a collapse toggle and (optionally) a slim search bar that
 * filters rows by identifier. Collapse/filter are wired by delegated listeners in
 * main.ts and persisted in app state, so they survive the live per-block re-render.
 */
export function table(spec: TableSpec): string {
  const search = spec.searchable
    ? `<input class="table-search" type="search" data-target="${spec.id}" placeholder="filter by identifier…" />`
    : "";
  const exportBtn = spec.exportKey
    ? `<button class="export-btn" data-export="${spec.exportKey}" title="Download this table as a CSV file (links stripped, full values kept)">⤓ CSV</button>`
    : "";
  const titleAttr = spec.tip ? ` title="${spec.tip}"` : "";
  return `
  <div class="tbl${spec.scroll ? " scroll" : ""}" data-table-id="${spec.id}">
    <div class="tbl-bar">
      <button class="collapse-btn" data-target="${spec.id}" title="Collapse / expand" aria-label="Collapse or expand">▾</button>
      <h3${titleAttr}>${spec.title}</h3>
      ${search}
      <span class="tbl-count" data-target="${spec.id}"></span>
      ${exportBtn}
    </div>
    <div class="tbl-body">
      <table>
        <thead><tr>${spec.head}</tr></thead>
        <tbody>${spec.rows || emptyRow(spec.cols)}</tbody>
      </table>
    </div>
  </div>`;
}

function cohortCell(status: CohortStatus): string {
  switch (status.kind) {
    case "blocked":
      return `<span class="bad" title="${TIPS.cohort}">⚠ waiting for cohort (${status.waiting}/${status.size})</span>`;
    case "ready":
      return `<span class="ok" title="${TIPS.cohort}">cohort ready (${status.waiting}/${status.size})</span>`;
    case "paused":
      return `<span class="warn" title="${TIPS.cohort}">onboarding paused (suspensions)</span>`;
    default:
      return `<span class="muted">—</span>`;
  }
}

/** Banner shown when members are stuck below the cohort size — the #1060 case. */
function cohortBanner(collections: PeopleCollection[]): string {
  const blocked = collections
    .map((c) => ({ c, s: cohortStatus(c) }))
    .filter((x) => x.s.kind === "blocked");
  if (!blocked.length) return "";
  const items = blocked
    .map(({ c, s }) => {
      const st = s as { waiting: number; size: number };
      return `<li><b>${escapeHtml(identifierLabel(c.identifier))}</b>: ${st.waiting} member(s) waiting, but cohort size is ${st.size} — ring not rebuilt, nothing propagates to Asset Hub until ${st.size - st.waiting} more join (or self_include is used).</li>`;
    })
    .join("");
  return `<div class="banner bad" title="${TIPS.cohort}">⚠ Cohort gating is blocking propagation:<ul>${items}</ul></div>`;
}

/** A small "open in PAPI console" link for a chain heading. */
function consoleLink(url: string): string {
  return `<a class="console-link" href="${url}" target="_blank" rel="noopener" title="Open this chain in the PAPI dev console (dev.papi.how)">↗ PAPI console</a>`;
}

/** Storage reads that failed on this chain. The panel still renders (each failed read
 *  falls back to an empty value), so without this the loss would be invisible. */
function readWarnings(warnings: string[]): string {
  if (warnings.length === 0) return "";
  return `<div class="notes" title="These storage entries could not be read — usually a pallet or field that changed in a runtime upgrade. The rest of the panel is unaffected.">
    <strong>${warnings.length} storage read${warnings.length > 1 ? "s" : ""} unavailable on this runtime</strong>
    ${warnings.map((w) => `<div>${escapeHtml(w)}</div>`).join("")}
  </div>`;
}

const fmtN = (x: number) => x.toLocaleString("en-US");

export function renderPeopleLive(p: PeopleLive, consoleUrl: string, ahParaId: number | null = null): string {
  const kinds = new Map(p.collections.map((c) => [c.identifier, collectionKind(c.identifier)]));
  const kindOf = (id: string): CollectionKind => kinds.get(id) ?? collectionKind(id);
  const ofKind = (...k: CollectionKind[]) => p.collections.filter((c) => k.includes(kindOf(c.identifier)));
  const sumActive = (cs: PeopleCollection[]) => cs.reduce((s, c) => s + c.activeMembers, 0);
  const peopleCols = ofKind("people");
  const recCols = ofKind("recycler");
  const paidCols = ofKind("paid");
  const otherCols = ofKind("other");
  const coinCols = [...recCols, ...paidCols];
  const ringsOf = (k: CollectionKind[]) => p.rings.filter((r) => k.includes(kindOf(r.identifier))).length;
  const inRings = sumActive(peopleCols);
  const lite = peopleCols.find((c) => identifierLabel(c.identifier) === "people-lite");
  const full = peopleCols.find((c) => identifierLabel(c.identifier) === "people");
  const coinKeys = sumActive(recCols);
  const paidKeys = sumActive(paidCols);
  const notYet = peopleCols.reduce((s, c) => s + c.queued + c.notIncluded, 0);

  const collectionRow = (c: PeopleCollection) =>
    `<tr${identAttr(c.identifier)}>${identCell(c.identifier)}<td class="num">${fmtN(c.activeMembers)}</td><td class="num">${c.currentRingIndex}</td><td class="num">${c.onboardingSize || "—"}</td><td class="num">${fmtN(c.queued + c.notIncluded)}</td><td>${cohortCell(cohortStatus(c))}</td></tr>`;
  const ringRow = (r: PeopleLive["rings"][number]) =>
    `<tr${identAttr(r.identifier)}>${identCell(r.identifier)}<td class="num">${r.ringIndex}</td><td class="num">${r.revision}</td>${rootCell(r.root)}</tr>`;
  const ringRows = (k: CollectionKind[]) =>
    [...p.rings]
      .filter((r) => k.includes(kindOf(r.identifier)))
      .sort((x, y) => x.identifier.localeCompare(y.identifier) || y.ringIndex - x.ringIndex)
      .map(ringRow)
      .join("");
  const colHead = (members: string, membersTip: string) =>
    `${th("Collection", TIPS.identifier)}${th(members, membersTip)}${th("Filling ring", TIPS.currentRingIdx)}${th("Cohort size", TIPS.onboardingSize)}${th("Awaiting", TIPS.awaiting)}${th("Onboarding", TIPS.cohort)}`;
  const ringHead = `${th("Collection", TIPS.identifier)}${th("Ring", TIPS.ringIndex)}${th("Rev", TIPS.revision)}${th("Root (start)", TIPS.root)}`;

  const n = p.notifier;
  const batch = n.currentBatch
    ? `batch #${n.currentBatch.sequence}, sealed at block #${n.currentBatch.sealedAt} (${fmtAgo(n.currentBatch.sourceTimeS)}), ${n.currentBatch.remainingSubscribers} subscriber(s) still to receive it`
    : `<span class="ok">none — the notifier is idle</span>`;
  const pages = n.pendingUpdatesPerPage.length
    ? n.pendingUpdatesPerPage.map((x) => `page ${x.page}: ${x.count}`).join(", ")
    : "none";
  const subs = n.subscribers.length
    ? n.subscribers.map((s) => `${paraLabel(s.paraId, ahParaId)}, subscribed from batch #${s.lastInitSequence}`).join("; ")
    : "none";
  const got = n.subscribersWithCurrentBatch.map((id) => paraLabel(id, ahParaId)).join(", ");

  return `
  <section class="panel">
    <h2>People <small>${escapeHtml(p.chainName)} · #${fmtN(p.finalized)}</small>${consoleLink(consoleUrl)}</h2>
    ${readWarnings(p.warnings)}
    ${cohortBanner(peopleCols)}
    <div class="cards">
      <div class="card" title="${TIPS.peopleInRings}"><div class="k">People in rings</div><div class="v">${fmtN(inRings)}</div><div class="ov-sub">${lite ? `${fmtN(lite.activeMembers)} lite` : ""}${full ? ` · ${fmtN(full.activeMembers)} full` : ""}${notYet ? ` · ${fmtN(notYet)} waiting` : ""}</div></div>
      <div class="card" title="${TIPS.coinKeys}"><div class="k">Coin keys in recycler rings</div><div class="v">${fmtN(coinKeys)}</div><div class="ov-sub">${recCols.length} recyclers${paidKeys ? ` · ${fmtN(paidKeys)} paid-token keys` : ""}</div></div>
      <div class="card" title="${TIPS.collections}"><div class="k">Collections</div><div class="v">${peopleCols.length} <small>people</small> · ${coinCols.length} <small>coinage</small>${otherCols.length ? ` · ${otherCols.length} <small>other</small>` : ""}</div></div>
      <div class="card" title="${TIPS.peopleRings}"><div class="k">Rings</div><div class="v">${ringsOf(["people"])} <small>people</small> · ${ringsOf(["recycler", "paid"])} <small>coinage</small>${otherCols.length ? ` · ${ringsOf(["other"])} <small>other</small>` : ""}</div></div>
    </div>
    <p class="group-cap">A ring member is a <b>key</b>, not a person. People collections hold one key per person. Coinage reuses the same ring machinery: loading a coin into a recycler adds its key to that denomination's ring, and the key stays there after the coin is unloaded. So people and coin keys are counted separately here: people in rings is the Overview's “people in rings”; coin keys are every coin ever loaded into a live recycler ring, of which the Coinage page's “waiting in recyclers” are the ones not unloaded yet.</p>

    <h3 title="${TIPS.notifier}">Members-notifier <small>sends ring changes to Asset Hub</small></h3>
    <table class="kv">
      <tr>${th("Sealed batch sequence", TIPS.sealedBatchSeq)}<td>${n.sealedBatchSequence}</td></tr>
      <tr>${th("Page state", TIPS.pageState)}<td>write page ${n.writePage} / send page ${n.sendPage} · last update at block #${n.lastUpdateBlock}</td></tr>
      <tr>${th("Ring changes not yet sealed", TIPS.pendingUpdates)}<td>${pages}</td></tr>
      <tr>${th("Batch being sent", TIPS.currentBatch)}<td>${batch}</td></tr>
      <tr>${th("Subscribers", TIPS.notifierSubscribers)}<td>${escapeHtml(subs)}</td></tr>
      <tr>${th("Already got this batch", TIPS.gotCurrentBatch)}<td>${escapeHtml(got) || "—"}</td></tr>
    </table>

    <div class="group-head"><h3>People collections</h3><span class="muted">propagated to Asset Hub</span></div>
    ${table({ id: "people-collections", title: "Collections", head: colHead("People in rings", TIPS.activeMembers), rows: peopleCols.map(collectionRow).join(""), cols: 6 })}
    ${table({ id: "people-rings", title: "Ring roots (current)", head: ringHead, rows: ringRows(["people"]), cols: 4, searchable: true })}

    <div class="group-head"><h3>Coinage collections</h3><span class="muted">recyclers and paid unload tokens · stay on People, not propagated</span></div>
    ${table({ id: "coinage-collections", title: "Collections", tip: "One recycler ring collection per coin denomination (coinage/recycler 2^d), plus one per paid-unload-token period (coinage/paidtkn #period).", head: colHead("Keys in rings", "Members.ActiveMembers: coin keys (recyclers) or bought tokens (paid) inside built ring roots"), rows: coinCols.map(collectionRow).join(""), cols: 6, searchable: true })}
    ${table({ id: "coinage-rings", title: "Ring roots (current)", head: ringHead, rows: ringRows(["recycler", "paid"]), cols: 4, searchable: true })}
    ${otherCols.length ? table({ id: "other-collections", title: "Other collections", head: colHead("Keys in rings", TIPS.activeMembers), rows: otherCols.map(collectionRow).join(""), cols: 6 }) + table({ id: "other-rings", title: "Other ring roots", head: ringHead, rows: ringRows(["other"]), cols: 4 }) : ""}
  </section>`;
}

export function renderAhLive(a: AhLive, consoleUrl: string): string {
  const stateRows = a.collections
    .map((c) => {
      const missing = c.missingIndices.length
        ? c.missingIndices.map((m) => `${m.index}(×${m.attempts})`).join(", ")
        : "—";
      const deleted = c.deletedIndices.length ? c.deletedIndices.join(", ") : "—";
      const cls = c.missingIndices.length ? "warn" : "";
      return `<tr class="${cls}"${identAttr(c.identifier)}>${identCell(c.identifier)}<td>${c.ringCount}</td><td>${c.nextRingIndex}</td><td>${c.nextScanIndex ?? "—"}</td><td>${escapeHtml(missing)}</td><td>${escapeHtml(deleted)}</td></tr>`;
    })
    .join("");

  // Most-recently-received first: order by the newest record's source sequence
  // (the notifier batch sequence that delivered it; monotonic, so higher = newer).
  const latestSeq = (r: (typeof a.rings)[number]): bigint =>
    r.records.length ? r.records[r.records.length - 1].sourceSequence : -1n;
  const ringRows = [...a.rings]
    .sort((x, y) => {
      const sx = latestSeq(x);
      const sy = latestSeq(y);
      return sy > sx ? 1 : sy < sx ? -1 : 0;
    })
    .map((r) => {
      const latest = r.records[r.records.length - 1];
      const rev = latest ? latest.revision : "—";
      const root = latest ? rootCell(latest.root) : "<td>—</td>";
      const src = latest ? fmtAgo(latest.sourceTimeS) : "—";
      const seq = latest ? latest.sourceSequence : "—";
      return `<tr${identAttr(r.identifier)}>${identCell(r.identifier)}<td>${r.ringIndex}</td><td>${rev}</td>${root}<td class="num">${seq}</td><td>${src}</td></tr>`;
    })
    .join("");

  const pr = a.processing;
  return `
  <section class="panel">
    <h2>Asset Hub <small>${escapeHtml(a.chainName)} · #${a.finalized}</small>${consoleLink(consoleUrl)}</h2>
    ${readWarnings(a.warnings)}
    <div class="cards">
      <div class="card" title="${TIPS.subscription}"><div class="k">Subscription</div><div class="v small">${escapeHtml(a.subscription)}</div></div>
      <div class="card" title="${TIPS.ringCollections}"><div class="k">Collections received</div><div class="v">${a.collections.length} <small>people</small></div></div>
      <div class="card" title="${TIPS.ringsStored}"><div class="k">Rings stored</div><div class="v">${a.rings.length}</div></div>
    </div>

    <h3 title="${TIPS.subscriberProcessing}">Subscriber processing</h3>
    <table class="kv">
      <tr>${th("Last processed sequence", TIPS.lastProcessedSeq)}<td>${pr.lastProcessedSequence}</td></tr>
      <tr>${th("Last batch received", TIPS.lastBatchReceived)}<td>${pr.lastBatchReceivedTimeS > 0n ? `${fmtTime(pr.lastBatchReceivedTimeS, "s")} (${fmtAgo(pr.lastBatchReceivedTimeS)})` : `<span class="muted" title="ProcessingState on this Asset Hub runtime has no last_batch_received_time field.">not available on this runtime</span>`}</td></tr>
      <tr>${th("Last replay request", TIPS.lastReplayRequest)}<td>${pr.lastReplayRequestTimeS > 0n ? `${fmtTime(pr.lastReplayRequestTimeS, "s")} (${fmtAgo(pr.lastReplayRequestTimeS)})` : "—"}</td></tr>
      <tr>${th("Generation", TIPS.generation)}<td>${a.generation ?? "—"}</td></tr>
    </table>

    ${table({
      id: "ah-collection-states",
      title: "Collection states",
      head: `${th("Identifier", TIPS.identifier)}${th("Ring count", TIPS.ringCount)}${th("Next idx", TIPS.nextIdx)}${th("Next scan", TIPS.nextScan)}${th("Missing (attempts)", TIPS.missing)}${th("Deleted", TIPS.deleted)}`,
      rows: stateRows,
      cols: 6,
      searchable: true,
    })}

    ${table({
      id: "ah-rings",
      title: "Ring roots (latest received)",
      head: `${th("Identifier", TIPS.identifier)}${th("Ring", TIPS.ringIndex)}${th("Rev", TIPS.revision)}${th("Root (start)", TIPS.root)}${th("From batch", TIPS.srcSeq)}${th("Sealed on People", TIPS.ahSealed)}`,
      rows: ringRows,
      cols: 6,
      searchable: true,
    })}
  </section>`;
}

export function renderInTransit(rows: InTransitRow[]): string {
  const body = [...rows]
    .sort((x, y) => y.ringIndex - x.ringIndex || x.identifier.localeCompare(y.identifier))
    .map((r) => {
      const status =
        r.ahRevision === null
          ? `<span class="bad">not on AH</span>`
          : r.behindBy > 0
            ? `<span class="warn">AH behind by ${r.behindBy}</span>`
            : `<span class="ok">in sync</span>`;
      return `<tr${identAttr(r.identifier)}>${identCell(r.identifier)}<td>${r.ringIndex}</td><td>${r.peopleRevision}</td><td>${r.ahRevision ?? "—"}</td><td>${status}</td></tr>`;
    })
    .join("");
  return `
  <section class="panel full">
    ${table({
      id: "intransit",
      title: `In transit <small>people rings · ${rows.filter((r) => r.behindBy === 0).length} of ${rows.length} in sync on Asset Hub</small>`,
      tip: TIPS.inTransit,
      head: `${th("Identifier", TIPS.identifier)}${th("Ring", TIPS.ringIndex)}${th("People rev", TIPS.peopleRev)}${th("AH rev", TIPS.ahRev)}${th("Status", TIPS.inTransitStatus)}`,
      rows: body,
      cols: 5,
      searchable: true,
    })}
  </section>`;
}

/** A block number rendered as a deep link into the PAPI explorer for its chain. */
function blockLink(block: number | null, chain: "people" | "assetHub", ep: Endpoints): string {
  if (block === null) return "";
  const endpoint = chain === "people" ? ep.people : ep.assetHub;
  return `<a class="block-link" href="${papiConsoleUrl(endpoint, block)}" target="_blank" rel="noopener" title="Open ${chain === "people" ? "People" : "Asset Hub"} block #${block} in the PAPI explorer">#${block}</a>`;
}

/** time + clickable block label, e.g. "12:01:03 #1234" where #1234 links to the explorer. */
function tb(timeMs: number | null, block: number | null, chain: "people" | "assetHub", ep: Endpoints): string {
  if (block === null && timeMs === null) return "—";
  const t = timeMs ? fmtTime(timeMs, "ms") : "—";
  return `${t}${block !== null ? ` <small>${blockLink(block, chain, ep)}</small>` : ""}`;
}

function ringLabel(identifier: string | null, ringIndex: number | null): string {
  if (!identifier) return `<span class="muted">pending</span>`;
  return `<span class="ident" title="${identifier}">${escapeHtml(identifierLabel(identifier))}</span> · ${ringIndex}`;
}

export function renderHistory(h: HistoryResult, ep: Endpoints): string {
  const notes = h.notes.length
    ? `<div class="notes">${h.notes.map((n) => `<div>⚠️ ${escapeHtml(n)}</div>`).join("")}</div>`
    : "";
  const summary = `
    <div class="hist-summary" title="${TIPS.historyWindow}">
      <div><b>People</b> window ${tb(h.people.fromTimeMs, h.people.fromBlock, "people", ep)} → ${tb(h.people.headTimeMs, h.people.headBlock, "people", ep)} · ${h.scannedPeople} blocks scanned</div>
      <div><b>Asset Hub</b> window ${tb(h.assetHub.fromTimeMs, h.assetHub.fromBlock, "assetHub", ep)} → ${tb(h.assetHub.headTimeMs, h.assetHub.headBlock, "assetHub", ep)} · ${h.scannedAh} blocks scanned</div>
      <div>${h.registrations.length} registrations · ${h.rings.length} ring builds · ${h.events.length} events${h.inProgress ? " · <span class=\"warn\">scanning…</span>" : ""}</div>
    </div>`;

  return `
  <section class="panel full">
    ${timingChartHtml()}
    <h2>Scanned window <small>3-stage pipeline: register → ring built (People) → received (AH)</small></h2>
    ${notes}
    ${summary}
    ${renderRegistrationDelays(h.registrations, ep)}
    ${renderRingLifecycles(h.rings, ep)}
    ${renderTimeline(h.events, ep)}
  </section>
  ${renderRecycling(h.recycling)}`;
}

const fmtMs = (ms: number | null) => (ms == null ? "—" : fmtTime(ms, "ms"));
const fmtDur = (ms: number | null) => (ms == null ? "—" : fmtDuration(ms));

/** Coinage recycler lifecycle: coins loaded at max age → recycler ring (re)built →
 *  unloaded. The load→built gap is how long the owner's balance stays unavailable. */
export function renderRecycling(r: RecyclingResult): string {
  const stuck = r.byValue.reduce((s, v) => s + v.pendingLoads, 0);
  const banner =
    stuck > 0
      ? `<div class="banner bad" title="A coin is removed from its owner when loaded into a recycler and only restored on unload (after the recycler ring is (re)built). These loads have no recycler ring build yet in the scanned window — balances still locked.">⚠ ${stuck} coin load(s) with no recycler ring build yet — balances still locked. Load more history if these loaded before the window.</div>`
      : "";

  const byValueRows = r.byValue
    .map((v) => {
      const lockCls = v.maxLockMs != null && v.maxLockMs >= 2 * 60 * 1000 ? "bad" : "";
      return `<tr data-ident="value ${v.value}">
        <td>${v.value}</td>
        <td>${v.loads}</td>
        <td>${v.builds}</td>
        <td>${v.unloadedCoins}</td>
        <td>${v.outstanding > 0 ? `<span class="warn">${v.outstanding}</span>` : "0"}</td>
        <td>${v.pendingLoads > 0 ? `<span class="bad">${v.pendingLoads}</span>` : "0"}</td>
        <td class="${lockCls}">${fmtDur(v.maxLockMs)}</td>
        <td>${fmtDur(v.avgLockMs)}</td>
        <td>${fmtMs(v.lastLoadTimeMs)}</td>
        <td>${fmtMs(v.lastBuiltTimeMs)}</td>
      </tr>`;
    })
    .join("");

  const lockRows = r.lockSamples
    .slice(0, 400)
    .map((s) => {
      const status = s.pending
        ? `<span class="bad">locked (no build yet)</span>`
        : `<span class="ok">unlockable</span>`;
      const lockCls = s.lockMs != null && s.lockMs >= 2 * 60 * 1000 ? "bad" : "";
      return `<tr data-ident="value ${s.value}">
        <td>${s.value}</td>
        <td>#${s.loadBlock}</td>
        <td>${fmtMs(s.loadTimeMs)}</td>
        <td>${s.builtBlock != null ? `#${s.builtBlock}` : "—"}</td>
        <td class="${lockCls}">${fmtDur(s.lockMs)}</td>
        <td>${status}</td>
      </tr>`;
    })
    .join("");

  const buildRows = r.builds
    .map(
      (b) => `<tr data-ident="value ${b.value} ring ${b.ringIndex}">
        <td>${b.value}</td>
        <td>${b.ringIndex}</td>
        <td>${b.revision}</td>
        <td>#${b.builtBlock}</td>
        <td>${fmtMs(b.builtTimeMs)}</td>
      </tr>`,
    )
    .join("");

  const summary = `<div class="hist-summary" title="Coins reaching MaximumAge (16) are loaded into a per-value recycler ring (a Members collection). The coin is removed from its owner — balance unavailable — until the recycler ring is (re)built and the owner unloads a fresh coin.">
    <div><b>${r.totalLoads}</b> coin load(s) · <b>${r.builds.length}</b> recycler ring build(s) · <b>${r.totalUnloadedCoins}</b> unloaded · <b>${r.totalOutstanding}</b> still locked (in window)</div>
  </div>`;

  return `
  <section class="panel full">
    <h2 title="Why a balance can go unavailable: a max-age coin must be recycled (loaded → recycler ring rebuilt → unloaded). The load→built gap is the lock window.">Coinage recycling <small>coin loaded (locked) → recycler ring built → unloaded</small></h2>
    ${banner}
    ${summary}
    ${table({
      id: "rec-by-value",
      title: "Recycler activity by coin value",
      tip: "Per coin denomination: loads (coins locked), recycler ring builds, unloaded coins, still-locked count, and the lock window (load → next ring build).",
      head: `${th("value", "Coin denomination (signed exponent)")}${th("loads", "Coins loaded into the recycler (each = one locked balance)")}${th("ring builds", "Recycler ring (re)builds")}${th("unloaded", "Coins freed by unloads")}${th("locked", "loads − unloaded in window")}${th("stuck", "Loads with no ring build yet")}${th("max lock", "Longest load→build gap")}${th("avg lock", "Average load→build gap")}${th("last load", "")}${th("last built", "")}`,
      rows: byValueRows,
      cols: 10,
      searchable: true,
    })}
    ${table({
      id: "rec-locks",
      title: "Lock windows (recent coin loads)",
      tip: "Each load paired to the recycler ring build that next made it unloadable. 'locked (no build yet)' means the balance is still unavailable in the scanned window.",
      head: `${th("value", "")}${th("loaded at", "Block the coin was loaded")}${th("load time", "")}${th("built at", "Block the recycler ring was (re)built")}${th("lock window", "built time − load time")}${th("status", "")}`,
      rows: lockRows,
      cols: 6,
      searchable: true,
      scroll: true,
    })}
    ${table({
      id: "rec-builds",
      title: "Recycler ring builds",
      tip: "Each recycler ring (re)build, by coin value and ring index. A build is when loaded coins for that value become unloadable.",
      head: `${th("value", "")}${th("ring", "Ring index")}${th("revision", "")}${th("built at", "Block")}${th("built time", "")}`,
      rows: buildRows,
      cols: 5,
      scroll: true,
    })}
  </section>`;
}

function renderRegistrationDelays(rows: RegistrationDelay[], ep: Endpoints): string {
  const body = rows
    .map((r) => {
      const total = r.totalMs;
      const slow =
        total !== null
          ? total >= SLOW_LAG_MS
          : r.pending && r.regTimeMs !== null && Date.now() - r.regTimeMs >= SLOW_LAG_MS;
      const flag = r.pending
        ? `<span class="bad">pending</span>`
        : slow
          ? `<span class="bad">slow</span>`
          : `<span class="ok">ok</span>`;
      const totalCell =
        total !== null
          ? `<span class="${slow ? "bad" : ""}">${fmtDuration(total)}</span>`
          : r.pending && r.regTimeMs
            ? `<span class="bad">${fmtDuration(Date.now() - r.regTimeMs)}+</span>`
            : "—";
      const search = escapeHtml(
        `${r.memberKey} ${r.identifier ? identifierLabel(r.identifier) : "pending"}`.toLowerCase(),
      );
      return `<tr data-ident="${search}">
        <td class="mono" title="${r.memberKey}">${shortHex(r.memberKey)}</td>
        <td>${tb(r.regTimeMs, r.regBlock, "people", ep)}</td>
        <td>${ringLabel(r.identifier, r.ringIndex)}</td>
        <td>${tb(r.builtTimeMs, r.builtBlock, "people", ep)}</td>
        <td>${tb(r.receivedTimeMs, r.receivedBlock, "assetHub", ep)}</td>
        <td>${r.onboardMs !== null ? fmtDuration(r.onboardMs) : "—"}</td>
        <td>${r.propagationMs !== null ? fmtDuration(r.propagationMs) : "—"}</td>
        <td>${totalCell}</td>
        <td>${flag}</td>
      </tr>`;
    })
    .join("");
  return table({
    id: "history-registrations",
    title: "Registrations → Asset Hub",
    tip: TIPS.regDelayTable,
    head: `${th("Member", TIPS.identifier)}${th("Registered", TIPS.regCol)}${th("Ring", TIPS.ringCol)}${th("Onboarded", TIPS.builtCol)}${th("Received (AH)", TIPS.receivedCol)}${th("reg→onboard", TIPS.regToOnboard)}${th("onboard→AH", TIPS.onboardToAh)}${th("total", TIPS.endToEnd)}${th("", TIPS.statusFlag)}`,
    rows: body,
    cols: 9,
    searchable: true,
    scroll: true,
    exportKey: "registrations",
  });
}

function renderRingLifecycles(rings: RingLifecycle[], ep: Endpoints): string {
  const body = rings
    .map((r) => {
      const note = r.receivedBeforeWindow
        ? `<span class="muted">received before window</span>`
        : r.receivedBlock === null
          ? `<span class="bad">not on AH</span>`
          : `<span class="ok">received</span>`;
      return `<tr${identAttr(r.identifier)}>
        ${identCell(r.identifier)}
        <td>${r.ringIndex}</td>
        <td>${tb(r.builtTimeMs, r.builtBlock, "people", ep)}</td>
        <td>${tb(r.receivedTimeMs, r.receivedBlock, "assetHub", ep)}</td>
        <td>${r.propagationMs !== null ? fmtDuration(r.propagationMs) : "—"}</td>
        <td>${note}</td>
      </tr>`;
    })
    .join("");
  return table({
    id: "history-rings",
    title: "Ring lifecycle (built → received)",
    tip: TIPS.lifecycle,
    head: `${th("Identifier", TIPS.identifier)}${th("Ring", TIPS.ringIndex)}${th("Built (People)", TIPS.builtPeople)}${th("Received (AH)", TIPS.appliedAh)}${th("propagation", TIPS.onboardToAh)}${th("Status", TIPS.statusFlag)}`,
    rows: body,
    cols: 6,
    searchable: true,
    scroll: true,
    exportKey: "rings",
  });
}

function renderTimeline(events: TimedEvent[], ep: Endpoints): string {
  const body = events
    .map((e) => {
      const where = e.chain === "people" ? "People" : "AH";
      const ring =
        e.identifier !== undefined
          ? `${identifierLabel(e.identifier)}${e.ringIndex !== undefined ? ` · ${e.ringIndex}` : ""}`
          : "";
      const detail = [ring, e.detail].filter(Boolean).join(" — ");
      const search = escapeHtml(`${e.kind} ${ring} ${e.detail ?? ""}`.toLowerCase());
      return `<tr class="${e.chain}" data-ident="${search}"><td>${e.timeMs ? fmtTime(e.timeMs, "ms") : "—"}</td><td><small>${blockLink(e.block, e.chain, ep)}</small></td><td>${where}</td><td>${escapeHtml(e.kind)}</td><td class="mono detail">${escapeHtml(detail)}</td></tr>`;
    })
    .join("");
  return table({
    id: "history-timeline",
    title: "Event timeline",
    tip: TIPS.timeline,
    head: `<th>Time</th><th>Block</th><th>Chain</th><th>Event</th><th>Detail</th>`,
    rows: body,
    cols: 5,
    searchable: true,
    scroll: true,
    exportKey: "timeline",
  });
}

function emptyRow(cols: number): string {
  return `<tr><td colspan="${cols}" class="empty">no data</td></tr>`;
}
