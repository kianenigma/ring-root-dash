// Trends page: HTML for the range filter, data-span strip, sections and chart cards
// (pure strings), plus the Chart.js hydration of those cards. The data model comes
// from src/trends.ts; the shared look (theme, tooltip, crosshair, ticks) from viz.ts.

import type { ChartConfiguration, Plugin } from "chart.js";
import type { SnapshotFetchResult } from "./snapshots";
import { escapeHtml, fmtDuration } from "./format";
import { type RangeKey, type RangeSpec, SECTIONS, type TrendChart, type TrendsModel, dayLabel } from "./trends";
import {
  axisStyle,
  Chart,
  crosshair,
  fmtCompact,
  fmtDayTimeUtc,
  fmtDayUtc,
  htmlTooltip,
  timeTickLabel,
  timeTicks,
  vizTheme,
} from "./viz";

export interface TrendsView {
  range: RangeKey;
  /** Range options, from the retention in index.json (see rangesFor). */
  ranges: RangeSpec[];
  status: "idle" | "loading" | "ready" | "empty" | "error";
  /** Previous result kept on screen (dimmed) while a new range loads. */
  result: SnapshotFetchResult | null;
  model: TrendsModel | null;
  error: string | null;
  nowMs: number;
  /** owner/repo, when known, to link BACKEND.md. */
  repo: string | null;
}

const n = (x: number) => x.toLocaleString("en-US");

/** Decimal (SI) bytes: 950 B, 12.3 kB, 63.4 MB, 22.4 GB. */
export function fmtSiBytes(b: number): string {
  const a = Math.abs(b);
  if (a < 1000) return `${Math.round(b)} B`;
  const units = ["kB", "MB", "GB", "TB"];
  let v = b / 1000;
  let i = 0;
  while (Math.abs(v) >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v.toLocaleString("en-US", { maximumFractionDigits: Math.abs(v) < 10 ? 2 : 1 })} ${units[i]}`;
}

function fmtValue(c: TrendChart, y: number): string {
  if (c.format === "bytes") return fmtSiBytes(y);
  if (c.format === "units") return `${y.toLocaleString("en-US", { maximumFractionDigits: 2 })}${c.unit ? ` ${c.unit}` : ""}`;
  return y.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function rangeBar(v: TrendsView): string {
  const opts = v.ranges.map(
    (r) =>
      `<button type="button" class="seg-opt${r.key === v.range ? " active" : ""}" data-range="${r.key}" aria-pressed="${r.key === v.range}" title="${escapeHtml(r.title)}">${r.label}</button>`,
  ).join("");
  return `<div class="filter-row">
    <div class="seg" role="group" aria-label="Time range">${opts}</div>
    ${v.status === "loading" ? `<span class="progress">Loading snapshots…</span>` : ""}
  </div>`;
}

function backendLink(repo: string | null): string {
  return repo
    ? `<a href="https://github.com/${escapeHtml(repo)}/blob/main/BACKEND.md" target="_blank" rel="noopener">BACKEND.md</a>`
    : `<code>BACKEND.md</code>`;
}

function spanStrip(v: TrendsView): string {
  const r = v.result;
  if (!r) return "";
  const rows = r.rows;
  const first = rows[0]?.ts ?? null;
  const last = rows[rows.length - 1]?.ts ?? null;
  const idxLast = r.index.last;
  const age = idxLast ? Math.max(0, v.nowMs - idxLast) : null;
  const stale = age !== null && age > 3 * 3_600_000;
  const range = v.ranges.find((x) => x.key === v.range) ?? v.ranges[v.ranges.length - 1];
  const notes: string[] = [];
  if (range && range.ms !== null && r.index.first !== null && r.index.first > v.nowMs - range.ms)
    notes.push(
      `Data starts ${fmtDayUtc(r.index.first)}, so this ${range.label} view covers ${fmtDuration(Math.max(0, (last ?? v.nowMs) - r.index.first)).replace(/ \d+s$/, "")} rather than the full range.`,
    );
  if (r.missing.length) notes.push(`${r.missing.length} file(s) listed in the index could not be loaded and are missing from the charts: ${r.missing.map(escapeHtml).join(", ")}.`);
  if (r.dropped) notes.push(`${n(r.dropped)} unreadable row(s) were dropped.`);
  if (stale) notes.push(`The newest snapshot is ${fmtDuration(age!)} old. The hourly job may be delayed or disabled (see ${backendLink(v.repo)}).`);
  return `<div class="span-strip">
    <span><b>Hourly snapshots</b></span>
    <span><b>${n(rows.length)}</b> rows in view</span>
    ${first !== null && last !== null ? `<span>${escapeHtml(fmtDayTimeUtc(first))} → ${escapeHtml(fmtDayTimeUtc(last))}</span>` : ""}
    ${age !== null ? `<span class="${stale ? "warn" : ""}">last snapshot <b>${escapeHtml(fmtDuration(age).replace(/ \d+s$/, ""))}</b> ago</span>` : ""}
    ${storedLine(r)}
  </div>
  ${notes.length ? `<div class="notes">${notes.map((x) => `<div>${x}</div>`).join("")}</div>` : ""}`;
}

/** "stored: N rows · X KB · keeping last 30 days", from index.json. */
function storedLine(r: SnapshotFetchResult): string {
  const i = r.index;
  const bytes = i.bytes ?? i.partitions.reduce((s, p) => s + (p.bytes ?? 0), 0);
  const size = bytes < 1024 * 1024 ? `${Math.round(bytes / 1024).toLocaleString("en-US")} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
  const keep = i.retentionDays ? ` · keeping last ${i.retentionDays} days` : "";
  const since = i.first ? `oldest ${fmtDayUtc(i.first)}` : "";
  return `<span class="muted" title="${escapeHtml(`The snapshot store (index.json): ${n(i.rows)} rows in ${i.partitions.length} file(s)${since ? `, ${since}` : ""}. Older rows are pruned on every hourly run.`)}">stored: ${n(i.rows)} rows · ${escapeHtml(size)}${escapeHtml(keep)}</span>`;
}

