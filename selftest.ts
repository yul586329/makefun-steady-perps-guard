// selftest.ts — deterministic assertions + Monte-Carlo replay (no network).
// Run: node main.ts --selftest   (Node >=22.6 type-stripping; no dependencies)
import {
  DEFAULT_CFG, annVol, applyFundingGuard, base32, bindNonce, bindOrderSpec,
  certaintyEquiv, isPureSymbol, mppm, pacingDelta, raceTag, rebalanceOrders,
  targetWeights, trendScore,
} from "./strategy.ts";
import { buildOrderPayload, predictedCfgFromEnv, toDecimalString } from "./predicted.ts";
import { hlCoin } from "./market.ts";

let passed: number = 0;
function ok(cond: boolean, name: string): void {
  if (!cond) throw new Error(`FAIL: ${name}`);
  passed++; console.log(`  ok ${name}`);
}
function approx(a: number, b: number, tol: number, name: string): void {
  ok(Math.abs(a - b) <= tol, `${name} (${a.toFixed(4)} ~= ${b})`);
}
function throws(fn: () => unknown): boolean {
  try { fn(); return false; } catch { return true; }
}

// seeded RNG (mulberry32) + gaussian
function rng(seed: number): () => number {
  let s: number = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t: number = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function gauss(r: () => number): number {
  let u: number = 0; while (u === 0) u = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
}

const SYMS: string[] = DEFAULT_CFG.assets.map((a) => a.symbol);
const WARM: number = 200;
const FEE: number = 0.00045; // ASSUMPTION 4.5bps taker/side (competitor-measured, official 待核)
const FUNDING_H: number = 0.0001 / 8; // ASSUMPTION longs pay 0.01%/8h, shorts receive

interface SimResult { mppm: number; totalRet: number; maxDD: number; fills: number; turnover: number; worstDay: number }

/** Replay `hours` of synthetic perp market. cfgOverride compares sizing variants. */
function simulate(seed: number, hours: number, cfg = DEFAULT_CFG, buyHoldBtc: boolean = false): SimResult {
  const r: () => number = rng(seed);
  const volH: Record<string, number> = { [SYMS[0]]: 0.0055, [SYMS[1]]: 0.007, [SYMS[2]]: 0.009 };
  const beta: Record<string, number> = { [SYMS[0]]: 1, [SYMS[1]]: 1.15, [SYMS[2]]: 1.35 };
  const price: Record<string, number> = { [SYMS[0]]: 100000, [SYMS[1]]: 3500, [SYMS[2]]: 200 };
  const closes: Record<string, number[]> = { [SYMS[0]]: [], [SYMS[1]]: [], [SYMS[2]]: [] };
  let regime: number = 0;
  const stepPrices = (h: number): Record<string, number> => {
    if (h % 24 === 0) { const u: number = r(); regime = u < 0.4 ? 0.00035 : u < 0.7 ? -0.0004 : 0; }
    const common: number = gauss(r);
    const rets: Record<string, number> = {};
    for (const s of SYMS) {
      const shock: number = volH[s] * (0.75 * common + 0.66 * gauss(r));
      const ret: number = regime * beta[s] + shock - 0.5 * volH[s] * volH[s];
      rets[s] = ret; price[s] *= Math.exp(ret); closes[s].push(price[s]);
    }
    return rets;
  };
  for (let h = 0; h < WARM; h++) stepPrices(h);

  let equity: number = 1, peak: number = 1, maxDD: number = 0, fills: number = 0, turnover: number = 0;
  let weights: Record<string, number> = { [SYMS[0]]: 0, [SYMS[1]]: 0, [SYMS[2]]: 0 };
  const daily: number[] = [];
  let dayStartEquity: number = 1;
  for (let h = 0; h < hours; h++) {
    const dayPnl: number = equity / dayStartEquity - 1;
    const dd: number = 1 - equity / peak;
    let target: Record<string, number>;
    if (buyHoldBtc) target = { [SYMS[0]]: 1, [SYMS[1]]: 0, [SYMS[2]]: 0 };
    else {
      const plan = targetWeights(closes, {
        dayPnlFrac: dayPnl, drawdownFrac: dd, fillsSoFar: fills, hoursLeftInWindow: hours - h,
      }, cfg);
      target = { ...plan.weights };
      const pd: number = pacingDelta(fills, h, hours - h, cfg);
      if (pd !== 0) target[SYMS[0]] = Math.min(cfg.assets[0].cap, Math.max(-cfg.assets[0].cap, target[SYMS[0]] + pd));
    }
    const guardBreach: boolean = dayPnl <= -cfg.dayLossSoft || dayPnl >= cfg.dayProfitLock || dd >= cfg.weekDrawdownStop;
    const force: Set<string> = !buyHoldBtc && pacingDelta(fills, h, hours - h, cfg) !== 0 ? new Set([SYMS[0]]) : new Set();
    const orders = (buyHoldBtc && h > 0) || (h % 6 !== 0 && !guardBreach && force.size === 0)
      ? [] : rebalanceOrders(weights, target, cfg, force);
    for (const o of orders) {
      equity *= 1 - FEE * Math.abs(o.deltaWeight);
      turnover += Math.abs(o.deltaWeight);
      fills += cfg.slices;
      weights[o.symbol] = target[o.symbol];
    }
    const rets: Record<string, number> = stepPrices(WARM + h); // return AFTER decision
    let pnl: number = 0;
    for (const s of SYMS) pnl += weights[s] * (Math.exp(rets[s]) - 1) - weights[s] * FUNDING_H;
    equity *= 1 + pnl;
    peak = Math.max(peak, equity); maxDD = Math.max(maxDD, 1 - equity / peak);
    if ((h + 1) % 24 === 0) { daily.push(equity / dayStartEquity - 1); dayStartEquity = equity; }
  }
  if (hours % 24 !== 0) daily.push(equity / dayStartEquity - 1);
  return { mppm: mppm(daily, cfg.gamma, cfg.periodsPerYear), totalRet: equity - 1, maxDD, fills, turnover, worstDay: Math.min(...daily) };
}

/** Worst case for fills: dead-flat market, bot starting with `hours` left. */
function flatMarketFills(hours: number): number {
  const flat: number[] = Array.from({ length: 200 }, () => 100);
  const closes: Record<string, number[]> = { [SYMS[0]]: flat, [SYMS[1]]: flat, [SYMS[2]]: flat };
  let weights: Record<string, number> = { [SYMS[0]]: 0, [SYMS[1]]: 0, [SYMS[2]]: 0 };
  let fills: number = 0;
  for (let h = 0; h < hours; h++) {
    const plan = targetWeights(closes, { dayPnlFrac: 0, drawdownFrac: 0, fillsSoFar: fills, hoursLeftInWindow: hours - h });
    const target: Record<string, number> = { ...plan.weights };
    const pd: number = pacingDelta(fills, h, hours - h);
    if (pd !== 0) target[SYMS[0]] = Math.min(DEFAULT_CFG.assets[0].cap, Math.max(-DEFAULT_CFG.assets[0].cap, target[SYMS[0]] + pd));
    const force: Set<string> = pd !== 0 ? new Set([SYMS[0]]) : new Set();
    const orders = (h % 6 !== 0 && force.size === 0) ? [] : rebalanceOrders(weights, target, DEFAULT_CFG, force);
    for (const o of orders) { fills += 1; weights[o.symbol] = target[o.symbol]; }
  }
  return fills;
}

export function runSelfTest(): void {
  console.log("== unit assertions ==");
  const up: number[] = Array.from({ length: 200 }, (_, i) => 100 * Math.pow(1.002, i));
  const down: number[] = Array.from({ length: 200 }, (_, i) => 100 * Math.pow(0.998, i));
  const flat: number[] = Array.from({ length: 200 }, () => 100);
  ok(trendScore(up) > 0.7, `uptrend score high (${trendScore(up).toFixed(2)})`);
  ok(trendScore(down) < -0.7, `downtrend score short (${trendScore(down).toFixed(2)})`);
  ok(Math.abs(trendScore(flat)) < 0.15, "flat score in deadband");
  ok(trendScore([1, 2, 3]) === 0, "insufficient history -> flat");
  ok(annVol(up) < 0.05, "annVol of smooth series is small");

  approx(mppm([-0.02, 0, 0, 0, 0, 0, 0, 0]), -0.9985, 0.01, "MPPM one -2% day (365)");
  approx(mppm(Array(8).fill(0.0008)), 0.2919, 0.01, "MPPM steady +0.08%/day");
  ok(certaintyEquiv(0.0003, 0.005) > certaintyEquiv(0.0006, 0.01),
    "gamma=10: doubling past optimal scale lowers certainty-equivalent (sizing rationale)");

  const closesUp: Record<string, number[]> = { [SYMS[0]]: up, [SYMS[1]]: up, [SYMS[2]]: down };
  const plan = targetWeights(closesUp, { dayPnlFrac: 0, drawdownFrac: 0, fillsSoFar: 0, hoursLeftInWindow: 100 });
  ok(plan.gross <= DEFAULT_CFG.maxGross + 1e-9, `gross cap respected (${(plan.gross * 100).toFixed(1)}% <= 20%)`);
  for (const a of DEFAULT_CFG.assets) ok(Math.abs(plan.weights[a.symbol]) <= a.cap + 1e-9, `${a.symbol} cap respected`);
  ok(plan.weights[SYMS[2]] < 0, "downtrend asset is short (perps can short)");
  const planDown = targetWeights({ [SYMS[0]]: down, [SYMS[1]]: down, [SYMS[2]]: down },
    { dayPnlFrac: 0, drawdownFrac: 0, fillsSoFar: 20, hoursLeftInWindow: 100 });
  ok(Object.values(planDown.weights).every((w) => w <= 0) && planDown.gross > 0, "all-downtrend => net short book");

  const locked = targetWeights(closesUp, { dayPnlFrac: 0.01, drawdownFrac: 0, fillsSoFar: 20, hoursLeftInWindow: 100 });
  ok(locked.reason === "day-profit-lock" && locked.gross <= plan.gross * 0.3, "day profit lock scales down");
  const stopped = targetWeights(closesUp, { dayPnlFrac: -0.01, drawdownFrac: 0, fillsSoFar: 20, hoursLeftInWindow: 100 });
  ok(stopped.gross === 0 && stopped.reason === "day-loss-hard-stop", "day loss hard stop -> flat");
  const ddStop = targetWeights(closesUp, { dayPnlFrac: 0, drawdownFrac: 0.02, fillsSoFar: 20, hoursLeftInWindow: 100 });
  ok(ddStop.gross === 0, "week drawdown stop -> flat");
  const micro = targetWeights({ [SYMS[0]]: flat, [SYMS[1]]: flat, [SYMS[2]]: flat },
    { dayPnlFrac: 0, drawdownFrac: 0, fillsSoFar: 0, hoursLeftInWindow: 100 });
  ok(micro.gross > 0 && micro.gross <= 0.005, `all-flat still keeps micro probe (${(micro.gross * 100).toFixed(2)}%)`);

  // funding guard
  const fg = applyFundingGuard({ [SYMS[0]]: 0.10, [SYMS[1]]: -0.07 }, { [SYMS[0]]: 1.0, [SYMS[1]]: 1.0 });
  ok(fg[SYMS[0]] === 0, "long paying 100%/yr funding -> flat");
  ok(fg[SYMS[1]] === -0.07, "short receiving funding untouched");
  const fg2 = applyFundingGuard({ [SYMS[0]]: 0.10 }, { [SYMS[0]]: 0.75 });
  approx(fg2[SYMS[0]], 0.05, 1e-9, "long paying 75%/yr funding halved");

  ok(raceTag("ABCDEF12", 7) === "mf1.abcdef12.7", "race tag format mf1.<commit8>.<n>");
  ok(throws(() => raceTag("xyz", 1)), "race tag rejects non-hex commit8");

  // PURITY: perps only — spot is out of class
  ok(SYMS.join(",") === "BTC-PERP.HYPERLIQUID,ETH-PERP.HYPERLIQUID,SOL-PERP.HYPERLIQUID",
    `perp symbols (${SYMS.join(",")})`);
  ok(SYMS.every((s) => isPureSymbol(s)), "all traded symbols pure");
  ok(!isPureSymbol("BTC-USD"), "spot BTC-USD is OUT of class");
  ok(!isPureSymbol("EUR-USD") && !isPureSymbol("DOGE-PERP.HYPERLIQUID"), "FX / unlisted perp rejected by purity");
  ok(hlCoin("BTC-PERP.HYPERLIQUID") === "BTC", "quote coin maps BTC-PERP.HYPERLIQUID -> BTC");
  ok(throws(() => hlCoin("BTC-USD")), "quote mapper rejects spot symbol");

  const nonce: string = bindNonce("predicted-perps-week-01", "acct-test", "agt_test");
  ok(/^mf1:[a-z2-7]{40}$/.test(nonce), `bind nonce mf1:+40 lowercase base32 (${nonce})`);
  ok(nonce === bindNonce("predicted-perps-week-01", "acct-test", "agt_test"), "bind nonce deterministic");
  ok(nonce !== bindNonce("predicted-crypto-week-02", "acct-test", "agt_test"), "bind nonce depends on slug");
  ok(throws(() => bindNonce("predicted-perps-week-01", "", "agt_test")), "bind nonce rejects missing makefunAccountId");
  ok(base32(Buffer.from("hello")) === "NBSWY3DP", "base32 RFC4648 vector");
  const bind: Record<string, string> = bindOrderSpec("predicted-perps-week-01", "acct-test", "agt_test");
  ok(bind.client_order_id === nonce && bind.symbol === "BTC-PERP.HYPERLIQUID" && bind.asset_class === "crypto"
    && bind.side === "buy" && bind.type === "limit" && bind.time_in_force === "gtc"
    && bind.qty === "0.001" && bind.limit_price === "1" && Object.keys(bind).length === 8,
    "bind order in-class perp, far below touch, exact schema");

  const payload: Record<string, string> = buildOrderPayload({
    symbol: SYMS[0], assetClass: "crypto", positionEffect: "open", side: "buy", type: "market", qty: "0.01",
    clientOrderId: raceTag("abcdef12", 1), equityUsd: 100000, refPrice: 100000,
  });
  ok(payload.client_order_id === "mf1.abcdef12.1" && payload.asset_class === "crypto"
    && payload.position_effect === "open" && payload.qty === "0.01" && !("notional" in payload),
    "order payload perp, tagged, decimal-string qty");
  ok(throws(() => buildOrderPayload({
    symbol: "BTC-USD", assetClass: "crypto", side: "buy", type: "market", qty: "0.01",
    clientOrderId: "mf1.abcdef12.2", equityUsd: 100000, refPrice: 100000,
  })), "SPOT order rejected client-side (purity fail-closed)");
  ok(throws(() => buildOrderPayload({
    symbol: SYMS[0], assetClass: "fx", side: "buy", type: "market", qty: "0.01",
    clientOrderId: "mf1.abcdef12.3", equityUsd: 100000, refPrice: 100000,
  })), "wrong asset_class rejected");
  ok(throws(() => buildOrderPayload({
    symbol: SYMS[0], assetClass: "crypto", side: "buy", type: "market", qty: "0.01", notional: "1000",
    clientOrderId: "mf1.abcdef12.4",
  })), "qty+notional together rejected");
  ok(throws(() => buildOrderPayload({
    symbol: SYMS[0], assetClass: "crypto", side: "buy", type: "market", qty: "1",
    clientOrderId: "mf1.abcdef12.5", equityUsd: 100000, refPrice: 100000,
  })), "single order >25% of equity rejected");
  ok(toDecimalString(0.000123456789) === "0.00012346", "decimal string formatting, no exponent");
  ok(predictedCfgFromEnv({}).baseUrl === "https://predicted.gg/v1", "API base predicted.gg/v1 (not api.predicted.gg)");
  ok(predictedCfgFromEnv({}).dryRun === true, "predicted client defaults to dry-run");

  // fills pacing: deadline-aware heartbeat
  ok(pacingDelta(14, 24, 100) === 0, "pacing stops at minFills=14");
  ok(pacingDelta(0, 5, 200) === 0, "pacing quiet off-schedule with slack");
  ok(pacingDelta(0, 12, 200) !== 0, "pacing heartbeat at 12h with slack");
  ok(pacingDelta(0, 4, 60) !== 0, "pacing urgent 4h cadence near deadline");
  const flat80: number = flatMarketFills(80);
  ok(flat80 >= 12, `flat market, 80h left (race part-run): ${flat80} fills >= 12`);
  const flat168: number = flatMarketFills(168);
  ok(flat168 >= 12, `flat market, full 7d: ${flat168} fills >= 12`);

  console.log("== Monte-Carlo replay: 200 synthetic paths (fee 4.5bps + funding assumption) ==");
  const variants: [string, SimResult[]][] = [
    ["this bot 7d (gross<=20%, vol-target 9%, 6h rebalance)", []],
    ["this bot 80h left (part-run start)", []],
    ["larger (gross<=30%, vol-target 13%)", []],
    ["buy&hold BTC perp 100%", []],
  ];
  for (let seed = 1; seed <= 200; seed++) {
    variants[0][1].push(simulate(seed, 168));
    variants[1][1].push(simulate(seed, 80));
    variants[2][1].push(simulate(seed, 168, { ...DEFAULT_CFG, maxGross: 0.30, targetAnnVol: 0.13,
      assets: DEFAULT_CFG.assets.map((a) => ({ ...a, cap: a.cap * 1.5 })) }));
    variants[3][1].push(simulate(seed, 168, DEFAULT_CFG, true));
  }
  const med = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  for (const [name, rs] of variants) {
    console.log(
      `  ${name}: median MPPM ${med(rs.map((x) => x.mppm)).toFixed(3)}, P90 MPPM ${[...rs.map((x) => x.mppm)].sort((a, b) => a - b)[Math.floor(rs.length * 0.9)].toFixed(3)}, ` +
      `MPPM>0 ${(100 * rs.filter((x) => x.mppm > 0).length / rs.length).toFixed(0)}%, ` +
      `median ret ${(100 * med(rs.map((x) => x.totalRet))).toFixed(2)}%, ` +
      `median maxDD ${(100 * med(rs.map((x) => x.maxDD))).toFixed(2)}%, ` +
      `median worstDay ${(100 * med(rs.map((x) => x.worstDay))).toFixed(2)}%, ` +
      `median fills ${med(rs.map((x) => x.fills))}, min fills ${Math.min(...rs.map((x) => x.fills))}, ` +
      `median turnover ${med(rs.map((x) => x.turnover)).toFixed(2)}x`,
    );
  }
  ok(variants[0][1].every((x) => x.fills >= 12), "fills >= 12 on every 7d simulated path");
  ok(variants[1][1].every((x) => x.fills >= 12), "fills >= 12 on every 80h-left simulated path");
  ok(med(variants[0][1].map((x) => x.maxDD)) < med(variants[3][1].map((x) => x.maxDD)), "maxDD far below buy&hold");
  console.log(`SELFTEST PASS (${passed} assertions)`);
}
