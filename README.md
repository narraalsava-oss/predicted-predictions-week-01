# predicted-predictions-week-01

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/narraalsava-oss/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/narraalsava-oss/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Calm Favorites Harvest: a live prediction-market bot for predicted.gg that
harvests the convergence of liquid Polymarket favorites (0.88–0.99, tight
books, high volume, ending inside the race window) toward $1, sized across
6–12 contracts with per-contract and per-theme caps, sliced entries, and
daily profit/trailing/drawdown locks tuned for MPPM(gamma=10). See
[AGENT.md](AGENT.md) for the full strategy.

## Run it

```sh
cd node
AGENT_PRIVATE_PATH=/path/to/agent-private.json RACE_COMMIT8=<submitted commit8> DRY_RUN=1 ONCE=1 node bot.mjs
# live tick (cron every 30 minutes):
AGENT_PRIVATE_PATH=/path/to/agent-private.json RACE_COMMIT8=<submitted commit8> ONCE=1 node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=gfeqjfrp&utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
