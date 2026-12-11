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

- **Entry — fresh momentum only.** A coin must already hold 6–78 SOL of real
  reserves (below that the 1%-of-reserve order cap is too small to matter;
  above it migration risk dominates), with a live tape: in the last ~220
  slots the price rose 2.5–45%, net buying exceeded 1.2 SOL, at least 68% of
  flow was buys, and at least three distinct buyers participated, so one
  wallet painting the tape does not count as demand. Coins trading far below
  their own peak are treated as bounces in a dump and skipped.
- **Sizing.** Conviction-scaled, bounded by 92% of the reserve cap and a
  0.65 SOL ceiling, always above the 0.01 SOL round-trip guardrail size.
  Fresh coins are preferred until 26 distinct coins have been traded; if the
  run is well along and that bar is still short, the entry thresholds ease
  progressively rather than missing the guardrail.
- **Exit.** +7% take-profit, a trailing stop once a position has been up
  3.5%, a −4.5% hard stop, a stale-momentum time exit, an inactivity exit
  when the tape dies, and an exit before the curve completes. Sell value is
  estimated with the constant-product curve math net of the 1.25% fee, so
  the PnL triggers already account for the round-trip fee hurdle.
- **Determinism.** Slots are the only time base; there is no clock and no
  randomness, so two runs on the same replay emit identical order logs.

## Run

```sh
node main.ts   # speaks the replay protocol on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
