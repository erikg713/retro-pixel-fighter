// Retro Pixel Fighter — Pi testnet payment approval (Vercel serverless).
// Reads PI_API_KEY from Vercel env vars (set by the app owner in the
// Vercel dashboard, never in code or chat). No wallet seed is needed:
// user-to-app approve/complete only uses the Server API Key.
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
  if (!paymentId || typeof paymentId !== 'string') {
    return res.status(400).json({ ok: false, error: 'paymentId required' });
  }

  const key = process.env.PI_API_KEY;
  if (!key) return res.status(500).json({ ok: false, error: 'PI_API_KEY not configured on the server' });

  try {
    const r = await fetch(PI_API + '/' + encodeURIComponent(paymentId) + '/approve', {
      method: 'POST',
      headers: { 'Authorization': 'Key ' + key },
      // Bound the Pi call so a hung upstream can never wedge this function:
      // it fails fast (502) instead of leaving Pi waiting until its own timeout.
      signal: AbortSignal.timeout(30000),
    });
    const text = await r.text();
    if (!r.ok) return res.status(502).json({ ok: false, error: 'Pi approve failed', detail: text.slice(0, 300) });
    return res.status(200).json({ ok: true });
  } catch (e) {
    return res.status(502).json({ ok: false, error: 'Pi approve request failed' });
  }
};
