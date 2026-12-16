// Overview page rendering: a headline adoption count, a one-line health verdict, and a
// dense grid of figures for the People chain and Asset Hub, each with a one-line
// plain-language caption (visible) plus a longer tooltip and the exact storage item it
// comes from.
//
// Pure: takes whatever state is available (any part may still be null while the
// first reads are in flight) and returns an HTML string. Figures whose source is
// not loaded yet show "…"; figures whose source is unavailable on this runtime
// show "—" and say so in the tooltip.

import { cohortStatus } from "./domain";
import type { CoinageSummary } from "./coinage";
import { LITE_ID, type OverviewExtras, PEOPLE_ID, type PersonCollection } from "./overview";
import { escapeHtml, fmtDuration, fmtInt as n, fmtUnits } from "./format";
import { AGE_BAD_MS, AGE_WARN_MS, papiConsoleUrl, SLOW_LAG_MS } from "./config";
import { identAttr, identCell, table, th } from "./ui";
import type { GrowthSummary, RecentActivity } from "./trends";
import { fmtDayUtc, sparklineSvg } from "./viz";
import type { BulletinChain } from "./bulletin";
import { type BulletinBucket, bulletinSum } from "./trends";
import { fmtSiBytes } from "./trendsui";
import type { SnapshotRow } from "./snapshots";

type Status = "ok" | "warn" | "bad" | "";

interface Figure {
  label: string;
  /** Pre-formatted value ("…" while loading, "—" when unavailable). */
  value: string;
  /** Optional link for the value (a block in the explorer, another page). */
  href?: string;
  /** Optional secondary line under the value (already HTML-safe). */
  sub?: string;
  /** Short plain-language meaning, shown under the value. */
  caption: string;
  /** Longer explanation for the tooltip. */
  tip?: string;
  /** Storage item / event / RPC the figure is read from. */
  source: string;
  chain: "People" | "Asset Hub" | "both" | "Bulletin" | "Snapshots";
  status?: Status;
}

export interface OverviewInput {
  extras: OverviewExtras | null;
  coinage: CoinageSummary | null;
  /** People-joined growth from the snapshot store; null hides the sparkline and deltas
   *  (also on networks the snapshots do not describe). */
  growth: GrowthSummary | null;
  /** Last day / week from the snapshots (Polkadot only), or null. */
  activity: RecentActivity | null;
  /** Newest snapshot row (Polkadot only): coins held, which are not read live. */
  latestRow: SnapshotRow | null;
  /** Bulletin chain, when its separate connection is up; null hides the section. */
  bulletin: { chain: BulletinChain | null; buckets: BulletinBucket[] | null } | null;
  /** Bulletin connection state, for the health line ("off" = not configured). */
  bulletinLink: "off" | "connecting" | "ready" | "unavailable";
  endpoints: { people: string; assetHub: string };
  /** Wall clock used for "x ago" figures (injected so rendering stays pure). */
  nowMs: number;
}

const LOADING = "…";
const NA = "—";



/** Storage paths are long unbroken strings: allow line breaks only after ".", "," and "_". */
function breakable(path: string): string {
  return escapeHtml(path).replace(/([.,_])/g, "$1<wbr>");
}

const chainClass = (c: Figure["chain"]) =>
  c === "People" ? "people" : c === "Asset Hub" ? "ah" : c === "Bulletin" ? "bulletin" : "both";

function figure(f: Figure): string {
  const tip = `${f.caption}${f.tip ? ` ${f.tip}` : ""}`;
  // Status is always spelled out next to the value (colour is never the only cue).
  const statusWord = f.status === "ok" ? "OK" : f.status === "warn" ? "Attention" : f.status === "bad" ? "Problem" : "";
  const ext = f.href && /^https?:/.test(f.href);
  const value = f.href
    ? `<a href="${escapeHtml(f.href)}"${ext ? ' target="_blank" rel="noopener"' : ""}>${escapeHtml(f.value)}</a>`
    : escapeHtml(f.value);
  return `<div class="metric-card ov-fig${f.status ? ` st-${f.status}` : ""}" title="${escapeHtml(tip)}">
    <div class="metric-head">
      <span class="k">${escapeHtml(f.label)}</span>
      <span class="metric-chain chain-${chainClass(f.chain)}">${escapeHtml(f.chain === "both" ? "Both chains" : f.chain)}</span>
    </div>
    <div class="v"><span>${value}</span>${statusWord ? `<span class="st-word ${f.status}"><span class="status-dot ${f.status}" aria-hidden="true"></span>${statusWord}</span>` : ""}</div>
    ${f.sub ? `<div class="ov-sub">${f.sub}</div>` : ""}
    <div class="ov-caption">${escapeHtml(f.caption)}</div>
    <div class="metric-source mono" title="The exact source of this figure.">${breakable(f.source)}</div>
  </div>`;
}

