// Coinage page rendering. Pure: CoinageLive (+ the recent-events window, when one
// has been scanned) in, HTML string out. Event wiring lives in main.ts.
//
// The page opens with a short explainer, because the pallet's vocabulary (coin,
// denomination, recycler, alias, unload token) is not self-explanatory.

import { papiConsoleUrl } from "./config";
import {
  type CoinageEventsWindow,
  type CoinageInstance,
  type CoinageLive,
  COIN_DETAIL_LIMIT,
  coinPlanck,
  instanceTotals,
} from "./coinage";
import { escapeHtml, fmtDuration, fmtTime, fmtUnits, shortHex } from "./format";
import { table, th } from "./ui";

const NA = "—";
const n = (x: number | bigint | null | undefined): string =>
  x === null || x === undefined ? NA : x.toLocaleString("en-US");

/** Format underlying planck with the instance's symbol, e.g. "174.47 dotUSD". */
function amount(inst: CoinageInstance | undefined, planck: bigint | null): string {
  if (planck === null) return NA;
  if (!inst || inst.decimals === null) return `${n(planck)} planck`;
  return `${fmtUnits(planck, inst.decimals)} ${inst.symbol ?? ""}`.trim();
}

function card(label: string, value: string, tip: string, sub?: string): string {
  return `<div class="card" title="${escapeHtml(tip)}"><div class="k">${escapeHtml(label)}</div><div class="v">${escapeHtml(value)}</div>${sub ? `<div class="ov-sub">${escapeHtml(sub)}</div>` : ""}</div>`;
}

const EXPLAINER = `
  <div class="hist-summary ov-explainer">
    <div><b>Coinage</b> turns an asset into anonymous digital cash on the People chain.</div>
    <div><b>Instance</b> — one wrapped asset (on Polkadot: dotUSD). <b>Coin</b> — a unit of that asset held by an account, worth 2<sup>denomination</sup> × the instance's unit; an account holds at most one coin. <b>Age</b> — goes up each time the coin is transferred.</div>
    <div><b>Recycler</b> — one ring per denomination. <i>Loading</i> a coin destroys it and adds its key to the ring; later the owner <i>unloads</i> a fresh coin with an anonymous ring proof, which spends a one-time <b>alias</b>. Nobody can link the new coin to the old one, so recycling breaks the payment trail.</div>
    <div><b>Unload token</b> — unloading costs a token: people and lite people get <i>free</i> ones each period; anyone else buys a <i>paid</i> token, which itself lives in a per-period ring.</div>
  </div>`;

function instancesTable(live: CoinageLive): string {
  const rows = live.instances
    .map((i) => {
      const reserveOk =
        i.peopleReserveOnAh !== null && i.peopleSupply !== null ? i.peopleReserveOnAh === i.peopleSupply : null;
      const reserve =
        i.peopleReserveOnAh === null
          ? NA
          : `${escapeHtml(amount(i, i.peopleReserveOnAh))} ${reserveOk === null ? "" : reserveOk ? '<span class="ok">= People supply</span>' : '<span class="warn">≠ People supply</span>'}`;
      return `<tr data-ident="instance ${i.id} ${escapeHtml((i.symbol ?? "").toLowerCase())}">
        <td>${i.id}</td>
        <td>${escapeHtml(i.symbol ?? NA)} <small class="mono" title="Underlying asset as an XCM location">${escapeHtml(i.asset)}</small></td>
        <td>${escapeHtml(amount(i, i.assetUnit))}</td>
        <td>${escapeHtml(i.mode)}</td>
        <td>${escapeHtml(i.loadDeposit ?? "none")}</td>
        <td>${escapeHtml(amount(i, i.peopleSupply))} <small>(${n(i.peopleHolders)} holders)</small></td>
        <td>${i.ahAssetId === null ? NA : `${escapeHtml(amount(i, i.ahSupply))} <small>(asset ${i.ahAssetId}, ${n(i.ahHolders)} holders)</small>`}</td>
        <td>${reserve}</td>
        <td>${escapeHtml(amount(i, i.destroyed ?? 0n))}</td>
      </tr>`;
    })
    .join("");
  return table({
    id: "coinage-instances",
    title: "Instances (wrapped assets)",
    tip: "Coinage.Instances — each instance wraps one underlying asset into coins.",
    head: `${th("#", "Instance id")}${th("Asset", "Underlying asset symbol (Assets.Metadata on People) and its XCM location")}${th("Unit", "asset_unit: the value of a denomination-0 coin")}${th("Mode", "Sufficient = self-funded; Sponsored = load deposits are paid from a pot")}${th("Load deposit", "current_load_deposit (Sponsored instances only)")}${th("Supply on People", "Assets.Asset(asset).supply on the People chain — includes balances that are not coins")}${th("Supply on Asset Hub", "Assets.Asset(id).supply on Asset Hub, the asset's home chain")}${th("People reserve on AH", "Balance of the People chain's sovereign account in this asset on Asset Hub: the reserve backing the supply on People")}${th("Destroyed", "Coinage.TotalValueOfDestroyedCoins — value intentionally burnt (e.g. fee remainders, expired recyclers)")}`,
    rows,
    cols: 9,
  });
}

