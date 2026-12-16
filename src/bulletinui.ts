// Bulletin page rendering. Pure: Bulletin state in, HTML string out; event wiring lives
// in main.ts. Every figure names its source and says which window it covers, because
// this page deliberately reads only bounded slices of the chain (see bulletin.ts).
//
// Untrusted content: CIDs, hashes and peeked bytes come from chain data. They are only
// ever shown as escaped text and a hex dump; nothing from a stored item is rendered as
// HTML, SVG or an image.

import { AGE_BAD_MS, AGE_WARN_MS, papiConsoleUrl } from "./config";
import {
  type AccountAuth,
  type BulletinChain,
  type BulletinFile,
  type BulletinLink,
  CODEC_NAME,
  EVENTS_MAX_BLOCKS,
  EVENTS_WINDOW_BLOCKS,
  type EventsWindow,
  type Meter,
  PEEK_MAX_BYTES,
  type PeekResult,
  RECENT_ITEM_CAP,
  RECENT_MAX_BLOCKS,
  RECENT_WINDOW_BLOCKS,
  type RecentWindow,
} from "./bulletin";
import { escapeHtml, fmtDuration, shortHex } from "./format";
import { type BulletinBucket, bulletinSum } from "./trends";
import { fmtSiBytes } from "./trendsui";
import { th, table } from "./ui";
import { fmtDayUtc } from "./viz";

const NA = "—";
const LOADING = "…";
const n = (x: number | bigint | null | undefined): string => (x === null || x === undefined ? NA : x.toLocaleString("en-US"));
const DAY = 86_400_000;

export type PeekState = { state: "loading" } | { state: "done"; result: PeekResult } | { state: "error"; error: string };

export interface BulletinView {
  link: BulletinLink;
  chain: BulletinChain | null;
  recent: RecentWindow | null;
  recentProgress: string | null;
  recentError: string | null;
  events: EventsWindow | null;
  eventsProgress: string | null;
  cidLookup: { input: string; busy: boolean; result: { file: BulletinFile } | { error: string } | null };
  accountLookup: { input: string; busy: boolean; result: AccountAuth | { error: string } | null };
  peeks: Map<string, PeekState>;
  /** Upload buckets from the hourly snapshots, when they describe this chain (Polkadot). */
  buckets: BulletinBucket[] | null;
  peopleParaId: number | null;
  /** Resources.LongTermStoragePeriodDuration on People (seconds), when present. */
  peopleLtsPeriodS: number | null;
  meter: Meter | null;
  nowMs: number;
}

export const peekKey = (f: Pick<BulletinFile, "block" | "index">): string => `${f.block}:${f.index}`;

// ---------------------------------------------------------------- small parts

function tile(label: string, value: string, caption: string, source: string, sub?: string, status?: "ok" | "warn" | "bad"): string {
  const word = status === "ok" ? "OK" : status === "warn" ? "Attention" : status === "bad" ? "Problem" : "";
  return `<div class="metric-card ov-fig${status ? ` st-${status}` : ""}" title="${escapeHtml(caption)}">
    <div class="metric-head"><span class="k">${escapeHtml(label)}</span></div>
    <div class="v"><span>${escapeHtml(value)}</span>${word ? `<span class="st-word ${status}"><span class="status-dot ${status}" aria-hidden="true"></span>${word}</span>` : ""}</div>
    ${sub ? `<div class="ov-sub">${sub}</div>` : ""}
    <div class="ov-caption">${escapeHtml(caption)}</div>
    <div class="metric-source mono">${escapeHtml(source).replace(/([.,_])/g, "$1<wbr>")}</div>
  </div>`;
}

function block(title: string, intro: string, body: string): string {
  return `<section class="block bul-block">
    <div class="block-head"><h2>${escapeHtml(title)}</h2><p>${intro}</p></div>
    <div>${body}</div>
  </section>`;
}

function days(blocks: number | null, blockMs: number | null): string {
  if (blocks === null) return NA;
  if (!blockMs) return `${n(blocks)} blocks`;
  const d = (blocks * blockMs) / DAY;
  return `${d.toFixed(d < 10 ? 1 : 0)} days`;
}

/** Estimated wall-clock time of a block, from the finalized block's time and the block time. */
function blockTimeOf(c: BulletinChain | null, b: number): number | null {
  if (!c || c.timeMs === null || !c.blockTimeMs) return null;
  return c.timeMs - (c.finalized - b) * c.blockTimeMs;
}

