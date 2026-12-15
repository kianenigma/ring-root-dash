// Trends: turns snapshot rows (src/snapshots.ts) into chart specs for the Trends page
// and the growth summary behind the Overview hero. DOM-free and Chart.js-free.
//
// Honesty rules:
//   - a series whose field is absent in every row, or is zero throughout, is not drawn,
//     and the chart says so;
//   - a chart with nothing left to draw is skipped and listed (with the reason);
//   - "per day" figures are the change between the last rows of consecutive UTC days.

import type { SnapshotRow } from "./snapshots";

const DAY = 86_400_000;

export type RangeKey = "24h" | "7d" | "30d" | "90d" | "all";

export interface RangeSpec {
  key: RangeKey;
  label: string;
  /** Span back from now, or null for everything stored. */
  ms: number | null;
  title: string;
}

const SPANS: { key: Exclude<RangeKey, "all">; days: number }[] = [
  { key: "24h", days: 1 },
  { key: "7d", days: 7 },
  { key: "30d", days: 30 },
  { key: "90d", days: 90 },
];

/**
 * The range options that make sense for a store keeping `retentionDays` of rows
 * (index.json): every standard span shorter than the retention, then "All", which is
 * the whole stored window. E.g. 30 → 24h · 7d · All (30d); 7 → 24h · All (7d).
 * A store without a retention (layout 1) gets 24h · 7d · 30d · All.
 */
export function rangesFor(retentionDays: number | null | undefined): RangeSpec[] {
  const keep = retentionDays && retentionDays > 0 ? retentionDays : null;
  const out: RangeSpec[] = SPANS.filter((s) => (keep === null ? s.days <= 30 : s.days < keep)).map((s) => ({
    key: s.key,
    label: s.key,
    ms: s.days * DAY,
    title: `Last ${s.days === 1 ? "24 hours" : `${s.days} days`}, hourly snapshots`,
  }));
  const days = keep === null ? null : Number.isInteger(keep) ? `${keep}d` : `${keep.toFixed(1)}d`;
  out.push({
    key: "all",
    label: days ? `All (${days})` : "All",
    ms: null,
    title: keep === null ? "Everything stored, hourly snapshots" : `Everything stored: the store keeps the last ${keep} days of hourly snapshots`,
  });
  return out;
}

/** One point per snapshot row (every series of a chart is aligned to the same rows),
 *  `y` null where the row lacks the field — drawn as a gap. */
export interface Pt {
  x: number;
  y: number | null;
}

export interface TrendSeries {
  label: string;
  /** Categorical slot 0..2 — fixed per entity, never by rank. */
  slot: 0 | 1 | 2;
  points: Pt[];
}

export type ValueFormat = "int" | "units";

export interface TrendChart {
  id: string;
  section: SectionKey;
  title: string;
  /** One plain-language line. */
  caption: string;
  /** Storage source, shown small. */
  source: string;
  kind: "line" | "area" | "step" | "bar";
  series: TrendSeries[];
  /** Bars use category labels instead of a time axis. */
  labels?: string[];
  format: ValueFormat;
  /** Unit suffix for values (e.g. a token symbol). */
  unit?: string;
  /** Notes about series not drawn (absent / zero throughout). */
  notes: string[];
  /** Lead chart (taller, full width). */
  lead?: boolean;
}

export type SectionKey = "people" | "rings" | "propagation" | "coinage" | "assethub";

export const SECTIONS: { key: SectionKey; title: string; intro: string }[] = [
  { key: "people", title: "People", intro: "How many people have joined, and how fast." },
  { key: "rings", title: "Rings and onboarding", intro: "Membership rings on the People chain and who is waiting to get into one." },
  { key: "propagation", title: "People → Asset Hub propagation", intro: "Whether Asset Hub keeps up with ring changes sealed on People." },
  { key: "coinage", title: "Coinage", intro: "Anonymous cash on the People chain." },
  { key: "assethub", title: "Asset Hub", intro: "Personhood-related counts on Asset Hub." },
];

export interface Skipped {
  title: string;
  section: SectionKey;
  reason: string;
}

export interface TrendsModel {
  charts: TrendChart[];
  skipped: Skipped[];
}

// ---------------------------------------------------------------- helpers

type Pick = (r: SnapshotRow) => number | null | undefined;

function pts(rows: readonly SnapshotRow[], pick: Pick): Pt[] {
  return rows.map((r) => {
    const v = pick(r);
    return { x: r.ts, y: typeof v === "number" && Number.isFinite(v) ? v : null };
  });
}

