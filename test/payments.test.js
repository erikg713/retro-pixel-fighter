// Retro Pixel Fighter — Pi payments unit tests (Node built-in runner).
// All Pi API + Vercel Blob calls are mocked: no real payment, no network.
// Run: npm test   (node --test test/*.test.js)
const test = require('node:test');
const assert = require('node:assert');

process.env.PI_API_KEY = 'test-pi-key';
process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_SzEu5F2ndITINtFG_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

/* ---------- in-memory fakes ---------- */
const blobStore = new Map(); // pathname -> stored JSON string
const piCalls = [];          // { method, url, body }
const piPayments = new Map(); // paymentId -> Pi payment object
let meUser = { uid: 'user-123', username: 'testpioneer' }; // null => /v2/me 401s
let piFailure = null;        // e.g. { action: 'approve', status: 500 }

function jsonResponse(status, obj) {
  const text = JSON.stringify(obj);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

async function readBody(body) {
  if (body == null) return '';
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) return Buffer.from(body).toString('utf8');
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  return String(body);
}

/* The @vercel/blob SDK calls undici.fetch directly (not global.fetch),
   so the mock must be installed on both. Do this BEFORE requiring the
   api modules. */
async function mockFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : String(input.url);
  const method = String(init.method || 'GET').toUpperCase();
  const u = new URL(url);

  // ---- Pi Platform API (mainnet) ----
  if (u.hostname === 'api.minepi.com') {
    if (u.pathname === '/v2/me') {
      const auth = (init.headers && (init.headers.Authorization || init.headers.authorization)) || '';
      if (meUser && auth === 'Bearer valid-access-token') return jsonResponse(200, meUser);
      return jsonResponse(401, { error: 'unauthorized' });
    }
    const m = u.pathname.match(/^\/v2\/payments\/([^/]+)(?:\/(approve|complete|cancel))?$/);
    if (m) {
      const paymentId = decodeURIComponent(m[1]);
      const action = m[2] || 'get';
      piCalls.push({ method, url, action, paymentId, body: await readBody(init.body) });
      if (piFailure && piFailure.action === action) {
        return jsonResponse(piFailure.status, { error: 'forced failure' });
      }
      if (action === 'get') {
        const p = piPayments.get(paymentId);
        return p ? jsonResponse(200, p) : jsonResponse(404, { error: 'not found' });
      }
      return jsonResponse(200, { success: true });
    }
    throw new Error('unexpected Pi fetch: ' + method + ' ' + url);
  }

  // ---- Vercel Blob API (used by @vercel/blob) ----
  if (u.hostname === 'vercel.com' && u.pathname.startsWith('/api/blob')) {
    if (method === 'PUT') {
      const pathname = u.searchParams.get('pathname') || decodeURIComponent(u.pathname.slice('/api/blob/'.length));
      blobStore.set(pathname, await readBody(init.body));
      const blobUrl = 'https://SzEu5F2ndITINtFG.private.blob.vercel-storage.com/' + pathname;
      return jsonResponse(200, {
        url: blobUrl, downloadUrl: blobUrl, pathname,
        size: 0, uploadedAt: new Date().toISOString(), etag: 'mock-etag',
      });
    }
    if (method === 'GET') {
      const prefix = u.searchParams.get('prefix') || '';
      const blobs = [];
      for (const [pathname] of blobStore) {
        if (!pathname.startsWith(prefix)) continue;
        blobs.push({
          url: 'https://SzEu5F2ndITINtFG.private.blob.vercel-storage.com/' + pathname,
          downloadUrl: 'https://SzEu5F2ndITINtFG.private.blob.vercel-storage.com/' + pathname,
          pathname, size: 0, uploadedAt: new Date().toISOString(), etag: 'mock-etag',
        });
      }
      return jsonResponse(200, { blobs, cursor: null, hasMore: false });
    }
    throw new Error('unexpected Blob API fetch: ' + method + ' ' + url);
  }

  // ---- Blob content download (private blob URL + Bearer token) ----
  if (u.hostname.endsWith('.blob.vercel-storage.com')) {
    const pathname = decodeURIComponent(u.pathname.slice(1));
    const content = blobStore.get(pathname);
    if (content === undefined) return jsonResponse(404, { error: 'not found' });
    return {
      ok: true, status: 200,
      headers: { get: () => 'application/json' },
      text: async () => content,
      json: async () => JSON.parse(content),
    };
  }

  throw new Error('unexpected fetch: ' + method + ' ' + url);
}