function fmtWhen(ms: number | null): string {
  if (ms === null) return NA;
  const d = new Date(ms);
  return `${fmtDayUtc(ms)} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

function blockLink(url: string, b: number): string {
  return `<a class="block-link" href="${papiConsoleUrl(url, b)}" target="_blank" rel="noopener" title="Open Bulletin block #${b} in the PAPI explorer">#${n(b)}</a>`;
}

// ---------------------------------------------------------------- explainer + states

const EXPLAINER = `<div class="hist-summary ov-explainer">
  <div><b>The Bulletin chain</b> is a Polkadot system parachain that stores uploaded files for a fixed retention period (about 14 days on Polkadot) and serves them over IPFS. People and lite people get a storage allowance on it by claiming it on the People chain, which tells Bulletin over XCM.</div>
  <div>This page only makes small, fixed-size reads: settings and counters, the files in a recent window of blocks, and the single file or account you look up. Its cost stays the same however much the chain stores, so there is no all-time file count, size histogram or uploader ranking here. Daily totals come from the hourly snapshots on the Trends page.</div>
</div>`;

function unavailable(link: BulletinLink): string {
  if (link.status === "off")
    return `<div class="empty-state big"><strong>No Bulletin endpoint set.</strong>Open the endpoints panel (the People → Asset Hub button in the header), enter a Bulletin RPC such as <code>wss://bulletin-rpc.polkadot.io</code>, and connect. The other pages do not need it.</div>`;
  if (link.status === "connecting")
    return `<div class="empty-state big"><strong>Connecting to the Bulletin chain…</strong><span class="mono">${escapeHtml(link.url)}</span></div>`;
  if (link.status === "unavailable")
    return `<div class="empty-state big bul-down"><strong>Bulletin chain unavailable.</strong>Could not use <span class="mono">${escapeHtml(link.url)}</span>: ${escapeHtml(link.reason)}. The People and Asset Hub pages are not affected. Check the endpoint in the endpoints panel and press Connect to retry.</div>`;
  return "";
}

// ---------------------------------------------------------------- chain

