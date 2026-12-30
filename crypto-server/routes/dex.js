/* ===== DEX: пулы, обмен, ликвидность (правила — в game/amm.js) ===== */
const { db } = require('../db');
const amm = require('../game/amm');
const { postEvent } = require('../game/events');
const { auth, moneyRouter } = require('./middleware');

const router = moneyRouter();

// ── AMM: альтернативный (свободный) рынок ───────────────────────────────────
// Тот же самый тикер/актив, что и на официальной бирже (одно wallet[ticker]
// на игрока) — просто ещё одна площадка с ценой из соотношения резервов
// пула, независимой от db.prices. См. game/amm.js.
router.get('/amm/pools', auth, async (req, res) => {
  try {
    const enabled = await amm.isAmmEnabled();
    const pools = enabled ? await amm.listPools(req.session.username) : [];
    res.json({ enabled, pools });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/amm/price-history', auth, async (req, res) => {
  try {
    const ticker = String(req.query.ticker || '').toUpperCase();
    if (!ticker) return res.json([]);
    res.json(await amm.getPriceHistory(ticker, req.query.limit));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/amm/liquidity/add', auth, async (req, res) => {
  try {
    if (!(await amm.isAmmEnabled())) return res.json({ error: 'AMM-рынок временно отключён администратором' });
    const { ticker, usdAmt, coinAmt } = req.body;
    const result = await amm.addLiquidity(req.session.username, String(ticker || '').toUpperCase(), usdAmt, coinAmt);
    const wallet = await db.wallets.findOne({ username: req.session.username });
    const io = req.app.get('io');
    io.emit('walletUpdate', { username: req.session.username, wallet });
    io.emit('ammPoolUpdate', { ticker: String(ticker || '').toUpperCase() });
    res.json({ ok: true, ...result, wallet });
  } catch(e) { res.json({ error: e.message }); }
});

router.post('/amm/liquidity/remove', auth, async (req, res) => {
  try {
    if (!(await amm.isAmmEnabled())) return res.json({ error: 'AMM-рынок временно отключён администратором' });
    const { ticker, shares } = req.body;
    const result = await amm.removeLiquidity(req.session.username, String(ticker || '').toUpperCase(), shares);
    const wallet = await db.wallets.findOne({ username: req.session.username });
    const io = req.app.get('io');
    io.emit('walletUpdate', { username: req.session.username, wallet });
    io.emit('ammPoolUpdate', { ticker: String(ticker || '').toUpperCase() });
    res.json({ ok: true, ...result, wallet });
  } catch(e) { res.json({ error: e.message }); }
});

router.post('/amm/swap', auth, async (req, res) => {
  try {
    if (!(await amm.isAmmEnabled())) return res.json({ error: 'AMM-рынок временно отключён администратором' });
    const { ticker, action } = req.body;
    const clean = String(ticker || '').toUpperCase();
    const result = await amm.swap(req.session.username, clean, action, req.body.amount);
    const wallet = await db.wallets.findOne({ username: req.session.username });
    const io = req.app.get('io');
    const txt = action === 'buy'
      ? `${req.session.username} купил ${result.received.toFixed(6)} ${clean} на AMM за ${result.spent.toFixed(2)} USD`
      : `${req.session.username} продал ${result.spent.toFixed(6)} ${clean} на AMM за ${result.received.toFixed(2)} USD`;
    await postEvent(io, txt);
    io.emit('walletUpdate', { username: req.session.username, wallet });
    io.emit('ammPoolUpdate', { ticker: clean });
    res.json({ ok: true, ...result, wallet });
  } catch(e) { res.json({ error: e.message }); }
});

module.exports = router;
