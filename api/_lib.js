// Retro Pixel Fighter — shared helpers for the Pi payment API (Vercel serverless).
// Mainnet Platform API: https://api.minepi.com
// MAINNET: sandbox is false in index.html; PI_API_KEY in Vercel env must be
// the mainnet Server API Key for Retro Pixel Fighter.
// Files in api/ starting with "_" are not deployed as functions by Vercel.

const { put, list } = require('@vercel/blob');

const PI_API_BASE = 'https://api.minepi.com';

// Server-side source of truth for the shop catalogue. The client sends only
// an itemId in the payment metadata; the price is NEVER trusted from the
// client — approve/complete verify the Pi payment's amount against this.
const SHOP_ITEMS = {
  'skin-gold-blaze':    { type: 'skin', price: 2 },
  'skin-midnight-volt': { type: 'skin', price: 1.5 },
  'skin-crimson-bruno': { type: 'skin', price: 1.5 },
  'skin-frost-nova':    { type: 'skin', price: 2 },
  'pack-victory-3':     { type: 'pack', price: 1 },
};

const LEDGER_PREFIX = 'ledger/';

function cors(res, methods) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', methods || 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function parseBody(req) {
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  return body && typeof body === 'object' ? body : {};
}

function piKey() {
  return process.env.PI_API_KEY || '';
}

function blobToken() {
  return process.env.BLOB_READ_WRITE_TOKEN || '';
}

/* GET one payment from Pi's Platform API. Returns the parsed payment object
   or throws on network failure. Callers check `ok` themselves. */
async function piGetPayment(paymentId, key) {
  const r = await fetch(PI_API_BASE + '/v2/payments/' + encodeURIComponent(paymentId), {
    method: 'GET',
    headers: { 'Authorization': 'Key ' + key },
    signal: AbortSignal.timeout(30000),
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* keep null */ }
  return { ok: r.ok, status: r.status, data, raw: text };
}

/* Verify a Pi payment object against the server-side catalogue.
   Returns { ok: true, item, itemId } or { ok: false, error }. */
function verifyPaymentDetails(payment) {
  if (!payment || typeof payment !== 'object') {
    return { ok: false, error: 'payment not found' };
  }
  const status = payment.status || {};
  if (status.cancelled || status.user_cancelled) {
    return { ok: false, error: 'payment was cancelled' };
  }
  let metadata = payment.metadata || {};
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch (e) { metadata = {}; }
  }
  const itemId = metadata && metadata.itemId;
  const item = itemId && SHOP_ITEMS[itemId];
  if (!item) {
    return { ok: false, error: 'unknown shop item in payment metadata' };
  }
  const amount = Number(payment.amount);
  if (!Number.isFinite(amount) || Math.abs(amount - item.price) > 0.000001) {
    return { ok: false, error: 'payment amount does not match the shop price for ' + itemId };
  }
  return { ok: true, item, itemId };
}

/* Validate a user's Pi access token via Pi's /v2/me. Returns the user
   object ({ uid, username, ... }) or null when the token is invalid. */
