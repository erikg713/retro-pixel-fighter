// Retro Pixel Fighter — Pi testnet payment completion (Vercel serverless).
// Reads PI_API_KEY from Vercel env vars (set by the app owner in the
// Vercel dashboard, never in code or chat). No wallet seed is needed:
// user-to-app approve/complete only uses the Server API Key.
// Only call this after the Pi Wallet returns a txid; the game grants the
// item only when this endpoint returns 2xx.
// Testnet Platform API: https://api.testnet.minepi.com
const PI_API = 'https://api.testnet.minepi.com/v2/payments';

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

module.exports = async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method not allowed' });

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  const paymentId = body && body.paymentId;
  const txid = body && body.txid;
  if (!paymentId || typeof paymentId !== 'string') {
    return res.status(400).json({ ok: false, error: 'paymentId required' });
  }
  if (!txid || typeof txid !== 'string') {
    return res.status(400).json({ ok: false, error: 'txid required' });
  }

  const key = process.env.PI_API_KEY;
  if (!key) return res.status(500).json({ ok: false, error: 'PI_API_KEY not configured on the server' });

  try {
    const r = await fetch(PI_API + '/' + encodeURIComponent(paymentId) + '/complete', {
      method: 'POST',
      headers: { 'Authorization': 'Key ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ txid: txid }),
      signal: AbortSignal.timeout(30000),
    });
    const text = await r.text();
    if (!r.ok) return res.status(502).json({ ok: false, error: 'Pi complete failed', detail: text.slice(0, 300) });
    return res.status(200).json({ ok: true });
  } catch (e) {
    return res.status(502).json({ ok: false, error: 'Pi complete request failed' });
  }
};
