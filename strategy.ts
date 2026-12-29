// strategy.ts — pure, dependency-free strategy core (no I/O, fully unit-testable).
// Adapted from the predicted-crypto-week-02 bot: same MPPM-first skeleton,
// signed long/short trend (perps/FX can short), cfg-driven symbol purity.
//
// Design target: annualized MPPM(gamma=10) over the race's day splits.
// With gamma=10 the certainty-equivalent of a day is roughly mu - 5*sigma^2,
// and a single -2% day (rest flat) annualizes to MPPM ~= -1.0. So this bot
// optimizes for "never have a bad day" first and raw return second:
//   * signed trend, small gross cap, no leverage beyond notional weights
//   * low gross cap + volatility targeting
//   * per-day profit lock and loss circuit-breakers (the score is per-day)
//   * low turnover (deadband + no-trade band + 6h slots) to survive fees
import { createHash } from "node:crypto";

export interface Bar { t: number; close: number } // t = ms epoch, close > 0
export interface AssetCfg { symbol: string; cap: number } // cap = max weight of equity

export interface Cfg {
  assets: AssetCfg[];
  maxGross: number;        // hard cap on sum of weights
  targetAnnVol: number;    // volatility target (annualized)
  gamma: number;           // MPPM risk aversion (10 per bounty rules)
  enterScore: number;      // hysteresis: start scaling in above this
  exitScore: number;       // hysteresis: fully out below this
  noTradeBand: number;     // ignore weight changes smaller than this (fraction of equity)
  dayProfitLock: number;   // UTC-day PnL fraction: scale to lockScale above this
  lockScale: number;
  dayLossSoft: number;     // UTC-day loss fraction: halve gross beyond this
  dayLossHard: number;     // UTC-day loss fraction: flat (micro only) beyond this
  weekDrawdownStop: number;// peak-to-trough fraction: flat (micro only) beyond this
  microWeight: number;     // heartbeat probe weight so fills accrue even when flat
  minFills: number;        // bounty requires >= 10 window fills; we target >= 14
  slices: number;          // split each rebalance into this many child orders
  assetClass: string;      // predicted.gg asset_class for every race order
  symbolRe: RegExp;        // purity: only symbols matching this may ever be ordered
  refVol: number;          // inverse-vol reference (asset at refVol gets full cap)
  volFloor: number;        // floor for vol estimate in inverse-vol tilt
  corrInflate: number;     // inflate independent-vol proxy toward correlation
  periodsPerYear: number;  // MPPM annualization (365 crypto / 260 FX trading days)
  pacingStep: number;      // heartbeat adjustment size (fraction of equity)
  bindSymbol: string;      // in-class far-below-touch bind-order symbol
  bindQty: string;         // bind qty (decimal string)
  bindLimitPrice: string;  // bind limit price (decimal string, never fills)
}

export const DEFAULT_CFG: Cfg = {
  assets: [
    // PERPS ONLY (purity: instrument_type=perp; a spot fill is out of class).
    // predicted.gg perp format BTC-PERP.HYPERLIQUID; market.ts maps to
    // Hyperliquid coins (BTC/ETH/SOL) for quotes + funding only.
    { symbol: "BTC-PERP.HYPERLIQUID", cap: 0.10 },
    { symbol: "ETH-PERP.HYPERLIQUID", cap: 0.07 },
    { symbol: "SOL-PERP.HYPERLIQUID", cap: 0.05 },
  ],
  // Small + low-frequency: perp taker ~4.5bp/side (competitor-measured,
  // official schedule unverified) and funding both punish churn/leverage.
  // Gross 20% notional, vol target 9% — no leverage tail, margin-safe.
  maxGross: 0.20,
  targetAnnVol: 0.09,
  gamma: 10,
  enterScore: 0.18,
  exitScore: 0.06,
  noTradeBand: 0.015,
  dayProfitLock: 0.0045,
  lockScale: 0.25,
  dayLossSoft: 0.003,
  dayLossHard: 0.005,
  weekDrawdownStop: 0.010,
  microWeight: 0.003,
  minFills: 14,
  slices: 1,
  assetClass: "crypto",
  symbolRe: /^[A-Z0-9]+-PERP\.HYPERLIQUID$/,
  refVol: 0.55,
  volFloor: 0.15,
  corrInflate: 1.6,
  periodsPerYear: 365,
  pacingStep: 0.004,
  bindSymbol: "BTC-PERP.HYPERLIQUID",
  bindQty: "0.001",
  bindLimitPrice: "1",
};

