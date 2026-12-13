// Retro Pixel Fighter — rewarded-ad grant (Vercel serverless).
// POST { adId, accessToken } — adId from Pi.Ads.showAd('rewarded'),
// accessToken from Pi.authenticate().
// The token is validated against Pi's /v2/me; the ad is verified against
// Pi's Platform API (GET /v2/ads_network/status/:adId). A reward is
// granted ONLY when Pi reports mediator_ack_status === 'granted'.
// Grants are recorded in the Blob-backed rewards ledger (one record per
// adId) so the same ad can never pay twice, and capped at 5 granted
// rewards per Pi user per day. Anything unverified fails CLOSED: no
// grant, no record, and the player can retry later.
// Mainnet Platform API: https://api.minepi.com
const lib = require('./_lib');

module.exports = async (req, res) => {
  lib.cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method not allowed' });

  const body = lib.parseBody(req);
  const adId = body && body.adId;
  const accessToken = body && body.accessToken;
  if (!adId || typeof adId !== 'string') {
    return res.status(400).json({ ok: false, error: 'adId required' });
  }
  if (!accessToken || typeof accessToken !== 'string') {
    return res.status(400).json({ ok: false, error: 'accessToken required' });
  }
  const key = lib.piKey();
  if (!key) return res.status(500).json({ ok: false, error: 'PI_API_KEY not configured on the server' });
  if (!lib.blobToken()) return res.status(500).json({ ok: false, error: 'BLOB_READ_WRITE_TOKEN not configured on the server' });

  try {
    // 1. Who is asking? The uid comes from Pi, never from the client.
    const me = await lib.piMe(accessToken);
    const uid = me && (me.uid || (me.user && me.user.uid));
    if (!me || !uid) {
      return res.status(401).json({ ok: false, error: 'invalid Pi access token' });
    }

    // 2. Idempotency: this adId already paid — say so, don't pay again.
    //    Checked BEFORE calling Pi, so a replay costs no verification call.
    const records = await lib.readRewardRecords();
    const existing = records.find((r) => r.adId === adId && r.status === 'granted');
    if (existing) {
      return res.status(200).json({ ok: true, rewarded: false, alreadyGranted: true, amount: 0 });
    }

    // 3. Daily cap (UTC day).
    const today = new Date().toISOString().slice(0, 10);
    if (lib.countRewardsOnDay(records, uid, today) >= lib.REWARD_DAILY_CAP) {
      return res.status(200).json({ ok: true, rewarded: false, reason: 'daily limit reached' });
    }

    // 4. Verify with Pi — the ONLY thing that can grant a reward.
    const lookup = await lib.piGetAdStatus(adId, key);
    if (!lookup.ok || !lookup.data) {
      return res.status(502).json({ ok: false, error: 'ad verification unavailable', detail: String(lookup.raw || '').slice(0, 300) });
    }
    if (lookup.data.mediator_ack_status !== 'granted') {
      // Not granted (pending / revoked / failed / null) — no record is
      // written, so the player can retry this adId later if Pi confirms it.
      return res.status(200).json({ ok: true, rewarded: false, reason: 'ad not confirmed' });
    }

    // 5. Grant: record first, then tell the client. If the write fails,
    //    the client is told NOT to grant — the adId stays unclaimed, so a
    //    retry re-verifies with Pi and can still pay out.
    try {
      await lib.writeRewardRecord({
        adId: adId,
        uid: uid,
        amount: lib.REWARD_AMOUNT,
        status: 'granted',
        timestamp: new Date().toISOString(),
      });
    } catch (e) {
      return res.status(502).json({ ok: false, error: 'reward record write failed' });
    }
    return res.status(200).json({ ok: true, rewarded: true, amount: lib.REWARD_AMOUNT });
  } catch (e) {
    return res.status(502).json({ ok: false, error: 'reward verification failed' });
  }
};