function denominationsTable(live: CoinageLive): string {
  const inst = new Map(live.instances.map((i) => [i.id, i]));
  const rows = live.denominations
    .map((d) => {
      const i = inst.get(d.instance);
      const held = Math.max(0, d.loaded - d.unloaded);
      const coin = i ? amount(i, coinPlanck(i, d.value)) : NA;
      const housekeeping = [
        d.lastRemovedRing !== null ? `removed ≤ ring ${d.lastRemovedRing}` : "",
        d.archivedRings ? `${d.archivedRings} archived (${d.archivedRemaining} coins recoverable)` : "",
        d.dustingRings ? `${d.dustingRings} dusting` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      return `<tr data-ident="${escapeHtml(`instance ${d.instance} denomination ${d.value} ${coin}`.toLowerCase())}">
        <td>${live.instances.length > 1 ? `${d.instance} / ` : ""}${d.value}</td>
        <td>${escapeHtml(coin)}</td>
        <td>${n(d.circulating)}</td>
        <td>${escapeHtml(i && d.circulating !== null ? amount(i, coinPlanck(i, d.value, d.circulating)) : NA)}</td>
        <td>${n(d.loaded)}</td>
        <td>${n(d.unloaded)}</td>
        <td>${n(held)}</td>
        <td>${escapeHtml(i ? amount(i, coinPlanck(i, d.value, held)) : NA)}</td>
        <td>${n(d.rings)}</td>
        <td>${d.maxRevision ?? NA}</td>
        <td>${escapeHtml(housekeeping || NA)}</td>
      </tr>`;
    })
    .join("");
  return table({
    id: "coinage-denominations",
    title: "Denominations and their recyclers",
    tip: "One row per coin denomination. Coins of a denomination are recycled through that denomination's recycler ring.",
    head: `${th("Denomination", "Exponent d: a coin is worth 2^d × unit (instance / d when there are several instances)")}${th("Coin value", "2^d × asset_unit")}${th("Coins held", "Coins of this denomination in accounts (Coinage.CoinsByOwner)")}${th("Value held", "Coins held × coin value")}${th("Loaded", "Coins ever loaded into this recycler (Σ Members.RingKeysStatus.total over its rings)")}${th("Unloaded", "Fresh coins already unloaded from it (Σ Coinage.RecyclersUnloadedCount)")}${th("Waiting in recycler", "Loaded − unloaded: coins that can still be unloaded. A ring that predates the Coinage.RecyclersUnloadedCount counter has no count, so its unloads are not subtracted and this over-states.")}${th("Value waiting", "Waiting × coin value")}${th("Rings", "Recycler rings with a status entry")}${th("Ring revision", "Highest Members.Root revision — goes up each time the recycler ring is rebuilt")}${th("Housekeeping", "Coinage.RecyclersLastRemovedRingIndex / RecyclersArchives / RecyclersDusting — cleanup of old recycler rings")}`,
    rows,
    cols: 11,
  });
}

function agesTable(live: CoinageLive): string {
  const rows = live.ageHistogram
    .map((a) => {
      const pct = live.coins ? ((a.count / live.coins) * 100).toFixed(1) : "0";
      return `<tr data-ident="age ${a.age}"><td>${a.age}</td><td>${n(a.count)}</td><td>${pct}%</td></tr>`;
    })
    .join("");
  return table({
    id: "coinage-ages",
    title: "Coins by age",
    tip: "How many times coins in circulation have changed hands (the age field of each coin in Coinage.CoinsByOwner; Coinage.CoinTransferred reports the new age).",
    head: `${th("Age", "Coin age")}${th("Coins", "Coins with this age")}${th("Share", "Share of all coins held")}`,
    rows,
    cols: 3,
  });
}

function tokensSection(live: CoinageLive): string {
  const free = live.freeConsumedByPeriod
    .map(
      (f) =>
        `<tr data-ident="period ${f.period}"><td>${f.period}${f.period === live.freePeriod ? ' <span class="ok">current</span>' : ""}</td><td>${n(f.count)}</td></tr>`,
    )
    .join("");
  const paid = live.paidPeriods
    .map(
      (p) =>
        `<tr data-ident="period ${p.period}"><td>${p.period}</td><td class="mono" title="${escapeHtml(p.identifier ?? "")}">${escapeHtml(p.identifier ? shortHex(p.identifier) : NA)}</td><td>${n(p.members)}</td><td>${n(p.rings)}</td><td>${n(p.consumed)}</td><td>${p.nextRingToClean ?? NA}</td><td>${p.dusting ? '<span class="warn">yes</span>' : "no"}</td></tr>`,
    )
    .join("");
  const periodLen = live.constants ? fmtDuration(live.constants.unloadTokenPeriodS * 1000) : NA;
  return `
    <h3 title="Free unload tokens: each person or lite person may claim a limited number per period; the consumed aliases are recorded to prevent reuse.">Unload tokens <small>free period length ${escapeHtml(periodLen)}${live.freePeriod !== null ? ` · current period #${live.freePeriod}` : ""} · ${n(live.paidMembers)} paid token(s) bought and unused</small></h3>
    <div class="grid">
      <div>${table({
        id: "coinage-free-tokens",
        title: "Free tokens used, by period",
        tip: "Coinage.ConsumedFreeUnloadTokens, keyed (period, alias). Period = Unix time / period length. Old periods are cleared periodically.",
        head: `${th("Period", "Unix time ÷ UnloadTokenTimePeriodPeopleLitePeople")}${th("Tokens used", "Aliases consumed in that period")}`,
        rows: free,
        cols: 2,
      })}</div>
      <div>${table({
        id: "coinage-paid-tokens",
        title: "Paid-token periods",
        tip: "Coinage.PaidTokenCollectionsCreated — one ring collection of bought unload tokens per period.",
        head: `${th("Period", "Paid-token period index")}${th("Collection", "Members collection id: b'coinage/paidtkn!' + period")}${th("Members", "Members.ActiveMembers of that collection")}${th("Rings", "Rings with a status entry")}${th("Used", "Coinage.PaidUnloadTokenConsumed")}${th("Next ring to clean", "Coinage.PaidUnloadTokenNextRingToClean (expired periods only)")}${th("Dusting", "Coinage.PaidUnloadTokenDusting")}`,
        rows: paid,
        cols: 7,
      })}</div>
    </div>`;
}

function constantsTable(live: CoinageLive): string {
  const c = live.constants;
  if (!c) return `<div class="notes">Coinage constants are not readable on this runtime.</div>`;
  const inst = live.instances[0];
  const range = inst
    ? `${amount(inst, coinPlanck(inst, c.minimumExponent))} … ${amount(inst, coinPlanck(inst, c.maximumExponent))}`
    : "";
  const row = (label: string, tip: string, value: string) => `<tr>${th(label, escapeHtml(tip))}<td>${value}</td></tr>`;
  return `<h3 title="Pallet constants, fixed by the runtime.">Parameters</h3>
    <table class="kv">
      ${row("Denominations", "MinimumExponent … MaximumExponent", `2^${c.minimumExponent} … 2^${c.maximumExponent}${range ? ` <small>(${escapeHtml(range)})</small>` : ""}`)}
      ${row("Recycler ring size", "RecyclerRingExponent", escapeHtml(c.recyclerRingExponent))}
      ${row("Paid-token ring size", "PaidUnloadTokenRingExponent", escapeHtml(c.paidUnloadTokenRingExponent))}
      ${row("Smallest fee coin for output-paid unload", "MinimumExponentForOutputUnloadFee", `2^${c.minimumExponentForOutputUnloadFee}`)}
      ${row("Max split outputs", "MaxSplitOutputs — most coins one coin can be split into", n(c.maxSplitOutputs))}
      ${row("Max consolidation", "MaxConsolidation — most alias proofs in one consolidation", n(c.maxConsolidation))}
      ${row("Max unpaid loads per batch", "MaxBatchUnpaidLoad", n(c.maxBatchUnpaidLoad))}
      ${row("Free-token period", "UnloadTokenTimePeriodPeopleLitePeople (seconds)", `${n(c.unloadTokenPeriodS)} s (${escapeHtml(fmtDuration(c.unloadTokenPeriodS * 1000))})`)}
      ${row("Offchain worker interval", "OffchainWorkerInterval (blocks between cleanup runs)", `${n(c.offchainWorkerInterval)} blocks`)}
      ${row("Failed-dispatch lock", "CoinFailureLockPeriod: base lock after a failed coin-paid dispatch; doubles with each retry", `${n(c.coinFailureLockPeriodS)} s base`)}
      ${row("Pallet account", "pallet_account", `<span class="mono">${escapeHtml(c.palletAccount)}</span>`)}
      ${row("Instances created", "Coinage.NextInstanceId", n(live.nextInstanceId))}
    </table>`;
}

function potTable(live: CoinageLive): string {
  if (!live.potContributions.length) return "";
  const rows = live.potContributions
    .map(
      (p) =>
        `<tr data-ident="${escapeHtml(p.funder.toLowerCase())}"><td>${p.instance}</td><td class="mono">${escapeHtml(p.funder)}</td><td class="mono">${escapeHtml(p.currency)}</td><td>${n(p.amount)}</td></tr>`,
    )
    .join("");
  return table({
    id: "coinage-pot",
    title: "Pot contributions (sponsored instances)",
    tip: "Coinage.PotContributions — what each funder has put into a sponsored instance's pot.",
    head: `${th("Instance", "")}${th("Funder", "")}${th("Currency", "")}${th("Amount", "planck")}`,
    rows,
    cols: 4,
    searchable: true,
  });
}

// ---------- Recent events ----------

export interface CoinageEventsView {
  window: CoinageEventsWindow | null;
  /** Progress text while a scan is running, else null. */
  progress: string | null;
}

/** Plain meaning of each event kind, for the summary table. */
const EVENT_MEANING: Record<string, string> = {
  CoinTransferred: "a coin changed hands",
  CoinSplit: "a coin was split into smaller coins",
  RecyclerLoadedWithCoin: "a coin was loaded into a recycler",
  RecyclerLoadedWithExternalAsset: "asset was loaded into a recycler as a new coin",
  RecyclerAliasUnloaded: "one alias spent from a recycler (one coin out)",
  RecyclerUnloadedIntoCoin: "unloaded into a coin",
  RecyclerUnloadedIntoCoins: "unloaded into several coins",
  RecyclersUnloadedIntoCoin: "several recyclers unloaded into one coin",
  RecyclerUnloadedIntoExternalAsset: "unloaded back into the plain asset",
  RecyclersUnloadedIntoExternalAsset: "several recyclers unloaded into the plain asset",
  RecyclersUnloadedIntoExternalAssetNonAnonymous: "non-anonymous unload into the plain asset",
  RecyclerUnloadedIntoExternalAssetAndLoadedCoins: "unloaded into the asset and re-loaded coins",
  CoinOffboardedIntoExternalAsset: "a coin was turned back into the plain asset",
  PeopleFreeUnloadTokenConsumed: "a person used a free unload token",
  LitePeopleFreeUnloadTokenConsumed: "a lite person used a free unload token",
  PaidUnloadTokenRegisteredWithCoin: "paid token bought with a coin",
  PaidUnloadTokenRegisteredWithNative: "paid token bought with DOT",
  PaidUnloadTokenRegisteredWithExternalAsset: "paid token bought with the asset",
  RecyclerCleaned: "an old recycler ring was cleaned",
  RecyclerArchived: "a cleaned ring with coins left was archived",
  ArchivedRecyclerUnloadedIntoExternalAsset: "a coin recovered from an archived ring",
  InstanceCreated: "a new instance was created",
};

export function renderCoinageEvents(view: CoinageEventsView, live: CoinageLive | null, peopleEndpoint: string): string {
  const w = view.window;
  if (w?.unreadable)
    return `<section class="panel full">
      <h2>Recent Coinage events <small>unavailable on this endpoint</small></h2>
      <div class="notes">The events of People block #${n(w.toBlock)} could not be read from this RPC endpoint, even after retries. It most likely does not serve historical block state (archive RPC methods), so no event window can be scanned here. The live Coinage figures above are unaffected.</div>
    </section>`;
  const inst = new Map((live?.instances ?? []).map((i) => [i.id, i]));
  const head = w
    ? `People #${n(w.fromBlock)} → #${n(w.toBlock)}${w.fromTimeMs && w.toTimeMs ? ` · ${fmtDuration(w.toTimeMs - w.fromTimeMs)} (${fmtTime(w.fromTimeMs, "ms")} → ${fmtTime(w.toTimeMs, "ms")})` : ""} · ${n(w.events.length)} event(s)`
    : "not scanned yet";
  const failed =
    w && w.failed.length
      ? `<div class="notes">${n(w.failed.length)} block(s) could not be read after retries, so the window has gaps (e.g. #${w.failed.slice(0, 5).join(", #")}${w.failed.length > 5 ? ", …" : ""}).</div>`
      : "";

  const byKind = new Map<string, number>();
  for (const e of w?.events ?? []) byKind.set(e.kind, (byKind.get(e.kind) ?? 0) + 1);
  const kindRows = [...byKind.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(
      ([k, c]) =>
        `<tr data-ident="${escapeHtml(k.toLowerCase())}"><td>${escapeHtml(k)}</td><td>${n(c)}</td><td class="muted">${escapeHtml(EVENT_MEANING[k] ?? "")}</td></tr>`,
    )
    .join("");

  const eventRows = (w?.events ?? [])
    .slice(0, 500)
    .map((e) => {
      const i = e.instance !== null ? inst.get(e.instance) : undefined;
      const value = e.value !== null && i ? amount(i, coinPlanck(i, e.value)) : NA;
      return `<tr data-ident="${escapeHtml(`${e.kind} ${e.detail}`.toLowerCase())}">
        <td>${e.timeMs ? escapeHtml(fmtTime(e.timeMs, "ms")) : NA}</td>
        <td><a class="block-link" href="${papiConsoleUrl(peopleEndpoint, e.block)}" target="_blank" rel="noopener" title="Open People block #${e.block} in the PAPI explorer">#${e.block}</a></td>
        <td>${escapeHtml(e.kind)}</td>
        <td>${e.value !== null ? `2^${e.value}` : NA}</td>
        <td>${escapeHtml(value)}</td>
        <td>${e.coins ?? NA}</td>
        <td class="mono detail">${escapeHtml(e.detail)}</td>
      </tr>`;
    })
    .join("");

  return `<section class="panel full">
    <h2 title="Every Coinage event in a recent window of People blocks. Every block is read, so nothing in the window is missed. The window extends to new blocks automatically.">Recent Coinage events <small>${escapeHtml(head)}</small></h2>
    <div class="hist-toolbar">
      <button class="coinage-older" data-window="3600000" title="Scan one more hour of older People blocks.">+1h older</button>
      <button class="coinage-older" data-window="21600000" title="Scan six more hours of older People blocks.">+6h older</button>
      <button id="coinage-stop" class="${view.progress ? "" : "hidden"}" title="Stop the scan in progress; what was read so far is kept.">Stop</button>
      <span class="progress${view.progress ? "" : " hidden"}">${escapeHtml(view.progress ?? "")}</span>
    </div>
    ${failed}
    ${table({
      id: "coinage-event-kinds",
      title: "Events by kind",
      head: `${th("Event", "Coinage event variant")}${th("Count", "In the scanned window")}${th("Meaning", "")}`,
      rows: kindRows,
      cols: 3,
    })}
    ${table({
      id: "coinage-events",
      title: "Events (newest first, up to 500)",
      head: `${th("Time", "Block timestamp")}${th("Block", "People block")}${th("Event", "Coinage event variant")}${th("Denom.", "Coin denomination exponent, when the event has one")}${th("Coin value", "2^d × unit")}${th("Coins", "Coins moved (input/output count), when the event says")}${th("Detail", "Remaining event fields")}`,
      rows: eventRows,
      cols: 7,
      searchable: true,
      scroll: true,
    })}
  </section>`;
}

// ---------- Page ----------

export function renderCoinage(live: CoinageLive, nowMs: number): string {
  const warnings = live.warnings.length
    ? `<div class="notes" title="These storage entries could not be read on this runtime; the rest of the page is unaffected."><strong>${live.warnings.length} read(s) unavailable on this runtime</strong>${live.warnings.map((w) => `<div>${escapeHtml(w)}</div>`).join("")}</div>`
    : "";
  if (live.instances.length === 0 && live.denominations.length === 0) {
    return `<section class="panel full">
      <h2>Coinage</h2>
      ${EXPLAINER}
      ${warnings}
      <div class="banner">No Coinage instance exists on this network yet (Coinage.Instances is empty), so there are no coins or recyclers to show.</div>
      ${constantsTable(live)}
    </section>`;
  }
  let held = 0;
  const valueCards: string[] = [];
  for (const i of live.instances) {
    const t = instanceTotals(live, i);
    held += t.held;
    valueCards.push(
      card(
        `Value in coins${live.instances.length > 1 ? ` (#${i.id})` : ""}`,
        amount(i, t.circulatingValue),
        "Σ over coins held by accounts of 2^denomination × unit.",
      ),
      card(
        `Value waiting in recyclers${live.instances.length > 1 ? ` (#${i.id})` : ""}`,
        amount(i, t.heldValue),
        "Σ over recyclers of (loaded − unloaded) × coin value: value that can still be unloaded as fresh coins.",
      ),
    );
  }
  const age = live.timeMs ? fmtDuration(Math.max(0, nowMs - live.timeMs)) : NA;
  const capped = live.coinsCapped
    ? `<div class="notes">More than ${n(COIN_DETAIL_LIMIT)} coins are held on this network, so Coinage.CoinsByOwner is only counted, not decoded: per-denomination coin counts, their value and the age breakdown are not shown (recycler figures are unaffected).</div>`
    : "";
  return `<section class="panel full">
    <h2 title="Coinage pallet state on the People chain, re-read as new blocks finalize.">Live state <small>People #${n(live.finalized)} · block ${escapeHtml(age)} old</small></h2>
    ${EXPLAINER}
    ${warnings}
    ${capped}
    <div class="cards">
      ${card("Coins held by accounts", live.coinsCapped ? `> ${n(COIN_DETAIL_LIMIT)}` : n(live.coins), "Coinage.CoinsByOwner entries — one coin per account.")}
      ${card("Coins waiting in recyclers", n(held), "Σ (Members.RingKeysStatus.total − Coinage.RecyclersUnloadedCount) over recycler rings.")}
      ${valueCards.join("")}
      ${card("Denominations", n(live.denominations.length), "Recycler collections created (Coinage.RecyclerCollectionCreated) — one per denomination per instance.")}
      ${card("Temporarily locked owners", n(live.lockedCoins), "Coinage.LockedCoins — owners locked out for a while after a failed coin-paid transaction.")}
    </div>
    ${instancesTable(live)}
    ${denominationsTable(live)}
    <div class="grid">
      <div>${agesTable(live)}</div>
      <div>${constantsTable(live)}</div>
    </div>
    ${tokensSection(live)}
    ${potTable(live)}
  </section>`;
}
