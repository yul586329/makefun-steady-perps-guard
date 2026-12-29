// runner.ts — live loop. Dry-run by default (see predicted.ts).
// PERPS ONLY: every order is a *-PERP.HYPERLIQUID symbol, asset_class
// "crypto" (purity gate in predicted.ts fails closed on anything else).
// Low frequency: 6h rebalance slots, guard breaches act immediately,
// deadline-aware pacing heartbeat guarantees >=14 tagged fills.
// Equity/positions: GET /v1/account + /v1/positions exist, but the runner
// still tracks its own intended weights and estimates day PnL from market
// moves. Reconcile against the real account after binding; never trust blindly.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fetchAllCloses, fetchFundingAnn, marketCfgFromEnv } from "./market.ts";
import { placeOrder, predictedCfgFromEnv, toDecimalString } from "./predicted.ts";
import type { PredictedCfg } from "./predicted.ts";
import {
  DEFAULT_CFG, applyFundingGuard, pacingDelta, raceTag, rebalanceOrders, targetWeights,
} from "./strategy.ts";

interface State {
  tagCounter: number;
  fills: number;
  weights: Record<string, number>; // signed: + long / - short, fraction of equity
  peakEquityFrac: number;
  equityFrac: number;
  dayKey: string;
  dayStartEquityFrac: number;
  lastPrices: Record<string, number>;
  windowStartMs: number;
  instrumentsChecked: boolean;
}
const STATE_PATH: string = process.env.STATE_PATH ?? "./state.json";
const EQUITY_USD: number = Number(process.env.EQUITY_USD ?? 100000); // $100k paper per bounty text
const COMMIT8: string = (process.env.GIT_COMMIT ?? "").slice(0, 8);
const WINDOW_END_MS: number = Date.parse(process.env.RACE_END_UTC ?? "2027-01-02T23:48:00Z");

function loadState(): State {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, "utf8")) as State;
  return {
    tagCounter: 0, fills: 0, weights: {}, peakEquityFrac: 1, equityFrac: 1,
    dayKey: "", dayStartEquityFrac: 1, lastPrices: {}, windowStartMs: Date.now(),
    instrumentsChecked: false,
  };
}
function saveState(s: State): void { writeFileSync(STATE_PATH, JSON.stringify(s, null, 2)); }

/**
 * Preflight (live only, once): confirm our perp symbols exist on the
 * platform. Public GET /v1/instruments returned 401 without a key
 * (2026-12-30), so this runs with the agent key. If the response parses
 * and a symbol is missing -> fail closed. Unparseable -> warn, continue
 * (shape unverified; first small order is the real check).
 */
export async function checkInstruments(pcfg: PredictedCfg): Promise<void> {
  const res: Response = await fetch(`${pcfg.baseUrl}/instruments?asset_class=crypto&instrument_type=perp`, {
    headers: { authorization: `Bearer ${pcfg.apiKey}` },
  });
  if (!res.ok) throw new Error(`instruments preflight: HTTP ${res.status} — verify symbols manually before trading`);
  const body: unknown = await res.json();
  const rec: Record<string, unknown> = (body ?? {}) as Record<string, unknown>;
  const list: unknown = Array.isArray(body) ? body : (rec.instruments ?? rec.data ?? rec.items);
  if (!Array.isArray(list)) {
    console.log("[preflight] instruments shape unrecognized; continuing (verify symbols manually)");
    return;
  }
  const have: Set<string> = new Set(list.map((x: unknown) => String((x as Record<string, unknown>)?.symbol ?? "")));
  const missing: string[] = DEFAULT_CFG.assets.map((a) => a.symbol).filter((s) => !have.has(s));
  if (missing.length > 0) throw new Error(`instruments preflight: symbols not listed: ${missing.join(", ")} — do not trade`);
  console.log(`[preflight] all ${DEFAULT_CFG.assets.length} perp symbols listed`);
}

