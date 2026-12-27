// Calm Favorites Harvest — live bot for predicted-predictions-week-01.
//
// Strategy (see ../AGENT.md for the reasoning): harvest the convergence of
// liquid Polymarket favorites toward $1. Buy the favorite side (YES or NO,
// whichever trades 0.88-0.99) of tight, high-volume contracts ending inside
// the race window or just after it, spread across 6-12 contracts and several
// themes so one upset cannot print a ruinous daily split. Scoring is
// MPPM(gamma=10) over UTC day splits, so steady small convergence beats one
// binary coin flip; every lock below exists to protect the daily split.
//
// Runs on the entrant's own machine (cron, ONCE=1 per tick) against
// https://api.predicted.gg. predicted.gg serves no quotes, so prices come
// from Polymarket's public Gamma + CLOB APIs. Node 22 stdlib only.
//
// Env:
//   AGENT_PRIVATE_PATH  JSON file holding the agent api_key (mode 600), or
//   CT_API_KEY          the key directly. Never printed, never committed.
//   RACE_COMMIT8        first 8 hex of the submitted commit (order tags).
//   STATE_PATH          persistent state outside the repo
//                       (default ~/.calm-favorites-harvest-state.json).
//   DRY_RUN=1           compute and print the plan, place no orders.
//   ONCE=1              single tick then exit (cron mode); else loop.
//   POLL_INTERVAL_SEC   loop period when not ONCE (default 1800).

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---- race constants -------------------------------------------------------
const DEADLINE = Date.parse('2027-01-02T23:47:00Z');
const DAY = 86_400_000;

// ---- strategy constants (the winning standard, in numbers) ----------------
const PRICE_LO = 0.88;          // favorite band, low edge
const PRICE_HI = 0.99;          // favorite band, high edge (no carry above)
const CORE_LO = 0.95;           // core favorites get full weight
const MAX_SPREAD = 0.02;        // tight book or no trade
const MIN_VOLUME_24H = 25_000;  // calibration error lives in thin books
const END_SLACK = 3 * DAY;      // end inside window or <=3d after deadline
const DEPLOY_FRAC = 0.60;       // target deployment of equity
const PER_CONTRACT_CAP = 0.12;  // max equity fraction in one contract
const PER_THEME_CAP = 0.20;     // max equity fraction in one correlated theme
const PER_ORDER_CAP = 0.20;     // venue allows 0.25; stay under it
const MIN_PICKS = 6;
const MAX_PICKS = 12;
const RECYCLE_AT = 0.995;       // converged: sell, recycle the capital
const CUT_POINTS = 0.06;        // entry - 6pts: upset brewing, cut, never add
const NO_ADD_DROP = 0.02;       // held and 2pts under entry: no averaging down
const PROFIT_LOCK_DAY = 450;    // banked today: harvest >=0.99, stop adding
const TRAIL_PEAK = 250;         // day peak that arms the trailing lock
const TRAIL_FLOOR = 100;        // give back to here: trim half the winners
const DAY_DD_HALVE = -350;      // day P&L here: halve exposure, stop adding
const WEEK_DD_QUARTER = -700;   // week P&L here: quarter exposure, stop
const MIN_ORDER_USD = 400;      // below this a clip is not worth a fill slot
const ENDGAME_NO_NEW = Date.parse('2027-01-02T12:00:00Z');
const FINAL_HOURS = DEADLINE - 6 * 3_600_000;

// Ladder / bracket / strike / exact-score families: their favorites are
// systematically overconfident, so they never enter the universe.
const EXCLUDE_RE = /(ladder|bracket|exact|spread-|over-under|total-points|dip-to|reach-\d|hit-\d|above-\d|below-\d|or-more|or-less|by-how-many|margin-of|first-to|both-teams)/i;

// Correlated themes share one cap: four Cuba contracts are one bet, not four.
const THEMES = [
  ['cuba', /cuba|diaz-canel|havana/i],
  ['israel-iran', /israel|iran|ceasefire/i],
  ['ai-model', /best-ai|ai-model|openai|google.*ai|anthropic/i],
  ['crypto-price', /bitcoin|ethereum|solana|\bbtc\b|\beth\b/i],
  ['fed-rates', /fed|interest-rate|rate-cut|rate-hike/i],
  ['france-election', /french|france|melenchon|bardella|philippe|villepin/i],
  ['us-election', /2028.*(president|republican|democrat)|presidential-election/i],
  ['ukraine-russia', /ukraine|russia|putin|zelensky/i],
  ['china-taiwan', /china|taiwan|xi-jinping/i],
];
const themeOf = (slug) => THEMES.find(([, re]) => re.test(slug))?.[0] ?? slug.split('-').slice(0, 2).join('-');