const absent = (p: Pt[]) => p.every((q) => q.y === null);
const flatZero = (p: Pt[]) => p.every((q) => q.y === null || q.y === 0);

const utcDay = (ms: number) => Math.floor(ms / DAY) * DAY;

/** Last row of each UTC day, in order. */
function lastPerDay(rows: readonly SnapshotRow[]): SnapshotRow[] {
  const out: SnapshotRow[] = [];
  for (const r of rows) {
    if (out.length && utcDay(out[out.length - 1].ts) === utcDay(r.ts)) out[out.length - 1] = r;
    else out.push(r);
  }
  return out;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const dayLabel = (ms: number) => {
  const d = new Date(ms);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
};

/**
 * Per-UTC-day change of a cumulative counter: last value of the day minus last value
 * of the previous day. The first day in range has no previous day, so it is measured
 * from its own first row (and is therefore partial); so is today.
 */
export function dailyChange(rows: readonly SnapshotRow[], pick: Pick): { day: number; y: number; partial: boolean }[] {
  const days = lastPerDay(rows);
  const out: { day: number; y: number; partial: boolean }[] = [];
  let prev: number | null = null;
  const firstVal = rows.length ? pick(rows[0]) : null;
  days.forEach((r, i) => {
    const v = pick(r);
    if (typeof v !== "number") return;
    const base = prev ?? (i === 0 && typeof firstVal === "number" ? firstVal : null);
    if (base !== null) out.push({ day: utcDay(r.ts), y: v - base, partial: prev === null });
    prev = v;
  });
  if (out.length && utcDay(Date.now()) === out[out.length - 1].day) out[out.length - 1].partial = true;
  return out;
}

const sumCols = (r: SnapshotRow, f: (c: SnapshotRow["col"][string]) => number | undefined): number | undefined => {
  const cs = Object.values(r.col ?? {});
  if (!cs.length) return undefined;
  return cs.reduce((s, c) => s + (f(c) ?? 0), 0);
};

const pplTotal = (r: SnapshotRow): number | undefined =>
  r.ppl && (r.ppl.lite !== undefined || r.ppl.full !== undefined) ? (r.ppl.lite ?? 0) + (r.ppl.full ?? 0) : undefined;

/** First coinage instance (by id) present in the rows, with its symbol/decimals. */
function firstInstance(rows: readonly SnapshotRow[]): { id: string; sym: string; dec: number } | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const inst = rows[i].coin?.inst;
    if (!inst) continue;
    const id = Object.keys(inst).sort((a, b) => Number(a) - Number(b))[0];
    if (id !== undefined) return { id, sym: inst[id].sym ?? "units", dec: inst[id].dec ?? 0 };
  }
  return null;
}

// ---------------------------------------------------------------- the model

interface Candidate {
  chart: Omit<TrendChart, "series" | "notes"> & { series: (TrendSeries & { absentNote?: string })[] };
  /** Drop a series identical to another (e.g. lite == total when full is zero). */
  post?: (kept: TrendSeries[], notes: string[]) => TrendSeries[];
}

