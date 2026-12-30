/* ===== Админка: DEX ===== */
const { db } = require('../../db');
const amm = require('../../game/amm');
const { postAdminEvent } = require('../../game/events');
const { auth, adminOnly, moneyRouter } = require('../middleware');

const router = moneyRouter();

// ── AMM: администрирование ───────────────────────────────────────────────────
router.get('/admin/amm/settings', auth, adminOnly, async (req, res) => {
  try { res.json({ enabled: await amm.isAmmEnabled() }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/amm/settings', auth, adminOnly, async (req, res) => {
  try {
    await amm.setAmmEnabled(!!req.body.enabled);
    const io = req.app.get('io');
    io.emit('ammSettingsUpdate', { enabled: !!req.body.enabled });
    res.json({ ok: true, enabled: !!req.body.enabled });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/admin/amm/pools', auth, adminOnly, async (req, res) => {
  try { res.json(await amm.listPoolsAdmin()); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/amm/pool/create', auth, adminOnly, async (req, res) => {
  try {
    const pool = await amm.createPool(req.body.ticker);
    req.app.get('io').emit('ammPoolUpdate', { ticker: pool.ticker });
    res.json({ ok: true, pool });
  } catch(e) { res.json({ error: e.message }); }
});

router.delete('/admin/amm/pool/:ticker', auth, adminOnly, async (req, res) => {
  try {
    const ticker = String(req.params.ticker || '').toUpperCase();
    const refunds = await amm.deletePool(ticker, { force: !!req.body?.force });
    const io = req.app.get('io');

    if (refunds.length) {
      for (const r of refunds) {
        const wallet = await db.wallets.findOne({ username: r.username });
        io.emit('walletUpdate', { username: r.username, wallet });
      }
      await postAdminEvent(io, `🛑 Админ принудительно удалил AMM-пул ${ticker} — ликвидность возвращена ${refunds.length} держател${refunds.length === 1 ? 'ю' : 'ям'} (${refunds.map(r => `${r.username}: ${r.coinOut.toFixed(4)} ${ticker} + ${r.usdOut.toFixed(2)} USD`).join(', ')})`);
    }

    io.emit('ammPoolUpdate', { ticker });
    res.json({ ok: true, refunds });
  } catch(e) { res.json({ error: e.message }); }
});

module.exports = router;