function legend(c: TrendChart): string {
  if (c.series.length < 2) return "";
  return `<div class="viz-legend">${c.series
    .map((s) => `<span><i class="key ${c.kind === "bar" ? "key-rect" : "key-line"} slot-${s.slot}"></i>${escapeHtml(s.label)}</span>`)
    .join("")}</div>`;
}

/** Table view: one row per UTC day (last value of each series), newest first. */
function dataTable(c: TrendChart): string {
  type Row = { label: string; vals: (number | null)[] };
  const rows: Row[] = [];
  if (c.kind === "bar") {
    c.series[0].points.forEach((p, i) => rows.push({ label: c.labels?.[i] ?? dayLabel(p.x), vals: [p.y] }));
  } else {
    const byDay = new Map<number, Row>();
    const len = c.series[0].points.length;
    for (let i = 0; i < len; i++) {
      const day = Math.floor(c.series[0].points[i].x / 86_400_000) * 86_400_000;
      const prev = byDay.get(day);
      const vals = c.series.map((s, k) => s.points[i]?.y ?? prev?.vals[k] ?? null);
      byDay.set(day, { label: dayLabel(day), vals });
    }
    rows.push(...byDay.values());
  }
  const body = rows
    .reverse()
    .slice(0, 120)
    .map((r) => `<tr><td>${escapeHtml(r.label)}</td>${r.vals.map((v) => `<td class="num">${v === null ? "—" : escapeHtml(fmtValue(c, v))}</td>`).join("")}</tr>`)
    .join("");
  return `<details class="viz-table">
    <summary>Data table <span class="muted">(${c.kind === "bar" ? "per UTC day" : "last value per UTC day"})</span></summary>
    <div class="table-scroll"><table class="num-table">
      <thead><tr><th>Day (UTC)</th>${c.series.map((s) => `<th class="num">${escapeHtml(s.label)}</th>`).join("")}</tr></thead>
      <tbody>${body}</tbody>
    </table></div>
  </details>`;
}

function card(c: TrendChart, wide = false): string {
  return `<figure class="viz-card${c.lead ? " lead" : ""}${wide ? " wide" : ""}" data-trend-card="${c.id}">
    <figcaption class="viz-head">
      <div>
        <h3>${escapeHtml(c.title)}</h3>
        <p class="viz-caption">${escapeHtml(c.caption)}</p>
      </div>
      <button type="button" class="icon-btn chart-fs" data-chart="trend:${c.id}" title="Open full screen (wheel to zoom, drag to pan)" aria-label="Open ${escapeHtml(c.title)} full screen">⤢</button>
    </figcaption>
    ${legend(c)}
    <div class="viz-plot${c.lead ? " tall" : ""}"><canvas data-trend="${c.id}" aria-label="${escapeHtml(`${c.title}: ${c.caption}`)}" role="img"></canvas></div>
    <div class="viz-foot">
      <span class="mono src" title="On-chain source">${escapeHtml(c.source)}</span>
      ${c.notes.map((x) => `<span class="viz-note">${escapeHtml(x)}</span>`).join("")}
    </div>
    ${dataTable(c)}
  </figure>`;
}