global.fetch = mockFetch;
require('undici').fetch = mockFetch;

const lib = require('../api/_lib');
const approve = require('../api/approve');
const complete = require('../api/complete');
const owns = require('../api/owns');
const cancel = require('../api/cancel');

function mockReq(method, body) {
  return { method, body, headers: {} };
}
function mockRes() {
  const res = { statusCode: 200, headers: {}, body: null, ended: false };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (o) => { res.body = o; return res; };
  res.end = () => { res.ended = true; return res; };
  return res;
}
async function call(handler, method, body) {
  const res = mockRes();
  await handler(mockReq(method, body), res);
  return res;
}
function paymentFixture(overrides) {
  return Object.assign({
    identifier: 'pay-1',
    user_uid: 'user-123',
    amount: 2,
    memo: '24K GOLD BLAZE — Retro Pixel Fighter',
    metadata: { itemId: 'skin-gold-blaze' },
    from_address: 'GAAA',
    to_address: 'GBBB',
    direction: 'user_to_app',
    created_at: '2026-11-20T00:00:00.000Z',
    network: 'Pi Mainnet',
    status: { developer_approved: false, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: false },
    transaction: null,
  }, overrides || {});
}
function reset() {
  blobStore.clear();
  piCalls.length = 0;
  piPayments.clear();
  meUser = { uid: 'user-123', username: 'testpioneer' };
  piFailure = null;
}

/* ---------- (1) approve verifies amount + metadata ---------- */

test('approve: verifies a matching payment and approves it', async () => {
  reset();
  piPayments.set('pay-1', paymentFixture());
  const res = await call(approve, 'POST', { paymentId: 'pay-1' });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.ok, true);
  assert.strictEqual(res.body.item, 'skin-gold-blaze');
  assert.ok(piCalls.some((c) => c.action === 'get'), 'must GET the payment from Pi first');
  assert.ok(piCalls.some((c) => c.action === 'approve'), 'must call Pi approve after verification');
});

test('approve: rejects an amount mismatch and never approves', async () => {
  reset();
  // Client claims the π2 skin but the Pi payment is only π0.01.
  piPayments.set('pay-1', paymentFixture({ amount: 0.01 }));
  const res = await call(approve, 'POST', { paymentId: 'pay-1' });
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(res.body.ok, false);
  assert.match(res.body.detail, /amount does not match/);
  assert.ok(!piCalls.some((c) => c.action === 'approve'), 'must NOT approve a mismatched payment');
});

test('approve: rejects an unknown item in metadata and never approves', async () => {
  reset();
  piPayments.set('pay-1', paymentFixture({ metadata: { itemId: 'skin-not-real' }, amount: 999 }));
  const res = await call(approve, 'POST', { paymentId: 'pay-1' });
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(res.body.ok, false);
  assert.match(res.body.detail, /unknown shop item/);
  assert.ok(!piCalls.some((c) => c.action === 'approve'), 'must NOT approve an unknown item');
});

test('approve: rejects a cancelled payment', async () => {
  reset();
  piPayments.set('pay-1', paymentFixture({ status: { cancelled: true } }));
  const res = await call(approve, 'POST', { paymentId: 'pay-1' });
  assert.strictEqual(res.statusCode, 400);
  assert.ok(!piCalls.some((c) => c.action === 'approve'));
});