/**
 * Funding guard: a long paying >50%/yr funding (or short paying when
 * funding < -50%/yr) is scaled down linearly to flat at 100%/yr.
 * fundingAnnBySymbol = hourly funding rate * 24 * 365 (Hyperliquid).
 */
export function applyFundingGuard(
  weights: Record<string, number>,
  fundingAnnBySymbol: Record<string, number>,
): Record<string, number> {
  const out: Record<string, number> = { ...weights };
  for (const s of Object.keys(out)) {
    const f: number = fundingAnnBySymbol[s];
    if (!Number.isFinite(f) || out[s] === 0) continue;
    const paying: number = out[s] > 0 ? f : -f; // annualized rate we pay
    if (paying > 0.5) out[s] *= Math.max(0, 1 - (paying - 0.5) / 0.5);
  }
  return out;
}

// ---------- indicators ----------
export function ema(values: number[], period: number): number {
  if (values.length === 0) return NaN;
  const k: number = 2 / (period + 1);
  let e: number = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

/** EWMA annualized volatility from hourly closes. */
export function annVol(closes: number[], halflifeH: number = 48, periodsPerYear: number = 365): number {
  if (closes.length < 10) return NaN;
  const lam: number = Math.pow(0.5, 1 / halflifeH);
  let mean: number = 0; let v: number = 0; let w: number = 0;
  for (let i = 1; i < closes.length; i++) {
    const r: number = Math.log(closes[i] / closes[i - 1]);
    // EWMA variance around the EWMA mean (E[r^2] alone would count trend
    // drift as volatility and wrongly shrink positions in clean trends).
    const delta: number = r - mean;
    mean += (1 - lam) * delta;
    v = lam * v + (1 - lam) * delta * (r - mean);
    w = lam * w + (1 - lam);
  }
  const hourlyVar: number = Math.max(v, 0) / Math.max(w, 1e-12);
  return Math.sqrt(hourlyVar * 24 * periodsPerYear);
}

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const tanh = (x: number): number => Math.tanh(x);

/**
 * Signed trend score in [-1,1] (perps/FX can short; spot bot clamped to [0,1]).
 * 0.6 * EMA(24/96) spread scaled by vol + 0.4 * 72h momentum scaled by vol,
 * squashed with tanh. |score| below exitScore => flat (deadband, no flip churn).
 */
export function trendScore(closes: number[], periodsPerYear: number = 365): number {
  if (closes.length < 72) return 0; // not enough history: stay flat, do not guess
  const last: number = closes[closes.length - 1];
  const spread: number = (ema(closes, 24) - ema(closes, 96)) / last;
  const mom24: number = last / closes[closes.length - 73] - 1;
  const vol: number = annVol(closes, 48, periodsPerYear);
  const dailyVol: number = Number.isFinite(vol) && vol > 0 ? vol / Math.sqrt(periodsPerYear) : 0.025;
  const z: number = 0.6 * (spread / (1.2 * dailyVol)) + 0.4 * (mom24 / (2.8 * dailyVol));
  return clamp(tanh(z), -1, 1);
}

// ---------- MPPM ----------
/** Annualized MPPM(gamma) over daily returns (365 crypto / 260 FX, bounty spec). */
export function mppm(dailyReturns: number[], gamma: number = 10, periodsPerYear: number = 365): number {
  if (dailyReturns.length === 0) return NaN;
  const mean: number = dailyReturns.reduce((s, r) => s + Math.pow(1 + r, 1 - gamma), 0) / dailyReturns.length;
  return (periodsPerYear / (1 - gamma)) * Math.log(mean);
}

/** Certainty-equivalent daily return approx: mu - (gamma/2) sigma^2. Used for sizing sanity. */
export function certaintyEquiv(muDaily: number, sigmaDaily: number, gamma: number = 10): number {
  return muDaily - 0.5 * gamma * sigmaDaily * sigmaDaily;
}

// ---------- sizing ----------
export interface RiskState {
  dayPnlFrac: number;      // today's (UTC) PnL / equity at day start
  drawdownFrac: number;    // current peak-to-trough drawdown fraction (>=0)
  fillsSoFar: number;      // fills inside race window so far
  hoursLeftInWindow: number;
}

export interface TargetPlan {
  weights: Record<string, number>; // symbol -> target weight of equity
  gross: number;
  scale: number;                   // overall risk scale applied (guards/vol)
  reason: string;
}

/**
 * Target weights: score * inverse-vol allocation under per-asset caps,
 * then volatility-target scaling, then UTC-day / drawdown guards.
 * If everything is flat, keep a micro BTC probe so genuine rebalances
 * still produce fills (bounty needs >=10) at negligible risk.
 */
export function targetWeights(
  closesBySymbol: Record<string, number[]>,
  risk: RiskState,
  cfg: Cfg = DEFAULT_CFG,
): TargetPlan {
  const raw: Record<string, number> = {};
  let portVarProxy: number = 0;
  for (const a of cfg.assets) {
    const closes: number[] = closesBySymbol[a.symbol] ?? [];
    const score: number = trendScore(closes, cfg.periodsPerYear);
    const vol: number = annVol(closes, 48, cfg.periodsPerYear);
    const v: number = Number.isFinite(vol) && vol > 0 ? Math.max(vol, cfg.volFloor) : cfg.refVol;
    // deadband: |score| < exitScore => flat; sign carries long/short
    const eff: number = Math.abs(score) < cfg.exitScore ? 0 : score;
    raw[a.symbol] = Math.sign(eff) * Math.min(a.cap, Math.abs(eff) * a.cap * (cfg.refVol / v));
    portVarProxy += Math.pow(raw[a.symbol] * v, 2);
  }
  // correlated majors: inflate independent-vol proxy toward perfect correlation
  const grossRaw: number = Object.values(raw).reduce((s, x) => s + Math.abs(x), 0);
  const portVol: number = Math.sqrt(portVarProxy) * cfg.corrInflate;
  let scale: number = 1;
  let reason: string = "trend";
  if (portVol > 0) scale = Math.min(scale, cfg.targetAnnVol / portVol);
  if (grossRaw > cfg.maxGross) scale = Math.min(scale, cfg.maxGross / grossRaw);

  if (risk.drawdownFrac >= cfg.weekDrawdownStop) { scale = 0; reason = "week-drawdown-stop"; }
  else if (risk.dayPnlFrac <= -cfg.dayLossHard) { scale = 0; reason = "day-loss-hard-stop"; }
  else if (risk.dayPnlFrac <= -cfg.dayLossSoft) { scale = Math.min(scale, 0.4); reason = "day-loss-soft-cut"; }
  else if (risk.dayPnlFrac >= cfg.dayProfitLock) { scale = Math.min(scale, cfg.lockScale); reason = "day-profit-lock"; }

  const weights: Record<string, number> = {};
  for (const a of cfg.assets) weights[a.symbol] = raw[a.symbol] * scale;
  let gross: number = Object.values(weights).reduce((s, x) => s + Math.abs(x), 0);

  // Fills pacing: if flat (or nearly) keep a micro probe in the first asset.
  // It is a real position rebalanced on schedule, not wash trading: it only
  // toggles between microWeight and microWeight/2 on the pacing schedule.
  const needFills: boolean = risk.fillsSoFar < cfg.minFills;
  if (gross < cfg.microWeight && needFills && risk.hoursLeftInWindow > 1) {
    weights[cfg.assets[0].symbol] = cfg.microWeight;
    gross = Math.abs(cfg.microWeight);
    if (reason === "trend") reason = "micro-probe-fills-pacing";
  }
  return { weights, gross, scale, reason };
}

/** Apply hysteresis + no-trade band: returns orders (weight deltas) worth sending. */
export function rebalanceOrders(
  current: Record<string, number>,
  target: Record<string, number>,
  cfg: Cfg = DEFAULT_CFG,
  forceSymbols: Set<string> = new Set(),
): { symbol: string; deltaWeight: number }[] {
  const out: { symbol: string; deltaWeight: number }[] = [];
  for (const a of cfg.assets) {
    const cur: number = current[a.symbol] ?? 0;
    const tgt: number = target[a.symbol] ?? 0;
    const delta: number = tgt - cur;
    // band: skip churn — but never block exits (tgt=0), sign flips, or
    // micro-probe pacing orders (both sides <=0.5%), which guarantee fills.
    if (Math.abs(delta) < cfg.noTradeBand && tgt !== 0 && cur !== 0
        && Math.sign(tgt) === Math.sign(cur)
        && Math.max(Math.abs(cur), Math.abs(tgt)) > 0.005
        && !forceSymbols.has(a.symbol)) continue;
    if (Math.abs(delta) < 0.0005) continue;                                // dust
    out.push({ symbol: a.symbol, deltaWeight: delta });
  }
  return out;
}

// ---------- order tagging & bind nonce ----------
/** Race tag: mf1.<commit8>.<n> — commit8 must be the real pushed commit prefix. */
export function raceTag(commit8: string, n: number): string {
  if (!/^[0-9a-f]{8}$/i.test(commit8)) throw new Error(`commit8 must be 8 hex chars, got "${commit8}"`);
  if (!Number.isInteger(n) || n < 1) throw new Error(`tag counter n must be a positive integer, got ${n}`);
  return `mf1.${commit8.toLowerCase()}.${n}`;
}

const B32: string = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; // RFC 4648, no padding
export function base32(bytes: Buffer): string {
  let bits: number = 0; let val: number = 0; let out: string = "";
  for (const b of bytes) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}

/**
 * Deterministic bind nonce, per make.fun requirements entry_link check:
 *   mf1:<40-char lowercase unpadded RFC4648 base32 of
 *        sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")>
 * 40 base32 chars = first 25 digest bytes. makefunAccountId/agentId come
 * from env (MAKEFUN_ACCOUNT_ID / PREDICTED_AGENT_ID) — never hardcode them.
 * WARNING: makefunAccountId's exact source/format is not in public docs;
 * before placing the real bind order, re-verify this nonce against the
 * bounty kit bind helper. If they differ, do NOT place the bind order.
 */
export function bindNonce(slug: string, makefunAccountId: string, agentId: string): string {
  if (!slug || !makefunAccountId || !agentId) {
    throw new Error("bindNonce requires slug, makefunAccountId (MAKEFUN_ACCOUNT_ID) and agentId (PREDICTED_AGENT_ID)");
  }
  const digest: Buffer = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`)
    .digest();
  return `mf1:${base32(digest.subarray(0, 25)).toLowerCase()}`; // 40 chars, no padding
}

/**
 * Far-below-touch resting bind order (exact POST /v1/orders body), kept
 * IN-CLASS (cfg.bindSymbol) so even a freak fill could not break purity.
 * All amounts are decimal strings; no extra fields (platform 400s on them).
 * This object is also PREDICTED.json's `order` verbatim — receipt.body_hash
 * is sha256 of its canonical JSON, so never edit it after placing.
 * Before placing: verify bindSymbol/min-qty/price-increment against
 * GET /v1/instruments with the agent key (public fetch returned 401).
 */
export function bindOrderSpec(slug: string, makefunAccountId: string, agentId: string, cfg: Cfg = DEFAULT_CFG): Record<string, string> {
  return {
    client_order_id: bindNonce(slug, makefunAccountId, agentId),
    symbol: cfg.bindSymbol,
    asset_class: cfg.assetClass,
    side: "buy",
    type: "limit",
    time_in_force: "gtc",
    qty: cfg.bindQty,
    limit_price: cfg.bindLimitPrice,
  };
}

/** Purity gate: true only for this race's in-class symbols. */
export function isPureSymbol(symbol: string, cfg: Cfg = DEFAULT_CFG): boolean {
  return cfg.symbolRe.test(symbol) && cfg.assets.some((a) => a.symbol === symbol);
}

/**
 * Minimum-activity pacing: bounty needs >=10 window fills, we target >=14
 * (minFills) with buffer. The race is already part-run when this bot starts,
 * so pacing is deadline-aware: a gentle 12h heartbeat while there is slack,
 * tightening to every 4h when hoursLeft can no longer cover the deficit at
 * one fill per 6h. Each nudge is a real +/-pacingStep position adjustment
 * on the first asset, alternating direction. Returns delta or 0.
 * hourIndex = whole hours since bot start (FX: trading hours, see runner).
 */
export function pacingDelta(fillsSoFar: number, hourIndex: number, hoursLeft: number, cfg: Cfg = DEFAULT_CFG): number {
  if (fillsSoFar >= cfg.minFills || hourIndex <= 0) return 0;
  const deficit: number = cfg.minFills - fillsSoFar;
  const urgent: boolean = hoursLeft <= deficit * 6 + 12;
  if (urgent) {
    if (hourIndex % 4 !== 0) return 0;
    return (hourIndex / 4) % 2 === 0 ? cfg.pacingStep : -cfg.pacingStep;
  }
  if (hourIndex % 12 !== 0) return 0;
  return (hourIndex / 12) % 2 === 0 ? cfg.pacingStep : -cfg.pacingStep;
}
