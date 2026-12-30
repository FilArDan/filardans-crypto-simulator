/* ===== Торговля на бирже: сделки по рынку и лимитные ордера ===== */
const { db, getAllCoins, DEFAULT_SPREAD } = require('../db');
const { applyTradePressure } = require('../game/market');
const { placeOrder, cancelOrder, listUserOrders, getOrderBook } = require('../game/orders');
const { shareTradeFee, assertCanSell } = require('../game/companies');
const { TRADE_FEE, quoteTrade, clipToBalance } = require('../game/pricing');
const { postEvent } = require('../game/events');
const { getAllPrices, emitBankUpdate } = require('../game/live');
const { auth, moneyRouter } = require('./middleware');

const router = moneyRouter();

// ── ТОРГОВЛЯ ───────────────────────────────────────────────────────────────────
router.post('/trade', auth, async (req, res) => {
  try {
    const { coin, action } = req.body;
    let amount = parseFloat(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0)
      return res.json({ error: 'Неверное количество' });

    const allCoins = await getAllCoins();
    if (!allCoins.includes(coin)) return res.json({ error: 'Неизвестная монета' });

    const { canTrade, resolveReserveAccount } = require('../game/unions');
    const access = await canTrade(req.session.username, coin, action);
    if (!access.ok) return res.json({ error: access.reason });
    const reserveAccount = await resolveReserveAccount(coin);

    const priceDoc       = await db.prices.findOne({ coin });
    const wallet         = await db.wallets.findOne({ username: req.session.username });
    const exchangeWallet = await db.wallets.findOne({ username: reserveAccount });
    if (action !== 'buy') amount = clipToBalance(amount, wallet[coin] || 0);
    const avgPrice       = quoteTrade(priceDoc, amount, action === 'buy' ? 'buy' : 'sell').avgPrice;
    const spread         = priceDoc.spread > 0 ? priceDoc.spread : DEFAULT_SPREAD;
    const io             = req.app.get('io');

    if (action === 'buy') {
      const askPrice  = avgPrice * (1 + spread);
      const baseValue = askPrice * amount;
      const feeAmount = baseValue * TRADE_FEE;
      const cost      = baseValue + feeAmount;

      if (wallet.usd < cost) return res.json({ error: `Недостаточно USD (нужно $${cost.toFixed(2)})` });

      // Проверяем запас монет у биржи
      const exchangeHas = exchangeWallet ? (exchangeWallet[coin] || 0) : 0;
      if (exchangeHas < amount) {
        return res.json({ error: `Биржа не располагает достаточным запасом ${coin} (доступно: ${exchangeHas.toFixed(4)})` });
      }

      // Игрок платит USD → биржа; биржа отдаёт монеты → игрок
      await db.wallets.update({ username: req.session.username }, { $inc: { usd: -cost,   [coin]: +amount } });
      await db.wallets.update({ username: reserveAccount },       { $inc: { usd: +cost,   [coin]: -amount } });
      await shareTradeFee(coin, feeAmount, [req.session.username]);
      require('../game/volume').recordTrade(coin, baseValue);

      await applyTradePressure(coin, amount, 'buy');
      const updatedPrices = await getAllPrices();
      const updated       = await db.wallets.findOne({ username: req.session.username });
      const txt = `${req.session.username} купил ${Number(amount.toPrecision(6))} ${coin} за $${cost.toFixed(2)} (ask: $${askPrice.toFixed(4)}, комиссия: $${feeAmount.toFixed(2)})`;
      await postEvent(io, txt);
      io.emit('walletUpdate', { username: req.session.username, wallet: updated });
      io.emit('priceUpdate', updatedPrices);
      await emitBankUpdate(io);
      res.json({ wallet: updated, prices: updatedPrices });

    } else {
      const bidPrice  = avgPrice * (1 - spread);
      const baseValue = bidPrice * amount;
      const feeAmount = baseValue * TRADE_FEE;
      const proceeds  = baseValue - feeAmount;

      if ((wallet[coin] || 0) < amount) return res.json({ error: `Недостаточно ${coin}` });
      try { await assertCanSell(wallet, coin, amount); } catch (e) { return res.json({ error: e.message }); }

      // Проверяем резерв USD у биржи — без этого казна может уйти в минус
      const exchangeUsd = exchangeWallet ? (exchangeWallet.usd || 0) : 0;
      if (exchangeUsd < proceeds) {
        return res.json({ error: `Резерв биржи временно не располагает достаточным USD (доступно: $${exchangeUsd.toFixed(2)})` });
      }

      // Игрок отдаёт монеты → биржа; биржа платит USD → игрок
      await db.wallets.update({ username: req.session.username }, { $inc: { usd: +proceeds, [coin]: -amount } });
      await db.wallets.update({ username: reserveAccount },       { $inc: { usd: -proceeds, [coin]: +amount } });
      await shareTradeFee(coin, feeAmount, [req.session.username]);
      require('../game/volume').recordTrade(coin, baseValue);

      await applyTradePressure(coin, amount, 'sell');
      const updatedPrices = await getAllPrices();
      const updated       = await db.wallets.findOne({ username: req.session.username });
      const txt = `${req.session.username} продал ${Number(amount.toPrecision(6))} ${coin} за $${proceeds.toFixed(2)} (bid: $${bidPrice.toFixed(4)}, комиссия: $${feeAmount.toFixed(2)})`;
      await postEvent(io, txt);
      io.emit('walletUpdate', { username: req.session.username, wallet: updated });
      io.emit('priceUpdate', updatedPrices);
      await emitBankUpdate(io);
      res.json({ wallet: updated, prices: updatedPrices });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── ЛИМИТНЫЕ ОРДЕРА ────────────────────────────────────────────────────────────
router.post('/orders', auth, async (req, res) => {
  try {
    const result = await placeOrder({
      username: req.session.username,
      coin:     (req.body.coin || '').toUpperCase(),
      side:     req.body.side,
      price:    req.body.price,
      amount:   req.body.amount,
    }, req.app.get('io'));
    if (result.error) return res.json({ error: result.error });
    res.json(result);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/orders', auth, async (req, res) => {
  try {
    const includeClosed = req.query.status !== 'open';
    res.json(await listUserOrders(req.session.username, includeClosed));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/orders/:id', auth, async (req, res) => {
  try {
    const result = await cancelOrder(req.session.username, req.params.id, req.app.get('io'));
    if (result.error) return res.json({ error: result.error });
    res.json(result);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/orderbook', auth, async (req, res) => {
  try {
    const coin = (req.query.coin || '').toUpperCase();
    if (!coin) return res.json({ error: 'Укажи монету' });
    const book = await getOrderBook(coin, req.session.username);
    if (book.error) return res.json(book);
    res.json(book);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
