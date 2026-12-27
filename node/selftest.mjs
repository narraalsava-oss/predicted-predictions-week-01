// Offline checks for the lock arithmetic, bind nonce shape and sizing caps.
// Run: node selftest.mjs   (no network, no keys, exits non-zero on failure)
import assert from 'node:assert';
import { lockMode, sizePicks } from './bot.mjs';
import { bindNonce } from './bind.mjs';

const base = { equity: 100_000, dayStartEquity: 100_000, weekStartEquity: 100_000, dayPeakPnl: 0 };
assert.equal(lockMode(base).mode, 'normal');
assert.equal(lockMode({ ...base, equity: 100_460 }).mode, 'profit-lock');
assert.equal(lockMode({ ...base, equity: 100_090, dayPeakPnl: 300 }).mode, 'trailing-trim');
assert.equal(lockMode({ ...base, equity: 100_200, dayPeakPnl: 300 }).mode, 'normal');
assert.equal(lockMode({ ...base, equity: 99_640 }).mode, 'halve');
assert.equal(lockMode({ ...base, equity: 99_200, weekStartEquity: 100_000, dayStartEquity: 99_200 }).mode, 'quarter');
// A bad week outranks a good day; a bad day outranks the trailing trim.
assert.equal(lockMode({ ...base, equity: 100_500, weekStartEquity: 101_300 }).mode, 'quarter');

const nonce = bindNonce('predicted-predictions-week-01', 'acct-1', 'agt_example');
assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
assert.equal(nonce, bindNonce('predicted-predictions-week-01', 'acct-1', 'agt_example'), 'nonce is deterministic');
assert.notEqual(nonce, bindNonce('predicted-predictions-week-01', 'acct-2', 'agt_example'));

// Sizing: caps hold even when one theme dominates the basket.
const pick = (symbol, theme, core, depth) => ({ symbol, theme, core, book: { askDepthUsd: depth } });
const picks = [
  pick('A', 'cuba', true, 90_000), pick('B', 'cuba', true, 90_000),
  pick('C', 'cuba', false, 90_000), pick('D', 'cuba', false, 90_000),
  pick('E', 'ai', false, 3_000), pick('F', 'ai', false, 3_000),
  pick('G', 'israel', true, 90_000), pick('H', 'israel', false, 90_000),
];
const targets = sizePicks(picks, 100_000);
const total = [...targets.values()].reduce((a, b) => a + b, 0);
for (const [symbol, t] of targets) assert.ok(t <= 12_000 + 1e-6, `${symbol} over per-contract cap: ${t}`);
const themeTotal = (theme) => picks.filter((p) => p.theme === theme).reduce((a, p) => a + targets.get(p.symbol), 0);
assert.ok(themeTotal('cuba') <= 20_000 + 1e-6, `cuba theme over cap: ${themeTotal('cuba')}`);
assert.ok(themeTotal('israel') <= 20_000 + 1e-6, `israel theme over cap: ${themeTotal('israel')}`);
assert.ok(total >= 50_000 && total <= 60_000 + 1e-6, `deployment ${total} outside 50-60% for this basket`);

console.log(`selftest ok: locks, nonce ${nonce}, deployment $${total.toFixed(2)}`);
