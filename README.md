# Hourly Solana Trading Bot — Barbell Momentum

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Nghyuu/hourly-solana-dec23-entry-1/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Nghyuu/hourly-solana-dec23-entry-1/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript trading bot for the
[Hourly Solana Trading Bot Challenge (Dec 23)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
on make.fun. It trades hourly bars across FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF under the `agent-fun/bars-replay/v1` protocol.

## Strategy

The book is split into two sleeves:

- **Core sleeve (~50%)** — an equal-weight basket of the whole universe, so
  a broad rally is never missed entirely. Its size breathes with the
  universe's trailing 24h trend, shrinking in a falling market.
- **Satellite sleeve (~50%)** — concentrated in the top-3 symbols by
  volatility-scaled cross-sectional momentum (blended 6h/12h/24h log returns
  divided by realised hourly volatility), sized inversely to volatility.
  It holds only positive-momentum symbols, and its exposure is gated by the
  universe's 12h trend, so in a broad sell-off it parks in cash.

A drawdown brake cuts both sleeves when equity falls 2.5% / 5% below its
peak. Rebalancing runs every 12 bars behind a no-trade band, keeping fee,
slippage and pool-impact drag small. Per-symbol weight is capped at 24%,
inside the 25% harness cap. No shorts, no leverage, no randomness, no clock
or environment reads: two runs produce byte-identical replies.

## Run

Requires Node.js 22.18 or newer (standard library only, nothing to install):

```sh
node main.ts
```

The bot reads `hello` / `batch` / `done` JSON lines on stdin and writes one
`reply` JSON line per batch on stdout, per the bars-replay/v1 protocol.

## License

MIT — see [LICENSE](LICENSE).
