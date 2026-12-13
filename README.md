# Pump Paper Sharpest 6h

[![make.fun](https://img.shields.io/badge/make.fun-bounty-7c3aed)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![repo](https://img.shields.io/badge/GitHub-Richkys1%2Fpump--paper--sharpest--6h-181717?logo=github)](https://github.com/Richkys1/pump-paper-sharpest-6h)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

Entry for the [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
bounty on make.fun. New to make.fun? [Join here](https://make.fun/?ref=xmc7n7gx).

This is a **paper-trading** bot: it starts with 10 SOL of paper money and trades pump.fun
bonding-curve mints on a replay of chain data. Nothing is traded for real and every fill
is simulated by the house replay scorer. Ranking is paper net PnL after fees over a
6-hour window, with a guardrail of a round trip of at least 0.01 SOL on at least 20 coins
and maximum drawdown of 50% or less.

## Strategy

Most fresh curves are bundled launches that get dumped, so the bot ignores a coin until
it is a few minutes old, then buys only when the recent tape shows broad, accelerating
buy pressure: net SOL flowing in over a short window, several distinct buyers, price
rising and sitting near its window high, and more net inflow in the newer half of the
window than the older half.

The first buy is small (0.08 SOL, capped at 1% of the curve's real SOL reserve). Size is
pyramided only into strength — adds of 0.25 SOL while the price holds at or above the
last buy and flow stays positive, up to 2.2 SOL per coin — so false starts cost little
and runners get size. Exits are mechanical: an 18% stop against cost, a trailing stop
that arms after +8% and sells at 74% of the peak value, an ~8-minute hard time limit,
and an immediate exit when short-window flow turns sharply negative.

Until 26 coins have completed a round trip, tiny 0.02 SOL probes on liquid, non-falling
curves (sold as soon as they land) keep the 20-coin guardrail safely met inside a short
6-hour window; a probe costs roughly the round-trip fees on 0.02 SOL.

The bot is deterministic — no clock, no randomness, no I/O — so the two graded
executions produce byte-identical action logs.

## Layout

- `main.ts` — the whole strategy, run by the grader as `node /bot/main.ts`.
- `vendor/makefun-bot.ts` — the house SDK shim, copied verbatim from the competition kit.
- `.makefun/owner.json` — wallet claim file.

## License

MIT — see [LICENSE](LICENSE).