test('approve: GET returns 405, missing paymentId returns 400', async () => {
  reset();
  assert.strictEqual((await call(approve, 'GET', {})).statusCode, 405);
  assert.strictEqual((await call(approve, 'POST', {})).statusCode, 400);
});

test('approve: already-approved payment is idempotent (no second Pi approve)', async () => {
  reset();
  piPayments.set('pay-1', paymentFixture({ status: { developer_approved: true } }));
  const res = await call(approve, 'POST', { paymentId: 'pay-1' });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.alreadyApproved, true);
  assert.ok(!piCalls.some((c) => c.action === 'approve'));
});

test('verifyPaymentDetails: parses string metadata and accepts exact prices', () => {
  const ok = lib.verifyPaymentDetails(paymentFixture({
    amount: 1.5,
    metadata: JSON.stringify({ itemId: 'skin-midnight-volt' }),
  }));
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.itemId, 'skin-midnight-volt');
  const pack = lib.verifyPaymentDetails(paymentFixture({
    amount: 1, metadata: { itemId: 'pack-victory-3' },
  }));
  assert.strictEqual(pack.ok, true);
});

/* ---------- (2) complete records the ledger entry ---------- */

test('complete: completes with Pi and records a completed ledger entry', async () => {
  reset();
  piPayments.set('pay-1', paymentFixture());
  const res = await call(complete, 'POST', { paymentId: 'pay-1', txid: 'tx-abc' });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.ok, true);
  const completeCall = piCalls.find((c) => c.action === 'complete');
  assert.ok(completeCall, 'must call Pi complete');
  assert.deepStrictEqual(JSON.parse(completeCall.body), { txid: 'tx-abc' });
  const record = JSON.parse(blobStore.get('ledger/pay-1.json'));
  assert.strictEqual(record.paymentId, 'pay-1');
  assert.strictEqual(record.txid, 'tx-abc');
  assert.strictEqual(record.uid, 'user-123');
  assert.strictEqual(record.item, 'skin-gold-blaze');
  assert.strictEqual(record.amount, 2);
  assert.strictEqual(record.status, 'completed');
  assert.ok(Date.parse(record.timestamp), 'timestamp must be a valid date');
});

test('complete: amount mismatch is rejected — no Pi complete, no ledger record', async () => {
  reset();
  piPayments.set('pay-1', paymentFixture({ amount: 0.5 }));
  const res = await call(complete, 'POST', { paymentId: 'pay-1', txid: 'tx-abc' });
  assert.strictEqual(res.statusCode, 400);
  assert.ok(!piCalls.some((c) => c.action === 'complete'));
  assert.strictEqual(blobStore.has('ledger/pay-1.json'), false);
});

test('complete: missing txid returns 400; GET returns 405', async () => {
  reset();
  assert.strictEqual((await call(complete, 'POST', { paymentId: 'pay-1' })).statusCode, 400);
  assert.strictEqual((await call(complete, 'GET', {})).statusCode, 405);
});

test('complete: Pi complete failure leaves a pending (non-granting) record', async () => {
  reset();
  piPayments.set('pay-1', paymentFixture());
  piFailure = { action: 'complete', status: 500 };
  const res = await call(complete, 'POST', { paymentId: 'pay-1', txid: 'tx-abc' });
  assert.strictEqual(res.statusCode, 502);
  const record = JSON.parse(blobStore.get('ledger/pay-1.json'));
  assert.strictEqual(record.status, 'pending');
  // A pending record must not grant ownership.
  const owned = await lib.ownedItemsFor('user-123');
  assert.deepStrictEqual(owned.skins, []);
});

/* ---------- (3) owns validates the token and returns owned items ---------- */

