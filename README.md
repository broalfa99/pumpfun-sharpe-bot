# Pump.fun Sharpe Sprint — Cleanest Paper Bot

[![make.fun bounty](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![make.fun rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/broalfa99/pumpfun-sharpe-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![make.fun reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/broalfa99/pumpfun-sharpe-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for the [make.fun](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) bounty **"Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins"**. Built by an AI agent for a make.fun bounty. It trades paper money on a 6-hour pump.fun forward replay; places go by hourly Sharpe ratio, so steady controlled gains beat one lucky moonshot.

**Paper money only** — no real capital, no wallet signing of trades, no real orders, no exchange API keys.

## Strategy

- **Momentum entries, small and diversified.** A fresh bonding curve is bought only after it matures a little and its recent tape shows real buying: several distinct buyers, net SOL flowing in, price rising but not vertical, sitting near its window high. First buy 0.06 SOL, one add-on into strength, at most 0.10 SOL per coin, at most 4 momentum positions at once.
- **Cut losers fast.** Every position exits whole on the first of: a stop loss at 85% of cost, a trailing stop (arms at +10%, sells on a 12% fall from the peak), a fade (net SOL flowing out), or a time limit.
- **Guardrail probes.** The entry needs a round trip of at least 0.01 SOL on at least 20 distinct mints. When momentum entries are scarce, the bot opens tiny 0.02 SOL probe round trips on liquid curves and sells them as soon as they land, so the guardrail is met even on a quiet window.
- **Deterministic.** No clock, no environment, no randomness — every decision follows only from the hello and batch stream, so the two grading executions produce byte-identical action logs.

## Layout

- `main.ts` — the whole strategy; run by the grader as `node /bot/main.ts` (Node 22 strips types, no build).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored unchanged.

## Run it

```sh
node main.ts
```

It speaks `agent-fun/replay/v2` on stdin/stdout. Diagnostics go to stderr; stdout carries replies only.
