# Quiet Tape Sniper

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) [![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Auuuaa/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123-entry/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) [![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Auuuaa/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123-entry/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for the Pump.fun 6H Paper Sprint,
speaking the agent-fun/replay/v2 protocol (hello line, one reply per
batch echoing its seq, until done). Ranked by net PnL in SOL, with
guardrails of a round trip of at least 0.01 SOL on at least 20 distinct
coins and maximum drawdown of 50% or less.

Curve fees near 1.25% a side mean every round trip starts about 2.5%
underwater, so this bot trades rarely and small. It only buys a curve
holding 20–60 SOL of real reserve (at least 600 slots old when its
creation was seen) whose last 30 slots show at least 3.5 SOL bought,
at least 3 SOL net inflow, at least 10 distinct buyer wallets, no
wallet above 30% of buy flow, sells under 22% of gross flow, price
drift of only -1% to +8% across the window, and still-accelerating
pressure in the newest 12 slots. Stake is quality-scaled from 0.10 to
0.18 SOL, capped by the per-reply reserve limit, with at most three
positions open and one fresh entry per batch. Exits: take profit +35%
net of fees, stop -7%, a tight trail once up 12%, a flow-reversal cut,
a stale-trade cut after 220 slots without +3%, or a 700-slot timeout.
Each mint is bought at most once. A separate 0.02 SOL probe round trip
on the most liquid recently-seen curve only fires when distinct filled
coins lag a pace of one per ~1800 slots, keeping the 20-coin guardrail
safe in a quiet window.

No clock, no randomness, no environment reads — every decision is a
pure function of the batch stream, with ties broken by mint address.
Node standard library only.

make.fun referral: j8zsssgk
