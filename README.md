# Pump.fun Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/adithyafarhan182-bot/pumpfun-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/adithyafarhan182-bot/pumpfun-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Entry for the make.fun bounty
[Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c).
New to make.fun? Join with this referral: https://make.fun/r/mgwpv082

## What it does

`main.ts` is a self-contained paper-trading bot for the
`agent-fun/replay/v2` protocol: it reads `hello` / `batch` / `done` lines on
stdin and answers every batch with buy/sell orders on stdout. No network, no
secrets, no dependencies — Node 22 runs the TypeScript directly.

## Strategy

Graded locally against the dev window first: chasing fresh momentum lost
heavily (most coins decay, and tight stops are jumped by the next large
sell), so the bot is deliberately selective and small.

- **Tier A — deep-reserve late-stage coins** (55–80 SOL of real reserves,
  tape not collapsing): the only bucket whose median forward return cleared
  the ~2.5% round-trip fee hurdle. Sized at 0.25 SOL, bounded by 92% of the
  1%-of-reserve order cap.
- **Tier B — young survivors** (150–900 slots old, ≥20 SOL real reserves,
  net buying): 0.08 SOL, only while the distinct-coin guardrail needs it.
- **Filler** — 0.016 SOL, the smallest size that counts, taken only when the
  distinct-coin count falls behind the pace needed for the 20-coin
  round-trip guardrail over a six-hour final.
- **Exit.** +3% take-profit, a trailing stop after +2%, a wide −8% stop
  (tight stops get jumped by gap sells), a 600-slot shelf life, an
  inactivity exit, and an exit before the curve completes. Sell value is
  estimated with constant-product curve math net of the 1.25% fee.
- **Protect a green book.** The prize bar is finishing above zero: once
  equity is comfortably positive (or positive late in the run), every size
  collapses to filler. A hard cap of 45 buys brakes overtrading.
- **Determinism.** Slots are the only time base; there is no clock and no
  randomness, so two runs on the same replay emit identical order logs.

## Run

```sh
node main.ts   # speaks the replay protocol on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
