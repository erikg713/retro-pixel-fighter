// Retro Pixel Fighter — rewarded-ad grant unit tests (Node built-in runner).
// All Pi API + Vercel Blob calls are mocked: no real ad, no network.
// Run: npm test   (node --test test/*.test.js)
const test = require('node:test');
const assert = require('node:assert');

process.env.PI_API_KEY = 'test-pi-key';
process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_SzEu5F2ndITINtFG_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

/* ---------- in-memory fakes (mirrors test/payments.test.js) ---------- */
const blobStore = new Map(); // pathname -> stored JSON string
const piCalls = [];          // { method, url, action, ... }
const adStatuses = new Map(); // adId -> RewardedAdStatusDTO
let meUser = { uid: 'user-123', username: 'testpioneer' }; // null => /v2/me 401s
let piFailure = null;        // e.g. { action: 'adstatus', status: 500 }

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
    const am = u.pathname.match(/^\/v2\/ads_network\/status\/([^/]+)$/);
    if (am) {
      const adId = decodeURIComponent(am[1]);
      piCalls.push({ method, url, action: 'adstatus', adId });
      if (piFailure && piFailure.action === 'adstatus') {
        return jsonResponse(piFailure.status, { error: 'forced failure' });
      }
      const s = adStatuses.get(adId);
      return s ? jsonResponse(200, s) : jsonResponse(404, { error: 'not found' });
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
const reward = require('../api/reward');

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
function adStatusFixture(overrides) {
  return Object.assign({
    identifier: 'ad-1',
    mediator_ack_status: 'granted',
    mediator_granted_at: '2026-11-21T00:00:00.000Z',
    mediator_revoked_at: null,
  }, overrides || {});
}
function grantedRecord(adId, uid, timestamp) {
  return JSON.stringify({
    adId, uid, amount: 250, status: 'granted',
    timestamp: timestamp || new Date().toISOString(),
  });
}
function reset() {
  blobStore.clear();
  piCalls.length = 0;
  adStatuses.clear();
  meUser = { uid: 'user-123', username: 'testpioneer' };
  piFailure = null;
}

/* ---------- granted ad pays out, once, with a ledger record ---------- */

test('reward: granted ad pays 250 PXL and records the grant', async () => {
  reset();
  adStatuses.set('ad-1', adStatusFixture());
  const res = await call(reward, 'POST', { adId: 'ad-1', accessToken: 'valid-access-token' });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.ok, true);
  assert.strictEqual(res.body.rewarded, true);
  assert.strictEqual(res.body.amount, 250);
  assert.ok(piCalls.some((c) => c.action === 'adstatus' && c.adId === 'ad-1'), 'must verify with Pi first');
  const record = JSON.parse(blobStore.get('rewards/ad-1.json'));
  assert.strictEqual(record.adId, 'ad-1');
  assert.strictEqual(record.uid, 'user-123');
  assert.strictEqual(record.amount, 250);
  assert.strictEqual(record.status, 'granted');
  assert.ok(Date.parse(record.timestamp), 'timestamp must be a valid date');
});

test('reward: same adId twice pays only once (idempotent, no second Pi call)', async () => {
  reset();
  adStatuses.set('ad-1', adStatusFixture());
  const first = await call(reward, 'POST', { adId: 'ad-1', accessToken: 'valid-access-token' });
  assert.strictEqual(first.body.rewarded, true);
  const second = await call(reward, 'POST', { adId: 'ad-1', accessToken: 'valid-access-token' });
  assert.strictEqual(second.statusCode, 200);
  assert.strictEqual(second.body.rewarded, false);
  assert.strictEqual(second.body.alreadyGranted, true);
  assert.strictEqual(piCalls.filter((c) => c.action === 'adstatus').length, 1, 'replay must not re-verify with Pi');
  assert.strictEqual(blobStore.size, 1, 'exactly one grant record');
});

/* ---------- non-granted ads never pay ---------- */

test('reward: revoked ad grants nothing and leaves no record', async () => {
  reset();
  adStatuses.set('ad-1', adStatusFixture({ mediator_ack_status: 'revoked', mediator_granted_at: null, mediator_revoked_at: '2026-11-21T00:01:00.000Z' }));
  const res = await call(reward, 'POST', { adId: 'ad-1', accessToken: 'valid-access-token' });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.rewarded, false);
  assert.strictEqual(res.body.reason, 'ad not confirmed');
  assert.strictEqual(blobStore.has('rewards/ad-1.json'), false);
});