function section(id: string, title: string, intro: string, figures: Figure[], extra = ""): string {
  return `<section class="block" id="ov-${id}" aria-labelledby="ov-${id}-h">
    <div class="block-head"><h2 id="ov-${id}-h">${escapeHtml(title)}</h2><p>${intro}</p></div>
    <div class="tiles">${figures.map(figure).join("")}</div>
    ${extra}
  </section>`;
}

/** Block age: how long ago the finalized block was produced, judged against wall clock. */
export function blockAge(timeMs: number | null | undefined, nowMs: number): { value: string; status: Status; ms: number | null } {
  if (timeMs === null || timeMs === undefined) return { value: NA, status: "", ms: null };
  const age = Math.max(0, nowMs - timeMs);
  return { value: fmtDuration(age), status: age > AGE_BAD_MS ? "bad" : age > AGE_WARN_MS ? "warn" : "ok", ms: age };
}

function ago(timeMs: number | null, nowMs: number): string {
  return timeMs === null || timeMs <= 0 ? NA : `${fmtDuration(Math.max(0, nowMs - timeMs))} ago`;
}

// ---------- Derived figures shared by the verdict and the sections ----------

interface Derived {
  lite: PersonCollection | null;
  full: PersonCollection | null;
  joined: number | null;
  inRings: number | null;
  waiting: number | null;
  blocked: boolean;
  /** Filling rings compared with Asset Hub: in sync / compared. */
  ringsInSync: number;
  ringsCompared: number;
  maxBehind: number;
  sealed: bigint | null;
  applied: bigint | null;
  pendingBatches: bigint | null;
  batchAgeMs: number | null;
  missing: number | null;
  lastRecTimeS: bigint | null;
}

function derive(i: OverviewInput): Derived {
  const x = i.extras;
  const p = x?.people ?? null;
  const a = x?.assetHub ?? null;
  const coll = (id: string) => p?.collections.find((c) => c.identifier === id) ?? null;
  const lite = coll(LITE_ID);
  const full = coll(PEOPLE_ID);
  const joined = p && (p.litePeople !== null || p.fullPeople !== null) ? (p.litePeople ?? 0) + (p.fullPeople ?? 0) : null;
  const inRings = p ? p.collections.reduce((s, c) => s + (c.activeMembers ?? 0), 0) : null;
  const waiting = p ? p.collections.reduce((s, c) => s + c.queued + c.notIncluded, 0) : null;
  const blocked = !!p?.collections.some((c) => cohortStatus({ ...c, activeMembers: c.activeMembers ?? 0 }).kind === "blocked");
  let ringsInSync = 0;
  let ringsCompared = 0;
  let maxBehind = 0;
  let lastRecTimeS: bigint | null = null;
  let latestRecSeq: bigint | null = null;
  for (const r of a?.rings ?? []) {
    const c = coll(r.identifier);
    if (!c || c.currentRevision === null) continue;
    ringsCompared++;
    const behind = r.revision === null ? c.currentRevision + 1 : Math.max(0, c.currentRevision - r.revision);
    if (behind === 0) ringsInSync++;
    maxBehind = Math.max(maxBehind, behind);
    if (r.sourceTimeS !== null && (lastRecTimeS === null || r.sourceTimeS > lastRecTimeS)) lastRecTimeS = r.sourceTimeS;
    if (r.sourceSequence !== null && (latestRecSeq === null || r.sourceSequence > latestRecSeq)) latestRecSeq = r.sourceSequence;
  }
  const sealed = p?.notifier.sealedSeq ?? null;
  const applied = a ? (a.processedSeq !== null && a.processedSeq > 0n ? a.processedSeq : latestRecSeq) : null;
  const pendingBatches = sealed !== null && applied !== null ? (sealed > applied ? sealed - applied : 0n) : null;
  const batch = p?.notifier.batch ?? null;
  return {
    lite,
    full,
    joined,
    inRings,
    waiting,
    blocked,
    ringsInSync,
    ringsCompared,
    maxBehind,
    sealed,
    applied,
    pendingBatches,
    batchAgeMs: batch ? i.nowMs - Number(batch.sourceTimeS) * 1000 : null,
    missing: a ? a.collections.reduce((s, c) => s + c.missing, 0) : null,
    lastRecTimeS,
  };
}

/** "In transit" is normal for a block or two after every ring change; it needs
 *  attention only when a batch has been on its way for longer than SLOW_LAG_MS or
 *  more than one batch is queued. */
