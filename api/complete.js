// Retro Pixel Fighter — Pi mainnet payment completion (Vercel serverless).
// Reads PI_API_KEY from Vercel env vars (set by the app owner in the
// Vercel dashboard, never in code or chat). No wallet seed is needed:
// user-to-app approve/complete only uses the Server API Key.
// Only call this after the Pi Wallet returns a txid.
// Mainnet Platform API: https://api.minepi.com
//
// Flow: verify the payment against the server-side catalogue (same check
// as approve) → record a 'pending' ledger entry in Vercel Blob → complete
// the payment with Pi → mark the ledger entry 'completed'. Only completed
// ledger entries grant ownership (see api/owns.js); a pending entry is a
// reconciliation trail for a completion that failed midway.
const lib = require('./_lib');

module.exports = async (req, res) => {
  lib.cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method not allowed' });

  const body = lib.parseBody(req);
  const paymentId = body && body.paymentId;
  const txid = body && body.txid;
  if (!paymentId || typeof paymentId !== 'string') {
    return res.status(400).json({ ok: false, error: 'paymentId required' });
  }
  if (!txid || typeof txid !== 'string') {
    return res.status(400).json({ ok: false, error: 'txid required' });
  }

  const key = lib.piKey();
  if (!key) return res.status(500).json({ ok: false, error: 'PI_API_KEY not configured on the server' });
  if (!lib.blobToken()) return res.status(500).json({ ok: false, error: 'BLOB_READ_WRITE_TOKEN not configured on the server' });

  try {
    // 1. Fetch + verify the payment (amount + metadata vs the catalogue).
    const lookup = await lib.piGetPayment(paymentId, key);
    if (!lookup.ok || !lookup.data) {
      return res.status(502).json({ ok: false, error: 'Pi payment lookup failed', detail: String(lookup.raw || '').slice(0, 300) });
    }
    const check = lib.verifyPaymentDetails(lookup.data);
    if (!check.ok) {
      return res.status(400).json({ ok: false, error: 'payment verification failed', detail: check.error });
    }
    const payment = lookup.data;
    const uid = payment.user_uid || null;

    const baseRecord = {
      paymentId: paymentId,
      txid: txid,
      uid: uid,
      item: check.itemId,
      amount: Number(payment.amount),
      timestamp: new Date().toISOString(),
    };

    // 2. Idempotent recovery: already completed on Pi — just make sure the
    //    ledger has the completed record, then report success.
    if (payment.status && payment.status.developer_completed) {
      try {
        await lib.writeLedgerRecord(Object.assign({}, baseRecord, { status: 'completed' }));
      } catch (e) {
        return res.status(502).json({ ok: false, error: 'ledger write failed' });
      }
      return res.status(200).json({ ok: true, alreadyCompleted: true, item: check.itemId });
    }

    // 3. Record a pending ledger entry BEFORE completing with Pi, so a
    //    failure in step 4 leaves a trail instead of a silent loss.
    try {
      await lib.writeLedgerRecord(Object.assign({}, baseRecord, { status: 'pending' }));
    } catch (e) {
      return res.status(502).json({ ok: false, error: 'ledger write failed' });
    }

    // 4. Complete the payment with Pi.
    const r = await fetch(lib.PI_API_BASE + '/v2/payments/' + encodeURIComponent(paymentId) + '/complete', {
      method: 'POST',
      headers: { 'Authorization': 'Key ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ txid: txid }),
      signal: AbortSignal.timeout(30000),
    });
    const text = await r.text();
    if (!r.ok) return res.status(502).json({ ok: false, error: 'Pi complete failed', detail: text.slice(0, 300) });

    // 5. Mark the ledger entry completed — this is what grants ownership.
    try {
      await lib.writeLedgerRecord(Object.assign({}, baseRecord, { status: 'completed' }));
    } catch (e) {
      // Pi has the payment as completed, so the purchase DID settle; the
      // grant is recoverable from the pending record. Say so honestly.
      return res.status(200).json({ ok: true, item: check.itemId, ledgerWarning: 'payment completed on Pi but the ownership record failed to update — sign in again to recover it' });
    }
    return res.status(200).json({ ok: true, item: check.itemId });
  } catch (e) {
    return res.status(502).json({ ok: false, error: 'Pi complete request failed' });
  }
};
