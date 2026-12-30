/* ===== Токены игроков: условия и выпуск (правила — в game/tokens.js) ===== */
const { db, getAllCoins } = require('../db');
const tokens = require('../game/tokens');
const { postEvent } = require('../game/events');
const { getAllPrices, emitPlayersUpdate, emitBankUpdate } = require('../game/live');
const { auth, moneyRouter } = require('./middleware');

const router = moneyRouter();

router.get('/tokens', auth, async (req, res) => {
  try { res.json(await tokens.playerInfo(req.session.username)); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/tokens/launch', auth, async (req, res) => {
  try {
    const { username } = req.session;
    const { ticker, name, paid } = await tokens.launchToken(username, req.body);
    const io = req.app.get('io');
    await postEvent(io, `🪙 ${username} выпустил токен «${name}» (${ticker}), заплатив $${paid.toFixed(2)}`);
    io.emit('priceUpdate', await getAllPrices());
    io.emit('coinsUpdated', { coins: await getAllCoins() });
    io.emit('walletUpdate', { username, wallet: await db.wallets.findOne({ username }) });
    await emitPlayersUpdate(io);
    await emitBankUpdate(io);
    res.json({ ok: true, ticker });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

module.exports = router;