function transitStatus(d: Derived): Status {
  if (d.pendingBatches === null) return "";
  if (d.pendingBatches === 0n) return "ok";
  if (d.pendingBatches > 1n || (d.batchAgeMs !== null && d.batchAgeMs >= SLOW_LAG_MS)) return "warn";
  return "ok";
}

/** A filling ring one revision behind while exactly that one batch is on its way
 *  (and not slow) is the normal in-flight state, not a lag. */
function syncStatus(d: Derived): Status {
  if (d.ringsCompared === 0) return "";
  if (d.ringsInSync === d.ringsCompared) return "ok";
  return d.maxBehind <= 1 && d.pendingBatches === 1n && transitStatus(d) === "ok" ? "ok" : "warn";
}

// ---------- Health verdict ----------

interface Check {
  label: string;
  status: Status;
  detail: string;
  href: string;
}

function checks(i: OverviewInput, d: Derived): Check[] {
  const x = i.extras;
  if (!x) return [];
  const out: Check[] = [];
  const pAge = blockAge(x.people.timeMs, i.nowMs);
  const aAge = blockAge(x.assetHub.timeMs, i.nowMs);
  out.push({ label: "People block age", status: pAge.status, detail: pAge.value, href: "#overview/chains" });
  out.push({ label: "Asset Hub block age", status: aAge.status, detail: aAge.value, href: "#overview/chains" });
  const sub = x.assetHub.subscription;
  out.push({ label: "AH subscription", status: sub === null ? "" : sub === "Active" ? "ok" : "bad", detail: sub ?? NA, href: "#live" });
  out.push({
    label: "Rings in sync on AH",
    status: syncStatus(d),
    detail: `${d.ringsInSync}/${d.ringsCompared} filling rings${d.ringsInSync < d.ringsCompared && syncStatus(d) === "ok" ? ", update in flight" : ""}`,
    href: "#live",
  });
  out.push({
    label: "Batches in transit",
    status: transitStatus(d),
    detail: d.pendingBatches === null ? NA : `${d.pendingBatches}${d.batchAgeMs !== null && d.pendingBatches > 0n ? `, oldest sealed ${fmtDuration(d.batchAgeMs)} ago` : ""}`,
    href: "#live",
  });
  out.push({ label: "Missing rings on AH", status: d.missing === null ? "" : d.missing > 0 ? "bad" : "ok", detail: n(d.missing), href: "#live" });
  out.push({
    label: "Onboarding",
    status: d.blocked ? "warn" : "ok",
    detail: d.blocked ? "waiting for a full cohort" : "not blocked",
    href: "#overview/identity",
  });
  if (i.bulletinLink !== "off") {
    const c = i.bulletin?.chain ?? null;
    const bAge = blockAge(c?.timeMs, i.nowMs);
    out.push({
      label: "Bulletin",
      status: i.bulletinLink === "unavailable" ? "bad" : i.bulletinLink === "connecting" || !c ? "" : bAge.status,
      detail: i.bulletinLink === "unavailable" ? "unreachable" : c ? `block ${bAge.value} old` : "connecting",
      href: "#bulletin",
    });
  }
  return out;
}

function verdict(i: OverviewInput, d: Derived): string {
  const cs = checks(i, d);
  if (!cs.length) return `<div class="verdict pending" role="status"><span class="status-dot" aria-hidden="true"></span><span>Checking both chains…</span></div>`;
  const failing = cs.filter((c) => c.status === "warn" || c.status === "bad");
  const unknown = cs.filter((c) => c.status === "");
  const asOf = `People #${n(i.extras!.people.finalized)} · Asset Hub #${n(i.extras!.assetHub.finalized)}`;
  if (!failing.length) {
    const names = cs.filter((c) => c.status === "ok").map((c) => c.label).join(", ");
    return `<div class="verdict ok" role="status" title="${escapeHtml(`Passing: ${names}.`)}">
      <span class="st-word ok"><span class="status-dot ok" aria-hidden="true"></span>All OK</span>
      <span class="verdict-text">${cs.length - unknown.length} of ${cs.length} checks pass${unknown.length ? ` · ${unknown.length} still loading` : ""} — ${escapeHtml(names)}.</span>
      <span class="verdict-asof">${escapeHtml(asOf)}</span>
    </div>`;
  }
  const worst = failing.some((c) => c.status === "bad") ? "bad" : "warn";
  const items = failing
    .map((c) => `<li><a href="${c.href}"><b>${escapeHtml(c.label)}</b></a> <span class="${c.status}">${escapeHtml(c.detail)}</span></li>`)
    .join("");
  return `<div class="verdict ${worst}" role="status">
    <span class="st-word ${worst}"><span class="status-dot ${worst}" aria-hidden="true"></span>${worst === "bad" ? "Problem" : "Attention"}</span>
    <span class="verdict-text">${failing.length} of ${cs.length} checks need a look:</span>
    <ul class="verdict-list">${items}</ul>
    <span class="verdict-asof">${escapeHtml(asOf)}</span>
  </div>`;
}