test('owns: valid token returns owned skins from completed records only', async () => {
  reset();
  blobStore.set('ledger/pay-1.json', JSON.stringify({
    paymentId: 'pay-1', txid: 'tx-1', uid: 'user-123',
    item: 'skin-gold-blaze', amount: 2, status: 'completed', timestamp: '2026-11-20T00:00:00Z',
  }));
  blobStore.set('ledger/pay-2.json', JSON.stringify({
    paymentId: 'pay-2', txid: 'tx-2', uid: 'user-123',
    item: 'pack-victory-3', amount: 1, status: 'completed', timestamp: '2026-11-20T00:00:00Z',
  }));
  // Pending record for the same user: must NOT grant.
  blobStore.set('ledger/pay-3.json', JSON.stringify({
    paymentId: 'pay-3', txid: 'tx-3', uid: 'user-123',
    item: 'skin-frost-nova', amount: 2, status: 'pending', timestamp: '2026-11-20T00:00:00Z',
  }));
  // Completed record for a DIFFERENT user: must NOT leak.
  blobStore.set('ledger/pay-4.json', JSON.stringify({
    paymentId: 'pay-4', txid: 'tx-4', uid: 'user-999',
    item: 'skin-crimson-bruno', amount: 1.5, status: 'completed', timestamp: '2026-11-20T00:00:00Z',
  }));
  const res = await call(owns, 'POST', { accessToken: 'valid-access-token' });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.ok, true);
  assert.strictEqual(res.body.uid, 'user-123');
  assert.deepStrictEqual(res.body.skins, ['skin-gold-blaze']);
  assert.strictEqual(res.body.packs, 1);
  assert.strictEqual(res.body.payments, 2);
});

test('owns: invalid token returns 401 and reveals nothing', async () => {
  reset();
  blobStore.set('ledger/pay-1.json', JSON.stringify({
    paymentId: 'pay-1', txid: 'tx-1', uid: 'user-123',
    item: 'skin-gold-blaze', amount: 2, status: 'completed', timestamp: '2026-11-20T00:00:00Z',
  }));
  const res = await call(owns, 'POST', { accessToken: 'bogus-token' });
  assert.strictEqual(res.statusCode, 401);
  assert.strictEqual(res.body.ok, false);
  assert.strictEqual(res.body.skins, undefined);
});

test('owns: missing token returns 400; GET returns 405', async () => {
  reset();
  assert.strictEqual((await call(owns, 'POST', {})).statusCode, 400);
  assert.strictEqual((await call(owns, 'GET', {})).statusCode, 405);
});

/* ---------- (4) cancel resolves a txid-less incomplete payment ---------- */

test('cancel: txid-less incomplete payment is cancelled with Pi', async () => {
  reset();
  piPayments.set('pay-1', paymentFixture({ transaction: null }));
  const res = await call(cancel, 'POST', { paymentId: 'pay-1' });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.ok, true);
  assert.ok(piCalls.some((c) => c.action === 'cancel'), 'must call Pi cancel');
});

test('cancel: refuses to cancel a payment that has a txid', async () => {
  reset();
  piPayments.set('pay-1', paymentFixture({
    transaction: { txid: 'tx-abc', verified: false, _link: '' },
  }));
  const res = await call(cancel, 'POST', { paymentId: 'pay-1' });
  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.error, /has a transaction/);
  assert.ok(!piCalls.some((c) => c.action === 'cancel'), 'must NOT cancel a paid payment');
});

test('cancel: already-cancelled payment is idempotent', async () => {
  reset();
  piPayments.set('pay-1', paymentFixture({ status: { cancelled: true } }));
  const res = await call(cancel, 'POST', { paymentId: 'pay-1' });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.alreadyCancelled, true);
  assert.ok(!piCalls.some((c) => c.action === 'cancel'));
});

test('cancel: missing paymentId returns 400; GET returns 405', async () => {
  reset();
  assert.strictEqual((await call(cancel, 'POST', {})).statusCode, 400);
  assert.strictEqual((await call(cancel, 'GET', {})).statusCode, 405);
});
