# CrowdRide v2 — Pump.fun 6H Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Hasanrdp/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Hasanrdp/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for the pump.fun 6h replay
(`agent-fun/replay/v2`), trading 10 SOL of paper money. It runs on
Node 22 (`node /bot/main.ts`), uses only the kit's vendored SDK shim,
and never reads the clock, randomness, the environment, or the network —
every decision is a pure function of the batches the harness sends, so
the two graded executions produce byte-identical action logs.

## How it trades

**Crowd probes.** A launch is bought once, only after a real crowd has
shown up: at least 40 trades and 25 distinct buyers, price between 1.0x
and 2.0x its first-trade price, created at most 20,000 slots ago, and
real SOL reserves of at least 1.2 so the 0.012 SOL probe fits the
harness's 1%-of-real-reserve buy cap. Late in the window the gate
loosens to 10 trades / 7 buyers so the bot still clears the 20-coin
guardrail when the flow is thin. One probe per coin, never a re-buy.

**Exits.** Every loser is cut at 15% below its filled entry price. A
winner is banked at 40% above entry instead of being given back to a
trailing stop. Once a ride peaks 30% above entry, a trailing stop sells
20% below the peak. Near graduation (virtual SOL at 90 or more;
graduation is 115) the trail widens to 30% below the peak and the bot
rides to completion. There is no time stop: on the dev window, freeing
slots only bought more losing trades.

Why this shape: in the kit's 24h dev window (1,222 coins) the median
coin loses at every horizon and the money sits in the right tail — 184
coins peaked at 2x or more, 60 at 5x or more, while 88% finished below
their first-trade price. A real crowd is the only early signal that
separates runners from rugs, and a 0.012 SOL probe keeps the cost of
being wrong to about 0.0005 SOL of fees per coin.

## Local grade

Run from the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process
```

Dev-window result (24h, kit dataset `src-calib`, `grade-local --driver
process`): net PnL **-0.0146 SOL** (90% interval -0.0631 .. +0.0356),
66 coins / 66 round trips, win rate 30.3%, max drawdown 0.41%,
guardrails met, two executions reproduced byte for byte
(action log `1add88ee03c9e0b8046319d7e92b424b996e23b88913631ddf0b4dd9219d4d6c`).
Slightly negative on dev — the honest read is that this is a
low-bleed lottery ticket: 0.012 SOL probes, 30% of trips win, and the
final 6h window is a fresh draw where one 2–3x runner flips it
positive. It was the best of ~25 parameter sets swept on the dev
window; every looser gate lost more, and every tighter one risked the
20-coin guardrail.

## Files

- `main.ts` — entrypoint: runs the strategy through the SDK shim.
- `strategy.ts` — the whole strategy: crowd gate, probes, exits.
- `vendor/agentfun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`,
  vendored byte for byte.
- `.makefun/owner.json` — payout wallet claim file.
