# Staged Core Basket — Hourly Solana

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/inikangai14-sys/hourly-solana-dec22-makefun/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/inikangai14-sys/hourly-solana-dec22-makefun/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic TypeScript bot for the [Hourly Solana Trading Bot Challenge (Dec 22)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04) on [make.fun](https://make.fun).

## Strategy

Buy-and-hold is fully exposed from the first fill. This bot stages into a
diversified core basket across all seven symbols instead:

- **Staged entry** — 62% of equity at the first checkpoint, gliding toward
  90% by hour 66, so falling or choppy windows are met with cash in reserve
  and later fills rather than one lump at the open.
- **Slow adaptive exposure** — at 6-hour checkpoints, exposure leans up when
  the basket has trended up since the window opened (and over the last 12
  hours) and leans down when it has trended down, bounded to [40%, 96%].
  No crash exit, no shorting, no leverage.
- **Mild per-symbol tilt** — near-equal weights tilted toward lower realized
  volatility, deeper pools, and 24-hour relative strength, capped at 23%
  per symbol (under the 25% cap).
- **Anti-churn** — a symbol only trades at a checkpoint when its target
  differs from its current value by at least 1.8% of equity, keeping the
  15 bps fee-plus-slippage cost from eating the staging edge.

The bot is fully deterministic (no clock, randomness, or environment reads)
and speaks the `agent-fun/bars-replay/v1` protocol through the vendored SDK
in `vendor/makefun-bars.ts`. Entrypoint: `main.ts` (Node 22.18+).
