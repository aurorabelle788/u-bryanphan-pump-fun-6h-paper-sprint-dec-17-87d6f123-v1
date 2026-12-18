[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/aurorabelle788/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123-v1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/aurorabelle788/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123-v1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
# u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123-v1

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
protocol (`main.ts`, Node 22, no dependencies): 10 SOL of paper money,
at most 5 open positions, every buy capped at 1% of the curve's real SOL
reserve, ranked by net PnL after all fees on a live 6-hour replay.

## Strategy

Two sleeves plus a guardrail probe:

- **Floor.** A pump.fun bonding curve cannot trade below its launch
  price, so a young coin still near launch has bounded downside and
  multi-x upside. The bot buys those only when the tape confirms demand:
  at least 11 distinct buyers in 30 seconds, buys dominating volume, net
  SOL flowing in, and the creator in for at least 0.4 SOL and not sold.
- **Dip.** A mature curve holding at least 3 SOL that has fallen
  30–55% below its recent high while buyers step back in tends to bounce
  part of the way; the bot buys that dip and sells into the rebound.
- **Probe.** Tiny 0.03 SOL trades that only run when the round-trip
  pace would otherwise risk the 20-coin guardrail.

Winners are pyramided with up to 4 add-on buys while flow stays strong,
since the 1%-of-reserve order cap makes first fills tiny. Exits are
take-profit, stop-loss, a trailing stop once up 22%, a creator-sell exit
on floor coins, and time stops. Profit-taking exits are zero-slippage
limit sells — they fill only if the price holds through the latency
window and are otherwise rejected for free and retried; protective exits
are market orders.

No clock, no randomness, no network: time comes from the replay's own
event timestamps, so two executions produce identical action logs.
