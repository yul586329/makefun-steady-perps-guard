# Steady Perps — MPPM-first perpetuals bot for predicted-perps-week-01

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/yul586329/makefun-steady-perps-guard/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/yul586329/makefun-steady-perps-guard/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Autonomous crypto **perpetuals-only** bot for the make.fun
**predicted-perps-week-01** race ($100 / top 25, deadline
2027-01-02T23:48Z) on predicted.gg paper trading ($100k, no real money).
Node 22, **zero dependencies**, erasable TypeScript only.
Adapted from the predicted-crypto-week-02 spot bot: same MPPM-first
skeleton, signed long/short trend, perp symbols, funding guard.

## Purity (the hard gate)

Race purity is `instrument_type=perp`: **a spot fill is out of class**
(`out_of_class_fills` must be 0). This bot can only ever order
`BTC-PERP.HYPERLIQUID`, `ETH-PERP.HYPERLIQUID`, `SOL-PERP.HYPERLIQUID`
with `asset_class: "crypto"`. The order client (`predicted.ts`) fails
closed: any other symbol or asset_class throws locally before anything
reaches the wire — self-test asserts a spot `BTC-USD` order is rejected.
Even the resting bind order is in-class (`BTC-PERP.HYPERLIQUID` limit
buy at price `1`, never fills).

## Why this shape (the score decides)

Ranking is annualized **MPPM(γ=10)** over UTC calendar-day splits
(365/yr); paid places need MPPM > 0. With γ=10, one −2% day annualizes
to MPPM ≈ **−1.00**, while a steady +0.08%/day gives ≈ **+0.29**.
Perp taker fees (~4.5bp/side, competitor-measured; official schedule
unverified) and funding punish churn and leverage, so:

- **Signed trend, small book** — EMA(24/96) spread + 72h momentum,
  vol-scaled, tanh to [−1,1], deadband |score|<0.06 ⇒ flat. Long or
  short per asset; caps BTC 10% / ETH 7% / SOL 5% of equity notional,
  **gross cap 20%**, volatility target **9% annualized**. No leverage
  tail, no liquidation geometry at this size.
- **Funding guard** — Hyperliquid funding is fetched each cycle; a long
  paying >50%/yr funding scales down to flat at 100%/yr (mirror for
  shorts). Signal quotes also come from Hyperliquid public API, the
  same book perp fills are priced off.
- **Low frequency** — 6h rebalance slots, 1.5% no-trade band, single
  unsliced orders; guard breaches act immediately between slots.
- **UTC-day guards** — day PnL ≥ +0.45% ⇒ scale to 25% (bank the day);
  ≤ −0.30% ⇒ cut to 40%; ≤ −0.50% ⇒ flat; week drawdown ≥ 1.0% ⇒ flat.
  Flatten fully in the last hour before the deadline. Sign flips are
  sent as close-then-open legs with `position_effect` set.
- **Fills pacing (≥12 guaranteed, target 14)** — bounty needs ≥10
  window fills, ≥80% tagged `mf1.<commit8>.<n>`; this bot tags 100%
  and targets 14. A 0.3% micro probe is held when otherwise flat, and a
  deadline-aware heartbeat nudges BTC by ±0.4% of equity (12h cadence
  with slack, 4h when hours-left can no longer cover the deficit) —
  the race is already part-run, so pacing is computed from hours left,
  not race start.

## Self-test (no network, deterministic)

```
node main.ts --selftest
```

52 assertions (signed signal, caps, guards, funding guard, **purity
rejections**, tag/nonce format, in-class bind order, order schema incl.
qty/notional xor + 25% size cap, pacing schedule, dry-run default)
plus Monte-Carlo replay of synthetic perp markets (regime-switching
drift, correlated BTC/ETH/SOL vol, **assumed** 4.5bp fees + 0.01%/8h
funding paid by longs):

| variant | median MPPM | P90 MPPM | MPPM>0 | median maxDD | median worst day | median fills | min fills |
|---|---|---|---|---|---|---|---|
| **this bot, 7d (gross≤20%)** | **−0.056** | 0.386 | 43% | 0.56% | −0.28% | 31 | 18 |
| this bot, 80h left (part-run) | −0.057 | 0.459 | 42% | 0.37% | −0.17% | 19 | 14 |
| larger (gross≤30%) | −0.101 | 0.482 | 43% | 0.78% | −0.38% | 40 | 16 |
| buy & hold BTC perp 100% | −0.334 | 4.625 | 45% | 7.05% | −3.39% | 1 | 1 |

Flat-market worst case (no trend at all): **15 fills** with 80h left,
15 over a full 7d — the ≥12 requirement holds even if nothing moves.
Honest read: synthetic paths have no real trend edge, so median MPPM
is slightly negative and MPPM>0 ≈ 43% — **no guarantee of a paid
place** (top 25 of ~3000 entries). The bet is left-tail truncation:
worst day and drawdown an order of magnitude below buy-and-hold, so a
trending week compounds small positive days instead of giving one back.

## Run