function chainSection(v: BulletinView): string {
  const c = v.chain;
  const link = v.link.status === "ready" ? v.link.conn : null;
  const age = c?.timeMs ? Math.max(0, v.nowMs - c.timeMs) : null;
  const ageStatus = age === null ? undefined : age > AGE_BAD_MS ? "bad" : age > AGE_WARN_MS ? "warn" : "ok";
  const known = link?.known;
  const permPct = c?.permUsed !== null && c?.permUsed !== undefined && c.permMax ? (Number(c.permUsed) / Number(c.permMax)) * 100 : null;
  const permPctLabel = permPct && permPct > 0 && permPct < 0.01 ? "<0.01" : (permPct ?? 0).toFixed(2);
  const gauge =
    c && c.permMax
      ? `<div class="bul-gauge" role="img" aria-label="${escapeHtml(`${permPctLabel}% of permanent storage used`)}"><span style="width:${Math.min(100, permPct ?? 0)}%"></span></div><div class="ov-sub">${escapeHtml(fmtSiBytes(Number(c.permUsed ?? 0n)))} of ${escapeHtml(fmtSiBytes(Number(c.permMax)))} (${permPctLabel}%)</div>`
      : undefined;
  const fee = (x: bigint | null | undefined) => (x === null || x === undefined ? "not set" : `${n(x)} planck`);
  const tiles = [
    tile(
      "Chain",
      known ? known.name : c?.chainName ?? LOADING,
      known ? "The genesis hash matches this Bulletin chain." : "Unrecognised genesis: a Bulletin-like chain (it has TransactionStorage), but not one this dashboard knows.",
      "genesis hash, system_chain",
      link ? `<span class="mono" title="${escapeHtml(link.genesis)}">genesis ${escapeHtml(shortHex(link.genesis))}</span>${c?.paraId !== null && c?.paraId !== undefined ? ` · para ${c.paraId}` : ""}` : undefined,
      known ? "ok" : link ? "warn" : undefined,
    ),
    tile("Finalized block", c ? `#${n(c.finalized)}` : LOADING, "Latest Bulletin block that can no longer be reverted.", "chainHead finalized block", c ? `<a class="block-link" href="${papiConsoleUrl(link?.url ?? "", c.finalized)}" target="_blank" rel="noopener">open in explorer</a>` : undefined),
    tile("Block age", age === null ? (c ? NA : LOADING) : fmtDuration(age), "Time since that block was produced. Above a minute means the chain or this RPC is lagging.", "Timestamp.Now vs your clock", undefined, ageStatus),
    tile("Block time", c?.blockTimeMs ? `${(c.blockTimeMs / 1000).toFixed(2)} s` : c ? NA : LOADING, "Average time between the last 100 blocks.", "Timestamp.Now at head and head − 100"),
    tile("Runtime", c?.specVersion !== null && c?.specVersion !== undefined ? `v${c.specVersion}` : c ? NA : LOADING, "Version of the chain's on-chain logic.", "state_getRuntimeVersion", c?.specName ? escapeHtml(c.specName) : undefined),
    tile("Files are kept for", c ? days(c.retention, c.blockTimeMs) : LOADING, "How long an upload stays retrievable before it is removed, unless renewed.", "TransactionStorage.RetentionPeriod", c?.retention !== null && c?.retention !== undefined && c.blockTimeMs ? `${n(c.retention)} blocks` : undefined),
    tile("Allowances last", c ? days(c.authorizationPeriod, c.blockTimeMs) : LOADING, "How long a storage allowance can be used after it is granted.", "TransactionStorage.AuthorizationPeriod", c?.authorizationPeriod && c.blockTimeMs ? `${n(c.authorizationPeriod)} blocks` : undefined),
    tile("Largest item", c?.maxTxSize ? fmtSiBytes(c.maxTxSize) : c ? NA : LOADING, "Most bytes one store transaction can hold. Bigger files are split into chunks plus a manifest.", "TransactionStorage.MaxTransactionSize", c?.maxTxSize ? `${n(c.maxTxSize)} bytes` : undefined),
    tile("Items per block", c ? n(c.maxBlockTx) : LOADING, "Most store transactions one block can include.", "TransactionStorage.MaxBlockTransactions"),
    tile("Storage fees", c ? (c.byteFee === null && c.entryFee === null ? "none set" : "set") : LOADING, "Per-byte and per-entry fees. None set means storing costs nothing beyond holding an allowance.", "TransactionStorage.ByteFee, EntryFee", c ? `byte ${escapeHtml(fee(c.byteFee))} · entry ${escapeHtml(fee(c.entryFee))}` : undefined),
    tile("Permanent storage used", c?.permUsed !== null && c?.permUsed !== undefined ? fmtSiBytes(Number(c.permUsed)) : c ? NA : LOADING, "Data the chain has committed to keep past the retention period (renewals), against its cap.", "DataRenewal.PermanentStorageUsed / MaxPermanentStorageSize", gauge),
  ];
  const warn = c?.warnings.length
    ? `<div class="notes"><strong>${c.warnings.length} read(s) unavailable on this runtime</strong>${c.warnings.map((w) => `<div>${escapeHtml(w)}</div>`).join("")}</div>`
    : "";
  return block("Chain", "Settings and liveness, re-read on every finalized Bulletin block.", `${warn}<div class="tiles">${tiles.join("")}</div>`);
}

// ---------------------------------------------------------------- recent uploads

/** One mark per block in the window, height = bytes stored in that block (log scale). */
function blockStrip(w: RecentWindow): string {
  const span = w.toBlock - w.fromBlock + 1;
  const W = 600;
  const H = 64;
  const max = Math.max(1, ...w.perBlock.map((p) => p.bytes));
  const scale = (b: number) => 6 + (Math.log10(1 + b) / Math.log10(1 + max)) * (H - 10);
  const bw = Math.max(1.5, W / span - 1);
  const bars = w.perBlock
    .map((p) => {
      const x = ((p.block - w.fromBlock) / span) * W;
      const h = scale(p.bytes);
      return `<rect x="${x.toFixed(1)}" y="${(H - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="1"><title>#${p.block}: ${p.items} item(s), ${fmtSiBytes(p.bytes)}</title></rect>`;
    })
    .join("");
  return `<figure class="bul-strip">
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${escapeHtml(`${w.perBlock.length} of ${span} blocks in the window hold uploads`)}">
      <line x1="0" y1="${H - 0.5}" x2="${W}" y2="${H - 0.5}" class="bul-strip-base"/>${bars}
    </svg>
    <figcaption><span>#${n(w.fromBlock)}</span><span>${w.perBlock.length ? `${n(w.perBlock.length)} of ${n(span)} blocks hold uploads · bar height: bytes (log scale)` : `no block in this window holds an upload`}</span><span>#${n(w.toBlock)}</span></figcaption>
  </figure>`;
}

