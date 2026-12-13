// Retro Pixel Fighter — Pi mainnet payment approval (Vercel serverless).
// Reads PI_API_KEY from Vercel env vars (set by the app owner in the
// Vercel dashboard, never in code or chat). No wallet seed is needed:
// user-to-app approve/complete only uses the Server API Key.
// Mainnet Platform API: https://api.minepi.com
//
// BEFORE approving, the payment is fetched from Pi and verified against
// the server-side shop catalogue (api/_lib.js): the metadata itemId must
// be a known item and the amount must match its price exactly. A payment
// that fails verification is rejected and never approved.
const lib = require('./_lib');

module.exports = async (req, res) => {
  lib.cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method not allowed' });

  const body = lib.parseBody(req);
  const paymentId = body && body.paymentId;
  if (!paymentId || typeof paymentId !== 'string') {
    return res.status(400).json({ ok: false, error: 'paymentId required' });
  }

  const key = lib.piKey();
  if (!key) return res.status(500).json({ ok: false, error: 'PI_API_KEY not configured on the server' });

  try {
    // 1. Fetch the payment from Pi — never trust the client's claim.
    const lookup = await lib.piGetPayment(paymentId, key);
    if (!lookup.ok || !lookup.data) {
      return res.status(502).json({ ok: false, error: 'Pi payment lookup failed', detail: String(lookup.raw || '').slice(0, 300) });
    }

    // 2. Verify amount + metadata against the server-side catalogue.
    const check = lib.verifyPaymentDetails(lookup.data);
    if (!check.ok) {
      return res.status(400).json({ ok: false, error: 'payment verification failed', detail: check.error });
    }

    // 3. Idempotent: an already-approved payment needs no second approval.
    if (lookup.data.status && lookup.data.status.developer_approved) {
      return res.status(200).json({ ok: true, alreadyApproved: true, item: check.itemId });
    }

    // 4. Approve with Pi.
    const r = await fetch(lib.PI_API_BASE + '/v2/payments/' + encodeURIComponent(paymentId) + '/approve', {
      method: 'POST',
      headers: { 'Authorization': 'Key ' + key },
      // Bound the Pi call so a hung upstream can never wedge this function:
      // it fails fast (502) instead of leaving Pi waiting until its own timeout.
      signal: AbortSignal.timeout(30000),
    });
    const text = await r.text();
    if (!r.ok) return res.status(502).json({ ok: false, error: 'Pi approve failed', detail: text.slice(0, 300) });
    return res.status(200).json({ ok: true, item: check.itemId });
  } catch (e) {
    return res.status(502).json({ ok: false, error: 'Pi approve request failed' });
  }
};