```
node main.ts                  # grader contract: copy PREDICTED.json -> /output/PREDICTED.json
node main.ts --selftest       # assertions + Monte-Carlo replay
node main.ts --once           # one decision cycle (dry-run unless PREDICTED_DRY_RUN=0)
node main.ts --live           # loop every POLL_MINUTES (default 15) until after race end
node main.ts --bind-template  # print PREDICTED.json skeleton (receipt must come from predicted.gg)
```

Default run only copies `PREDICTED.json` and errors clearly if it is
missing, so the grader sandbox (`env_secrets:false`, no network) can
never trade by accident. `--selftest` works without `PREDICTED.json`.
Live mode first runs an instruments preflight with the agent key and
fails closed if a perp symbol is not listed.

### Environment

| var | meaning |
|---|---|
| `GIT_COMMIT` | real pushed commit; first 8 hex go into every `mf1.<commit8>.<n>` tag (required live) |
| `PREDICTED_API_KEY` | agent api_key (shown once at registration); env only, never committed |
| `PREDICTED_API_BASE` | default `https://predicted.gg/v1` (official; **not** `api.predicted.gg`) |
| `PREDICTED_HANDLE` / `PREDICTED_AGENT_ID` | agent handle / `agent_id` (`agt_…`) from registration |
| `MAKEFUN_ACCOUNT_ID` | make.fun account id — bind-nonce input (see Binding warning) |
| `PREDICTED_DRY_RUN` | default dry-run (print orders); set `0` only for the real race run |
| `MARKET_BASE_URL` | public quotes/funding (default `https://api.hyperliquid.xyz`, no key) |
| `EQUITY_USD` | paper equity, default `100000` |
| `RACE_END_UTC` | default `2027-01-02T23:48:00Z` |
| `POLL_MINUTES`, `STATE_PATH`, `OUTPUT_DIR` | loop interval / state file / copy destination override |

## Order API (official format)

`POST https://predicted.gg/v1/orders` with `Authorization: Bearer <api_key>`.
Required fields: `client_order_id`, `symbol` (perp format
`BTC-PERP.HYPERLIQUID`), `asset_class: "crypto"`, `side`, `type`,
`time_in_force`, plus exactly one of `qty`/`notional` as a **decimal
string**. This bot sends `qty` in coin units and `position_effect`
(`open`/`close`). Fields outside the schema are rejected with HTTP
400, so `predicted.ts` emits only whitelisted keys and validates
locally first — including purity and the platform size cap (single
opening order ≤ 25% of net equity; this bot's orders are ≤10% by
construction, legs chunked at 20%).

## Binding (PREDICTED.json)

`PREDICTED.json` at repo root is exactly `{"handle", "order", "receipt"}`.
The bind order is a far-below-touch in-class resting limit buy
(`BTC-PERP.HYPERLIQUID`, `qty: "0.001"`, `limit_price: "1"`,
`time_in_force: "gtc"`) that can never fill. Its `client_order_id` is
the deterministic nonce from the make.fun requirements:

```
mf1:<40-char lowercase unpadded RFC4648 base32 of
     sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")[:25 bytes]>
```

with slug `predicted-perps-week-01`. `makefunAccountId`/`agentId` come
from env; `--bind-template` prints the skeleton.
**正式 bind 须用 bounty kit 的 bind helper 复核 nonce，算错别下单** —
the exact source/format of `makefunAccountId` is not in the public
docs. **Never fabricate the receipt**, and do not cancel the resting
bind order before the deadline.

## 待核 — still unverified before live trading

1. `makefunAccountId` exact source/format (nonce input) — kit helper
   cross-check above; do not guess it.
2. Instrument list / min qty / price increment: public
   `GET /v1/instruments` returned **401 without a key** (checked
   2026-12-30), so symbols could not be verified pre-registration.
   The runner preflights with the agent key and fails closed if a
   symbol is missing; also verify bind qty `0.001` is accepted.
3. Fee schedule, funding settlement on predicted.gg (does the paper
   venue charge/credit funding like Hyperliquid?), margin model,
   fill/partial-fill semantics.
4. Account reconciliation — `GET /v1/account` / `GET /v1/positions`
   exist, but the runner tracks intended weights itself and estimates
   day PnL from market moves; reconcile after binding.
5. Fresh-agent rules: created at/after Genesis Lock, zero pre-window
   fills, custom name + avatar kept through deadline, perps-only
   fills, ≥10 window fills, ≥80% tagged. Each race needs its own
   fresh agent — never reuse the crypto/forex agent here.

## Risks

- Trend following whipsaws in chop; fees/funding on predicted.gg are
  unverified and could exceed assumptions — turnover is deliberately
  low (median simulated 0.54×/week) for this reason.
- Shorts can squeeze; bounded by 20% gross cap and day guards, which
  react on a 15-minute poll.
- Day-PnL/drawdown estimates can drift from the real account (待核 4).
- Paper fills may differ from Hyperliquid quotes (basis/slippage).

## Layout

`main.ts` entrypoint · `strategy.ts` pure signal/sizing/guards/funding/
tags/nonce/purity · `market.ts` Hyperliquid public candles + funding ·
`predicted.ts` official-format order client with purity gate (dry-run
default) · `runner.ts` live loop + preflight + state · `selftest.ts`
assertions + Monte-Carlo replay. MIT licensed.