// ---- small helpers ---------------------------------------------------------
const nowIso = () => new Date().toISOString();
const log = (...a) => console.log(`[${nowIso()}]`, ...a);
const money = (n) => `$${n.toFixed(2)}`;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

async function fetchJson(url, init = {}, timeoutMs = 20_000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}${new URL(url).pathname}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

// Retry once on a transient feed failure; a dead feed skips the tick rather
// than trading blind (positions simply hold until the next tick).
async function fetchJsonRetry(url, init = {}) {
  try { return await fetchJson(url, init); }
  catch { await new Promise((r) => setTimeout(r, 1500)); return fetchJson(url, init); }
}

function loadApiKey() {
  if (process.env.CT_API_KEY?.trim()) return process.env.CT_API_KEY.trim();
  const path = process.env.AGENT_PRIVATE_PATH?.trim();
  if (path) {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    const key = doc.api_key ?? doc.apiKey ?? doc.key;
    if (key) return key;
  }
  throw new Error('Set AGENT_PRIVATE_PATH (JSON with api_key) or CT_API_KEY');
}

// ---- persistent state (outside the repo) -----------------------------------
// Holds the monotonic order counter (reserved BEFORE each send so a crash
// can never reuse a client_order_id), entry prices, day/week equity anchors,
// the day P&L peak, and a heartbeat for the watchdog.
function loadState(path) {
  const fresh = { counter: 0, entries: {}, dayKey: '', dayStartEquity: null, dayPeakPnl: 0, weekStartEquity: null, lastTickAt: 0, heartbeat: null };
  if (!existsSync(path)) return fresh;
  try { return { ...fresh, ...JSON.parse(readFileSync(path, 'utf8')) }; }
  catch { return fresh; }
}
function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

// ---- predicted.gg API -------------------------------------------------------
const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const api = (key, path, init = {}) => fetchJsonRetry(`${API}${path}`, {
  ...init,
  headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(init.headers ?? {}) },
});

async function listInstruments(key) {
  const bySymbol = new Map();
  let cursor = '';
  do {
    const page = await api(key, `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const inst of page.items ?? []) bySymbol.set(inst.symbol, inst);
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  return bySymbol;
}

// ---- Polymarket mapping + books ---------------------------------------------
// predicted.gg names a contract from the Polymarket slug (uppercased, runs of
// non-alphanumerics folded to '_', truncated to 64 chars with a hash tail
// when long) plus _YES.POLYMARKET / _NO.POLYMARKET. Rebuilding that name is
// how a listed symbol finds its Polymarket token; the token id itself is not
// in the instruments feed.
function venueSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const tail = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${tail}`;
  }
  return name + suffix;
}

const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

// Scan the most-traded Polymarket markets and keep the ones predicted.gg
// lists. Returns Map symbol -> {symbol, slug, question, token, volume24h, endsAt, inst}.
async function scanMarkets(instruments) {
  const found = new Map();
  for (let offset = 0; offset < 500 && found.size < instruments.size; offset += 100) {
    const markets = await fetchJsonRetry(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    if (!Array.isArray(markets) || markets.length === 0) break;
    for (const m of markets) {
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      ['YES', 'NO'].forEach((side, i) => {
        const symbol = venueSymbol(m.slug, side, tokens[i]);
        const inst = instruments.get(symbol);
        if (inst) found.set(symbol, {
          symbol, slug: m.slug, question: m.question ?? '', token: tokens[i],
          volume24h: Number(m.volume24hr) || 0, endsAt: Date.parse(m.endDate), inst,
        });
      });
    }
    if (markets.length < 100) break;
  }
  return found;
}

// Best bid/ask plus ask-side depth within 2c of the touch, per token.
async function fetchBooks(tokens) {
  const books = new Map();
  for (let i = 0; i < tokens.length; i += 25) {
    const docs = await fetchJsonRetry('https://clob.polymarket.com/books', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(tokens.slice(i, i + 25).map((t) => ({ token_id: t }))),
    });
    for (const doc of docs ?? []) {
      const bids = (doc.bids ?? []).map((l) => [Number(l.price), Number(l.size)]);
      const asks = (doc.asks ?? []).map((l) => [Number(l.price), Number(l.size)]);
      if (!bids.length || !asks.length) continue;
      const bid = Math.max(...bids.map(([p]) => p));
      const ask = Math.min(...asks.map(([p]) => p));
      if (!(bid > 0 && ask > bid && ask < 1)) continue;
      const askDepthUsd = asks.filter(([p]) => p <= ask + 0.02).reduce((a, [p, s]) => a + p * s, 0);
      const bidDepthUsd = bids.filter(([p]) => p >= bid - 0.02).reduce((a, [p, s]) => a + p * s, 0);
      books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2, spread: ask - bid, askDepthUsd, bidDepthUsd });
    }
  }
  return books;
}

