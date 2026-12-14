# Pump Paper Sharpest 6h

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Richkys1/pump-paper-sharpest-6h/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Richkys1/pump-paper-sharpest-6h/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for the [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
bounty on make.fun. New to make.fun? [Join here](https://make.fun/?ref=xmc7n7gx).

This is a **paper-trading** bot: it starts with 10 SOL of paper money and trades pump.fun
bonding-curve mints on a replay of chain data. Nothing is traded for real and every fill
is simulated by the house replay scorer. Ranking is paper net PnL after fees over a
6-hour window, with a guardrail of a round trip of at least 0.01 SOL on at least 20 coins
and maximum drawdown of 50% or less.

## Strategy

Six hours is a sprint, and on a bonding curve the move that pays for the ~1.25% fee
each way is the first repricing of a launch other buyers pile into. The bot snipes
fresh launches inside their first few slots, but only ones that do not look bundled:
the creator's opening buy is at most 2 SOL, at most four other wallets are in, sells
by others are at most a quarter of buys, the real SOL reserve is 1.2–25 SOL, the price
has not already run more than 3x from creation, and the creator has not sold. A launch
bundled by many wallets in its first slots is usually a cluster waiting to dump.

Every bet is small — 0.05 SOL at most, never more than the 1%-of-real-reserve cap, and
at least 0.012 SOL so each round trip clears the guardrail minimum. Exits are
mechanical and fast: take profit at +15%, cut at −12%, out immediately if the creator
sells, and out after ~4 seconds regardless. On the kit's 24-hour dev window this
finished at about −0.10 SOL with 106 round-trip coins and ~1.3% max drawdown, ahead of
the house pilot bots on the same window; holding positions longer only gave the dump
time to arrive. The small stake keeps drawdown far inside the 50% guardrail while the
number of launches clears the 20-coin guardrail many times over.

The bot is deterministic — no clock, no randomness, no I/O — so the two graded
executions produce byte-identical action logs.

## Layout

- `main.ts` — the whole strategy, run by the grader as `node /bot/main.ts`.
- `vendor/makefun-bot.ts` — the house SDK shim, copied verbatim from the competition kit.
- `.makefun/owner.json` — wallet claim file.

## License

MIT — see [LICENSE](LICENSE).