// ---------- Headline ----------

function delta(v: number | null, label: string): string {
  if (v === null) return "";
  const cls = v > 0 ? "up" : v < 0 ? "down" : "flat";
  const icon = v > 0 ? "▲" : v < 0 ? "▼" : "•";
  const sign = v > 0 ? "+" : "";
  return `<span class="delta ${cls}" title="Change in lite + full people over the last ${label}, from the hourly snapshots."><span class="tri" aria-hidden="true">${icon}</span><b>${sign}${n(v)}</b><span class="delta-k">in ${label}</span></span>`;
}

function hero(i: OverviewInput, d: Derived): string {
  const p = i.extras?.people ?? null;
  const g = i.growth;
  // Before the first live read, the newest snapshot stands in (and says so).
  const value = p === null ? (g ? n(g.latest) : LOADING) : n(d.joined);
  const lite = p?.litePeople ?? null;
  const full = p?.fullPeople ?? null;
  const tip =
    "Everyone who has joined Polkadot People: lite people (verified as one unique device) plus full people (proof of personhood). Read from the two on-chain counters, the same numbers the hourly snapshots and the Trends page use.";
  const sum = (lite ?? 0) + (full ?? 0);
  const pct = (x: number | null) => (sum > 0 && x ? (x / sum) * 100 : 0);
  const split = p
    ? `<div class="hero-split">
        <div class="splitbar" role="img" aria-label="${escapeHtml(`${n(lite)} lite, ${n(full)} full`)}">${
          pct(lite) > 0 ? `<span class="seg slot-1" style="width:${pct(lite).toFixed(2)}%"></span>` : ""
        }${pct(full) > 0 ? `<span class="seg slot-2" style="width:${pct(full).toFixed(2)}%"></span>` : ""}</div>
        <div class="split-legend">
          <span><i class="key key-rect slot-1"></i><b>${escapeHtml(n(lite))}</b> lite people</span>
          <span><i class="key key-rect slot-2"></i><b>${escapeHtml(n(full))}</b> full people</span>
        </div>
      </div>`
    : "";
  const days = g && g.points.length > 1 ? Math.max(1, Math.round((g.latestTs - g.points[0][0]) / 86_400_000)) : 0;
  const spark =
    g && g.points.length > 1
      ? `<div class="hero-spark" title="Lite + full people at each hourly snapshot over the last 30 days, or as far back as the snapshot store keeps (see Trends).">
          <div class="spark-head"><span>Growth over the last ${days} days</span><a href="#trends" class="spark-link">Open Trends</a></div>
          ${sparklineSvg(g.points, { width: 300, height: 72, label: `People joined over the last ${days} days, from ${n(g.points[0][1])} to ${n(g.latest)}` })}
          <div class="spark-axis"><span>${escapeHtml(fmtDayUtc(g.points[0][0]))}: ${escapeHtml(n(g.points[0][1]))}</span><span>${escapeHtml(fmtDayUtc(g.latestTs))}: ${escapeHtml(n(g.latest))}</span></div>
        </div>`
      : "";
  return `<section class="hero">
    <div class="hero-band" aria-hidden="true"></div>
    <div class="hero-body">
    <div class="hero-main" title="${escapeHtml(tip)}">
      <h2 class="hero-label">People who have joined Polkadot People</h2>
      <div class="hero-row">
        <div class="hero-num${value === LOADING ? " loading" : ""}">${escapeHtml(value)}</div>
        ${g ? `<div class="hero-deltas">${delta(g.delta24h, "24 hours")}${delta(g.delta7d, "7 days")}</div>` : ""}
      </div>
      ${split}
      <div class="hero-src">${
        p
          ? `Live from People #${escapeHtml(n(p.finalized))} · <span class="mono">PeopleLite.CounterForLitePeople + People.CounterForKeys</span>`
          : g
            ? `Latest snapshot (${escapeHtml(ago(g.latestTs, i.nowMs))}); live count loading…`
            : "Reading the People chain…"
      }</div>
    </div>
    ${spark}
    </div>
  </section>`;
}

// ---------- Sections ----------

function identityFigures(i: OverviewInput, d: Derived): Figure[] {
  const p = i.extras?.people ?? null;
  const notInRing = d.joined !== null && d.inRings !== null ? d.joined - d.inRings : null;
  return [
    {
      label: "Lite people",
      value: p ? n(p.litePeople) : LOADING,
      caption: "Accounts attested as a lite person (one person per unique device).",
      tip: "Lite personhood is the entry level: a verifier attests that the account belongs to a unique device.",
      source: "PeopleLite.CounterForLitePeople",
      chain: "People",
    },
    {
      label: "Full people",
      value: p ? n(p.fullPeople) : LOADING,
      caption: "Individuals recognised with a full proof of personhood.",
      tip: "Full personhood is the stronger tier. Zero means no one has completed it on this network yet.",
      source: "People.CounterForKeys",
      chain: "People",
    },
    {
      label: "People in rings",
      value: p ? n(d.inRings) : LOADING,
      sub: p ? `${n(d.lite?.activeMembers)} lite · ${n(d.full?.activeMembers)} full${notInRing !== null && notInRing !== 0 ? ` · ${notInRing > 0 ? `${n(notInRing)} fewer than joined` : `${n(-notInRing)} more keys than people`}` : " · everyone who joined"}` : undefined,
      caption: "People whose key is inside a built ring, so they can prove membership anonymously. Matches “People in rings” on Ring propagation.",
      tip: "Rings are the anonymity sets: a ring-VRF proof shows you are one of a ring's members without revealing which one. A person who has registered but whose cohort is not onboarded yet is counted above but not here; a gap that “Waiting to be onboarded” does not explain means the registry and the rings disagree (for example a key not added to, or removed from, a ring).",
      source: "Members.ActiveMembers(people-lite) + (people)",
      chain: "People",
      href: "#live",
    },
    {
      label: "Waiting to be onboarded",
      value: p ? n(d.waiting) : LOADING,
      sub: d.lite ? `lite ring #${d.lite.currentRingIndex} filling · cohort size ${d.lite.onboardingSize || 1}` : undefined,
      caption: "Registered but not yet in a built ring (queued, or waiting for their cohort).",
      tip: "A ring is only rebuilt once a full cohort is waiting, which protects anonymity. If fewer than the cohort size are waiting, they stay here until more people join.",
      source: "Members.OnboardingQueue + Members.RingKeysStatus(current ring): total − included",
      chain: "People",
      status: !p ? "" : d.blocked ? "warn" : "ok",
    },
    {
      label: "Personal IDs issued",
      value: p ? n(p.nextPersonalId) : LOADING,
      caption: "Permanent personal IDs handed out to full people so far.",
      source: "People.NextPersonalId",
      chain: "People",
    },
  ];
}

