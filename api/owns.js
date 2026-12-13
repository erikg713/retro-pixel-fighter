// Retro Pixel Fighter — server-side ownership lookup (Vercel serverless).
// POST { accessToken } — the Pi access token from Pi.authenticate().
// The token is validated against Pi's /v2/me; the uid from Pi (never from
// the client) is then checked against the Blob-backed payment ledger.
// Only 'completed' ledger records grant ownership. The client treats this
// response as truth; its localStorage copy is a display cache only.
// Mainnet Platform API: https://api.minepi.com
const lib = require('./_lib');

module.exports = async (req, res) => {
  lib.cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method not allowed' });

  const body = lib.parseBody(req);
  const accessToken = body && body.accessToken;
  if (!accessToken || typeof accessToken !== 'string') {
    return res.status(400).json({ ok: false, error: 'accessToken required' });
  }
  if (!lib.blobToken()) return res.status(500).json({ ok: false, error: 'BLOB_READ_WRITE_TOKEN not configured on the server' });

  try {
    const me = await lib.piMe(accessToken);
    const uid = me && (me.uid || (me.user && me.user.uid));
    if (!me || !uid) {
      return res.status(401).json({ ok: false, error: 'invalid Pi access token' });
    }
    const owned = await lib.ownedItemsFor(uid);
    return res.status(200).json({
      ok: true,
      uid: uid,
      username: me.username || (me.user && me.user.username) || null,
      skins: owned.skins,
      packs: owned.packs,
      payments: owned.payments,
    });
  } catch (e) {
    return res.status(502).json({ ok: false, error: 'ownership lookup failed' });
  }
};
