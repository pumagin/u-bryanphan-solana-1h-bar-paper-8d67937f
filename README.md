# Solana 1H Bar Paper — Regime-Scaled Momentum

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f?ref=z9221bm1)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/pumagin/u-bryanphan-solana-1h-bar-paper-8d67937f/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f?ref=z9221bm1)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/pumagin/u-bryanphan-solana-1h-bar-paper-8d67937f/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f?ref=z9221bm1)

A deterministic paper-trading bot for make.fun's `solana-bars-1h`
template (`bars-forward-72h`, ranked by `net_pnl`, prize only above the
buy-and-hold baseline). Paper money only; no real funds are traded.

## Strategy

Over a 72-hour final window with no warm-up, the expensive mistakes are
sitting in cash through a broad rally and holding a full book through a
broad sell-off — both lose to buy-and-hold once fees count. So:

- **Regime-scaled gross exposure.** Every 12 bars (first at bar 8,
  gross-capped at 40% until the 12-bar horizon exists) the median
  12-bar return and the breadth of rising names across the 7-symbol
  universe set gross exposure: ~96% in a broad rally, ~70% in a mild
  uptrend, ~30% when driftless, ~8% in a broad sell-off.
- **Core-satellite, volatility-normalised momentum.** Names are ranked
  by a blend of the 3/6/12/24-bar log returns that actually exist
  (renormalised, never extrapolated) plus a fast-vs-slow EMA drift,
  divided by hourly volatility. When gross is meaningful, 35% of it is
  an equal-weight core across the universe — staying close to
  buy-and-hold in a broad move — and the rest concentrates on the top
  3 momentum leaders, each name capped at 24% of equity (under the 25%
  harness cap). Weak regimes demand a genuinely rising leader; strong
  regimes accept a near-flat one, because cash is the worse holding
  there.
- **Hourly risk exits** between rebalances: a volatility stop
  (~2.6–4.2%), a trailing stop after a >3% gain, a 30/48-bar time stop,
  and a regime-crash exit when the median 6-bar return drops below
  −2.8%. Stopped names cool down for 6 bars.
- **Costs respected.** Rebalance gaps under 3.5% of equity are ignored,
  buy size is shrunk until modelled pool impact is under ~60 bps, buys
  carry a 300 bps slippage cap (exits 700 bps so they are not refused),
  and buys queued behind sells execute the next bar, when the proceeds
  are actually in cash.
- **Guardrail insurance.** If a cash-heavy regime leaves the filled
  trade count below the 8-trade minimum late in the window, two small
  4%-of-equity, 6-bar probes run in the least-bad names.

Decisions use only closes up to and including the current bar; orders
fill at the next open under the harness's 1-bar latency — no lookahead.
No clock, randomness, network, or environment reads: two runs produce
byte-identical action logs.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — the kit's `sdk/makefun-bars.ts`, vendored
  byte-identically; it speaks the `agent-fun/bars-replay/v1` protocol.

Run under the harness: `node main.ts` (stdin/stdout line protocol).