function propagationFigures(i: OverviewInput, d: Derived): Figure[] {
  const p = i.extras?.people ?? null;
  const a = i.extras?.assetHub ?? null;
  const both = p && a;
  const batch = p?.notifier.batch ?? null;
  return [
    {
      label: "Filling rings in sync on AH",
      value: both ? `${d.ringsInSync} / ${d.ringsCompared}` : LOADING,
      sub: both && d.maxBehind > 0 ? `worst is ${n(d.maxBehind)} revision(s) behind${syncStatus(d) === "ok" ? " · update in flight" : ""}` : undefined,
      caption: "The ring each people collection is filling now: does Asset Hub hold its latest root?",
      tip: "Apps on Asset Hub verify membership proofs against these roots, so a ring that is behind means recent joiners cannot be verified there yet. Only the filling ring changes during normal onboarding; every ring is compared on the Ring propagation page.",
      source: "Members.Root(collection, current ring) vs MembersSubscriber.RingRoots",
      chain: "both",
      status: !both ? "" : syncStatus(d),
      href: "#live",
    },
    {
      label: "Update batches in transit",
      value: d.pendingBatches === null ? (both ? NA : LOADING) : n(d.pendingBatches),
      sub: d.sealed !== null && d.applied !== null ? `sealed #${n(d.sealed)} on People · applied #${n(d.applied)} on AH` : undefined,
      caption: "Batches of ring changes sealed on People but not yet applied on Asset Hub. One for a few blocks after a change is normal.",
      source: "MembersNotifier.SealedBatchSequence − MembersSubscriber.ProcessingState",
      chain: "both",
      status: transitStatus(d),
    },
    {
      label: "Last ring update reached AH",
      value: a ? (d.lastRecTimeS !== null ? ago(Number(d.lastRecTimeS) * 1000, i.nowMs) : NA) : LOADING,
      caption: "When the newest root of a filling ring now on Asset Hub was sealed on People.",
      tip: "Batches are only sent when rings change, so a long gap can simply mean nobody new joined.",
      source: "MembersSubscriber.RingRoots (source_time)",
      chain: "Asset Hub",
    },
    {
      label: "Notifier",
      value: p ? (batch ? `sending #${batch.sequence}` : "idle") : LOADING,
      sub: batch
        ? `${batch.remainingSubscribers} subscriber(s) left · sealed ${fmtDuration(d.batchAgeMs ?? 0)} ago`
        : p
          ? `${n(p.notifier.pendingUpdates)} ring change(s) waiting to be batched`
          : undefined,
      caption: "The People-side sender that pushes ring changes to Asset Hub over XCM.",
      tip: "idle = nothing to send. A batch that stays in 'sending' for minutes is the usual cause of propagation lag.",
      source: "MembersNotifier.CurrentBatch, PageUpdatesCount",
      chain: "People",
      status: !p ? "" : batch && (d.batchAgeMs ?? 0) >= SLOW_LAG_MS ? "bad" : "ok",
    },
    {
      label: "Missing rings on AH",
      value: a ? n(d.missing) : LOADING,
      caption: "Ring indices Asset Hub knows exist but has not received (it asks People to replay them).",
      source: "MembersSubscriber.RingCollectionStates.missing_indices",
      chain: "Asset Hub",
      status: !a ? "" : (d.missing ?? 0) > 0 ? "bad" : "ok",
    },
    {
      label: "AH subscription",
      value: a ? (a.subscription ?? NA) : LOADING,
      sub: a ? `generation ${a.generation ?? NA} · ${a.collections.length} collection(s)${a.initSeq !== null ? ` · since batch #${n(a.initSeq)}` : ""}` : undefined,
      caption: "Whether Asset Hub is subscribed to People's ring updates.",
      source: "MembersSubscriber.Subscription, CurrentGeneration",
      chain: "Asset Hub",
      status: !a || a.subscription === null ? "" : a.subscription === "Active" ? "ok" : "bad",
    },
  ];
}

