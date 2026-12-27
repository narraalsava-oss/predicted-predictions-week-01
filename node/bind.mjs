// Bind-by-receipt for predicted-predictions-week-01.
//
// Computes the deterministic nonce from (slug, make.fun account id, agent
// id), places one resting BTC-USD limit buy that can never fill (qty 0.0001
// at $1, gtc — BTC trades around the clock and never resolves, so the bind
// adds no fill and out_of_class_fills stays 0), and writes PREDICTED.json
// {handle, order, receipt} at the repo root.
//
// Env (keys are read in-process only, never printed or committed):
//   AGENT_PRIVATE_PATH   JSON with the agent api_key/handle/agent_id, or
//   CT_API_KEY + PREDICTED_AGENT_HANDLE + PREDICTED_AGENT_ID
//   MAKEFUN_ACCOUNT_ID   make.fun account id; if unset, read from
//                        ~/.makefun/credentials (user_id) and verified
//                        against GET https://make.fun/api/me when possible.
//   COMPETITION_SLUG     default predicted-predictions-week-01
//   PREDICTED_OUT        default ../PREDICTED.json

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

// Lowercase unpadded RFC 4648 base32.
export function base32Lower(bytes) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  return `mf1:${base32Lower(createHash('sha256').update(preimage, 'utf8').digest()).slice(0, 40)}`;
}

function agentCreds() {
  if (process.env.AGENT_PRIVATE_PATH) {
    const doc = JSON.parse(readFileSync(process.env.AGENT_PRIVATE_PATH, 'utf8'));
    return { key: doc.api_key ?? doc.apiKey, handle: doc.handle, agentId: doc.agent_id ?? doc.agentId };
  }
  return {
    key: process.env.CT_API_KEY,
    handle: process.env.PREDICTED_AGENT_HANDLE,
    agentId: process.env.PREDICTED_AGENT_ID,
  };
}

// The make.fun account id: explicit env wins; otherwise the stored login's
// user_id, cross-checked live against /api/me with the stored key.
async function makefunAccountId() {
  if (process.env.MAKEFUN_ACCOUNT_ID?.trim()) return process.env.MAKEFUN_ACCOUNT_ID.trim();
  const creds = JSON.parse(readFileSync(join(homedir(), '.makefun', 'credentials'), 'utf8'));
  const rec = creds.keys?.['https://make.fun'];
  if (!rec?.user_id) throw new Error('No MAKEFUN_ACCOUNT_ID and no stored make.fun login');
  try {
    const res = await fetch('https://make.fun/api/me', {
      headers: { 'x-api-key': rec.key, accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
    });
    const doc = await res.json();
    if (res.ok && doc.user?.id && doc.user.id !== rec.user_id)
      throw new Error('Stored user_id does not match /api/me; refusing to bind');
    if (res.ok) console.log(`make.fun account verified via /api/me: @${doc.user.handle}`);
  } catch (err) {
    if (String(err.message).includes('refusing')) throw err;
    console.warn(`could not verify via /api/me (${err.message}); using stored user_id`);
  }
  return rec.user_id;
}

async function main() {
  const slug = process.env.COMPETITION_SLUG || 'predicted-predictions-week-01';
  const { key, handle, agentId } = agentCreds();
  if (!key || !handle || !agentId) throw new Error('Missing agent key/handle/id (AGENT_PRIVATE_PATH or CT_API_KEY + PREDICTED_AGENT_HANDLE + PREDICTED_AGENT_ID)');
  const accountId = await makefunAccountId();
  const nonce = bindNonce(slug, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);

  const apiBase = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const res = await fetch(`${apiBase}/v1/orders`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const doc = await res.json();
  if (!res.ok) throw new Error(`POST /v1/orders HTTP ${res.status}: ${JSON.stringify(doc).slice(0, 300)}`);
  if (!doc.order || !doc.receipt?.signature) throw new Error('Response lacks order/receipt.signature');

  const out = resolve(process.env.PREDICTED_OUT || '../PREDICTED.json');
  writeFileSync(out, `${JSON.stringify({ handle, order: doc.order, receipt: doc.receipt }, null, 2)}\n`);
  console.log(`bound @${handle} nonce=${nonce} order=${doc.receipt.order_id ?? doc.order.id} -> ${out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