test('reward: null mediator status (pending) grants nothing and stays retryable', async () => {
  reset();
  adStatuses.set('ad-1', adStatusFixture({ mediator_ack_status: null, mediator_granted_at: null }));
  const res = await call(reward, 'POST', { adId: 'ad-1', accessToken: 'valid-access-token' });
  assert.strictEqual(res.body.rewarded, false);
  assert.strictEqual(blobStore.has('rewards/ad-1.json'), false);
  // Status flips to granted later: the same adId can still pay out.
  adStatuses.set('ad-1', adStatusFixture());
  const retry = await call(reward, 'POST', { adId: 'ad-1', accessToken: 'valid-access-token' });
  assert.strictEqual(retry.body.rewarded, true);
});

test('reward: Pi verification failure fails closed (502, no record)', async () => {
  reset();
  adStatuses.set('ad-1', adStatusFixture());
  piFailure = { action: 'adstatus', status: 500 };
  const res = await call(reward, 'POST', { adId: 'ad-1', accessToken: 'valid-access-token' });
  assert.strictEqual(res.statusCode, 502);
  assert.strictEqual(res.body.ok, false);
  assert.strictEqual(blobStore.has('rewards/ad-1.json'), false);
});

/* ---------- auth + input validation ---------- */

test('reward: invalid token returns 401 and never calls Pi ads', async () => {
  reset();
  adStatuses.set('ad-1', adStatusFixture());
  const res = await call(reward, 'POST', { adId: 'ad-1', accessToken: 'bogus-token' });
  assert.strictEqual(res.statusCode, 401);
  assert.strictEqual(res.body.ok, false);
  assert.ok(!piCalls.some((c) => c.action === 'adstatus'), 'must NOT verify an ad for an invalid token');
});

test('reward: missing adId or token returns 400; GET returns 405', async () => {
  reset();
  assert.strictEqual((await call(reward, 'POST', { accessToken: 'valid-access-token' })).statusCode, 400);
  assert.strictEqual((await call(reward, 'POST', { adId: 'ad-1' })).statusCode, 400);
  assert.strictEqual((await call(reward, 'GET', {})).statusCode, 405);
});

test('reward: missing PI_API_KEY returns 500', async () => {
  reset();
  const saved = process.env.PI_API_KEY;
  delete process.env.PI_API_KEY;
  try {
    const res = await call(reward, 'POST', { adId: 'ad-1', accessToken: 'valid-access-token' });
    assert.strictEqual(res.statusCode, 500);
  } finally {
    process.env.PI_API_KEY = saved;
  }
});

/* ---------- daily cap ---------- */

test('reward: 5 grants in one day blocks the 6th (per-user cap)', async () => {
  reset();
  for (let i = 1; i <= 5; i++) {
    blobStore.set('rewards/ad-old-' + i + '.json', grantedRecord('ad-old-' + i, 'user-123'));
  }
  adStatuses.set('ad-6', adStatusFixture({ identifier: 'ad-6' }));
  const res = await call(reward, 'POST', { adId: 'ad-6', accessToken: 'valid-access-token' });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.rewarded, false);
  assert.strictEqual(res.body.reason, 'daily limit reached');
  assert.strictEqual(blobStore.has('rewards/ad-6.json'), false);
  assert.ok(!piCalls.some((c) => c.action === 'adstatus'), 'capped user must not trigger a Pi verification');
});

test('reward: yesterday\u2019s grants don\u2019t count toward today, and the cap is per-user', async () => {
  reset();
  const yesterday = new Date(Date.now() - 86400000).toISOString();
  for (let i = 1; i <= 5; i++) {
    blobStore.set('rewards/ad-old-' + i + '.json', grantedRecord('ad-old-' + i, 'user-123', yesterday));
  }
  // Another user at their own cap does not affect user-123.
  for (let i = 1; i <= 5; i++) {
    blobStore.set('rewards/ad-other-' + i + '.json', grantedRecord('ad-other-' + i, 'user-999'));
  }
  adStatuses.set('ad-1', adStatusFixture());
  const res = await call(reward, 'POST', { adId: 'ad-1', accessToken: 'valid-access-token' });
  assert.strictEqual(res.body.rewarded, true);
});

/* ---------- lib helper ---------- */

test('piGetAdStatus: returns the parsed RewardedAdStatusDTO', async () => {
  reset();
  adStatuses.set('ad-9', adStatusFixture({ identifier: 'ad-9', mediator_ack_status: 'failed' }));
  const r = await lib.piGetAdStatus('ad-9', 'test-pi-key');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.identifier, 'ad-9');
  assert.strictEqual(r.data.mediator_ack_status, 'failed');
});