function activityFigures(i: OverviewInput): Figure[] | null {
  const r = i.activity;
  if (!r) return null;
  const fresh = i.nowMs - r.latestTs < 3 * 3_600_000;
  const asOf = `as of the snapshot ${ago(r.latestTs, i.nowMs)}`;
  return [
    {
      label: "New people",
      value: r.newPeople24h === null ? NA : `+${n(r.newPeople24h)}`,
      sub: r.newPeople7d === null ? undefined : `+${n(r.newPeople7d)} in 7 days`,
      caption: `Lite + full people added in the last 24 hours, ${asOf}.`,
      source: "Δ snapshot ppl (CounterForLitePeople + CounterForKeys)",
      chain: "Snapshots",
      href: "#trends",
    },
    {
      label: "Ring rebuilds",
      value: r.rebuilds24h === null ? NA : n(r.rebuilds24h),
      sub: [r.rebuilds7d === null ? "" : `${n(r.rebuilds7d)} in 7 days`, r.batches24h === null ? "" : `${n(r.batches24h)} batches sealed in 24 h`].filter(Boolean).join(" · ") || undefined,
      caption: "People-ring roots rebuilt in the last 24 hours (each onboarded cohort rebuilds one).",
      source: "Δ snapshot Σ col.rev, Δ notif.seq",
      chain: "Snapshots",
      href: "#trends",
    },
    {
      label: "Propagation lag at snapshots",
      value: r.maxLagSeq24h === null ? NA : r.laggingRows24h === 0 ? "in sync" : `${n(r.laggingRows24h)} of ${n(r.rows24h)}`,
      sub: r.maxLagSeq24h !== null && r.laggingRows24h > 0 ? `worst: ${n(r.maxLagSeq24h)} batch(es), ${n(r.maxLagRevs24h)} revision(s) behind` : `${n(r.rows24h)} hourly snapshots in 24 h`,
      caption: "Snapshots in the last 24 hours where Asset Hub was behind People. A snapshot can catch a batch in flight; repeated lag is the signal.",
      source: "snapshot lag.seq, lag.revs",
      chain: "Snapshots",
      status: r.maxLagSeq24h === null ? "" : r.laggingRows24h > 2 ? "warn" : "ok",
      href: "#trends",
    },
  ].map((f) => (fresh ? f : { ...f, sub: `${f.sub ? `${f.sub} · ` : ""}<span class="warn">snapshots are stale</span>` })) as Figure[];
}