/** Two-column grid; a card that would sit alone in its row spans the full width. */
function gridCards(list: TrendChart[]): string {
  let col = 0;
  return list
    .map((c, i) => {
      if (c.lead) {
        col = 0;
        return card(c);
      }
      const alone = col === 0 && (i === list.length - 1 || list[i + 1].lead);
      col = alone ? 0 : (col + 1) % 2;
      return card(c, alone);
    })
    .join("");
}

export function renderTrends(v: TrendsView): string {
  const head = `<div class="page-head">
    <div>
      <h2 class="page-title">Trends</h2>
      <p class="page-lede">Recent history from hourly snapshots of both chains, published by a scheduled job that keeps a rolling window (the last ${escapeHtml(String(v.result?.index.retentionDays ?? 30))} days). Every chart reads the same rows; pick a range to rescope them all.</p>
    </div>
  </div>`;

  if (v.status === "empty")
    return `${head}<div class="empty-state big">
      <strong>No snapshot data published yet.</strong>
      Trends are drawn from hourly snapshots that a scheduled GitHub Action commits to this repository's <code>data</code> branch. Until its first run publishes, there is nothing to chart here; the live pages are unaffected. Setup and storage layout: ${backendLink(v.repo)}.
      ${v.error ? `<div class="muted small">${escapeHtml(v.error)}</div>` : ""}
    </div>`;
  if (v.status === "error" && !v.model)
    return `${head}${rangeBar(v)}<div class="empty-state big"><strong>Could not read the snapshot data.</strong>${escapeHtml(v.error ?? "")} <span class="muted">Check the network, then pick a range to retry.</span></div>`;
  if (!v.model)
    return `${head}${rangeBar(v)}<div class="empty-state big"><strong>Loading snapshots…</strong>Fetching the snapshot index and the files this range needs.</div>`;

  const m = v.model;
  const sections = SECTIONS.map((s) => {
    const charts = m.charts.filter((c) => c.section === s.key);
    const skipped = m.skipped.filter((x) => x.section === s.key);
    if (!charts.length && !skipped.length) return "";
    return `<section class="block">
      <div class="block-head"><h2>${escapeHtml(s.title)}</h2><p>${escapeHtml(s.intro)}</p></div>
      ${charts.length ? `<div class="viz-grid">${gridCards(charts)}</div>` : ""}
      ${
        skipped.length
          ? `<ul class="skipped">${skipped
              .map((x) => `<li><b>${escapeHtml(x.title)}</b> not drawn: ${escapeHtml(x.reason)}</li>`)
              .join("")}</ul>`
          : ""
      }
    </section>`;
  }).join("");

  return `${head}${rangeBar(v)}
    ${v.status === "error" ? `<div class="notes">Reload failed: ${escapeHtml(v.error ?? "")}. Showing the previous range.</div>` : ""}
    ${spanStrip(v)}
    <div class="trends-body${v.status === "loading" ? " is-loading" : ""}">${sections}</div>`;
}

// ---------------------------------------------------------------- Chart.js

const instances = new Map<string, Chart>();
let charts = new Map<string, TrendChart>();
let fullscreen: Chart | null = null;

/** Selective direct labels: each line's last value at its end (skipped on collision). */
const endLabels: Plugin = {
  id: "vizEndLabels",
  afterDatasetsDraw(chart, _args, options: { color?: string; format?: (y: number) => string; enabled?: boolean }) {
    if (!options?.enabled || !options.format) return;
    const ctx = chart.ctx;
    const placed: number[] = [];
    ctx.save();
    ctx.font = `600 11px ${Chart.defaults.font.family}`;
    ctx.fillStyle = options.color ?? "#000";
    ctx.textBaseline = "middle";
    chart.data.datasets.forEach((ds, i) => {
      const meta = chart.getDatasetMeta(i);
      if (meta.hidden) return;
      const data = ds.data as { x: number; y: number | null }[];
      let j = data.length - 1;
      while (j >= 0 && data[j].y === null) j--;
      if (j < 0) return;
      const el = meta.data[j];
      if (!el) return;
      const y = el.y;
      if (placed.some((p) => Math.abs(p - y) < 13)) return;
      placed.push(y);
      ctx.fillText(options.format!(data[j].y as number), el.x + 8, y);
    });
    ctx.restore();
  },
};