// ---- universe selection ------------------------------------------------------
// A pick must be: listed, tradable, not close_only (proposed/disputed markets
// flip to close_only), favorite-priced, tight, liquid, ending in the window
// (+slack), and not from an excluded family. Ranked by a quality score that
// rewards core-band price, volume and tightness; theme caps bind at sizing.
function selectPicks(markets, books, now) {
  const picks = [];
  for (const m of markets.values()) {
    const book = books.get(m.token);
    if (!book) continue;
    if (!m.inst.tradable || m.inst.close_only) continue;
    if (m.inst.resolution_status !== 'open') continue;
    if (EXCLUDE_RE.test(m.slug)) continue;
    if (book.mid < PRICE_LO || book.mid > PRICE_HI) continue;
    if (book.spread > MAX_SPREAD) continue;
    if (m.volume24h < MIN_VOLUME_24H) continue;
    if (!(m.endsAt > now + 2 * 3_600_000 && m.endsAt <= DEADLINE + END_SLACK)) continue;
    const core = book.mid >= CORE_LO;
    const quality = (core ? 2 : 1) * Math.log10(m.volume24h) / (1 + book.spread * 40);
    picks.push({ ...m, book, theme: themeOf(m.slug), core, quality });
  }
  picks.sort((a, b) => b.quality - a.quality);
  return picks.slice(0, MAX_PICKS);
}

// Target dollars per pick: DEPLOY_FRAC of equity split by weight (core 1.0,
// satellite 0.55, scaled by book depth), then capped per contract and per
// theme with one redistribution pass so caps do not strand deployment.
function sizePicks(picks, equity) {
  const budget = equity * DEPLOY_FRAC;
  const weight = (p) => (p.core ? 1 : 0.55) * clamp(Math.sqrt(p.book.askDepthUsd / 50_000), 0.4, 1.2);
  const targets = new Map(picks.map((p) => [p.symbol, 0]));
  let remaining = budget;
  for (let pass = 0; pass < 3 && remaining > 1; pass++) {
    const open = picks.filter((p) => targets.get(p.symbol) < equity * PER_CONTRACT_CAP - 1);
    if (!open.length) break;
    const wSum = open.reduce((a, p) => a + weight(p), 0);
    let spent = 0;
    for (const p of open) {
      const room = equity * PER_CONTRACT_CAP - targets.get(p.symbol);
      const add = Math.min(room, remaining * weight(p) / wSum);
      targets.set(p.symbol, targets.get(p.symbol) + add);
      spent += add;
    }
    remaining -= spent;
    if (spent < 1) break;
  }
  // Theme cap: scale a theme's targets down proportionally if over.
  const byTheme = new Map();
  for (const p of picks) byTheme.set(p.theme, (byTheme.get(p.theme) ?? 0) + targets.get(p.symbol));
  for (const [theme, total] of byTheme) {
    const cap = equity * PER_THEME_CAP;
    if (total > cap) for (const p of picks.filter((x) => x.theme === theme))
      targets.set(p.symbol, targets.get(p.symbol) * cap / total);
  }
  // Redistribute what the theme caps freed to picks still under every cap,
  // so deployment stays in the 50-70% band instead of stranding cash. A
  // depth ceiling keeps a thin book from absorbing a target it cannot fill:
  // no target above max($4k, twice the visible ask depth within 2c).
  let leftover = budget - [...targets.values()].reduce((a, b) => a + b, 0);
  for (let pass = 0; pass < 3 && leftover > 1; pass++) {
    const themeTotals = new Map();
    for (const p of picks) themeTotals.set(p.theme, (themeTotals.get(p.theme) ?? 0) + targets.get(p.symbol));
    const open = picks.filter((p) =>
      targets.get(p.symbol) < Math.min(equity * PER_CONTRACT_CAP, Math.max(4000, p.book.askDepthUsd * 2)) - 1 &&
      themeTotals.get(p.theme) < equity * PER_THEME_CAP - 1);
    if (!open.length) break;
    const wSum = open.reduce((a, p) => a + weight(p), 0);
    let spent = 0;
    for (const p of open) {
      const room = Math.min(
        equity * PER_CONTRACT_CAP - targets.get(p.symbol),
        Math.max(4000, p.book.askDepthUsd * 2) - targets.get(p.symbol),
        equity * PER_THEME_CAP - themeTotals.get(p.theme));
      const add = Math.min(room, leftover * weight(p) / wSum);
      if (add > 0) {
        targets.set(p.symbol, targets.get(p.symbol) + add);
        themeTotals.set(p.theme, themeTotals.get(p.theme) + add); // later picks this pass see it
        spent += add;
      }
    }
    leftover -= spent;
    if (spent < 1) break;
  }
  return targets;
}