function chainFigures(i: OverviewInput): Figure[] {
  const out: Figure[] = [];
  for (const [label, v, ep] of [
    ["People", i.extras?.people ?? null, i.endpoints.people],
    ["Asset Hub", i.extras?.assetHub ?? null, i.endpoints.assetHub],
  ] as const) {
    const age = blockAge(v?.timeMs, i.nowMs);
    out.push(
      {
        label: `${label} finalized block`,
        value: v ? `#${n(v.finalized)}` : LOADING,
        href: v ? papiConsoleUrl(ep, v.finalized) : undefined,
        sub: v ? escapeHtml(v.chainName) : undefined,
        caption: "Latest block that can no longer be reverted. Opens in the PAPI explorer.",
        source: "chainHead finalized block",
        chain: label,
      },
      {
        label: `${label} block age`,
        value: v ? age.value : LOADING,
        caption: `Time since that block was produced. Up to a minute or so is normal for a parachain; over ${fmtDuration(AGE_WARN_MS)} means the chain or this RPC is lagging.`,
        source: "Timestamp.Now at the finalized block vs your clock",
        chain: label,
        status: age.status,
      },
      {
        label: `${label} runtime`,
        value: v ? (v.specVersion !== null ? `v${v.specVersion}` : NA) : LOADING,
        sub: v?.specName ? escapeHtml(v.specName) : undefined,
        caption: "Version of the chain's on-chain logic currently running.",
        source: "state_getRuntimeVersion",
        chain: label,
      },
    );
  }
  return out;
}

function coinageFigures(i: OverviewInput): Figure[] {
  const c = i.coinage;
  const inst = c?.instance ?? null;
  if (c && !inst)
    return [
      {
        label: "Coinage",
        value: "not set up",
        caption: "No Coinage instance exists on this network yet.",
        source: "Coinage.Instances",
        chain: "People",
      },
    ];
  const sym = inst?.symbol ?? "units";
  const dec = inst?.decimals ?? 0;
  const snapInst = i.latestRow?.coin?.inst?.[String(inst?.id ?? 0)];
  // Rows leave coins out once CoinsByOwner is too large to enumerate (collector KEY_CAP).
  const snap = snapInst && snapInst.coins !== undefined && snapInst.coinVal !== undefined ? { ...snapInst, coins: snapInst.coins, coinVal: snapInst.coinVal } : undefined;
  const out: Figure[] = [
    {
      label: "Coins waiting in recyclers",
      value: c ? n(c.waiting) : LOADING,
      sub: c ? `worth ${fmtUnits(c.waitingValue, dec)} ${escapeHtml(sym)} · ${n(c.denominations)} denominations` : undefined,
      caption: "Coins loaded into a recycler and not yet unloaded as fresh coins. Same figure as on the Coinage page.",
      tip: "Recyclers are Members rings too: a loaded coin's key joins the ring, and unloading spends a one-time alias while the key stays. So Ring propagation's “coin keys in recycler rings” counts every loaded key; this counts the ones not unloaded yet.",
      source: "Σ Members.RingKeysStatus(recycler).total − Coinage.RecyclersUnloadedCount",
      chain: "People",
      href: "#coinage",
    },
  ];
  out.push({
    label: "Coins held by accounts",
    value: snap ? n(snap.coins) : NA,
    sub: snap && i.latestRow ? `worth ${fmtUnits(BigInt(Math.round(snap.coinVal)), snap.dec ?? dec)} ${escapeHtml(snap.sym ?? sym)} · snapshot ${ago(i.latestRow.ts, i.nowMs)}` : "live count on the Coinage page",
    caption: "Anonymous cash coins in someone's wallet. Counting them means reading every coin, so the Overview uses the hourly snapshot instead of the chain.",
    source: snap ? "snapshot coin.inst (Coinage.CoinsByOwner, hourly)" : "Coinage.CoinsByOwner (Coinage page)",
    chain: snap ? "Snapshots" : "People",
    href: "#coinage",
  });
  return out;
}

function bulletinFigures(i: OverviewInput): Figure[] | null {
  const b = i.bulletin;
  if (!b) return null;
  const c = b.chain;
  const age = blockAge(c?.timeMs, i.nowMs);
  const out: Figure[] = [
    {
      label: "Bulletin finalized block",
      value: c ? `#${n(c.finalized)}` : LOADING,
      sub: c ? `${age.value} old` : undefined,
      caption: "Latest final block of the Bulletin file-storage chain.",
      source: "chainHead finalized block, Timestamp.Now",
      chain: "Bulletin",
      status: age.status,
      href: "#bulletin",
    },
    {
      label: "Files are kept for",
      value: c && c.retention !== null ? (c.blockTimeMs ? ((d) => `${d.toFixed(d < 10 ? 1 : 0)} days`)((c.retention * c.blockTimeMs) / 86_400_000) : `${n(c.retention)} blocks`) : c ? NA : LOADING,
      caption: "How long an upload stays retrievable, unless renewed.",
      source: "TransactionStorage.RetentionPeriod",
      chain: "Bulletin",
    },
  ];
  if (b.buckets && b.buckets.length) {
    const s = bulletinSum(b.buckets, i.nowMs, 86_400_000);
    out.push({
      label: "Uploaded in the last 24 h",
      value: fmtSiBytes(s.bytes),
      sub: `${n(s.items)} items · ${n(s.buckets)} of ${n(s.expected)} hours recorded`,
      caption: "Data stored on Bulletin over the last day, from the hourly snapshots.",
      source: "Σ snapshot bul.up",
      chain: "Bulletin",
    });
  }
  out.push({
    label: "Permanent storage used",
    value: c && c.permUsed !== null ? fmtSiBytes(Number(c.permUsed)) : c ? NA : LOADING,
    sub: c && c.permMax ? `of ${fmtSiBytes(Number(c.permMax))}` : undefined,
    caption: "Data kept past the retention period through renewals.",
    source: "DataRenewal.PermanentStorageUsed",
    chain: "Bulletin",
  });
  return out;
}

