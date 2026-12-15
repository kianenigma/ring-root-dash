// Overview page rendering: a headline adoption count and a dense grid of health
// figures for the People chain and Asset Hub, each with a one-line plain-language
// caption (visible) plus a longer tooltip and the exact storage item it comes from.
//
// Pure: takes whatever state is available (any part may still be null while the
// first reads are in flight) and returns an HTML string. Figures whose source is
// not loaded yet show "…"; figures whose source is unavailable on this runtime
// show "—" and say so in the tooltip.

import { computeInTransit } from "./live";
import { type AhLive, cohortStatus, type HistoryResult, type PeopleLive } from "./domain";
import { COIN_DETAIL_LIMIT, type CoinageLive, instanceTotals } from "./coinage";
import type { OverviewExtras } from "./overview";
import { escapeHtml, fmtDuration, fmtUnits } from "./format";
import { KNOWN_IDENTIFIERS } from "./identifiers";
import { SLOW_LAG_MS } from "./config";
import { identAttr, identCell, table, th } from "./ui";
import type { GrowthSummary } from "./trends";
import { fmtDayUtc, sparklineSvg } from "./viz";
import type { BulletinChain } from "./bulletin";
import { type BulletinBucket, bulletinSum } from "./trends";
import { fmtSiBytes } from "./trendsui";

type Status = "ok" | "warn" | "bad" | "";

interface Figure {
  label: string;
  /** Pre-formatted value ("…" while loading, "—" when unavailable). */
  value: string;
  /** Optional secondary line under the value (already HTML-safe). */
  sub?: string;
  /** Short plain-language meaning, shown under the value. */
  caption: string;
  /** Longer explanation for the tooltip. */
  tip?: string;
  /** Storage item / event / RPC the figure is read from. */
  source: string;
  chain: "People" | "Asset Hub" | "both" | "Bulletin";
  status?: Status;
}

export interface OverviewInput {
  people: PeopleLive | null;
  assetHub: AhLive | null;
  extras: OverviewExtras | null;
  coinage: CoinageLive | null;
  history: HistoryResult | null;
  /** People-joined growth from the snapshot store; null hides the sparkline and deltas. */
  growth: GrowthSummary | null;
  /** Bulletin chain, when its separate connection is up; null hides the section. */
  bulletin: { chain: BulletinChain | null; buckets: BulletinBucket[] | null } | null;
  /** Wall clock used for "x ago" figures (injected so rendering stays pure). */
  nowMs: number;
}

const LOADING = "…";
const NA = "—";

const n = (x: number | bigint | null | undefined): string =>
  x === null || x === undefined ? NA : x.toLocaleString("en-US");

const PEOPLE_ID = Object.keys(KNOWN_IDENTIFIERS).find((k) => KNOWN_IDENTIFIERS[k] === "people") as string;
const LITE_ID = Object.keys(KNOWN_IDENTIFIERS).find((k) => KNOWN_IDENTIFIERS[k] === "people-lite") as string;

/** Storage paths are long unbroken strings: allow line breaks only after ".", "," and "_". */
function breakable(path: string): string {
  return escapeHtml(path).replace(/([.,_])/g, "$1<wbr>");
}

function figure(f: Figure): string {
  const tip = `${f.caption}${f.tip ? ` ${f.tip}` : ""}`;
  // Status is always spelled out next to the value (colour is never the only cue).
  const statusWord = f.status === "ok" ? "OK" : f.status === "warn" ? "Attention" : f.status === "bad" ? "Problem" : "";
  return `<div class="metric-card ov-fig${f.status ? ` st-${f.status}` : ""}" title="${escapeHtml(tip)}">
    <div class="metric-head">
      <span class="k">${escapeHtml(f.label)}</span>
      <span class="metric-chain chain-${f.chain === "People" ? "people" : f.chain === "Asset Hub" ? "ah" : f.chain === "Bulletin" ? "bulletin" : "both"}">${escapeHtml(f.chain === "both" ? "Both chains" : f.chain)}</span>
    </div>
    <div class="v"><span>${escapeHtml(f.value)}</span>${statusWord ? `<span class="st-word ${f.status}"><span class="status-dot ${f.status}" aria-hidden="true"></span>${statusWord}</span>` : ""}</div>
    ${f.sub ? `<div class="ov-sub">${f.sub}</div>` : ""}
    <div class="ov-caption">${escapeHtml(f.caption)}</div>
    <div class="metric-source mono" title="The exact on-chain source of this figure.">${breakable(f.source)}</div>
  </div>`;
}