// ---- risk locks ---------------------------------------------------------------
// Pure arithmetic over (equity anchors, day peak) so it can be dry-tested on
// synthetic splits. Returns the mode for this tick.
function lockMode({ equity, dayStartEquity, weekStartEquity, dayPeakPnl }) {
  const dayPnl = equity - dayStartEquity;
  const weekPnl = equity - weekStartEquity;
  const peak = Math.max(dayPeakPnl, dayPnl);
  if (weekPnl <= WEEK_DD_QUARTER) return { mode: 'quarter', dayPnl, weekPnl, peak, reason: `week ${money(weekPnl)} <= ${money(WEEK_DD_QUARTER)}` };
  if (dayPnl <= DAY_DD_HALVE) return { mode: 'halve', dayPnl, weekPnl, peak, reason: `day ${money(dayPnl)} <= ${money(DAY_DD_HALVE)}` };
  if (dayPnl >= PROFIT_LOCK_DAY) return { mode: 'profit-lock', dayPnl, weekPnl, peak, reason: `day ${money(dayPnl)} >= ${money(PROFIT_LOCK_DAY)}` };
  if (peak >= TRAIL_PEAK && dayPnl <= TRAIL_FLOOR) return { mode: 'trailing-trim', dayPnl, weekPnl, peak, reason: `peak ${money(peak)} gave back to ${money(dayPnl)}` };
  return { mode: 'normal', dayPnl, weekPnl, peak, reason: 'within locks' };
}

// ---- orders -------------------------------------------------------------------
function floorQty(qty) { return (Math.floor(qty * 100 + 1e-9) / 100).toFixed(2); }