function hexDump(head: Uint8Array): string {
  const lines: string[] = [];
  for (let i = 0; i < head.length; i += 16) {
    const row = head.subarray(i, i + 16);
    const hex = [...row].map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const ascii = [...row].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("");
    lines.push(`${i.toString(16).padStart(4, "0")}  ${hex.padEnd(47, " ")}  ${ascii}`);
  }
  return escapeHtml(lines.join("\n"));
}

function peekPanel(p: PeekState | undefined): string {
  if (!p) return "";
  if (p.state === "loading") return `<div class="bul-peek muted">Fetching over bitswap_v1_get…</div>`;
  if (p.state === "error") return `<div class="bul-peek"><span class="warn">Peek failed:</span> ${escapeHtml(p.error)}</div>`;
  const r = p.result;
  const lenOk = r.length === r.expected;
  return `<div class="bul-peek">
    <div class="bul-peek-meta">
      <span><b>${escapeHtml(r.type)}</b></span>
      <span class="${lenOk ? "ok" : "warn"}">${n(r.length)} bytes returned ${lenOk ? "= size on chain" : `≠ ${n(r.expected)} on chain`}</span>
      ${r.hashOk === null ? `<span class="muted">hash not checked here (only SHA-256 is)</span>` : `<span class="${r.hashOk ? "ok" : "bad"}">SHA-256 ${r.hashOk ? "matches the content hash" : "does not match"}</span>`}
      <span class="muted">${r.ms} ms · first ${Math.min(r.head.length, r.length)} bytes, shown as text only</span>
    </div>
    <pre class="bul-hex">${hexDump(r.head)}</pre>
  </div>`;
}