export function buildTrends(rows: readonly SnapshotRow[]): TrendsModel {
  const charts: TrendChart[] = [];
  const skipped: Skipped[] = [];

  const add = (c: Candidate, emptyReason: string): void => {
    const notes: string[] = [];
    let kept: TrendSeries[] = [];
    for (const s of c.chart.series) {
      if (absent(s.points)) notes.push(`${s.label}: not recorded in this range`);
      else if (flatZero(s.points)) notes.push(`${s.label}: 0 throughout, not drawn`);
      else kept.push({ label: s.label, slot: s.slot, points: s.points });
    }
    if (c.post) kept = c.post(kept, notes);
    if (!kept.length) {
      skipped.push({ title: c.chart.title, section: c.chart.section, reason: emptyReason });
      return;
    }
    charts.push({ ...c.chart, series: kept, notes });
  };

  const bars = (
    id: string,
    section: SectionKey,
    title: string,
    caption: string,
    source: string,
    pick: Pick,
    label: string,
    reason: string,
  ): void => {
    const d = dailyChange(rows, pick);
    if (!d.length || d.every((x) => x.y === 0)) {
      skipped.push({ title, section, reason });
      return;
    }
    charts.push({
      id,
      section,
      title,
      caption,
      source,
      kind: "bar",
      labels: d.map((x) => `${dayLabel(x.day)}${x.partial ? " (partial)" : ""}`),
      series: [{ label, slot: 0, points: d.map((x) => ({ x: x.day, y: x.y })) }],
      format: "int",
      notes: d.some((x) => x.partial) ? ["Days marked partial are measured from the first or up to the latest snapshot of that day."] : [],
    });
  };

  // People ---------------------------------------------------------------
  add(
    {
      chart: {
        id: "people",
        section: "people",
        lead: true,
        title: "People joined",
        caption: "Everyone registered as a lite or full person on the People chain, over time.",
        source: "PeopleLite.LitePeople + People.CounterForKeys",
        kind: "line",
        format: "int",
        series: [
          { label: "Total", slot: 0, points: pts(rows, pplTotal) },
          { label: "Lite people", slot: 1, points: pts(rows, (r) => r.ppl?.lite) },
          { label: "Full people", slot: 2, points: pts(rows, (r) => r.ppl?.full) },
        ],
      },
      post: (kept, notes) => {
        const total = kept.find((s) => s.label === "Total");
        const parts = kept.filter((s) => s !== total);
        if (total && parts.length === 1 && parts[0].points.length === total.points.length && parts[0].points.every((p, i) => p.y === total.points[i].y)) {
          notes.push(`Total equals ${parts[0].label.toLowerCase()} in this range, so only the total is drawn.`);
          return [total];
        }
        return kept;
      },
    },
    "No people counts in this range.",
  );
  bars(
    "joiners",
    "people",
    "New people per day",
    "How many more people were registered at the end of each UTC day than the day before.",
    "Δ (PeopleLite.LitePeople + People.CounterForKeys) per UTC day",
    pplTotal,
    "New people",
    "No change in people counts in this range.",
  );

  // Rings ----------------------------------------------------------------
  const colLabels = [...new Set(rows.flatMap((r) => Object.keys(r.col ?? {})))].sort((a, b) =>
    a === "people-lite" ? -1 : b === "people-lite" ? 1 : a.localeCompare(b),
  );
  const colSlot = (label: string, i: number): 0 | 1 | 2 => (label === "people-lite" ? 1 : label === "people" ? 2 : (Math.min(i, 2) as 0 | 1 | 2));
  add(
    {
      chart: {
        id: "rings",
        section: "rings",
        title: "Rings",
        caption: "Membership rings with a root, per collection. A new ring opens when the current one fills.",
        source: "Members.Root (count per collection)",
        kind: "step",
        format: "int",
        series: colLabels.map((l, i) => ({ label: l, slot: colSlot(l, i), points: pts(rows, (r) => r.col?.[l]?.r) })),
      },
    },
    "No collection has a ring in this range.",
  );
  bars(
    "revisions",
    "rings",
    "Ring rebuilds per day",
    "Each rebuild bumps a ring's revision; this counts revisions added per UTC day, all collections together.",
    "Δ Σ Members.Root revision per UTC day",
    (r) => sumCols(r, (c) => c.rev),
    "Ring rebuilds",
    "No ring was rebuilt in this range.",
  );
  add(
    {
      chart: {
        id: "queue",
        section: "rings",
        title: "Waiting to be onboarded",
        caption: "People registered but not yet in a built ring (queued, or merged but not in the root yet).",
        source: "Members.OnboardingQueue + RingKeysStatus (total − included)",
        kind: "step",
        format: "int",
        series: colLabels.map((l, i) => ({
          label: l,
          slot: colSlot(l, i),
          points: pts(rows, (r) => (r.col?.[l] ? r.col[l].q + r.col[l].ni : undefined)),
        })),
      },
    },
    "Nobody was waiting at any snapshot in this range.",
  );

  // Propagation -----------------------------------------------------------
  add(
    {
      chart: {
        id: "lag",
        section: "propagation",
        title: "Propagation lag at snapshot time",
        caption: "How far Asset Hub was behind People when each snapshot was taken. Zero means fully in sync.",
        source: "SealedBatchSequence − AH last processed; Σ ring revisions behind",
        kind: "step",
        format: "int",
        series: [
          { label: "Batches behind", slot: 0, points: pts(rows, (r) => r.lag?.seq) },
          { label: "Ring revisions behind", slot: 1, points: pts(rows, (r) => r.lag?.revs) },
        ],
      },
    },
    "Asset Hub was in sync at every snapshot in this range.",
  );
  bars(
    "batches",
    "propagation",
    "Notifier batches sealed per day",
    "Batches of ring changes the People notifier sealed for Asset Hub, per UTC day.",
    "Δ MembersNotifier.SealedBatchSequence per UTC day",
    (r) => r.notif?.seq,
    "Batches sealed",
    "No notifier batch was sealed in this range.",
  );
  add(
    {
      chart: {
        id: "missing",
        section: "propagation",
        title: "Missing ring indices on Asset Hub",
        caption: "Rings Asset Hub knows exist but has not received (it asks People to replay them).",
        source: "MembersSubscriber.RingCollectionStates.missing_indices",
        kind: "step",
        format: "int",
        series: [
          {
            label: "Missing indices",
            slot: 0,
            points: pts(rows, (r) => r.sub?.miss),
          },
        ],
      },
    },
    "Zero at every snapshot: Asset Hub never had a missing ring index in this range.",
  );

  // Coinage ---------------------------------------------------------------
  const inst = firstInstance(rows);
  if (!inst) {
    skipped.push({ title: "Coinage", section: "coinage", reason: "No Coinage instance in this range." });
  } else {
    const I = (r: SnapshotRow) => r.coin?.inst?.[inst.id];
    const units = (v: number | undefined) => (v === undefined ? undefined : v / 10 ** inst.dec);
    add(
      {
        chart: {
          id: "coins",
          section: "coinage",
          title: "Coins in wallets vs waiting in recyclers",
          caption: "Coins currently held by accounts, and coins loaded into a recycler but not yet unloaded.",
          source: "Coinage.CoinsByOwner; RingKeysStatus − RecyclersUnloadedCount",
          kind: "line",
          format: "int",
          series: [
            { label: "In wallets", slot: 0, points: pts(rows, (r) => I(r)?.coins) },
            { label: "In recyclers", slot: 1, points: pts(rows, (r) => I(r)?.rec) },
          ],
        },
      },
      "No coins in this range.",
    );
    add(
      {
        chart: {
          id: "coinvalue",
          section: "coinage",
          title: `Value (${inst.sym})`,
          caption: `What those coins are worth, in ${inst.sym}.`,
          source: "Σ count × unit · 2^denomination",
          kind: "line",
          format: "units",
          unit: inst.sym,
          series: [
            { label: "In wallets", slot: 0, points: pts(rows, (r) => units(I(r)?.coinVal)) },
            { label: "In recyclers", slot: 1, points: pts(rows, (r) => units(I(r)?.recVal)) },
            { label: "Destroyed", slot: 2, points: pts(rows, (r) => units(I(r)?.burnt)) },
          ],
        },
      },
      "No coin value in this range.",
    );
    add(
      {
        chart: {
          id: "holders",
          section: "coinage",
          title: "Coin holders",
          caption: "Accounts holding a coin (each account holds at most one).",
          source: "Coinage.CoinsByOwner (accounts)",
          kind: "area",
          format: "int",
          series: [{ label: "Holders", slot: 0, points: pts(rows, (r) => r.coin?.holders) }],
        },
      },
      "No coin holders in this range.",
    );
  }

  // Asset Hub -------------------------------------------------------------
  add(
    {
      chart: {
        id: "pgas",
        section: "assethub",
        title: "PGAS claims",
        caption: "Claimed gas aliases on Asset Hub. This counts current map entries, so it can fall as well as rise.",
        source: "Pgas.ClaimedGasAliases (entries)",
        kind: "area",
        format: "int",
        series: [{ label: "Claimed gas aliases", slot: 0, points: pts(rows, (r) => r.ah?.pgas) }],
      },
    },
    "Zero at every snapshot in this range.",
  );

  return { charts, skipped };
}

