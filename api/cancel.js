// Retro Pixel Fighter — resolve a stuck txid-less incomplete payment
// (Vercel serverless). Pi's onIncompletePaymentFound fires for a payment
// left unfinished; when it has no txid there is nothing to complete, and
// leaving it unresolved can block the user's future payments. This
// endpoint cancels it with Pi's payment cancel API so the user is unblocked.
// It NEVER cancels a payment that has a txid — that one must be completed.
// Mainnet Platform API: https://api.minepi.com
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
    // 1. Fetch the payment — only cancel a genuinely txid-less one.
    const lookup = await lib.piGetPayment(paymentId, key);
    if (!lookup.ok || !lookup.data) {
      return res.status(502).json({ ok: false, error: 'Pi payment lookup failed', detail: String(lookup.raw || '').slice(0, 300) });
    }
    const payment = lookup.data;
    const txid = payment.transaction && payment.transaction.txid;
    if (txid) {
      return res.status(400).json({ ok: false, error: 'payment has a transaction — complete it instead of cancelling' });
    }
    if (payment.status && payment.status.developer_completed) {
      return res.status(400).json({ ok: false, error: 'payment already completed' });
    }
    if (payment.status && (payment.status.cancelled || payment.status.user_cancelled)) {
      return res.status(200).json({ ok: true, alreadyCancelled: true });
    }

    // 2. Cancel it with Pi.
    const r = await fetch(lib.PI_API_BASE + '/v2/payments/' + encodeURIComponent(paymentId) + '/cancel', {
      method: 'POST',
      headers: { 'Authorization': 'Key ' + key },
      signal: AbortSignal.timeout(30000),
    });
    const text = await r.text();
    if (!r.ok) return res.status(502).json({ ok: false, error: 'Pi cancel failed', detail: text.slice(0, 300) });
    return res.status(200).json({ ok: true });
  } catch (e) {
    return res.status(502).json({ ok: false, error: 'Pi cancel request failed' });
  }
};