function collectionsTable(i: OverviewInput): string {
  const p = i.extras?.people;
  if (!p) return "";
  const rows = p.collections
    .map((c) => {
      const s = cohortStatus({ ...c, activeMembers: c.activeMembers ?? 0 });
      const status =
        s.kind === "blocked"
          ? `<span class="warn">waiting for cohort (${s.waiting}/${s.size})</span>`
          : s.kind === "ready"
            ? `<span class="ok">onboarding (${s.waiting})</span>`
            : s.kind === "paused"
              ? `<span class="warn">paused (suspensions)</span>`
              : `<span class="ok">nothing waiting</span>`;
      return `<tr${identAttr(c.identifier)}>${identCell(c.identifier)}<td class="num">${n(c.activeMembers)}</td><td class="num">${c.currentRevision === null ? NA : `#${c.currentRingIndex}`}</td><td class="num">${c.currentRevision ?? NA}</td><td class="num">${c.onboardingSize || 1}</td><td class="num">${n(c.queued + c.notIncluded)}</td><td>${status}</td></tr>`;
    })
    .join("");
  return table({
    id: "overview-collections",
    title: "People collections",
    tip: "The two membership collections people join. Coinage recyclers reuse the same ring machinery; they are listed on Ring propagation and the Coinage page.",
    head: `${th("Collection", "people = full proof of personhood; people-lite = lite personhood.")}${th("People in rings", "Members.ActiveMembers")}${th("Filling ring", "Members.CurrentRingIndex — the ring new members are added to")}${th("Its revision", "Members.Root(collection, filling ring).revision — goes up with every rebuild")}${th("Cohort size", "Members.OnboardingSize — a ring is rebuilt only once this many are waiting")}${th("Waiting", "Queued + not yet included in the filling ring's root")}${th("Onboarding", "Whether waiting members will be onboarded")}`,
    rows,
    cols: 7,
  });
}

function warnings(i: OverviewInput): string {
  const all = [...(i.extras?.warnings ?? []), ...(i.coinage?.warnings ?? []).map((w) => `Coinage: ${w}`)];
  if (!all.length) return "";
  return `<div class="notes" title="These reads failed on this runtime; the figures that depend on them show a dash or use a fallback source.">
    <strong>${all.length} read${all.length > 1 ? "s" : ""} unavailable on this runtime</strong>
    ${all.map((w) => `<div>${escapeHtml(w)}</div>`).join("")}
  </div>`;
}

export function renderOverview(i: OverviewInput): string {
  const d = derive(i);
  const activity = activityFigures(i);
  const bf = bulletinFigures(i);
  return `
    ${hero(i, d)}
    ${verdict(i, d)}
    ${warnings(i)}
    ${section("identity", "Identity", "Who has joined, and where they are in onboarding. People chain.", identityFigures(i, d), i.extras ? `<div class="panel flush">${collectionsTable(i)}</div>` : "")}
    ${section("propagation", "People → Asset Hub propagation", `Whether Asset Hub has the latest member rings, which apps there verify proofs against. Every ring, per revision: <a href="#live">Ring propagation</a>.`, propagationFigures(i, d))}
    ${activity ? section("activity", "Recent activity", `The last day, from the hourly snapshots (no chain scan). Charts: <a href="#trends">Trends</a>. Per-registration timings: <a href="#history">Propagation history</a>.`, activity) : ""}
    ${section("coinage", "Coinage", `Anonymous cash on the People chain. Details: <a href="#coinage">Coinage</a>.`, coinageFigures(i))}
    ${bf ? section("bulletin", "Bulletin storage", `Polkadot's file-storage chain, where People grants upload allowances. Details: <a href="#bulletin">Bulletin</a>.`, bf) : ""}
    ${section("chains", "Chains", "Liveness of the two chains and of this connection.", chainFigures(i))}`;
}
