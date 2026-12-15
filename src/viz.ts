// Shared chart kit for every Chart.js chart in the app (Trends, Propagation history,
// summit Stats): theme tokens read from CSS, a crosshair, an HTML tooltip that puts
// values first, time-axis ticks on calendar boundaries, and an inline-SVG sparkline.
//
// Colours are never hard-coded in chart code: each chart reads the current theme
// through `vizTheme()` when it is built, and main.ts rebuilds charts on theme change
// (Chart.js bakes colours in at construction).
//
// Categorical slots (validated with the dataviz skill's validator, all-pairs, on the
// panel surfaces #ffffff / #1b1722): light #e6007a / #257de0 / #f2a600, dark
// #f0388e / #338ced / #d28e05. Light amber sits under 3:1 on white, so every chart
// keeps its legend and data table (the relief rule).

import { Chart, type ChartType, type Plugin, registerables, type TooltipModel } from "chart.js";
import zoomPlugin from "chartjs-plugin-zoom";

Chart.register(...registerables, zoomPlugin);

declare module "chart.js" {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface PluginOptionsByType<TType extends ChartType> {
    vizCrosshair?: { color?: string };
    vizEndLabels?: { enabled?: boolean; color?: string; format?: (y: number) => string };
  }
}

export interface VizTheme {
  surface: string;
  text: string;
  muted: string;
  grid: string;
  axis: string;
  /** Categorical slots, in fixed order. */
  series: [string, string, string];
  /** ~10% washes of the slots, for single-series area fills. */
  seriesSoft: [string, string, string];
  /** Reference-line ink (secondary text colour). */
  ref: string;
  font: string;
}

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

export function vizTheme(): VizTheme {
  const s1 = cssVar("--series-1", "#e6007a");
  const s2 = cssVar("--series-2", "#257de0");
  const s3 = cssVar("--series-3", "#f2a600");
  const font = cssVar("--font-ui", "system-ui, sans-serif");
  Chart.defaults.font.family = font;
  Chart.defaults.font.size = 11;
  return {
    surface: cssVar("--panel", "#ffffff"),
    text: cssVar("--text", "#18171c"),
    muted: cssVar("--muted", "#5f5d66"),
    grid: cssVar("--grid", "#ecebe7"),
    axis: cssVar("--axis", "#cdcac3"),
    series: [s1, s2, s3],
    seriesSoft: [soft(s1), soft(s2), soft(s3)],
    ref: cssVar("--muted", "#5f5d66"),
    font,
  };
}

/** `#rrggbb` → rgba at 10% (area washes). */
export function soft(hex: string, alpha = 0.1): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

// ---------------------------------------------------------------- time formatting

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const p2 = (n: number) => String(n).padStart(2, "0");

/** "Dec 14" (UTC). */
export function fmtDayUtc(ms: number): string {
  const d = new Date(ms);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}
/** "Dec 14 13:00 UTC". */
export function fmtDayTimeUtc(ms: number): string {
  const d = new Date(ms);
  return `${fmtDayUtc(ms)} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())} UTC`;
}

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Tick positions on UTC calendar boundaries (hours or days) spanning [min, max]. */
export function timeTicks(min: number, max: number, maxTicks = 7): number[] {
  const span = Math.max(1, max - min);
  const steps = [HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY, 61 * DAY];
  const step = steps.find((s) => span / s <= maxTicks) ?? steps[steps.length - 1];
  const out: number[] = [];
  for (let t = Math.ceil(min / step) * step; t <= max; t += step) out.push(t);
  return out;
}

export function timeTickLabel(ms: number, span: number): string {
  if (span <= 2 * DAY) {
    const d = new Date(ms);
    return d.getUTCHours() === 0 ? fmtDayUtc(ms) : `${p2(d.getUTCHours())}:00`;
  }
  return fmtDayUtc(ms);
}

// ---------------------------------------------------------------- numbers