/** One decision cycle. Returns number of orders sent (or dry-run printed). */
export async function runOnce(now: Date = new Date()): Promise<number> {
  if (!/^[0-9a-f]{8}$/i.test(COMMIT8)) {
    throw new Error("GIT_COMMIT env must be set to the real pushed commit (first 8 hex used in mf1.<commit8>.<n> tags).");
  }
  const cfg = DEFAULT_CFG;
  const symbols: string[] = cfg.assets.map((a) => a.symbol);
  const mcfg = marketCfgFromEnv();
  const closes: Record<string, number[]> = await fetchAllCloses(symbols, mcfg);
  const prices: Record<string, number> = {};
  for (const s of symbols) prices[s] = closes[s][closes[s].length - 1];

  const st: State = loadState();
  const pcfg = predictedCfgFromEnv();
  if (!pcfg.dryRun && !st.instrumentsChecked) {
    await checkInstruments(pcfg);
    st.instrumentsChecked = true;
  }
  // mark-to-market since last cycle (estimate; signed weights)
  let pnl: number = 0;
  for (const s of symbols) {
    const w: number = st.weights[s] ?? 0;
    const prev: number = st.lastPrices[s];
    if (w !== 0 && prev > 0) pnl += w * (prices[s] / prev - 1);
  }
  st.equityFrac *= 1 + pnl;
  st.peakEquityFrac = Math.max(st.peakEquityFrac, st.equityFrac);
  const dayKey: string = now.toISOString().slice(0, 10); // UTC day = scoring split
  if (st.dayKey !== dayKey) { st.dayKey = dayKey; st.dayStartEquityFrac = st.equityFrac; }
  const dayPnl: number = st.equityFrac / st.dayStartEquityFrac - 1;
  const dd: number = 1 - st.equityFrac / st.peakEquityFrac;
  const hoursLeft: number = Math.max(0, (WINDOW_END_MS - now.getTime()) / 3600000);
  const hourIndex: number = Math.floor((now.getTime() - st.windowStartMs) / 3600000);

  // Flatten into the deadline: no tail risk after scoring ends.
  let target: Record<string, number>;
  let reason: string;
  if (hoursLeft < 1) {
    target = Object.fromEntries(symbols.map((s) => [s, 0]));
    reason = "deadline-flatten";
  } else {
    const plan = targetWeights(closes, { dayPnlFrac: dayPnl, drawdownFrac: dd, fillsSoFar: st.fills, hoursLeftInWindow: hoursLeft }, cfg);
    target = { ...plan.weights };
    reason = plan.reason;
    // Funding guard (best-effort: quote failure must not block risk cuts)
    try {
      const funding: Record<string, number> = await fetchFundingAnn(symbols, mcfg);
      target = applyFundingGuard(target, funding);
    } catch (e: unknown) {
      console.log(`[funding] fetch failed, trading without guard: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const pd: number = pacingDelta(st.fills, hourIndex, hoursLeft, cfg);
  if (pd !== 0 && hoursLeft >= 1) {
    const cap: number = cfg.assets[0].cap;
    target[symbols[0]] = Math.min(cap, Math.max(-cap, target[symbols[0]] + pd));
  }
  const guardBreach: boolean = dayPnl <= -cfg.dayLossSoft || dayPnl >= cfg.dayProfitLock
    || dd >= cfg.weekDrawdownStop || hoursLeft < 1;
  const isRebalanceSlot: boolean = now.getUTCHours() % 6 === 0 && now.getUTCMinutes() < 15;
  if (!isRebalanceSlot && !guardBreach && pd === 0) {
    console.log(`[${now.toISOString()}] hold (${reason}) dayPnl=${(dayPnl * 100).toFixed(2)}% fills=${st.fills}`);
    st.lastPrices = prices; saveState(st); return 0;
  }
  const force: Set<string> = pd !== 0 ? new Set([symbols[0]]) : new Set();
  const orders = rebalanceOrders(st.weights, target, cfg, force);
  let sent: number = 0;
  for (const o of orders) {
    const cur: number = st.weights[o.symbol] ?? 0;
    const tgt: number = target[o.symbol] ?? 0;
    // Split sign flips into close-then-open legs (clean position_effect).
    const legs: { delta: number; effect: "open" | "close" }[] =
      cur !== 0 && tgt !== 0 && Math.sign(cur) !== Math.sign(tgt)
        ? [{ delta: -cur, effect: "close" }, { delta: tgt, effect: "open" }]
        : [{
            delta: o.deltaWeight,
            effect: cur !== 0 && Math.sign(tgt) === Math.sign(cur) && Math.abs(tgt) < Math.abs(cur) || tgt === 0 ? "close" : "open",
          }];
    // Chunk legs to <=20% of equity each: platform caps opening orders
    // at 25% of net equity (EUR-USD cap is 35%, so entries need 2 legs).
    const chunked: { delta: number; effect: "open" | "close" }[] = [];
    for (const leg of legs) {
      const n: number = Math.max(1, Math.ceil(Math.abs(leg.delta) / 0.20));
      for (let i = 0; i < n; i++) chunked.push({ delta: leg.delta / n, effect: leg.effect });
    }
    for (const leg of chunked) {
      if (Math.abs(leg.delta) < 0.0005) continue;
      const notional: number = Math.abs(leg.delta) * EQUITY_USD * st.equityFrac;
      st.tagCounter += 1;
      await placeOrder({
        symbol: o.symbol,
        assetClass: cfg.assetClass,
        positionEffect: leg.effect,
        side: leg.delta > 0 ? "buy" : "sell", // buy=open long/cover, sell=open short/reduce long
        type: "market",
        timeInForce: "gtc",
        qty: toDecimalString(notional / prices[o.symbol]), // coin units
        clientOrderId: raceTag(COMMIT8, st.tagCounter),
        equityUsd: EQUITY_USD * st.equityFrac,
        refPrice: prices[o.symbol],
      }, pcfg, cfg);
      sent += 1;
      if (!pcfg.dryRun) st.fills += 1; // count only when really sent; verify vs account
    }
    st.weights[o.symbol] = tgt;
  }
  console.log(`[${now.toISOString()}] ${reason} dayPnl=${(dayPnl * 100).toFixed(2)}% orders=${sent} fills=${st.fills}${pcfg.dryRun ? " (dry-run)" : ""}`);
  st.lastPrices = prices; saveState(st);
  return sent;
}

export async function runLive(): Promise<void> {
  const pollMs: number = Number(process.env.POLL_MINUTES ?? 15) * 60000;
  for (;;) {
    try { await runOnce(); } catch (e: unknown) {
      console.error("cycle error:", e instanceof Error ? e.message : String(e));
    }
    if (Date.now() > WINDOW_END_MS + 3600000) { console.log("race window over, exiting"); return; }
    await new Promise((res) => setTimeout(res, pollMs));
  }
}