// ---------------------------------------------------------------- Overview growth

export interface GrowthSummary {
  /** [ts, total people] for the sparkline. */
  points: [number, number][];
  latest: number;
  latestTs: number;
  delta24h: number | null;
  delta7d: number | null;
  firstTs: number;
}

/** Growth of "people joined" (lite + full) from snapshot rows, or null if there is none. */
export function growthSummary(rows: readonly SnapshotRow[]): GrowthSummary | null {
  const series: [number, number][] = [];
  for (const r of rows) {
    const v = pplTotal(r);
    if (v !== undefined) series.push([r.ts, v]);
  }
  if (series.length < 2) return null;
  const [latestTs, latest] = series[series.length - 1];
  const at = (ms: number): number | null => {
    let best: number | null = null;
    for (const [t, v] of series) {
      if (t <= ms) best = v;
      else break;
    }
    return best;
  };
  const d = (span: number) => {
    if (series[0][0] > latestTs - span) return null;
    const v = at(latestTs - span);
    return v === null ? null : latest - v;
  };
  // Thin to ≤ 120 points for the sparkline.
  const step = Math.max(1, Math.ceil(series.length / 120));
  const points = series.filter((_, i) => i % step === 0 || i === series.length - 1);
  return { points, latest, latestTs, delta24h: d(DAY), delta7d: d(7 * DAY), firstTs: series[0][0] };
}
