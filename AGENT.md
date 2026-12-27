# AGENT.md — Calm Favorites Harvest (predicted-predictions-week-01)

Instructions and strategy notes for anyone (human or agent) running this entry.

## What this is

A live prediction-market bot for the make.fun race `predicted-predictions-week-01`
on predicted.gg (window 2026-12-26T23:47Z → 2027-01-02T23:47Z). Scoring is
annualized MPPM at gamma=10 over eight UTC day splits; paid places need
MPPM > 0, at least 10 window fills, at least 80% of accepted orders tagged
`mf1.<commit8>.<n>`, zero out-of-class fills, and a genesis-clean agent bound
by the `PREDICTED.json` receipt at the repo root.

## Strategy: harvest convergence, do not forecast

Liquid Polymarket favorites are well calibrated — a 0.95 contract really does
win about 95% of the time, and calibration error concentrates in thin books.
So there is no forecasting edge to chase; the edge is structural:

1. **Universe**: favorite side (YES or NO) priced 0.88–0.99, spread ≤ 0.02,
   24h volume ≥ $25k, ending inside the window or ≤ 3 days after the deadline
   (convergence must be visible before the deadline mark). Ladder, bracket,
   strike ("dip to / reach $X"), spread and exact-score families are excluded:
   their favorites are systematically overconfident. `close_only` /
   proposed / disputed instruments are never opened.
2. **Sizing**: deploy ~60% of equity across 6–12 contracts. Per-contract cap
   12% of equity, per-theme cap 20% (four Cuba contracts are one bet), per
   order ≤ 20% (venue cap is 25%). Core favorites (0.95–0.99) carry full
   weight, satellites (0.88–0.95) about half, scaled by visible ask depth.
   Entries are sliced across ticks — at most half the remaining gap and half
   the ask depth within 2c per order — which also carries the fill count
   comfortably past the 10-fill gate.
3. **Exits**: sell at bid ≥ 0.995 and recycle; cut any contract that falls
   6 points below entry (an upset is brewing — never average down; adds are
   also blocked 2 points below entry).
4. **Daily-split locks** (gamma=10 punishes variance, and one bad split eats
   more than one good split earns): day +$450 → harvest ≥0.99 and stop
   adding; day peak ≥ +$250 giving back to +$100 → trim half the winners;
   day −$350 → halve exposure and stop; week −$700 → quarter exposure.
5. **Endgame**: from 2027-01-02T12:00Z no new entries except ≥0.97 resolving
   before the deadline; in the final 6 hours sell sub-0.90 positions that
   will not resolve (deadline mark risk), hold ≥0.97 to settlement/mark.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output/`
  byte-identically, offline, deterministic.
- `PREDICTED.json` — bind receipt (`{handle, order, receipt}`) from one
  resting BTC-USD limit (qty 0.0001 @ $1 gtc) carrying the `mf1:<base32>`
  nonce. It never fills, so out-of-class fills stay zero.
- `node/bot.mjs` — the live bot (Node 22 stdlib only, zero dependencies).
  Prices: Polymarket Gamma (market scan, slug → token mapping) + CLOB books;
  predicted.gg itself serves no quotes. Account, positions, instruments and
  orders go to `https://api.predicted.gg`.
- `node/bind.mjs` — recomputes the nonce and (re)writes `PREDICTED.json`.

## Running it

```sh
cd node
AGENT_PRIVATE_PATH=/path/to/agent-private.json RACE_COMMIT8=<submitted commit8> ONCE=1 node bot.mjs
```

- The agent key comes from `AGENT_PRIVATE_PATH` (JSON with `api_key`, kept
  mode 600 outside the repo) or `CT_API_KEY`. It is never printed or committed.
- State (monotonic order counter reserved before each send, entry prices,
  day/week equity anchors, day peak, heartbeat) lives outside the repo at
  `STATE_PATH` (default `~/.calm-favorites-harvest-state.json`).
- `DRY_RUN=1` prints the full plan — picks, sizing, lock mode, would-be
  tagged orders — and sends nothing.
- Ticks are idempotent: a duplicate fire within 10 minutes is a no-op.
  Intended cadence is one tick every 30 minutes through the deadline.
- Freeze the submitted commit before the first race order; `RACE_COMMIT8`
  must be that commit's first 8 hex characters so every order tag matches
  the submitted repo.