function fileRows(files: BulletinFile[], v: BulletinView, url: string, limit: number): string {
  const c = v.chain;
  return files
    .slice(0, limit)
    .map((f) => {
      const key = peekKey(f);
      const p = v.peeks.get(key);
      const expiry = c?.retention !== null && c?.retention !== undefined ? f.block + c.retention : null;
      const canPeek = !!f.cid && f.size <= PEEK_MAX_BYTES;
      const peekBtn = `<button type="button" class="bul-peek-btn" data-peek="${key}" ${canPeek ? "" : "disabled"} title="${canPeek ? "Fetch this item over bitswap_v1_get and show its first bytes as hex (never rendered)." : f.cid ? `Over the ${PEEK_MAX_BYTES / 1024} KB peek limit.` : "No CID for this hashing."}">${p?.state === "loading" ? "Peeking…" : "Peek"}</button>`;
      const cid = f.cid
        ? `<span class="mono bul-cid" title="${escapeHtml(f.cid)}">${escapeHtml(shortHex(f.cid, 10, 6).replace(/^0x/, ""))}</span><button type="button" class="icon-btn bul-copy" data-copy="${escapeHtml(f.cid)}" title="Copy the full CID" aria-label="Copy CID">⧉</button>`
        : NA;
      return `<tr data-ident="${escapeHtml(`${f.block} ${f.cid ?? ""} ${f.contentHash} ${f.hashing}`.toLowerCase())}">
        <td>${blockLink(url, f.block)}<small class="muted">/${f.index}</small></td>
        <td>${escapeHtml(fmtWhen(blockTimeOf(c, f.block)))}</td>
        <td class="num">${escapeHtml(fmtSiBytes(f.size))}</td>
        <td>${escapeHtml(f.hashing.replace("_", "-"))}</td>
        <td>${escapeHtml(CODEC_NAME[f.codec] ?? `0x${f.codec.toString(16)}`)}</td>
        <td class="bul-cid-cell">${cid}</td>
        <td>${expiry === null ? NA : `#${n(expiry)} <small class="muted">${escapeHtml(fmtWhen(blockTimeOf(c, expiry)))}</small>`}</td>
        <td>${peekBtn}</td>
      </tr>${p ? `<tr class="bul-peek-row"><td colspan="8">${peekPanel(p)}</td></tr>` : ""}`;
    })
    .join("");
}

const FILE_HEAD = `${th("Block", "Bulletin block that stored the item / index within the block")}${th("Time (UTC)", "Estimated from the block number and the measured block time")}${th("Size", "TransactionInfo.size")}${th("Hashing", "Hash of the content, used in the CID")}${th("Codec", "raw = the data itself; dag-pb = a manifest linking the chunks of a larger file")}${th("CID", "IPFS content id built from codec + multihash(content_hash)")}${th("Removed at", "Block + RetentionPeriod: when the item is dropped unless renewed")}${th("", "")}`;

function recentSection(v: BulletinView, url: string): string {
  const w = v.recent;
  const c = v.chain;
  const busy = v.recentProgress !== null;
  const span = w ? w.toBlock - w.fromBlock + 1 : 0;
  const toolbar = `<div class="hist-toolbar">
    <button type="button" class="bul-older" ${busy || !w || span >= RECENT_MAX_BLOCKS || w.cutAt !== null ? "disabled" : ""} title="Read ${RECENT_WINDOW_BLOCKS} more blocks below the window (${Math.ceil(RECENT_WINDOW_BLOCKS / 10)} small requests). The window stops at ${n(RECENT_MAX_BLOCKS)} blocks.">+${RECENT_WINDOW_BLOCKS} older blocks</button>
    <button type="button" class="bul-reload" ${busy ? "disabled" : ""} title="Re-read the newest ${RECENT_WINDOW_BLOCKS} blocks.">Re-read newest</button>
    <span class="progress${busy ? "" : " hidden"}">${escapeHtml(v.recentProgress ?? "")}</span>
  </div>`;
  if (!w)
    return block(
      "Recent uploads",
      `Files stored in the newest ${RECENT_WINDOW_BLOCKS} blocks.`,
      `${toolbar}${v.recentError ? `<div class="notes">Could not read the window: ${escapeHtml(v.recentError)}</div>` : `<div class="empty-state">Reading the newest ${RECENT_WINDOW_BLOCKS} blocks…</div>`}`,
    );
  const t0 = blockTimeOf(c, w.fromBlock);
  const t1 = blockTimeOf(c, w.toBlock);
  const dur = t0 !== null && t1 !== null ? fmtDuration(t1 - t0).replace(/ \d+s$/, "") : null;
  // Most common value as the tile figure, the full split underneath.
  const by = (k: (f: BulletinFile) => string): { top: string; split?: string } => {
    const m = new Map<string, number>();
    for (const f of w.files) m.set(k(f), (m.get(k(f)) ?? 0) + 1);
    const e = [...m.entries()].sort((a, b) => b[1] - a[1]);
    if (!e.length) return { top: NA };
    return { top: e.length === 1 ? `all ${e[0][0]}` : `${e[0][0]} mostly`, split: e.map(([x, c2]) => `${n(c2)} ${escapeHtml(x)}`).join(" · ") };
  };
  const hashing = by((f) => f.hashing.replace("_", "-"));
  const codec = by((f) => CODEC_NAME[f.codec] ?? `0x${f.codec.toString(16)}`);
  const largest = w.files.reduce((m, f) => Math.max(m, f.size), 0);
  const tiles = `<div class="tiles">
    ${tile("Files in window", n(w.items), `Items stored in blocks #${w.fromBlock}–#${w.toBlock}.`, "Transactions(block), one lookup per block", dur ? `last ${n(span)} blocks ≈ ${escapeHtml(dur)}` : `last ${n(span)} blocks`)}
    ${tile("Bytes in window", fmtSiBytes(w.bytes), "Total size of those items.", "Σ TransactionInfo.size", largest ? `largest ${escapeHtml(fmtSiBytes(largest))}` : undefined)}
    ${tile("Hashing", hashing.top, "Which hash each item's CID uses. SHA-256 items here have been web-app assets; BLAKE2b ones carry no recognisable header.", "TransactionInfo.hashing", hashing.split)}
    ${tile("Codec", codec.top, "raw items hold data; dag-pb items are manifests of chunked files.", "TransactionInfo.cid_codec", codec.split)}
  </div>`;
  const cut =
    w.cutAt !== null
      ? `<div class="notes">The window stopped at block #${n(w.cutAt)} after ${n(RECENT_ITEM_CAP)} items, to keep the read small. Older blocks were not read.</div>`
      : "";
  const shown = Math.min(w.files.length, 200);
  return block(
    "Recent uploads",
    `Files stored in a window of recent blocks, read at #${n(w.atBlock)}. Only these blocks are read, so totals cover this window, not the whole chain.`,
    `${toolbar}${cut}${tiles}${blockStrip(w)}
    ${
      w.files.length
        ? table({
            id: "bulletin-files",
            title: `Files, newest first${w.files.length > shown ? ` (first ${shown} of ${n(w.files.length)})` : ""}`,
            tip: "Peek fetches one item over the RPC's bitswap_v1_get and shows its first bytes as a hex dump. Nothing is rendered or executed.",
            head: FILE_HEAD,
            rows: fileRows(w.files, v, url, shown),
            cols: 8,
            searchable: true,
          })
        : `<div class="empty-state">No file was stored in blocks #${n(w.fromBlock)}–#${n(w.toBlock)}. Uploads on this chain come in bursts; read older blocks, look up a CID below, or see the daily totals on the Trends page.</div>`
    }`,
  );
}

// ---------------------------------------------------------------- snapshots

function historySection(v: BulletinView): string {
  const b = v.buckets;
  if (!b || !b.length) return "";
  const now = v.nowMs;
  const s1 = bulletinSum(b, now, DAY);
  const s7 = bulletinSum(b, now, 7 * DAY);
  const retentionDays = v.chain?.retention && v.chain.blockTimeMs ? (v.chain.retention * v.chain.blockTimeMs) / DAY : 14;
  const sR = bulletinSum(b, now, retentionDays * DAY);
  const cover = (s: ReturnType<typeof bulletinSum>) =>
    `${n(s.items)} items · ${n(s.buckets)} of ${n(s.expected)} hours recorded${s.partial ? " · some capped" : ""}`;
  // Leaving soon: an upload made on day D is removed on D + retention, unless renewed.
  const leaving: Array<{ day: number; bytes: number; items: number }> = [];
  const today = Math.floor(now / DAY) * DAY;
  for (let i = 0; i < 14; i++) leaving.push({ day: today + i * DAY, bytes: 0, items: 0 });
  for (const x of b) {
    const outAt = x.endMs + retentionDays * DAY;
    const idx = Math.floor((outAt - today) / DAY);
    if (idx >= 0 && idx < 14) {
      leaving[idx].bytes += x.bytes;
      leaving[idx].items += x.items;
    }
  }
  const firstMs = b[0].endMs;
  const maxL = Math.max(1, ...leaving.map((l) => l.bytes));
  const knownFrom = Math.floor((firstMs + retentionDays * DAY - today) / DAY);
  const bars = leaving
    .map((l, i) => {
      const unknown = i < knownFrom;
      const h = unknown ? 0 : l.bytes ? Math.max(3, (l.bytes / maxL) * 100) : 0;
      return `<div class="bul-bar${unknown ? " unknown" : ""}" title="${escapeHtml(`${fmtDayUtc(l.day)}: ${unknown ? "uploaded before the snapshots began, not known" : `${fmtSiBytes(l.bytes)} in ${n(l.items)} items`}`)}">
        <span class="bul-bar-v">${unknown ? "?" : l.bytes ? escapeHtml(fmtSiBytes(l.bytes)) : "0"}</span>
        <span class="bul-bar-fill" style="height:${h.toFixed(1)}%"></span>
        <span class="bul-bar-k">${escapeHtml(fmtDayUtc(l.day))}</span>
      </div>`;
    })
    .join("");
  return block(
    "Uploads over time",
    "Polkadot only. From the hourly snapshots: each one adds up the items stored in the last full ~1-hour block buckets, so these totals never require reading the whole chain.",
    `<div class="tiles">
      ${tile("Uploaded in the last 24 h", fmtSiBytes(s1.bytes), "Bytes stored in the hour buckets that ended in the last 24 hours.", "Σ snapshot bul.up (Transactions per bucket)", cover(s1))}
      ${tile("Uploaded in the last 7 days", fmtSiBytes(s7.bytes), "Same, over 7 days.", "Σ snapshot bul.up", cover(s7))}
      ${tile(`Uploaded in the last ${retentionDays.toFixed(0)} days`, fmtSiBytes(sR.bytes), "Uploads still inside the retention period: roughly what the chain holds now, if the snapshots cover the whole period and nothing was renewed.", "Σ snapshot bul.up over RetentionPeriod", cover(sR))}
    </div>
    <figure class="bul-leaving">
      <figcaption class="viz-head"><div><h3>Leaving the chain in the next 14 days</h3><p class="viz-caption">Bytes uploaded ${retentionDays.toFixed(0)} days before each day, which the chain drops that day unless renewed. Days marked ? fall before the snapshots began.</p></div></figcaption>
      <div class="bul-bars" role="img" aria-label="Bytes leaving the Bulletin chain per day for the next 14 days">${bars}</div>
    </figure>`,
  );
}

// ---------------------------------------------------------------- lookups

function lookupSection(v: BulletinView, url: string): string {
  const cl = v.cidLookup;
  const al = v.accountLookup;
  let cidOut = "";
  if (cl.result && "error" in cl.result) cidOut = `<div class="notes">${escapeHtml(cl.result.error)}</div>`;
  else if (cl.result)
    cidOut = table({ id: "bulletin-cid", title: "Item", head: FILE_HEAD, rows: fileRows([cl.result.file], v, url, 1), cols: 8 });
  let accOut = "";
  const c = v.chain;
  if (al.result && "error" in al.result) accOut = `<div class="notes">${escapeHtml(al.result.error)}</div>`;
  else if (al.result) {
    const r = al.result;
    if (!r.auth) accOut = `<div class="empty-state">No storage authorization for <span class="mono">${escapeHtml(r.address)}</span> at block #${n(r.finalized)}.</div>`;
    else {
      const a = r.auth;
      const left = a.expiration - r.finalized;
      accOut = `<table class="kv">
        <tr>${th("Account", "")}<td class="mono">${escapeHtml(r.address)}</td></tr>
        <tr>${th("Transactions", "extent.transactions / transactions_allowance")}<td>${n(a.transactions)} used of ${n(a.transactionsAllowance)}</td></tr>
        <tr>${th("Bytes", "extent.bytes / bytes_allowance")}<td>${escapeHtml(fmtSiBytes(Number(a.bytes)))} used of ${escapeHtml(fmtSiBytes(Number(a.bytesAllowance)))}</td></tr>
        <tr>${th("Expires", "Authorization.expiration")}<td>#${n(a.expiration)} ${left > 0 ? `<span class="ok">active</span> <small class="muted">${escapeHtml(days(left, c?.blockTimeMs ?? null))} left</small>` : `<span class="warn">expired</span>`}</td></tr>
        <tr>${th("Granted", "Events at block expiration − AuthorizationPeriod")}<td>${r.grant ? `${blockLink(url, r.grant.block)} ${escapeHtml(r.grant.event)} <b>${escapeHtml(r.grant.origin)}</b>` : NA}</td></tr>
      </table>`;
    }
  }
  return block(
    "Look up",
    "One item or one account, by key. Each lookup is two or three small reads.",
    `<div class="grid bul-lookups">
      <form class="bul-form" data-lookup="cid">
        <label><span>File by CID or content hash</span><input name="q" value="${escapeHtml(cl.input)}" placeholder="bafk… or 0x…" spellcheck="false" autocomplete="off" /></label>
        <button type="submit" ${cl.busy ? "disabled" : ""}>${cl.busy ? "Looking up…" : "Look up file"}</button>
        <p class="muted small">Reads TransactionByContentHash, then that one block's Transactions entry. Peek stays a separate click.</p>
      </form>
      <form class="bul-form" data-lookup="account">
        <label><span>Storage allowance of an account</span><input name="q" value="${escapeHtml(al.input)}" placeholder="SS58 address" spellcheck="false" autocomplete="off" /></label>
        <button type="submit" ${al.busy ? "disabled" : ""}>${al.busy ? "Looking up…" : "Look up account"}</button>
        <p class="muted small">Reads Authorizations(account), then the events of the block that granted it to name its origin.</p>
        ${accOut}
      </form>
    </div>
    ${cidOut ? `<div class="bul-cid-out">${cidOut}</div>` : ""}`,
  );
}

// ---------------------------------------------------------------- People link

function peopleSection(v: BulletinView, url: string): string {
  const w = v.events;
  const busy = v.eventsProgress !== null;
  const span = w ? w.toBlock - w.fromBlock + 1 : 0;
  const fromPeople = w ? w.events.filter((e) => e.fromPeople).length : 0;
  const rows = (w?.events ?? [])
    .map(
      (e) => `<tr data-ident="${escapeHtml(`${e.who} ${e.origin}`.toLowerCase())}">
        <td>${blockLink(url, e.block)}</td><td>${escapeHtml(e.kind)}</td><td class="mono">${escapeHtml(e.who.length > 20 ? shortHex(e.who, 8, 6).replace(/^0x/, "") : e.who)}</td>
        <td class="num">${n(e.transactions)}</td><td class="num">${e.bytes === null ? NA : escapeHtml(fmtSiBytes(Number(e.bytes)))}</td><td>${e.fromPeople ? `<span class="ok">${escapeHtml(e.origin)}</span>` : escapeHtml(e.origin)}</td>
      </tr>`,
    )
    .join("");
  const lts = v.peopleLtsPeriodS ? `People grants allowances per ${escapeHtml(fmtDuration(v.peopleLtsPeriodS * 1000).replace(/ 0s$/, ""))} period (Resources.LongTermStoragePeriodDuration).` : "";
  const body = `<p class="bul-note">On the People chain, a person or lite person claims long-term storage with an anonymous ring proof (Resources.claim_long_term_storage). People then authorizes a fresh account on Bulletin over XCM, which shows up here as TransactionStorage.AccountAuthorized right before MessageQueue.Processed from People${v.peopleParaId !== null ? ` (para ${v.peopleParaId})` : ""}. ${lts}</p>
    <div class="hist-toolbar">
      <button type="button" class="bul-events" ${busy || span >= EVENTS_MAX_BLOCKS ? "disabled" : ""} title="Read the events of ${EVENTS_WINDOW_BLOCKS} ${w ? "older" : "recent"} blocks (two small requests per block). Stops at ${n(EVENTS_MAX_BLOCKS)} blocks.">${w ? `+${EVENTS_WINDOW_BLOCKS} older blocks` : `Scan the last ${EVENTS_WINDOW_BLOCKS} blocks`}</button>
      <button type="button" id="bul-events-stop" class="${busy ? "" : "hidden"}">Stop</button>
      <span class="progress${busy ? "" : " hidden"}">${escapeHtml(v.eventsProgress ?? "")}</span>
    </div>
    ${
      w
        ? `<div class="tiles">
            ${tile("Allowances granted", n(w.events.length), `Authorization events in blocks #${w.fromBlock}–#${w.toBlock}.`, "TransactionStorage.AccountAuthorized / …Refreshed / PreimageAuthorized", `last ${n(span)} blocks`)}
            ${tile("From People", n(fromPeople), "Of those, the ones that arrived over XCM from the People chain.", "MessageQueue.Processed origin = Sibling(People)", w.failed.length ? `<span class="warn">${n(w.failed.length)} block(s) unreadable</span>` : undefined)}
          </div>
          ${rows ? table({ id: "bulletin-auth-events", title: "Authorization events, newest first", head: `${th("Block", "")}${th("Event", "")}${th("Account", "who")}${th("Transactions", "allowance granted")}${th("Bytes", "allowance granted")}${th("Origin", "Who caused it")}`, rows, cols: 6, searchable: true }) : `<div class="empty-state">No allowance was granted in these ${n(span)} blocks.</div>`}`
        : ""
    }`;
  return block("People link", "How People-chain claims turn into Bulletin storage allowances. The scan runs only when you ask for it.", body);
}

// ---------------------------------------------------------------- cost + scope

function costSection(v: BulletinView): string {
  const m = v.meter;
  if (!m) return "";
  return `<div class="bul-cost" title="Everything this browser has exchanged with the Bulletin RPC since connecting, including the block subscription and the runtime metadata.">
    Bulletin RPC traffic since connecting: <b>${n(m.requests)}</b> requests sent · <b>${escapeHtml(fmtSiBytes(m.bytesIn))}</b> received in ${n(m.messagesIn)} messages
  </div>`;
}

const NOT_SHOWN = `<details class="bul-scope">
  <summary>Not shown here, and why</summary>
  <p>Each of these would need reading every stored item or every authorization, which grows with the chain: the all-time item count and bytes held right now, the size histogram, the hashing and codec split of everything stored, bytes per expiry day read from the chain, the authorization count by scope, active vs expired, the allowance distribution, used vs unused and top uploaders, and the People-side count of spent long-term-storage aliases. The hourly snapshots provide daily upload totals instead (Uploads over time above, and the Trends page).</p>
</details>`;

// ---------------------------------------------------------------- page

export function renderBulletin(v: BulletinView): string {
  const head = `<div class="page-head"><div><h2 class="page-title">Bulletin</h2><p class="page-lede">Polkadot's file-storage chain, where People grants upload allowances: what it keeps, for how long, what was uploaded recently, and where allowances come from. Read-only, with small fixed-size reads.</p></div></div>`;
  if (v.link.status !== "ready") return `${head}${EXPLAINER}${unavailable(v.link)}`;
  const url = v.link.conn.url;
  return `${head}${EXPLAINER}
    ${chainSection(v)}
    ${recentSection(v, url)}
    ${historySection(v)}
    ${lookupSection(v, url)}
    ${peopleSection(v, url)}
    ${costSection(v)}
    ${NOT_SHOWN}`;
}