function section(title: string, intro: string, figures: Figure[], extra = ""): string {
  return `<section class="block">
    <div class="block-head"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(intro)}</p></div>
    <div class="tiles">${figures.map(figure).join("")}</div>
    ${extra}
  </section>`;
}

/** Block age: how long ago the finalized block was produced, judged against wall clock. */
function blockAge(timeMs: number | null | undefined, nowMs: number): { value: string; status: Status } {
  if (timeMs === null || timeMs === undefined) return { value: NA, status: "" };
  const age = Math.max(0, nowMs - timeMs);
  return { value: fmtDuration(age), status: age > 5 * 60_000 ? "bad" : age > 60_000 ? "warn" : "ok" };
}

function ago(timeMs: number | null, nowMs: number): string {
  return timeMs === null || timeMs <= 0 ? NA : `${fmtDuration(Math.max(0, nowMs - timeMs))} ago`;
}

// ---------- Headline ----------

function delta(v: number | null, label: string): string {
  if (v === null) return "";
  const cls = v > 0 ? "up" : v < 0 ? "down" : "flat";
  const icon = v > 0 ? "▲" : v < 0 ? "▼" : "•";
  const sign = v > 0 ? "+" : "";
  return `<span class="delta ${cls}" title="Change in lite + full people over the last ${label}, from the hourly snapshots."><span class="tri" aria-hidden="true">${icon}</span><b>${sign}${n(v)}</b><span class="delta-k">in ${label}</span></span>`;
}