async function piMe(accessToken) {
  const r = await fetch(PI_API_BASE + '/v2/me', {
    method: 'GET',
    headers: { 'Authorization': 'Bearer ' + accessToken },
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) return null;
  try { return await r.json(); } catch (e) { return null; }
}

/* ---- Blob-backed payment ledger (Vercel Blob, static-token auth) ----
   One JSON record per payment at ledger/{paymentId}.json:
   { paymentId, txid, uid, item, amount, status, timestamp }.
   status is 'pending' (recorded before the Pi complete call) or
   'completed' (Pi confirmed the completion). Only 'completed' records
   grant ownership — a pending record is a reconciliation trail, never
   a grant. */

function ledgerPath(paymentId) {
  return LEDGER_PREFIX + paymentId + '.json';
}

async function writeLedgerRecord(record) {
  // Pass the static token explicitly: the SDK otherwise prefers an ambient
  // OIDC token (e.g. from a local .env.local or the Vercel runtime) and the
  // store is connected with STATIC TOKEN auth, not OIDC.
  await put(ledgerPath(record.paymentId), JSON.stringify(record), {
    access: 'private',
    contentType: 'application/json',
    addRandomSuffix: false,
    allowOverwrite: true,
    cacheControlMaxAge: 0,
    token: blobToken(),
  });
}

async function readLedgerRecords() {
  const { blobs } = await list({ prefix: LEDGER_PREFIX, token: blobToken() });
  const records = [];
  for (const blob of blobs) {
    try {
      const r = await fetch(blob.url, {
        headers: { 'Authorization': 'Bearer ' + blobToken() },
        signal: AbortSignal.timeout(30000),
      });
      if (!r.ok) continue;
      const rec = await r.json();
      if (rec && typeof rec === 'object') records.push(rec);
    } catch (e) { /* skip unreadable records; the rest still count */ }
  }
  return records;
}

/* Owned items for one Pi uid, derived from completed ledger records only. */
async function ownedItemsFor(uid) {
  const records = await readLedgerRecords();
  const skins = [];
  let packs = 0;
  let payments = 0;
  for (const rec of records) {
    if (rec.uid !== uid || rec.status !== 'completed') continue;
    payments += 1;
    const item = SHOP_ITEMS[rec.item];
    if (!item) continue;
    if (item.type === 'skin' && skins.indexOf(rec.item) === -1) skins.push(rec.item);
    if (item.type === 'pack') packs += 1;
  }
  return { skins, packs, payments };
}

/* ---- Rewarded-ad grants (Pi Developer Ad Network) ----
   One JSON record per granted ad at rewards/{adId}.json:
   { adId, uid, amount, status, timestamp }.
   status is always 'granted' — a record exists only when Pi confirmed
   mediator_ack_status === 'granted' AND the grant was written. A
   non-granted ad leaves NO record, so the player can retry later
   (Pi's mediator status can flip to granted after a delay). The record
   is what makes a grant idempotent: the same adId can never pay twice.
   The daily cap counts granted records per uid per UTC day. */

const REWARD_AMOUNT = 250; // PXL per verified rewarded ad
const REWARD_DAILY_CAP = 5; // max granted rewards per Pi user per day
const REWARD_PREFIX = 'rewards/';

function rewardPath(adId) {
  return REWARD_PREFIX + encodeURIComponent(adId) + '.json';
}

/* GET one rewarded ad's status from Pi's Platform API.
   GET /v2/ads_network/status/:adId — Server API Key auth.
   Response: RewardedAdStatusDTO { identifier, mediator_ack_status
   ('granted' | 'revoked' | 'failed' | null), mediator_granted_at,
   mediator_revoked_at }. Returns the same { ok, status, data, raw }
   shape as piGetPayment. */
async function piGetAdStatus(adId, key) {
  const r = await fetch(PI_API_BASE + '/v2/ads_network/status/' + encodeURIComponent(adId), {
    method: 'GET',
    headers: { 'Authorization': 'Key ' + key },
    signal: AbortSignal.timeout(30000),
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* keep null */ }
  return { ok: r.ok, status: r.status, data, raw: text };
}

async function writeRewardRecord(record) {
  await put(rewardPath(record.adId), JSON.stringify(record), {
    access: 'private',
    contentType: 'application/json',
    addRandomSuffix: false,
    allowOverwrite: true,
    cacheControlMaxAge: 0,
    token: blobToken(),
  });
}

async function readRewardRecords() {
  const { blobs } = await list({ prefix: REWARD_PREFIX, token: blobToken() });
  const records = [];
  for (const blob of blobs) {
    try {
      const r = await fetch(blob.url, {
        headers: { 'Authorization': 'Bearer ' + blobToken() },
        signal: AbortSignal.timeout(30000),
      });
      if (!r.ok) continue;
      const rec = await r.json();
      if (rec && typeof rec === 'object') records.push(rec);
    } catch (e) { /* skip unreadable records; the rest still count */ }
  }
  return records;
}

/* Granted rewards for one uid on one UTC day (dateStr 'YYYY-MM-DD'). */
function countRewardsOnDay(records, uid, dateStr) {
  let n = 0;
  for (const rec of records) {
    if (rec.uid !== uid || rec.status !== 'granted') continue;
    if (typeof rec.timestamp === 'string' && rec.timestamp.slice(0, 10) === dateStr) n += 1;
  }
  return n;
}

module.exports = {
  PI_API_BASE,
  SHOP_ITEMS,
  LEDGER_PREFIX,
  cors,
  parseBody,
  piKey,
  blobToken,
  piGetPayment,
  verifyPaymentDetails,
  piMe,
  ledgerPath,
  writeLedgerRecord,
  readLedgerRecords,
  ownedItemsFor,
  REWARD_AMOUNT,
  REWARD_DAILY_CAP,
  REWARD_PREFIX,
  rewardPath,
  piGetAdStatus,
  writeRewardRecord,
  readRewardRecords,
  countRewardsOnDay,
};