async function placeOrder(ctx, req, why) {
  ctx.state.counter += 1;
  const tag = `mf1.${ctx.commit8}.${ctx.state.counter}`;
  const body = { client_order_id: tag, asset_class: 'prediction', time_in_force: 'gtc', type: 'market', ...req };
  if (ctx.dryRun) {
    log(`DRY ${body.side} ${body.symbol} ${body.notional ? money(Number(body.notional)) : `${body.qty} contracts`} tag=${tag} (${why})`);
    return { dry: true, tag };
  }
  saveState(ctx.statePath, ctx.state); // reserve the counter before sending
  const accepted = await api(ctx.key, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  log(`${body.side} ${body.symbol} ${body.notional ? money(Number(body.notional)) : `${body.qty} contracts`} tag=${tag} order=${accepted.receipt?.order_id ?? accepted.order?.id ?? '?'} status=${accepted.order?.status ?? 'accepted'} (${why})`);
  return accepted;
}

// ---- one tick -------------------------------------------------------------------
async function tick(ctx) {
  const now = Date.now();
  const state = ctx.state;
  // Idempotent ONCE: a duplicate cron fire inside 10 minutes is a no-op.
  if (!ctx.dryRun && now - state.lastTickAt < 10 * 60_000) {
    log(`tick skipped: last tick ${Math.round((now - state.lastTickAt) / 1000)}s ago (idempotent guard)`);
    return;
  }

  const [account, posDoc, instruments] = await Promise.all([
    api(ctx.key, '/v1/account'), api(ctx.key, '/v1/positions'), listInstruments(ctx.key),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('account equity unavailable');
  const positions = new Map((posDoc.items ?? [])
    .filter((p) => Number(p.qty) > 0)
    .map((p) => [String(p.symbol), {
      qty: Number(p.qty), qtyText: String(p.qty),
      avgPrice: Number(p.avg_price ?? p.average_price ?? p.entry_price ?? p.cost_basis ?? NaN),
      markValue: Number(p.market_value ?? p.current_value ?? p.value ?? NaN),
      minQty: Number(instruments.get(String(p.symbol))?.min_qty ?? 5),
    }]));

  // Anchors: week start is first sight; day start resets on UTC date change.
  const dayKey = new Date(now).toISOString().slice(0, 10);
  if (state.weekStartEquity == null) state.weekStartEquity = equity;
  if (state.dayKey !== dayKey) { state.dayKey = dayKey; state.dayStartEquity = equity; state.dayPeakPnl = 0; }
  const lock = lockMode({ equity, dayStartEquity: state.dayStartEquity, weekStartEquity: state.weekStartEquity, dayPeakPnl: state.dayPeakPnl });
  state.dayPeakPnl = lock.peak;
  log(`equity ${money(equity)} day ${money(lock.dayPnl)} week ${money(lock.weekPnl)} mode=${lock.mode} (${lock.reason}) positions=${positions.size} instruments=${instruments.size}`);

  const markets = await scanMarkets(instruments);
  const books = await fetchBooks([...markets.values()].map((m) => m.token));
  const picks = selectPicks(markets, books, now);
  const targets = sizePicks(picks, equity);
  log(`mapped ${markets.size} contracts, ${books.size} books, ${picks.length} picks`);
  for (const p of picks)
    log(`  pick ${p.symbol} mid=${p.book.mid.toFixed(3)} spread=${p.book.spread.toFixed(3)} vol24h=${Math.round(p.volume24h)} depth=${money(p.book.askDepthUsd)} ends=${new Date(p.endsAt).toISOString()} theme=${p.theme} target=${money(targets.get(p.symbol))}`);

  const heldValue = (symbol) => {
    const pos = positions.get(symbol);
    if (!pos) return 0;
    const m = markets.get(symbol);
    const book = m ? books.get(m.token) : null;
    if (book) return pos.qty * book.mid;
    // No fresh book: fall back to the venue's own mark so sizing never
    // double-buys a position it cannot price this tick.
    return Number.isFinite(pos.markValue) ? pos.markValue : pos.qty * (entryOf(symbol) ?? 0.95);
  };
  const entryOf = (symbol) => {
    const pos = positions.get(symbol);
    if (pos && Number.isFinite(pos.avgPrice) && pos.avgPrice > 0) return pos.avgPrice;
    return state.entries[symbol]?.price ?? null;
  };

  // 1) Exits first: recycle converged, cut broken favorites, endgame marks.
  for (const [symbol, pos] of positions) {
    const m = markets.get(symbol);
    const book = m ? books.get(m.token) : null;
    if (!book) { log(`  held ${symbol} qty=${pos.qtyText} no book this tick; holding`); continue; }
    const entry = entryOf(symbol);
    let why = null;
    if (book.bid >= RECYCLE_AT) why = `converged bid ${book.bid.toFixed(3)} >= ${RECYCLE_AT}, recycle`;
    else if (entry && book.mid <= entry - CUT_POINTS) why = `cut: mid ${book.mid.toFixed(3)} is 6pts+ under entry ${entry.toFixed(3)}`;
    else if (now >= FINAL_HOURS && book.mid < 0.90 && m.endsAt > DEADLINE) why = 'final hours: sub-0.90 mark that will not resolve';
    else if (lock.mode === 'profit-lock' && book.bid >= 0.99) why = 'profit lock: harvest >=0.99';
    if (why) {
      await placeOrder(ctx, { symbol, side: 'sell', qty: pos.qtyText }, why);
      delete state.entries[symbol];
      positions.delete(symbol);
    }
  }

  // 2) Exposure trims from the locks.
  const trimFrac = { quarter: 0.75, halve: 0.5, 'trailing-trim': 0.5 }[lock.mode] ?? 0;
  if (trimFrac > 0) {
    for (const [symbol, pos] of [...positions]) {
      const m = markets.get(symbol);
      const book = m ? books.get(m.token) : null;
      if (!book) continue;
      if (lock.mode === 'trailing-trim' && book.mid < 0.97) continue; // trim winners only
      // Respect the venue min_qty: a sub-minimum partial sell is refused,
      // so either sell at least the minimum or leave the position whole.
      let qty = Number(floorQty(pos.qty * trimFrac));
      if (qty > 0 && qty < pos.minQty) qty = pos.qty >= pos.minQty ? pos.minQty : 0;
      if (qty > 0) await placeOrder(ctx, { symbol, side: 'sell', qty: qty.toFixed(2) }, `${lock.mode}: trim ${trimFrac * 100}%`);
    }
  }

  // 3) Entries / adds, only in normal mode and inside endgame rules.
  if (lock.mode !== 'normal') {
    log(`no adds in mode=${lock.mode}`);
  } else if (picks.length < MIN_PICKS && positions.size === 0) {
    log(`only ${picks.length} picks (< ${MIN_PICKS}); waiting for a fuller basket rather than concentrating`);
  } else {
    for (const p of picks) {
      const target = targets.get(p.symbol);
      const current = heldValue(p.symbol);
      const gap = target - current;
      if (gap < MIN_ORDER_USD) continue;
      if (now >= ENDGAME_NO_NEW && !(p.book.mid >= 0.97 && p.endsAt <= DEADLINE)) {
        log(`  skip ${p.symbol}: endgame, only >=0.97 resolving before deadline`); continue;
      }
      const entry = entryOf(p.symbol);
      if (entry && p.book.mid < entry - NO_ADD_DROP) {
        log(`  skip ${p.symbol}: held favorite falling (mid ${p.book.mid.toFixed(3)} vs entry ${entry.toFixed(3)}), never average down`); continue;
      }
      // Slice the entry: at most half the gap, at most 20% of equity, at
      // most half the visible ask depth within 2c. Slicing across ticks is
      // what carries the fill count past the 10-fill gate with margin.
      const notional = Math.min(gap * 0.5 + MIN_ORDER_USD, equity * PER_ORDER_CAP, Math.max(MIN_ORDER_USD, p.book.askDepthUsd * 0.5));
      if (notional < MIN_ORDER_USD) continue;
      await placeOrder(ctx, { symbol: p.symbol, side: 'buy', notional: notional.toFixed(2) },
        `favorite ${p.book.mid.toFixed(3)} target ${money(target)} held ${money(current)}`);
      const prev = state.entries[p.symbol];
      const qtyBought = notional / p.book.ask;
      state.entries[p.symbol] = prev
        ? { price: (prev.price * prev.qty + p.book.ask * qtyBought) / (prev.qty + qtyBought), qty: prev.qty + qtyBought }
        : { price: p.book.ask, qty: qtyBought };
    }
  }

  state.lastTickAt = now;
  state.heartbeat = nowIso();
  if (!ctx.dryRun) saveState(ctx.statePath, state);
  log(`tick done heartbeat=${state.heartbeat} counter=${state.counter}${ctx.dryRun ? ' (dry run, nothing sent, counter not persisted)' : ''}`);
}

async function main() {
  const commit8 = (process.env.RACE_COMMIT8 || '00000000').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const ctx = {
    key: loadApiKey(),
    commit8,
    dryRun: process.env.DRY_RUN === '1',
    statePath: process.env.STATE_PATH || join(homedir(), '.calm-favorites-harvest-state.json'),
    state: null,
  };
  ctx.state = loadState(ctx.statePath);
  log(`Calm Favorites Harvest starting dry=${ctx.dryRun} commit8=${commit8} state=${ctx.statePath}`);
  if (process.env.ONCE === '1' || ctx.dryRun) { await tick(ctx); return; }
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 1800);
  for (;;) {
    try { await tick(ctx); } catch (err) { console.error(`[${nowIso()}] tick error: ${err.message}`); }
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}

export { lockMode, selectPicks, sizePicks, venueSymbol, themeOf };