function hero(i: OverviewInput): string {
  const c = i.extras?.counts ?? null;
  const g = i.growth;
  const total = c?.consumers ?? null;
  const fallback =
    total === null && c && (c.litePeople !== null || c.fullPeople !== null)
      ? (c.litePeople ?? 0) + (c.fullPeople ?? 0)
      : null;
  const shown = total ?? fallback;
  // Before the first live read, the newest snapshot stands in (and says so).
  const value = c === null ? (g ? n(g.latest) : LOADING) : `${c.capped ? "≥ " : ""}${n(shown)}`;
  const lite = c?.consumersLite ?? c?.litePeople ?? null;
  const full = c?.consumersPerson ?? c?.fullPeople ?? null;
  const source =
    total !== null
      ? "Resources.Consumers (count, split by credibility)"
      : "PeopleLite.LitePeople + People.People (counts)";
  const tip =
    "Everyone who has joined Polkadot People: each person registers one account (a consumer) carrying a username. Lite people are verified as one unique device; full people hold a proof of personhood. Each registered account is counted once, by its current credibility (lite or full).";
  const sum = (lite ?? 0) + (full ?? 0);
  const pct = (x: number | null) => (sum > 0 && x ? (x / sum) * 100 : 0);
  const split = c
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
        c
          ? `Live from the People chain · <span class="mono">${escapeHtml(source)}</span> · counted ${escapeHtml(ago(c.readAtMs, i.nowMs))}`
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

function identityFigures(i: OverviewInput): Figure[] {
  const c = i.extras?.counts ?? null;
  const p = i.people;
  const coll = (id: string) => p?.collections.find((x) => x.identifier === id) ?? null;
  const lite = coll(LITE_ID);
  const full = coll(PEOPLE_ID);
  const liteRings = p ? p.rings.filter((r) => r.identifier === LITE_ID).length : null;
  const fullRings = p ? p.rings.filter((r) => r.identifier === PEOPLE_ID).length : null;
  const personCollections = p ? p.collections.filter((x) => x.identifier === LITE_ID || x.identifier === PEOPLE_ID) : [];
  const waiting = personCollections.reduce((s, x) => s + x.queued + x.notIncluded, 0);
  const blocked = personCollections.some((x) => cohortStatus(x).kind === "blocked");
  const methods = c?.litePeopleByMethod.length
    ? c.litePeopleByMethod.map((m) => `${n(m.count)} via ${escapeHtml(m.method)}`).join(" · ")
    : undefined;

  return [
    {
      label: "Lite people",
      value: c ? n(c.litePeople) : LOADING,
      sub: methods,
      caption: "Accounts attested as a lite person (one person per unique device).",
      tip: "Lite personhood is the entry level: a verifier attests that the account belongs to a unique device.",
      source: "PeopleLite.LitePeople (count)",
      chain: "People",
    },
    {
      label: "Full people",
      value: c ? n(c.fullPeople) : LOADING,
      caption: "Individuals recognised with a full proof of personhood.",
      tip: "Full personhood is the stronger tier. Zero means no one has completed it on this network yet.",
      source: "People.People (count)",
      chain: "People",
    },
    {
      label: "Usernames",
      value: c && c.consumers !== null ? n(c.consumers + (c.fullUsernames ?? 0)) : c ? NA : LOADING,
      sub:
        c && c.fullUsernames !== null
          ? `${n(c.consumers)} lite · ${n(c.fullUsernames)} full`
          : c && c.consumers !== null
            ? "lite only — too many accounts to count full usernames here"
            : undefined,
      caption: "Usernames registered (every person has a lite username; full people may add one more).",
      source: "Resources.Consumers (lite_username / full_username)",
      chain: "People",
    },
    {
      label: "Lite people in rings",
      value: p ? n(lite?.activeMembers ?? 0) : LOADING,
      sub: lite ? `${n(liteRings)} rings · filling ring #${lite.currentRingIndex}` : undefined,
      caption: "Lite people whose key is inside a built ring, so they can prove membership anonymously.",
      tip: "Members are grouped into rings; a ring-VRF proof shows you are one of the ring's members without revealing which one.",
      source: "Members.ActiveMembers(people-lite), Members.Root",
      chain: "People",
    },
    {
      label: "Full people in rings",
      value: p ? n(full?.activeMembers ?? 0) : LOADING,
      sub: full ? `${n(fullRings)} rings · cohort size ${full.onboardingSize || 1}` : undefined,
      caption: "Full people whose key is inside a built ring.",
      source: "Members.ActiveMembers(people), Members.OnboardingSize",
      chain: "People",
    },
    {
      label: "Waiting to be onboarded",
      value: p ? n(waiting) : LOADING,
      caption: "People registered but not yet in a built ring (queued or waiting for their cohort).",
      tip: "A ring is only rebuilt once a full cohort is waiting, which protects anonymity. If fewer than the cohort size are waiting, they stay here until more people join.",
      source: "Members.OnboardingQueue + Members.RingKeysStatus (total − included)",
      chain: "People",
      status: !p ? "" : blocked ? "warn" : "ok",
    },
    {
      label: "Personal IDs issued",
      value: c ? n(c.nextPersonalId) : LOADING,
      caption: "Permanent personal IDs handed out to full people so far.",
      source: "People.NextPersonalId",
      chain: "People",
    },
  ];
}

function propagationFigures(i: OverviewInput): Figure[] {
  const p = i.people;
  const a = i.assetHub;
  const both = p && a;
  const rows = both ? computeInTransit({ people: p, assetHub: a, fetchedAt: i.nowMs }) : [];
  const inSync = rows.filter((r) => r.behindBy === 0).length;
  const maxBehind = rows.reduce((m, r) => Math.max(m, r.behindBy), 0);
  const missing = a ? a.collections.reduce((s, c) => s + c.missingIndices.length, 0) : 0;

  // Latest notifier batch applied on AH. ProcessingState is authoritative but may not
  // decode on every runtime; the ring records' source sequence is the fallback.
  let latestRecSeq = -1n;
  let latestRecTimeS = 0n;
  for (const r of a?.rings ?? [])
    for (const rec of r.records) {
      if (rec.sourceSequence > latestRecSeq) latestRecSeq = rec.sourceSequence;
      if (rec.sourceTimeS > latestRecTimeS) latestRecTimeS = rec.sourceTimeS;
    }
  const processed = a?.processing.lastProcessedSequence ?? 0n;
  const applied = processed > 0n ? processed : latestRecSeq >= 0n ? latestRecSeq : null;
  const appliedSrc =
    processed > 0n ? "MembersSubscriber.ProcessingState" : "MembersSubscriber.RingRoots (max source_sequence)";
  const sealed = p?.notifier.sealedBatchSequence ?? null;
  const pendingBatches = sealed !== null && applied !== null ? sealed - applied : null;

  const batch = p?.notifier.currentBatch ?? null;
  const batchAgeMs = batch ? i.nowMs - Number(batch.sourceTimeS) * 1000 : 0;
  const pendingUpdates = p ? p.notifier.pendingUpdatesPerPage.reduce((s, x) => s + x.count, 0) : 0;

  return [
    {
      label: "Rings in sync on Asset Hub",
      value: both ? `${inSync} / ${rows.length}` : LOADING,
      caption: "Rings whose latest root on People has reached Asset Hub.",
      tip: "Apps on Asset Hub verify membership proofs against these roots, so a ring that is behind means recent joiners cannot be verified there yet. Only collections Asset Hub subscribes to are compared.",
      source: "Members.Root (People) vs MembersSubscriber.RingRoots (AH)",
      chain: "both",
      status: !both ? "" : inSync === rows.length ? "ok" : "warn",
    },
    {
      label: "Largest lag",
      value: both ? (maxBehind === 0 ? "none" : `${maxBehind} rev`) : LOADING,
      caption: "How many ring updates Asset Hub is behind on the worst ring.",
      source: "Members.Root.revision − MembersSubscriber.RingRoots.revision",
      chain: "both",
      status: !both ? "" : maxBehind === 0 ? "ok" : "warn",
    },
    {
      label: "Update batches in transit",
      value: pendingBatches === null ? (both ? NA : LOADING) : n(pendingBatches < 0n ? 0n : pendingBatches),
      sub:
        sealed !== null && applied !== null
          ? `sealed #${n(sealed)} on People · applied #${n(applied)} on AH`
          : undefined,
      caption: "Batches of ring changes sealed on People but not yet applied on Asset Hub.",
      tip: `Applied sequence comes from ${appliedSrc}.`,
      source: `MembersNotifier.SealedBatchSequence − ${appliedSrc}`,
      chain: "both",
      status: pendingBatches === null ? "" : pendingBatches > 0n ? "warn" : "ok",
    },
    {
      label: "Last ring update reached AH",
      value: a ? (latestRecTimeS > 0n ? ago(Number(latestRecTimeS) * 1000, i.nowMs) : NA) : LOADING,
      caption: "When the newest ring root now on Asset Hub was sealed on People.",
      tip: "Batches are only sent when rings change, so a long gap can simply mean nobody new joined.",
      source: "MembersSubscriber.RingRoots (max source_time)",
      chain: "Asset Hub",
    },
    {
      label: "Notifier",
      value: p ? (batch ? `sending #${batch.sequence}` : "idle") : LOADING,
      sub: batch
        ? `${batch.remainingSubscribers} subscriber(s) left · sealed ${fmtDuration(batchAgeMs)} ago`
        : p
          ? `${n(pendingUpdates)} ring change(s) waiting to be batched`
          : undefined,
      caption: "The People-side sender that pushes ring changes to Asset Hub over XCM.",
      tip: "idle = nothing to send. A batch that stays in 'sending' for minutes is the usual cause of propagation lag.",
      source: "MembersNotifier.CurrentBatch, MembersNotifier.PageUpdatesCount",
      chain: "People",
      status: !p ? "" : batch && batchAgeMs >= SLOW_LAG_MS ? "bad" : "ok",
    },
    {
      label: "Missing rings on AH",
      value: a ? n(missing) : LOADING,
      caption: "Ring indices Asset Hub knows exist but has not received (it asks People to replay them).",
      source: "MembersSubscriber.RingCollectionStates.missing_indices",
      chain: "Asset Hub",
      status: !a ? "" : missing > 0 ? "bad" : "ok",
    },
    {
      label: "AH subscription",
      value: a ? a.subscription.replace(/ \(.*\)$/, "") : LOADING,
      sub: a ? `generation ${a.generation ?? NA} · ${a.collections.length} collection(s)` : undefined,
      caption: "Whether Asset Hub is subscribed to People's ring updates.",
      source: "MembersSubscriber.Subscription, MembersSubscriber.CurrentGeneration",
      chain: "Asset Hub",
      status: !a ? "" : a.subscription.startsWith("Active") ? "ok" : "bad",
    },
  ];
}

function chainFigures(i: OverviewInput): Figure[] {
  const out: Figure[] = [];
  for (const [label, v] of [
    ["People", i.extras?.people ?? null],
    ["Asset Hub", i.extras?.assetHub ?? null],
  ] as const) {
    const age = blockAge(v?.timeMs, i.nowMs);
    out.push(
      {
        label: `${label} finalized block`,
        value: v ? `#${n(v.finalized)}` : LOADING,
        sub: v ? escapeHtml(v.chainName) : undefined,
        caption: "Latest block that can no longer be reverted.",
        source: "chainHead finalized block",
        chain: label,
      },
      {
        label: `${label} block age`,
        value: v ? age.value : LOADING,
        caption: "Time since that block was produced. Above a minute means the chain or this RPC is lagging.",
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
  const inst = c?.instances[0] ?? null;
  const sym = inst?.symbol ?? "units";
  const dec = inst?.decimals ?? 0;
  const t = c && inst ? instanceTotals(c, inst) : null;
  const usedToday = c && c.freePeriod !== null ? (c.freeConsumedByPeriod.find((x) => x.period === c.freePeriod)?.count ?? 0) : null;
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
  return [
    {
      label: "Coins held by accounts",
      value: c ? (c.coinsCapped ? `> ${n(COIN_DETAIL_LIMIT)}` : n(t?.circulating ?? 0)) : LOADING,
      sub: t && t.circulatingValue !== null ? `worth ${fmtUnits(t.circulatingValue, dec)} ${escapeHtml(sym)}` : undefined,
      caption: "Anonymous cash coins currently in someone's wallet.",
      source: "Coinage.CoinsByOwner",
      chain: "People",
    },
    {
      label: "Coins waiting in recyclers",
      value: c ? n(t?.held ?? 0) : LOADING,
      sub: t ? `worth ${fmtUnits(t.heldValue, dec)} ${escapeHtml(sym)}` : undefined,
      caption: "Coins loaded into a recycler and not yet unloaded as fresh coins.",
      source: "Members.RingKeysStatus.total − Coinage.RecyclersUnloadedCount",
      chain: "People",
    },
    {
      label: "Free unload tokens used today",
      value: c ? n(usedToday) : LOADING,
      sub: c && c.freePeriod !== null ? `period #${c.freePeriod}` : undefined,
      caption: "Free recycler unloads claimed by people and lite people in the current period.",
      source: "Coinage.ConsumedFreeUnloadTokens",
      chain: "People",
    },
  ];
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

function activityFigures(i: OverviewInput): Figure[] | null {
  const h = i.history;
  if (!h) return null;
  const regs = h.registrations;
  const done = regs.filter((r) => r.totalMs !== null).map((r) => r.totalMs as number).sort((x, y) => x - y);
  const median = done.length ? done[Math.floor(done.length / 2)] : null;
  const slow = done.filter((ms) => ms >= SLOW_LAG_MS).length;
  const pending = regs.filter((r) => r.pending).length;
  const windowMs =
    h.people.headTimeMs !== null && h.people.fromTimeMs !== null ? h.people.headTimeMs - h.people.fromTimeMs : null;
  const win = windowMs !== null ? `last ${fmtDuration(windowMs)}` : "scanned window";
  return [
    {
      label: `New registrations (${win})`,
      value: n(regs.length),
      sub: h.inProgress ? "scan still running…" : undefined,
      caption: "Member keys added to a people collection in the window scanned by the Ring propagation history.",
      source: "Members.MemberAdded events",
      chain: "People",
    },
    {
      label: "Typical time to reach AH",
      value: median !== null ? fmtDuration(median) : NA,
      sub: done.length ? `${n(done.length)} completed · ${n(slow)} slow (≥ ${fmtDuration(SLOW_LAG_MS)})` : undefined,
      caption: "Median time from registering on People to the new ring root landing on Asset Hub.",
      source: "MemberAdded → RingBuilt (People) → RingRoots (AH)",
      chain: "both",
      status: done.length === 0 ? "" : slow > 0 ? "warn" : "ok",
    },
    {
      label: "Registrations still pending",
      value: n(pending),
      caption: "Registered in the window but not yet onboarded into a ring or not yet on Asset Hub.",
      source: "History scan",
      chain: "both",
      status: pending > 0 ? "warn" : "ok",
    },
  ];
}

function collectionsTable(p: PeopleLive | null): string {
  if (!p) return "";
  const rows = p.collections
    .filter((c) => c.identifier === LITE_ID || c.identifier === PEOPLE_ID)
    .sort((x, y) => y.activeMembers - x.activeMembers)
    .map((c) => {
      const s = cohortStatus(c);
      const status =
        s.kind === "blocked"
          ? `<span class="warn">waiting for cohort (${s.waiting}/${s.size})</span>`
          : s.kind === "ready"
            ? `<span class="ok">onboarding (${s.waiting})</span>`
            : s.kind === "paused"
              ? `<span class="warn">paused (suspensions)</span>`
              : `<span class="ok">nothing waiting</span>`;
      const rings = p.rings.filter((r) => r.identifier === c.identifier).length;
      return `<tr${identAttr(c.identifier)}>${identCell(c.identifier)}<td>${n(c.activeMembers)}</td><td>${rings}</td><td>${c.currentRingIndex}</td><td>${c.onboardingSize || 1}</td><td>${n(c.queued + c.notIncluded)}</td><td>${status}</td></tr>`;
    })
    .join("");
  return table({
    id: "overview-collections",
    title: "People collections",
    tip: "The two membership collections people join. Coinage recycler collections are on the Coinage page.",
    head: `${th("Collection", "people = full proof of personhood; people-lite = lite personhood.")}${th("Members in rings", "Members.ActiveMembers")}${th("Rings", "Number of rings with a root (Members.Root)")}${th("Filling ring", "Members.CurrentRingIndex — the ring new members are added to")}${th("Cohort size", "Members.OnboardingSize — a ring is rebuilt only once this many are waiting")}${th("Waiting", "Queued + not yet included in a root")}${th("Onboarding", "Whether waiting members will be onboarded")}`,
    rows,
    cols: 7,
  });
}

function warnings(i: OverviewInput): string {
  const all = [
    ...(i.extras?.warnings ?? []),
    ...(i.people?.warnings ?? []).map((w) => `People: ${w}`),
    ...(i.assetHub?.warnings ?? []).map((w) => `Asset Hub: ${w}`),
  ];
  if (!all.length) return "";
  return `<div class="notes" title="These reads failed on this runtime; the figures that depend on them show a dash or use a fallback source.">
    <strong>${all.length} read${all.length > 1 ? "s" : ""} unavailable on this runtime</strong>
    ${all.map((w) => `<div>${escapeHtml(w)}</div>`).join("")}
  </div>`;
}

export function renderOverview(i: OverviewInput): string {
  const activity = activityFigures(i);
  return `
    ${hero(i)}
    ${warnings(i)}
    ${section("Identity", "Who has joined, and where they are in onboarding. People chain.", identityFigures(i), i.people ? `<div class="panel flush">${collectionsTable(i.people)}</div>` : "")}
    ${section("People → Asset Hub propagation", "Whether Asset Hub has the latest member rings, which apps there verify proofs against.", propagationFigures(i))}
    ${activity ? section("Recent activity", "From the Propagation history scan of recent blocks.", activity) : ""}
    ${section("Coinage", "Anonymous cash on the People chain. Details on the Coinage page.", coinageFigures(i))}
    ${(() => {
      const bf = bulletinFigures(i);
      return bf ? section("Bulletin storage", "Polkadot's file-storage chain, where People grants upload allowances. Details on the Bulletin page.", bf) : "";
    })()}
    ${section("Chains", "Liveness of the two chains and of this connection.", chainFigures(i))}`;
}