function config(c: TrendChart, full: boolean): ChartConfiguration {
  const t = vizTheme();
  const ax = axisStyle(t);
  const fmt = (y: number) => fmtValue(c, y);
  const tooltip = {
    enabled: false,
    external: htmlTooltip({
      title: (x, label) => (c.kind === "bar" ? label : fmtDayTimeUtc(x)),
      value: (y) => fmt(y),
    }),
  };
  const zoom = full
    ? { pan: { enabled: true, mode: "x" as const }, zoom: { wheel: { enabled: true }, pinch: { enabled: true }, mode: "x" as const } }
    : { pan: { enabled: false }, zoom: { wheel: { enabled: false }, pinch: { enabled: false } } };

  if (c.kind === "bar") {
    return {
      type: "bar",
      data: {
        labels: c.labels,
        datasets: c.series.map((s) => ({
          label: s.label,
          data: s.points.map((p) => p.y ?? 0),
          backgroundColor: t.series[s.slot],
          hoverBackgroundColor: t.series[s.slot],
          borderRadius: { topLeft: 4, topRight: 4, bottomLeft: 0, bottomRight: 0 },
          borderSkipped: "start",
          maxBarThickness: 24,
          categoryPercentage: 0.8,
          barPercentage: 0.9,
        })),
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: "index", intersect: false },
        scales: {
          x: { ...ax, grid: { display: false }, ticks: { ...ax.ticks, maxRotation: 0, autoSkip: true, maxTicksLimit: full ? 16 : 8 } },
          y: { ...ax, beginAtZero: true, ticks: { ...ax.ticks, maxTicksLimit: 5, callback: (v) => (c.format === "bytes" ? fmtSiBytes(Number(v)) : fmtCompact(Number(v))) } },
        },
        plugins: { legend: { display: false }, tooltip, zoom },
      },
    };
  }

  const xs = c.series[0].points.map((p) => p.x);
  const min = Math.min(...xs);
  const max = Math.max(...xs);
  const single = c.series.length === 1;
  return {
    type: "line",
    data: {
      datasets: c.series.map((s) => ({
        label: s.label,
        data: s.points,
        borderColor: t.series[s.slot],
        backgroundColor: single && (c.kind === "area" || c.lead) ? t.seriesSoft[s.slot] : t.series[s.slot],
        fill: single && (c.kind === "area" || c.lead) ? "origin" : false,
        borderWidth: 2,
        borderJoinStyle: "round" as const,
        borderCapStyle: "round" as const,
        pointRadius: 0,
        pointHoverRadius: 4,
        pointHoverBackgroundColor: t.series[s.slot],
        pointHoverBorderColor: t.surface,
        pointHoverBorderWidth: 2,
        pointHitRadius: 6,
        stepped: c.kind === "step" ? ("before" as const) : false,
        tension: 0,
        spanGaps: false,
      })),
    },
    options: {
      parsing: false,
      normalized: true,
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      layout: { padding: { right: 56, top: 6 } },
      interaction: { mode: "index", intersect: false },
      scales: {
        x: {
          ...ax,
          type: "linear",
          min,
          max,
          grid: { display: false },
          afterBuildTicks: (scale) => {
            scale.ticks = timeTicks(scale.min, scale.max, full ? 12 : 6).map((value) => ({ value }));
          },
          ticks: { ...ax.ticks, maxRotation: 0, autoSkip: false, callback: (v) => timeTickLabel(Number(v), max - min) },
        },
        y: {
          ...ax,
          beginAtZero: true,
          ticks: { ...ax.ticks, maxTicksLimit: c.lead || full ? 6 : 4, precision: c.format === "int" ? 0 : undefined, callback: (v) => (c.format === "bytes" ? fmtSiBytes(Number(v)) : fmtCompact(Number(v))) },
        },
      },
      plugins: {
        legend: { display: false },
        tooltip,
        zoom,
        vizCrosshair: { color: t.axis },
        vizEndLabels: { enabled: true, color: t.text, format: (y: number) => (c.format === "bytes" ? fmtSiBytes(y) : fmtCompact(c.format === "units" ? Math.round(y) : y)) },
      },
    },
    plugins: [crosshair, endLabels],
  };
}

/** (Re)draw every trend chart whose canvas is in `root`. */
export function drawTrendCharts(root: ParentNode, model: TrendsModel | null): void {
  for (const c of instances.values()) c.destroy();
  instances.clear();
  charts = new Map((model?.charts ?? []).map((c) => [c.id, c]));
  for (const c of charts.values()) {
    const canvas = root.querySelector<HTMLCanvasElement>(`canvas[data-trend="${c.id}"]`);
    if (canvas) instances.set(c.id, new Chart(canvas, config(c, false)));
  }
}

export function trendTitle(id: string): string | null {
  return charts.get(id)?.title ?? null;
}

export function openTrendFullscreen(canvas: HTMLCanvasElement, id: string): boolean {
  closeTrendFullscreen();
  const c = charts.get(id);
  if (!c) return false;
  fullscreen = new Chart(canvas, config(c, true));
  return true;
}
export function resetTrendFullscreenZoom(): void {
  (fullscreen as unknown as { resetZoom?: () => void } | null)?.resetZoom?.();
}
export function closeTrendFullscreen(): void {
  fullscreen?.destroy();
  fullscreen = null;
}