/** Axis-style compact number: full under 10,000, then 12.3K / 4.2M. */
export function fmtCompact(n: number): string {
  const a = Math.abs(n);
  if (a < 10_000) return Math.round(n) === n ? n.toLocaleString("en-US") : n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (a < 1_000_000) return `${(n / 1000).toFixed(a < 100_000 ? 1 : 0)}K`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

// ---------------------------------------------------------------- crosshair

/** A vertical hairline at the active tooltip x, so the reader aims at a date. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- shared across chart types
export const crosshair: Plugin<any> = {
  id: "vizCrosshair",
  afterDatasetsDraw(chart, _args, options: { color?: string }) {
    const active = chart.tooltip?.getActiveElements?.() ?? [];
    if (!active.length) return;
    const x = active[0].element.x;
    const { top, bottom } = chart.chartArea;
    const ctx = chart.ctx;
    ctx.save();
    ctx.beginPath();
    ctx.lineWidth = 1;
    ctx.strokeStyle = options?.color ?? "rgba(128,128,128,0.6)";
    ctx.moveTo(Math.round(x) + 0.5, top);
    ctx.lineTo(Math.round(x) + 0.5, bottom);
    ctx.stroke();
    ctx.restore();
  },
};

// ---------------------------------------------------------------- HTML tooltip

export interface TooltipFormat {
  title: (x: number, label: string) => string;
  value: (y: number, datasetIndex: number) => string;
}

/**
 * Chart.js `tooltip.external` handler: one tooltip for every series at the x,
 * values bold and first, series name secondary, keyed with a short line in the
 * series colour. Built with textContent only.
 */
export function htmlTooltip(fmt: TooltipFormat) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shared across chart types
  return (ctx: { chart: Chart<any, any, any>; tooltip: TooltipModel<any> }): void => {
    const { chart, tooltip } = ctx;
    const host = chart.canvas.parentElement;
    if (!host) return;
    let el = host.querySelector<HTMLDivElement>(":scope > .viz-tip");
    if (!el) {
      el = document.createElement("div");
      el.className = "viz-tip";
      el.setAttribute("role", "status");
      host.appendChild(el);
    }
    if (tooltip.opacity === 0 || !tooltip.dataPoints?.length) {
      el.style.opacity = "0";
      return;
    }
    el.replaceChildren();
    const first = tooltip.dataPoints[0];
    const title = document.createElement("div");
    title.className = "viz-tip-title";
    title.textContent = fmt.title(Number((first.parsed as { x: number }).x ?? first.dataIndex), first.label ?? "");
    el.appendChild(title);
    for (const dp of tooltip.dataPoints) {
      const row = document.createElement("div");
      row.className = "viz-tip-row";
      const key = document.createElement("span");
      key.className = "viz-tip-key";
      key.style.background = String(dp.dataset.borderColor ?? dp.dataset.backgroundColor ?? "currentColor");
      const v = document.createElement("b");
      v.textContent = fmt.value(Number((dp.parsed as { y: number }).y), dp.datasetIndex);
      const name = document.createElement("span");
      name.className = "viz-tip-name";
      name.textContent = dp.dataset.label ?? "";
      row.append(key, v, name);
      el.appendChild(row);
    }
    el.style.opacity = "1";
    // Place beside the crosshair, flipping to the left near the right edge.
    const w = el.offsetWidth;
    const hostW = host.clientWidth;
    let left = tooltip.caretX + 12;
    if (left + w > hostW) left = tooltip.caretX - w - 12;
    el.style.left = `${Math.max(0, left)}px`;
    el.style.top = `${Math.max(0, Math.min(tooltip.caretY - 20, host.clientHeight - el.offsetHeight))}px`;
  };
}

// ---------------------------------------------------------------- shared axis styling

/** Recessive axes: hairline grid one step off the surface, muted ticks, no border dash. */
export function axisStyle(t: VizTheme) {
  return {
    grid: { color: t.grid, drawTicks: false, lineWidth: 1 },
    border: { color: t.axis, display: true },
    ticks: { color: t.muted, padding: 6 },
    title: { color: t.muted },
  };
}

// ---------------------------------------------------------------- sparkline (SVG string)

/**
 * A compact inline-SVG sparkline for `points` ([x, y], sorted by x): a 2px line, a
 * 10% wash under it and an end dot with a surface ring. Pure string, so it survives
 * the Overview's per-block innerHTML re-render without a Chart.js instance.
 */
export function sparklineSvg(points: [number, number][], opts: { width?: number; height?: number; label: string }): string {
  const W = opts.width ?? 240;
  const H = opts.height ?? 56;
  if (points.length < 2) return "";
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  let y0 = Math.min(...ys);
  let y1 = Math.max(...ys);
  if (y0 === y1) {
    y0 -= 1;
    y1 += 1;
  }
  const pad = 5;
  const sx = (x: number) => pad + ((x - x0) / (x1 - x0 || 1)) * (W - 2 * pad);
  const sy = (y: number) => H - pad - ((y - y0) / (y1 - y0)) * (H - 2 * pad);
  const line = points.map((p, i) => `${i ? "L" : "M"}${sx(p[0]).toFixed(1)} ${sy(p[1]).toFixed(1)}`).join("");
  const area = `${line}L${sx(x1).toFixed(1)} ${H - pad}L${sx(x0).toFixed(1)} ${H - pad}Z`;
  const last = points[points.length - 1];
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${opts.label.replace(/"/g, "&quot;")}">
    <path class="spark-area" d="${area}"/>
    <path class="spark-line" d="${line}"/>
    <circle class="spark-dot" cx="${sx(last[0]).toFixed(1)}" cy="${sy(last[1]).toFixed(1)}" r="4"/>
  </svg>`;
}

export { Chart };
