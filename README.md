# pump-sprint-dec14-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/verrydimah-cpu/pump-sprint-dec14-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/verrydimah-cpu/pump-sprint-dec14-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` template
(Pump.fun 6H Paper Sprint, Dec 14). Paper money only; no real funds are traded.

Earlier pump.fun replay windows measured the same lesson repeatedly: chasing
strength is toxic at two-slot fill latency, because the fill lands after the
move, while a bot that barely trades only loses a little. This bot therefore
puts capital preservation first and trades selectively:

- **Dip buys** on well-funded curves (real reserve at least 30 SOL) trading
  30-65% below a recent peak, only while at least four buys from three distinct
  buyers stepped in over the last 200 slots and price is already bouncing off
  its short-term low. Stake scales with pullback depth and buy flow
  (about 0.09-0.25 SOL, always within the 1%-of-reserve order cap).
- **Survivor entries** in coins still active and well-funded long after launch,
  which have outlived the usual dump.
- **Guardrail probes**: minimum-size (0.011 SOL) round trips on the most liquid
  curves, sold as soon as they land, paced to clear the 20-coin round-trip bar
  well before the 6-hour window ends, without forcing bad main entries.

Exits are take-profit (+20%), stop-loss (-9%), a trailing give-back once well
in profit, an early bank when a solid gain's tape turns negative, a time stop,
and a staleness stop. Buy slippage is tight (150 bps) so an entry whose price
already ran during the latency is refused; sell slippage is wide so exits
always fill. The bot is fully deterministic: no clock, no randomness, no
network — identical input produces byte-identical orders.

## Run it

Requires Node 22.18 or later (the grader runs Node 22.23.4). The bot speaks the
`agent-fun/replay/v2` protocol on stdin/stdout: it reads the `hello` message
and one `batch` per slot, and replies with its `orders` for that batch.

```sh
node main.ts
```

To grade it locally against the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process --worktree
```
