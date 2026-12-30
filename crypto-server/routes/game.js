const express = require('express');
const bcrypt  = require('bcryptjs');
const router  = express.Router();
const { db, COINS, COIN_META, getAllCoins, clearHoldings, EXCHANGE_USERNAME, EXCHANGE_CUSTOM_COIN_SUPPLY, DEFAULT_SPREAD, DEFAULT_LIQUIDITY, sanitizeIconUrl } = require('../db');
const { tick, applyTradePressure } = require('../game/market');
const { getBotStats, priceHistory, listBotsRaw, createBot, deleteBot, setBotCash, setBotHoldings, updateBotPreset } = require('../game/bots');
const {
  placeOrder, cancelOrder, listUserOrders, getOrderBook,
  cancelOrdersForCoin, cancelOrdersForUser, MAX_OPEN_ORDERS,
} = require('../game/orders');
const {
  createCompany, updateCompany, listCompanies,
  depositToCompany, adjustCompanyCash, shareTradeFee, closeCompany,
  assertCanSell, withoutLockedShares,
} = require('../game/companies');
const contracts = require('../game/contracts');
const production = require('../game/production');
const {
  createUnion, addMember, removeMember, addBotMember, removeBotMember, deleteUnion,
  addCompanyUnionListing, removeCompanyUnionListing,
  banAsset, unbanAsset, listRestrictions,
  listUnions, listUnionsAdmin, returnHoldingsToReserve,
} = require('../game/unions');
const { getMarketStats } = require('../game/marketStats');
const { allSparklines, getCandles } = require('../game/marketHistory');
const amm = require('../game/amm');
const { quoteTrade, impactFactor, clipToBalance } = require('../game/pricing');
const { withMoneyLock } = require('../game/lock');
const registration = require('../game/registration');
const founding = require('../game/founding');

const TRADE_FEE = 0.004;   // 0.4% комиссия
// Спред теперь по-активно (db.prices[coin].spread, дефолт — DEFAULT_SPREAD из db.js)

// Все изменяющие запросы этого файла выполняются по одному (см. game/lock.js).
// Замок держим, пока не закончит сам обработчик, а не до закрытия соединения:
// иначе его можно было бы снять, оборвав запрос.
for (const method of ['post', 'delete']) {
  const register = router[method].bind(router);
  router[method] = (path, ...handlers) => {
    const handler = handlers.pop();
    return register(path, ...handlers, (req, res, next) => withMoneyLock(() => handler(req, res, next)));
  };
}

function auth(req, res, next) {
  if (!req.session.username) return res.status(401).json({ error: 'Не авторизован' });
  next();
}
function adminOnly(req, res, next) {
  if (req.session.role !== 'admin') return res.status(403).json({ error: 'Только для администратора' });
  next();
}

async function getAllPrices() {
  const docs = await db.prices.find({});
  const obj  = {};
  docs.forEach(d => { obj[d.coin] = d.price; });
  return obj;
}

// Базовая (справочная) цена каждого актива — используется на клиенте только
// для расчёта % изменения в списке активов, на сам матчинг не влияет.
async function getBasePrices() {
  const docs = await db.prices.find({});
  const obj  = {};
  docs.forEach(d => { obj[d.coin] = d.basePrice != null ? d.basePrice : d.price; });
  return obj;
}

// Чувствительность цены к объёму сделки (k из game/pricing.js) — для подсказок
async function getPriceImpacts() {
  const docs = await db.prices.find({});
  return Object.fromEntries(docs.map(d => [d.coin, impactFactor(d)]));
}

// Спред у каждого актива — задаётся ГМом точечно (по умолчанию общий
// DEFAULT_SPREAD). Клиенту нужен, чтобы подсказки в форме сделки совпадали
// с реальным исполнением на сервере.
async function getSpreads() {
  const docs = await db.prices.find({});
  const obj  = {};
  docs.forEach(d => { obj[d.coin] = d.spread > 0 ? d.spread : DEFAULT_SPREAD; });
  return obj;
}

// Валюта государства — чисто отображаемый «скин» над общим расчётным юнитом.
// Пока ГМ не задал свою — используется дефолт без видимых отличий.
const DEFAULT_CURRENCY = { code: 'USC', name: 'Единый кредит', symbol: 'USC ', rate: 1 };
async function getCurrency(nation) {
  const doc = await db.currencies.findOne({ nation });
  return doc
    ? { code: doc.code, name: doc.name, symbol: doc.symbol, rate: doc.rate }
    : { ...DEFAULT_CURRENCY };
}

async function emitBankUpdate(io) {
  try {
    const w = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
    const loans = await db.loans.find({ paid: { $ne: true } });
    const totalIssued = loans.reduce((s, l) => s + (l.principal || 0), 0);
    const totalDebt   = loans.reduce((s, l) => s + (l.due    || 0), 0);
    if (w) io.emit('bankUpdate', { usd: w.usd || 0, totalIssued, totalDebt });
  } catch(_) {}
}

async function emitPlayersUpdate(io) {
  try {
    const prices     = await getAllPrices();
    const allWallets = await db.wallets.find({ username: { $ne: 'admin' } });
    const players = allWallets
      .filter(w => w.username !== EXCHANGE_USERNAME && !w.username.startsWith('UNION_'))
      .map(w => ({ username: w.username, usd: w.usd, coins: w, isBot: false }));
    const bots = (await getBotStats(prices)).map(b => ({
      username: b.username,
      usd:      b.usd,
      coins:    b.coins || {},
      isBot:    true,
      total:    b.total,
    }));
    players.push(...bots);
    io.emit('playersUpdate', players);
  } catch(_) {}
}

// ── ИСТОРИЯ ЦЕН ДЛЯ ЧАРТА ────────────────────────────────────────────────────
router.get('/price-history', auth, async (req, res) => {
  try {
    const coin = (req.query.coin || '').toUpperCase();
    if (!coin) return res.json([]);

    // Последние `limit` тиков как есть — для мини-графиков пулов DEX.
    // График на странице актива берёт готовые свечи из /candles.
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 1000, 1), 7500);

    const docs = await db.priceHistory.raw
      .find({ coin }, { projection: { _id: 0, price: 1, ts: 1 } })
      .sort({ ts: -1 })
      .limit(limit)
      .toArray();
    docs.reverse();

    res.json(docs);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Свечи для графика: range = 1h, 6h, 24h, 7d или all (game/marketHistory.js)
router.get('/candles', auth, async (req, res) => {
  try {
    const coin = String(req.query.coin || '').toUpperCase();
    if (!(await getAllCoins()).includes(coin)) return res.json({ error: 'Неизвестная монета' });
    res.json(await getCandles(coin, String(req.query.range || '24h')));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Мини-графики за сутки для списка активов (game/marketHistory.js)
router.get('/sparklines', auth, (req, res) => res.json(allSparklines()));

// ── ТОП ДЕРЖАТЕЛЕЙ АКТИВА ────────────────────────────────────────────────────
// Игроки + боты, у кого положительный баланс тикера (монета, компания или
// союзный токен — все они технически один и тот же тип поля в db.wallets/
// db.bots.held). Резервные кошельки (биржа, союзы) не игроки — не показываем.
router.get('/holders', auth, async (req, res) => {
  try {
    const coin = (req.query.coin || '').toUpperCase();
    if (!coin) return res.json([]);
    const allCoins = await getAllCoins();
    if (!allCoins.includes(coin)) return res.json([]);

    const [wallets, bots, priceDoc] = await Promise.all([
      db.wallets.find({ [coin]: { $gt: 0 } }),
      db.bots.find({ [`held.${coin}`]: { $gt: 0 } }),
      db.prices.findOne({ coin }),
    ]);
    const maxSupply   = (priceDoc && priceDoc.supply > 0) ? priceDoc.supply : 0;
    // Доля держателя — от Circulating Supply (max supply минус то, что ещё
    // осело в хранилище), а не от голого max supply: то же самое, от чего
    // теперь считается Market Cap в game/marketStats.js, для единообразия.
    const circulating = Math.max(0, maxSupply - ((priceDoc && priceDoc.vaultRemaining) || 0));

    const holders = [];
    wallets.forEach(w => {
      if (w.username === EXCHANGE_USERNAME || w.username.startsWith('UNION_')) return;
      holders.push({ username: w.username, amount: w[coin] || 0, isBot: false });
    });
    bots.forEach(b => {
      holders.push({ username: b.name, amount: (b.held && b.held[coin]) || 0, isBot: true });
    });

    holders.sort((a, b) => b.amount - a.amount);
    const top = holders.slice(0, 10).map(h => ({
      ...h,
      pct:      circulating > 0 ? (h.amount / circulating) * 100 : null,
      pctOfMax: maxSupply   > 0 ? (h.amount / maxSupply)   * 100 : null,
    }));
    res.json(top);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── СОСТОЯНИЕ ──────────────────────────────────────────────────────────────────
router.get('/state', auth, async (req, res) => {
  try {
    const prices     = await getAllPrices();
    const basePrices = await getBasePrices();
    const spreads    = await getSpreads();
    const priceImpacts = await getPriceImpacts();
    const wallet     = await db.wallets.findOne({ username: req.session.username });
    const loans      = await db.loans.find({ username: req.session.username, paid: { $ne: true } });
    // Отметки о тиках идут каждые несколько секунд и вытеснили бы всё остальное
    const events     = await db.events.find({ text: { $ne: 'Торговый цикл завершён 📈' } }).sort({ ts: -1 }).limit(25);
    const allWallets = await db.wallets.find({ username: { $ne: 'admin' } });
    const allCoins   = await getAllCoins();
    const allUsers   = await db.users.find({});
    const profileByUsername = {};
    allUsers.forEach(u => {
      profileByUsername[u.username] = {
        displayName: u.displayName || u.username,
        avatarUrl:   u.avatarPath ? `/avatars/${u.avatarPath}` : null,
      };
    });
    const players = allWallets
      .filter(w => w.username !== EXCHANGE_USERNAME && !w.username.startsWith('UNION_'))
      .map(w => ({
        username: w.username,
        usd: w.usd,
        coins: w,
        isBot: false,
        ...(profileByUsername[w.username] || { displayName: w.username, avatarUrl: null }),
      }));
    const bots = (await getBotStats(prices)).map(b => ({
      username: b.username,
      usd:      b.usd,
      coins:    b.coins || {},
      isBot:    true,
      total:    b.total,
    }));
    players.push(...bots);
    const paused = req.app.get('isPaused')();
    const orders = await listUserOrders(req.session.username, false);

    // Классификация тикеров для группировки по «рынкам» на клиенте — сами
    // тикеры и так видны всем в общем списке coins, здесь лишь помечаем,
    // какие из них не обычная крипта (чтобы не путать их с общим рынком,
    // если у игрока нет доступа к соответствующей компании).
    const allCompanies   = await db.companies.find({});
    const companyTickers = allCompanies.map(c => c.ticker);
    const marketStats    = await getMarketStats();

    res.json({
      prices, basePrices, spreads, priceImpacts, wallet, loans, events, players, coins: allCoins, paused,
      tradeFee: TRADE_FEE,
      openOrders:  orders.open.length,
      lockedUsd:   orders.lockedUsd,
      lockedCoins: orders.lockedCoins,
      maxOpenOrders: MAX_OPEN_ORDERS,
      companyTickers,
      resources: Object.fromEntries((await production.listResources()).map(x => [x.ticker, { name: x.name, unit: x.unit || '' }])),
      marketStats,
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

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
      await shareTradeFee(coin, feeAmount);
      require('../game/volume').recordTrade(coin, baseValue);

      await applyTradePressure(coin, amount, 'buy');
      const updatedPrices = await getAllPrices();
      const updated       = await db.wallets.findOne({ username: req.session.username });
      const txt = `${req.session.username} купил ${Number(amount.toPrecision(6))} ${coin} за $${cost.toFixed(2)} (ask: $${askPrice.toFixed(4)}, комиссия: $${feeAmount.toFixed(2)})`;
      const ev  = { ts: Date.now(), text: txt };
      await db.events.insert(ev);
      io.emit('newEvent', ev);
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
      await shareTradeFee(coin, feeAmount);
      require('../game/volume').recordTrade(coin, baseValue);

      await applyTradePressure(coin, amount, 'sell');
      const updatedPrices = await getAllPrices();
      const updated       = await db.wallets.findOne({ username: req.session.username });
      const txt = `${req.session.username} продал ${Number(amount.toPrecision(6))} ${coin} за $${proceeds.toFixed(2)} (bid: $${bidPrice.toFixed(4)}, комиссия: $${feeAmount.toFixed(2)})`;
      const ev  = { ts: Date.now(), text: txt };
      await db.events.insert(ev);
      io.emit('newEvent', ev);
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

// ── ПЕРЕВОД ────────────────────────────────────────────────────────────────────
router.post('/transfer', auth, async (req, res) => {
  try {
    const { to } = req.body;
    const numAmount = parseFloat(req.body.amount);
    if (!Number.isFinite(numAmount) || numAmount <= 0)
      return res.json({ error: 'Неверная сумма' });
    if (to === req.session.username) return res.json({ error: 'Нельзя переводить себе' });
    if (to === EXCHANGE_USERNAME)    return res.json({ error: 'Нельзя переводить на системный счёт' });

    const from = await db.wallets.findOne({ username: req.session.username });
    if (from.usd < numAmount) return res.json({ error: 'Недостаточно USD' });

    const toUser = await db.wallets.findOne({ username: to });
    const toBot  = !toUser ? await db.bots.findOne({ name: to }) : null;
    if (!toUser && !toBot) return res.json({ error: 'Получатель не найден' });

    await db.wallets.update({ username: req.session.username }, { $inc: { usd: -numAmount } });
    if (toUser) {
      await db.wallets.update({ username: to }, { $inc: { usd: numAmount } });
    } else {
      await db.bots.update({ name: to }, { $inc: { usd: numAmount } });
    }

    const io = req.app.get('io');
    const ev = { ts: Date.now(), text: `${req.session.username} перевёл $${numAmount} → ${to}${toBot ? ' (бот)' : ''}` };
    await db.events.insert(ev);
    io.emit('newEvent', ev);
    await emitPlayersUpdate(io);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── КРЕДИТЫ ────────────────────────────────────────────────────────────────────
router.get('/loan/info', auth, async (req, res) => {
  try {
    const { computeLoanRate, computeMarginRatio, portfolioValue, MAX_LOAN_RATIO, MARGIN_THRESHOLD, LOAN_ORIGINATION_FEE } = require('../game/bank');
    const rate    = computeLoanRate(priceHistory);
    const wallet  = await db.wallets.findOne({ username: req.session.username });
    const prices  = await getAllPrices();
    const coins   = await getAllCoins();
    const portVal = portfolioValue(await withoutLockedShares(wallet), prices, coins);
    const maxLoan = Math.floor(portVal * MAX_LOAN_RATIO);
    const loan    = await db.loans.findOne({ username: req.session.username, paid: { $ne: true } });
    const marginRatio = loan ? computeMarginRatio(wallet, prices, coins, loan.due) : 0;
    res.json({ loan: loan || null, rate: loan && loan.defaulted ? 0 : rate, maxLoan, portVal, marginThreshold: MARGIN_THRESHOLD, marginRatio, fee: LOAN_ORIGINATION_FEE });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/loan', auth, async (req, res) => {
  try {
    const num = parseFloat(req.body.amount);
    if (!num || num < 100) return res.json({ error: 'Минимум $100' });
    const existing = await db.loans.findOne({ username: req.session.username, paid: { $ne: true } });
    if (existing) return res.json({ error: `Сначала погаси текущий долг ($${existing.due.toFixed(2)})` });
    const { computeLoanRate, portfolioValue, MAX_LOAN_RATIO, LOAN_ORIGINATION_FEE } = require('../game/bank');
    const wallet  = await db.wallets.findOne({ username: req.session.username });
    const prices  = await getAllPrices();
    const coins   = await getAllCoins();
    const portVal = portfolioValue(await withoutLockedShares(wallet), prices, coins);
    const maxLoan = Math.floor(portVal * MAX_LOAN_RATIO);
    if (num > maxLoan) return res.json({ error: `Максимум $${maxLoan.toLocaleString('ru')} (${MAX_LOAN_RATIO}× портфель $${portVal.toFixed(0)})` });
    const exchangeWallet = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
    if (!exchangeWallet || exchangeWallet.usd < num) {
      return res.json({ error: 'Биржа временно не может выдать кредит. Попробуй позже.' });
    }
    const rate = computeLoanRate(priceHistory);
    // Комиссия за выдачу удерживается сразу — реальный приток в казну.
    // Заёмщик всё равно должен вернуть полную сумму (due = num).
    const originationFee = num * LOAN_ORIGINATION_FEE;
    const payout          = num - originationFee;
    await db.loans.insert({ username: req.session.username, principal: num, due: num, rate, ts: Date.now(), paid: false });
    await db.wallets.update({ username: req.session.username }, { $inc: { usd: +payout } });
    await db.wallets.update({ username: EXCHANGE_USERNAME },    { $inc: { usd: -payout } });
    const updated = await db.wallets.findOne({ username: req.session.username });
    const io = req.app.get('io');
    const ev = { ts: Date.now(), text: `${req.session.username} взял кредит $${num.toFixed(2)} (на руки $${payout.toFixed(2)}, комиссия $${originationFee.toFixed(2)}, ставка ${(rate * 100).toFixed(3)}%/тик)` };
    await db.events.insert(ev);
    io.emit('newEvent', ev);
    await emitBankUpdate(io);
    res.json({ wallet: updated, rate, due: num });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/repay', auth, async (req, res) => {
  try {
    const loan = await db.loans.findOne({ username: req.session.username, paid: { $ne: true } });
    if (!loan) return res.json({ error: 'Нет активного кредита' });
    const wallet   = await db.wallets.findOne({ username: req.session.username });
    const wantPay  = req.body.amount
      ? Math.min(parseFloat(req.body.amount), loan.due)
      : loan.due;
    if (!wantPay || wantPay <= 0) return res.json({ error: 'Неверная сумма' });
    if (wallet.usd < wantPay) return res.json({ error: `Недостаточно USD. Нужно $${wantPay.toFixed(2)}, есть $${wallet.usd.toFixed(2)}` });
    await db.wallets.update({ username: req.session.username }, { $inc: { usd: -wantPay } });
    await db.wallets.update({ username: EXCHANGE_USERNAME },    { $inc: { usd: +wantPay } });
    const remaining = loan.due - wantPay;
    if (remaining < 0.01) {
      await db.loans.update({ _id: loan._id }, { $set: { due: 0, paid: true } });
    } else {
      await db.loans.update({ _id: loan._id }, { $set: { due: remaining } });
    }
    const updated = await db.wallets.findOne({ username: req.session.username });
    const io = req.app.get('io');
    const ev = { ts: Date.now(), text: `${req.session.username} погасил $${wantPay.toFixed(2)} (остаток: $${Math.max(0, remaining).toFixed(2)})` };
    await db.events.insert(ev);
    io.emit('newEvent', ev);
    await emitBankUpdate(io);
    res.json({ wallet: updated, remaining: Math.max(0, remaining) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: игроки ──────────────────────────────────────────────────────────────
router.get('/admin/players', auth, adminOnly, async (req, res) => {
  try {
    const wallets = await db.wallets.find({});
    const loans   = await db.loans.find({ paid: { $ne: true } });
    const prices  = await getAllPrices();
    const bots    = await getBotStats(prices);
    const users   = await db.users.find({});
    const displayNames = {};
    users.forEach(u => { if (u.displayName) displayNames[u.username] = u.displayName; });
    // Отложенное в открытые ордера: в кошельке этого уже нет, но оно принадлежит игроку
    const locked = {};
    for (const o of await db.orders.find({ status: 'open' })) {
      const l = locked[o.username] = locked[o.username] || { usd: 0, coins: {} };
      l.usd += o.lockedUsd || 0;
      l.coins[o.coin] = (l.coins[o.coin] || 0) + (o.lockedCoin || 0);
    }
    res.json({ wallets, loans, bots, displayNames, locked, online: req.app.get('onlinePlayers')() });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/currency', auth, async (req, res) => {
  try {
    res.json(await getCurrency(req.session.username));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/admin/currencies', auth, adminOnly, async (req, res) => {
  try {
    const wallets = await db.wallets.find({ username: { $nin: [EXCHANGE_USERNAME, 'WARDEN'] } });
    const docs    = await db.currencies.find({});
    const byNation = {};
    docs.forEach(d => { byNation[d.nation] = d; });
    const list = wallets.map(w => {
      const d = byNation[w.username];
      return d
        ? { nation: w.username, code: d.code, name: d.name, symbol: d.symbol, rate: d.rate }
        : { nation: w.username, ...DEFAULT_CURRENCY };
    });
    res.json(list);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/currency/params', auth, adminOnly, async (req, res) => {
  try {
    const { nation, code, name, symbol, rate } = req.body;
    if (!nation) return res.status(400).json({ error: 'Укажите игрока' });
    const user = await db.users.findOne({ username: nation });
    if (!user) return res.status(404).json({ error: 'Игрок не найден' });

    const numRate = parseFloat(rate);
    if (!Number.isFinite(numRate) || numRate <= 0) return res.status(400).json({ error: 'Неверный курс' });

    const patch = {
      code:   String(code   || 'USC').trim().slice(0, 8).toUpperCase(),
      name:   String(name   || 'Единый кредит').trim().slice(0, 32),
      symbol: String(symbol || 'USC ').trim().slice(0, 4),
      rate:   numRate,
      updatedAt: Date.now(),
    };
    await db.currencies.update({ nation }, { $set: { nation, ...patch } }, { upsert: true });

    const ev = { ts: Date.now(), text: `Админ установил валюту игрока ${nation}: ${patch.name} (${patch.code}), курс 1 ${patch.code} = USC ${patch.rate}` };
    await db.events.insert(ev);
    const io = req.app.get('io');
    io.emit('newEvent', ev);
    io.emit('currencyUpdate', { nation, currency: patch });
    res.json({ ok: true, currency: patch });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/set-cash', auth, adminOnly, async (req, res) => {
  try {
    const { username, usd } = req.body;
    if (username === EXCHANGE_USERNAME) return res.status(403).json({ error: 'Нельзя менять баланс EXCHANGE вручную' });
    await db.wallets.update({ username }, { $set: { usd: parseFloat(usd) } });
    const ev = { ts: Date.now(), text: `Админ установил баланс ${username}: $${usd}` };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Единственное разрешённое место для ручной правки казны биржи (EXCHANGE) —
// обычный редактор кошелька игрока (/admin/set-cash, /admin/player/wallet)
// намеренно блокирует EXCHANGE, чтобы её не задели случайно вместе с игроком.
router.post('/admin/bank/balance', auth, adminOnly, async (req, res) => {
  try {
    const delta = parseFloat(req.body.delta);
    if (!Number.isFinite(delta) || delta === 0) return res.status(400).json({ error: 'Неверная сумма' });
    const exchWallet = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
    if (!exchWallet) return res.status(404).json({ error: 'Кошелёк биржи не найден' });
    const newUsd = (exchWallet.usd || 0) + delta;
    if (newUsd < 0) return res.status(400).json({ error: `Итоговый баланс ушёл бы в минус ($${newUsd.toFixed(2)})` });
    await db.wallets.update({ username: EXCHANGE_USERNAME }, { $set: { usd: newUsd } });

    const io = req.app.get('io');
    const ev = {
      ts: Date.now(),
      text: `Админ ${delta > 0 ? 'пополнил' : 'уменьшил'} баланс биржи на $${Math.abs(delta).toFixed(2)} (новый баланс: $${newUsd.toFixed(2)})`,
    };
    await db.events.insert(ev);
    io.emit('newEvent', ev);
    await emitBankUpdate(io);
    res.json({ ok: true, usd: newUsd });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/player/wallet', auth, adminOnly, async (req, res) => {
  try {
    const { username, patch } = req.body;
    if (!username) return res.status(400).json({ error: 'Укажите игрока' });
    if (username === EXCHANGE_USERNAME) return res.status(403).json({ error: 'Нельзя менять баланс EXCHANGE вручную' });
    const wallet = await db.wallets.findOne({ username });
    if (!wallet) return res.status(404).json({ error: 'Кошелёк не найден' });

    const allCoins = await getAllCoins();
    const set = {};
    if (patch && patch.usd != null) {
      const usd = parseFloat(patch.usd);
      if (!Number.isFinite(usd) || usd < 0) return res.status(400).json({ error: 'Неверный баланс USD' });
      set.usd = usd;
    }
    for (const coin of allCoins) {
      if (!patch || patch[coin] == null) continue;
      const qty = parseFloat(patch[coin]);
      if (!Number.isFinite(qty) || qty < 0) return res.status(400).json({ error: `Неверное количество ${coin}` });
      set[coin] = qty;
    }
    if (Object.keys(set).length) {
      await db.wallets.update({ username }, { $set: set });
      const ev = { ts: Date.now(), text: `Админ изменил активы игрока ${username}` };
      await db.events.insert(ev);
      const io = req.app.get('io');
      io.emit('newEvent', ev);
    }

    const updated = await db.wallets.findOne({ username });
    req.app.get('io').emit('walletUpdate', { username, wallet: updated });
    res.json({ ok: true, wallet: updated });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/player/create', auth, adminOnly, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const startUsd = parseFloat(req.body.startUsd);
    if (!username) return res.status(400).json({ error: 'Укажите имя игрока' });
    if (password.length < 8) return res.status(400).json({ error: 'Пароль слишком короткий (мин. 8 символов)' });
    if (username === EXCHANGE_USERNAME || username === 'WARDEN')
      return res.status(400).json({ error: 'Зарезервированное имя' });
    const exists = await db.users.findOne({ username });
    if (exists) return res.status(409).json({ error: 'Игрок с таким именем уже существует' });

    const hash = bcrypt.hashSync(password, 10);
    await db.users.insert({ username, passwordHash: hash, role: 'player' });
    const walletDoc = { username, usd: Number.isFinite(startUsd) && startUsd >= 0 ? startUsd : 10000 };
    for (const coin of await getAllCoins()) walletDoc[coin] = 0;
    await db.wallets.insert(walletDoc);

    const ev = { ts: Date.now(), text: `Админ создал игрока: ${username}` };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/player/password', auth, adminOnly, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (password.length < 8) return res.status(400).json({ error: 'Пароль слишком короткий (мин. 8 символов)' });
    const user = await db.users.findOne({ username });
    if (!user) return res.status(404).json({ error: 'Пользователь не найден' });

    const hash = bcrypt.hashSync(password, 10);
    await db.users.update({ username }, { $set: { passwordHash: hash } });
    const ev = { ts: Date.now(), text: `Админ сменил пароль игроку: ${username}` };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/admin/player/:username', auth, adminOnly, async (req, res) => {
  try {
    const { username } = req.params;
    if (username === 'admin' || username === 'WARDEN' || username === EXCHANGE_USERNAME)
      return res.status(403).json({ error: 'Системные аккаунты нельзя удалять' });
    const user = await db.users.findOne({ username });
    if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
    // Сначала снимаем ордера — резервы вернутся в кошелёк, который удаляется следом
    await cancelOrdersForUser(username, req.app.get('io'));
    await db.orders.remove({ username }, { multi: true });

    // Активы (монеты, акции компаний, союзные токены) возвращаются на резерв
    // биржи, а не пропадают вместе с удалённым аккаунтом — иначе холдинг
    // навсегда выпадает из обращения для активов с ограниченным supply.
    const wallet = await db.wallets.findOne({ username });
    if (wallet) {
      const holdings = { ...wallet };
      delete holdings._id;
      delete holdings.username;
      delete holdings.usd;
      await returnHoldingsToReserve(holdings);
    }

    await db.users.remove({ username }, {});
    await db.wallets.remove({ username }, {});
    await db.loans.remove({ username }, { multi: true });
    await db.companyApplications.remove({ username }, { multi: true });
    const ev = { ts: Date.now(), text: `Админ удалил аккаунт: ${username}` };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: кредиты (работает и для игроков, и для ботов — общая коллекция) ──────
router.post('/admin/loan/repay', auth, adminOnly, async (req, res) => {
  try {
    const { username, amount } = req.body;
    if (!username) return res.status(400).json({ error: 'Укажите должника' });
    const loan = await db.loans.findOne({ username, paid: { $ne: true } });
    if (!loan) return res.status(404).json({ error: 'Активный кредит не найден' });

    const isBot  = !!loan.isBot;
    const holder = isBot ? await db.bots.findOne({ name: username }) : await db.wallets.findOne({ username });
    if (!holder) return res.status(404).json({ error: 'Должник не найден' });

    const wantPay = amount != null ? Math.min(parseFloat(amount), loan.due) : loan.due;
    if (!Number.isFinite(wantPay) || wantPay <= 0) return res.status(400).json({ error: 'Неверная сумма' });
    const balance = holder.usd || 0;
    if (balance < wantPay) return res.status(400).json({ error: `У ${username} недостаточно USD (есть $${balance.toFixed(2)})` });

    if (isBot) await db.bots.update({ name: username }, { $inc: { usd: -wantPay } });
    else       await db.wallets.update({ username },     { $inc: { usd: -wantPay } });
    await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { usd: +wantPay } });

    const remaining = Math.max(0, loan.due - wantPay);
    if (remaining < 0.01) await db.loans.update({ _id: loan._id }, { $set: { due: 0, paid: true } });
    else                  await db.loans.update({ _id: loan._id }, { $set: { due: remaining } });

    const ev = { ts: Date.now(), text: `Админ погасил $${wantPay.toFixed(2)} долга за ${username} (остаток: $${remaining.toFixed(2)})` };
    await db.events.insert(ev);
    const io = req.app.get('io');
    io.emit('newEvent', ev);
    await emitBankUpdate(io);
    res.json({ ok: true, remaining });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/loan/forgive', auth, adminOnly, async (req, res) => {
  try {
    const { username } = req.body;
    if (!username) return res.status(400).json({ error: 'Укажите должника' });
    const loan = await db.loans.findOne({ username, paid: { $ne: true } });
    if (!loan) return res.status(404).json({ error: 'Активный кредит не найден' });

    await db.loans.update({ _id: loan._id }, { $set: { due: 0, paid: true } });
    const ev = { ts: Date.now(), text: `Админ списал долг ${username} ($${loan.due.toFixed(2)})` };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: приглашения ────────────────────────────────────────────────────────
router.get('/admin/invites', auth, adminOnly, async (req, res) => {
  try {
    const [enabled, invites] = await Promise.all([
      registration.isRegistrationEnabled(), registration.listInvites(),
    ]);
    res.json({ enabled, invites });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/invites', auth, adminOnly, async (req, res) => {
  try {
    res.json({ ok: true, invite: await registration.createInvite(req.body) });
  } catch(e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/admin/invites/revoke', auth, adminOnly, async (req, res) => {
  try {
    await registration.revokeInvite(req.body.id);
    res.json({ ok: true });
  } catch(e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/admin/registration', auth, adminOnly, async (req, res) => {
  try {
    const enabled = req.body.enabled === true;
    await registration.setRegistrationEnabled(enabled);
    res.json({ ok: true, enabled });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: пауза ───────────────────────────────────────────────────────────────
router.get('/admin/pause-status', auth, adminOnly, (req, res) => {
  res.json({ paused: req.app.get('isPaused')() });
});

router.post('/admin/pause', auth, adminOnly, async (req, res) => {
  try {
    req.app.get('setPaused')(true);
    const ev = { ts: Date.now(), text: '⏸️ Админ поставил игру на паузу' };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true, paused: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/resume', auth, adminOnly, async (req, res) => {
  try {
    req.app.get('setPaused')(false);
    const ev = { ts: Date.now(), text: '▶️ Админ возобновил игру' };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true, paused: false });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: боты ────────────────────────────────────────────────────────────────
router.get('/admin/bots', auth, adminOnly, async (req, res) => {
  try {
    const prices = await getAllPrices();
    const stats  = await getBotStats(prices);
    res.json(stats);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/bot/preset', auth, adminOnly, async (req, res) => {
  try {
    const { name, type } = req.body;
    if (!name) return res.json({ error: 'Укажи имя бота' });
    const updated = await updateBotPreset(name, type);
    const PRESET_LABELS = { bull: '🐂 Агрессор', fox: '🦊 Осторожный', croc: '🐊 Накопитель' };
    const ev = { ts: Date.now(), text: `Админ изменил пресет бота ${name}: ${PRESET_LABELS[type] || type}` };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true, bot: updated });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/bot/cash', auth, adminOnly, async (req, res) => {
  try {
    const { name, usd } = req.body;
    if (!name) return res.json({ error: 'Укажи имя бота' });
    const updated = await setBotCash(name, usd);
    const ev = { ts: Date.now(), text: `Админ установил баланс бота ${name}: $${parseFloat(usd).toFixed(2)}` };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true, bot: updated });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/bot/holdings', auth, adminOnly, async (req, res) => {
  try {
    const { name, held } = req.body;
    if (!name) return res.status(400).json({ error: 'Укажи имя бота' });
    const updated = await setBotHoldings(name, held || {});
    const ev = { ts: Date.now(), text: `Админ изменил активы бота ${name}` };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true, bot: updated });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.post('/admin/bot/create', auth, adminOnly, async (req, res) => {
  try {
    const { name, type, usd } = req.body;
    const bot = await createBot({ name, type, usd });
    const PRESET_LABELS = { bull: '🐂 Агрессор', fox: '🦊 Осторожный', croc: '🐊 Накопитель' };
    const ev = { ts: Date.now(), text: `Админ создал бота: ${name} (${PRESET_LABELS[type] || type})` };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true, bot });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/admin/bot/:name', auth, adminOnly, async (req, res) => {
  try {
    const name = decodeURIComponent(req.params.name);
    await deleteBot(name);
    const ev = { ts: Date.now(), text: `Админ удалил бота: ${name}` };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: параметры монет ─────────────────────────────────────────────────────
router.get('/admin/coins', auth, adminOnly, async (req, res) => {
  try {
    const docs   = await db.prices.find({});
    const custom = await db.customCoins.find({});
    const customTickers = new Set(custom.map(c => c.ticker));
    const exchWallet = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
    const meta = {};
    docs.forEach(d => {
      const isBase = COINS.includes(d.coin);
      meta[d.coin] = {
        price:     d.price,
        basePrice: d.basePrice,
        vol:       d.vol,
        drift:     d.drift,
        supply:    d.supply,
        spread:    d.spread > 0 ? d.spread : DEFAULT_SPREAD,
        liquidity: d.liquidity > 0 ? d.liquidity : DEFAULT_LIQUIDITY,
        icon:      d.icon || null,
        vaultRemaining:  d.vaultRemaining || 0,
        exchangeReserve: (exchWallet && exchWallet[d.coin]) || 0,
        isCustom:  customTickers.has(d.coin),
        isBase,
        name:  isBase ? (COIN_META[d.coin]?.name  || d.coin) : (custom.find(c => c.ticker === d.coin)?.name  || d.coin),
      };
    });
    res.json(meta);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/coin/params', auth, adminOnly, async (req, res) => {
  try {
    const { coin, vol, drift, supply, basePrice, spread, liquidity, icon } = req.body;
    const allCoins = await getAllCoins();
    if (!allCoins.includes(coin)) return res.json({ error: 'Неизвестная монета' });
    const doc   = await db.prices.findOne({ coin });
    const patch = {};
    if (vol       != null) patch.vol       = Math.max(0.005, Math.min(0.30, parseFloat(vol)));
    if (drift     != null) patch.drift     = Math.max(-0.10, Math.min(0.10, parseFloat(drift)));
    if (basePrice != null) patch.basePrice = Math.max(0.0001, parseFloat(basePrice));
    if (spread    != null) patch.spread    = Math.max(0, Math.min(0.20, parseFloat(spread)));
    if (liquidity != null) patch.liquidity = Math.max(0.05, Math.min(20, parseFloat(liquidity)));
    if (icon      != null) patch.icon      = sanitizeIconUrl(icon);
    if (supply != null && parseFloat(supply) > 0) {
      const oldMcap   = doc.price * (doc.supply || 1);
      const newSupply = parseFloat(supply);
      patch.supply = newSupply;
      patch.price  = Math.max(0.0001, oldMcap / newSupply);
    }
    await db.prices.update({ coin }, { $set: patch });

    // Если supply (max supply) уменьшили — хранилище + резерв биржи не
    // должны остаться больше нового supply, иначе биржа сможет продать
    // монет сверх заявленного максимума. Сначала подрезаем хранилище (это
    // просто невыпущенный запас, ничей баланс не трогает), и только если
    // этого не хватило — подрезаем сам резерв биржи.
    if (patch.supply != null) {
      const curVault = doc.vaultRemaining || 0;
      let newVault = curVault;
      if (curVault > patch.supply) {
        newVault = patch.supply;
        await db.prices.update({ coin }, { $set: { vaultRemaining: newVault } });
      }
      const exch = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
      const curReserve = (exch && exch[coin]) || 0;
      const maxReserve = Math.max(0, patch.supply - newVault);
      if (curReserve > maxReserve) {
        await db.wallets.update({ username: EXCHANGE_USERNAME }, { $set: { [coin]: maxReserve } });
      }
    }
    const updatedPrices = await getAllPrices();
    const parts = [];
    if (patch.vol       != null) parts.push(`vol=${(patch.vol*100).toFixed(1)}%`);
    if (patch.drift     != null) parts.push(`drift=${patch.drift>=0?'+':''}${(patch.drift*100).toFixed(1)}%`);
    if (patch.supply    != null) parts.push(`supply=${patch.supply.toLocaleString('ru')}`);
    if (patch.spread    != null) parts.push(`спред=±${(patch.spread*100).toFixed(2)}%`);
    if (patch.liquidity != null) parts.push(`ликвидность=×${patch.liquidity}`);
    const ev = { ts: Date.now(), text: `Админ изменил параметры ${coin}: ${parts.join(', ')}` };
    await db.events.insert(ev);
    const io = req.app.get('io');
    io.emit('newEvent', ev);
    io.emit('priceUpdate', updatedPrices);
    res.json({ ok: true, prices: updatedPrices });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Выпуск монет из хранилища (vaultRemaining) на резерв биржи — чтобы ГМ мог
// разогреть застоявшуюся торговлю, не пересоздавая актив и не трогая
// чужие балансы вручную. Не имеет отношения к supply (max supply) — просто
// перекладывает уже учтённый в нём запас из "не выпущено" в "продаётся".
router.post('/admin/coin/release-vault', auth, adminOnly, async (req, res) => {
  try {
    const coin   = String(req.body.coin || '').toUpperCase();
    const amount = parseFloat(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0) return res.json({ error: 'Укажи количество больше нуля' });

    const doc = await db.prices.findOne({ coin });
    if (!doc) return res.json({ error: 'Неизвестная монета' });
    const vaultRemaining = doc.vaultRemaining || 0;
    if (amount > vaultRemaining) {
      return res.json({ error: `В хранилище только ${vaultRemaining.toLocaleString('ru')} ${coin}` });
    }

    await db.prices.update({ coin }, { $inc: { vaultRemaining: -amount } });
    await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { [coin]: amount } });

    const ev = { ts: Date.now(), text: `Админ выпустил из хранилища на биржу: ${amount.toLocaleString('ru')} ${coin}` };
    await db.events.insert(ev);
    const io = req.app.get('io');
    io.emit('newEvent', ev);
    res.json({ ok: true, vaultRemaining: vaultRemaining - amount });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Обратная операция: снять монеты с резерва биржи обратно в хранилище —
// сузить доступный флоат, если ГМ решил, что торговля стала слишком лёгкой.
// Можно отозвать только то, что физически ещё лежит на бирже нераспроданным
// (exchangeReserve) — то, что уже купили игроки/боты, не трогаем.
router.post('/admin/coin/recall-vault', auth, adminOnly, async (req, res) => {
  try {
    const coin   = String(req.body.coin || '').toUpperCase();
    const amount = parseFloat(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0) return res.json({ error: 'Укажи количество больше нуля' });

    const doc = await db.prices.findOne({ coin });
    if (!doc) return res.json({ error: 'Неизвестная монета' });

    const exch = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
    const exchangeReserve = (exch && exch[coin]) || 0;
    if (amount > exchangeReserve) {
      return res.json({ error: `На бирже нераспроданными сейчас только ${exchangeReserve.toLocaleString('ru')} ${coin}` });
    }

    await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { [coin]: -amount } });
    await db.prices.update({ coin }, { $inc: { vaultRemaining: amount } });

    const ev = { ts: Date.now(), text: `Админ отозвал с биржи в хранилище: ${amount.toLocaleString('ru')} ${coin}` };
    await db.events.insert(ev);
    const io = req.app.get('io');
    io.emit('newEvent', ev);
    res.json({ ok: true, vaultRemaining: (doc.vaultRemaining || 0) + amount });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/coin/create', auth, adminOnly, async (req, res) => {
  try {
    let { ticker, name, price, vol, drift, supply, icon } = req.body;
    ticker = (ticker || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    if (!ticker || ticker.length < 1) return res.json({ error: 'Укажи тикер (1–8 букв/цифр)' });
    const allCoins = await getAllCoins();
    if (allCoins.includes(ticker)) return res.json({ error: `Монета ${ticker} уже существует` });
    const isBase = COINS.includes(ticker);
    const baseMeta = isBase ? COIN_META[ticker] : null;
    const startPrice  = Math.max(0.0001, parseFloat(price)  || (baseMeta?.basePrice ?? 1));
    const startVol    = Math.max(0.005, Math.min(0.30, parseFloat(vol) || (baseMeta?.vol ?? 0.05)));
    const startDrift  = Math.max(-0.10, Math.min(0.10, parseFloat(drift) || 0));
    const startSupply = Math.max(1, parseFloat(supply) || (baseMeta?.supply ?? 1000000));
    const coinName    = name  || (baseMeta?.name  ?? ticker);
    const startIcon   = sanitizeIconUrl(icon);

    // Выдаём бирже начальный запас новой монеты — не больше заявленного
    // supply (иначе биржа может продать игрокам больше монет, чем вообще
    // существует: баг, из-за которого при supply=50 удавалось скупить
    // сотни штук — резерв биржи раньше не зависел от supply вообще). Остаток
    // оседает в хранилище — ГМ сможет позже довыпустить его на биржу через
    // /admin/coin/release-vault, если торговля застоится.
    const exchangeReserve = Math.min(startSupply, EXCHANGE_CUSTOM_COIN_SUPPLY);
    const vaultRemaining  = startSupply - exchangeReserve;

    await db.prices.insert({
      coin: ticker, price: startPrice, basePrice: startPrice, vol: startVol, drift: startDrift,
      supply: startSupply, icon: startIcon, vaultRemaining,
    });
    await clearHoldings(ticker);
    if (!isBase) await db.customCoins.insert({ ticker, name: coinName, createdAt: Date.now() });
    await db.wallets.update({ username: EXCHANGE_USERNAME }, { $set: { [ticker]: exchangeReserve } });

    // Записываем первую точку в историю цен
    await db.priceHistory.insert({ coin: ticker, price: startPrice, ts: Date.now() });

    const allCoinsNew   = await getAllCoins();
    const updatedPrices = await getAllPrices();
    const ev = { ts: Date.now(), text: `Админ создал монету: ${ticker} (${coinName}), цена $${startPrice}` };
    await db.events.insert(ev);
    const io = req.app.get('io');
    io.emit('newEvent', ev);
    io.emit('priceUpdate', updatedPrices);
    io.emit('coinsUpdated', { coins: allCoinsNew });
    res.json({ ok: true, ticker, coins: allCoinsNew, prices: updatedPrices });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Снимает ордера, выкупает монету у всех держателей по рыночной цене и удаляет
// её из db.prices. Для компаний не годится: их держатели получают кассу
// (см. closeCompany в game/companies.js).
// fundingAccount — чей кошелёк финансирует выкуп (обычно EXCHANGE, но для
// союзного токена это резерв самого союза).
async function buybackAndRemoveAsset(ticker, io, fundingAccount = EXCHANGE_USERNAME) {
  const priceDoc = await db.prices.findOne({ coin: ticker });
  if (!priceDoc) return false;
  const curPrice = priceDoc.price || 0;
  // Снимаем лимитные ордера по монете — резервы возвращаются игрокам до выкупа
  await cancelOrdersForCoin(ticker, io);
  await contracts.releaseCoin(ticker, curPrice, io);
  const wallets = await db.wallets.find({ username: { $ne: fundingAccount } });
  for (const w of wallets) {
    const holding = w[ticker] || 0;
    if (holding > 0 && curPrice > 0) {
      // Выкупаем монеты у игроков за USD биржи/резерва
      await db.wallets.update({ _id: w._id }, { $inc: { usd: holding * curPrice }, $set: { [ticker]: 0 } });
      await db.wallets.update({ username: fundingAccount }, { $inc: { usd: -(holding * curPrice) }, $set: { [ticker]: 0 } });
    }
  }
  // У ботов — на тех же условиях
  for (const bot of await db.bots.find({ [`held.${ticker}`]: { $gt: 0 } })) {
    const payout = bot.held[ticker] * curPrice;
    await db.bots.update({ _id: bot._id }, { $inc: { usd: payout } });
    await db.wallets.update({ username: fundingAccount }, { $inc: { usd: -payout } });
  }
  await clearHoldings(ticker);
  await db.prices.remove({ coin: ticker }, {});
  await db.customCoins.remove({ ticker }, {});
  // История цен (db.priceHistory) сознательно НЕ трогается — она никогда не
  // удаляется, даже при удалении самого актива. Если тикер потом создадут
  // заново, его старый график никуда не денется.
  return true;
}

router.delete('/admin/coin/:ticker', auth, adminOnly, async (req, res) => {
  try {
    const ticker = (req.params.ticker || '').toUpperCase();
    const io = req.app.get('io');
    // Иначе касса компании пропала бы вместе с тикером
    if (await db.companies.findOne({ ticker }))
      return res.status(400).json({ error: `${ticker} — компания, ликвидируй её в разделе «Компании»` });
    const removed = await buybackAndRemoveAsset(ticker, io);
    if (!removed) return res.status(404).json({ error: 'Монета не найдена' });
    const allCoinsNew   = await getAllCoins();
    const updatedPrices = await getAllPrices();
    const ev = { ts: Date.now(), text: `Админ удалил монету: ${ticker}` };
    await db.events.insert(ev);
    io.emit('newEvent', ev);
    io.emit('priceUpdate', updatedPrices);
    io.emit('coinsUpdated', { coins: allCoinsNew });
    res.json({ ok: true, coins: allCoinsNew });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: компании ───────────────────────────────────────────────────────────
router.get('/admin/companies', auth, adminOnly, async (req, res) => {
  try {
    const prices = await getAllPrices();
    res.json(await listCompanies(prices));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/company/create', auth, adminOnly, async (req, res) => {
  try {
    const company = await createCompany(req.body);
    const allCoinsNew   = await getAllCoins();
    const updatedPrices = await getAllPrices();
    const ev = { ts: Date.now(), text: `Админ основал компанию: ${company.name} (${company.ticker}), владелец — ${company.ownerNation}` };
    await db.events.insert(ev);
    const io = req.app.get('io');
    io.emit('newEvent', ev);
    io.emit('priceUpdate', updatedPrices);
    io.emit('coinsUpdated', { coins: allCoinsNew });
    await emitPlayersUpdate(io);
    res.json({ ok: true, company, coins: allCoinsNew, prices: updatedPrices });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.post('/admin/company/params', auth, adminOnly, async (req, res) => {
  try {
    const { ticker, revenuePerTick, ownerNation, icon, visibility } = req.body;
    const company = await updateCompany(ticker, { revenuePerTick, ownerNation, icon, visibility });
    const io = req.app.get('io');
    // После закрытия заявки на покупку остаются только у тех, у кого есть доступ
    if (visibility === 'private') {
      const { canTrade } = require('../game/unions');
      await cancelOrdersForCoin(company.ticker, io, async o => o.side === 'sell' || (await canTrade(o.username, company.ticker)).ok);
    }
    const ev = {
      ts: Date.now(),
      text: visibility === 'public'  ? `Админ открыл акции ${company.ticker} для всех`
          : visibility === 'private' ? `Админ закрыл акции ${company.ticker} для новых покупателей`
          : `Админ изменил параметры компании ${company.ticker}`,
    };
    await db.events.insert(ev);
    io.emit('newEvent', ev);
    if (visibility != null) io.emit('coinsUpdated', { coins: await getAllCoins() });
    res.json({ ok: true, company });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.post('/admin/company/cash', auth, adminOnly, async (req, res) => {
  try {
    const { ticker, delta } = req.body;
    const company = await adjustCompanyCash(ticker, delta);
    const ev = {
      ts: Date.now(),
      text: `Админ ${delta > 0 ? 'внёс в кассу' : 'изъял из кассы'} ${company.ticker} $${Math.abs(delta).toFixed(2)}`,
    };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true, cash: company.cash });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.delete('/admin/company/:ticker', auth, adminOnly, async (req, res) => {
  try {
    const ticker = (req.params.ticker || '').toUpperCase();
    const io = req.app.get('io');
    if (!(await db.companies.findOne({ ticker }))) return res.status(404).json({ error: 'Компания не найдена' });
    // Акции из ордеров и пула DEX тоже участвуют в разделе кассы
    await cancelOrdersForCoin(ticker, io);
    if (await amm.getPool(ticker)) await amm.deletePool(ticker, { force: true });
    await contracts.releaseCompany(ticker, io); // залоги, награды и склад — в кассу до её раздела
    const shared = await closeCompany(ticker, io);
    const allCoinsNew   = await getAllCoins();
    const updatedPrices = await getAllPrices();
    const ev = { ts: Date.now(), text: `Админ ликвидировал компанию: ${ticker}${shared > 0 ? `, касса $${shared.toFixed(2)} разделена между держателями` : ''}` };
    await db.events.insert(ev);
    io.emit('newEvent', ev);
    io.emit('priceUpdate', updatedPrices);
    io.emit('coinsUpdated', { coins: allCoinsNew });
    await emitPlayersUpdate(io);
    res.json({ ok: true, coins: allCoinsNew });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/companies', auth, async (req, res) => {
  try {
    const prices = await getAllPrices();
    res.json(await listCompanies(prices, req.session.username));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/company/deposit', auth, async (req, res) => {
  try {
    const { username } = req.session;
    const amount  = Number(req.body.amount);
    const company = await depositToCompany(username, req.body.ticker, amount);
    const io = req.app.get('io');
    const ev = { ts: Date.now(), text: `${username} внёс $${amount.toFixed(2)} в кассу ${company.name} (${company.ticker})` };
    await db.events.insert(ev);
    io.emit('newEvent', ev);
    await emitPlayersUpdate(io);
    res.json({ ok: true, cash: company.cash });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

// ── КОНТРАКТЫ (game/contracts.js) ─────────────────────────────────────────────
// action выполняет операцию и возвращает строку для ленты (или ничего)
function contractRoute(action, icon = '📜') {
  return async (req, res) => {
    try {
      const io   = req.app.get('io');
      const text = await action(req, io);
      if (text) {
        const ev = { ts: Date.now(), text: `${icon} ${text}` };
        await db.events.insert(ev);
        io.emit('newEvent', ev);
      }
      io.emit('contractsUpdate');
      await emitBankUpdate(io);
      res.json({ ok: true });
    } catch(e) { res.status(400).json({ error: e.message }); }
  };
}

const createdText = async c =>
  `Новый контракт «${c.title}»: заказчик — ${await contracts.customerName(c)}, награда $${c.reward.toFixed(2)}`;

router.get('/contracts', auth, async (req, res) => {
  try {
    res.json(await contracts.listContracts(req.session.username));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/admin/contracts', auth, adminOnly, async (req, res) => {
  try {
    res.json(await contracts.listContracts());
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/contract/create', auth, adminOnly, contractRoute(async req =>
  createdText(await contracts.createContract(req.body))));

router.post('/admin/contract/resolve', auth, adminOnly, contractRoute(async (req, io) => {
  await contracts.announce(io, await contracts.resolveContract(req.body.id, req.body.result), 'решение ГМа');
}));

router.post('/contract/create', auth, contractRoute(async req =>
  createdText(await contracts.createContract(req.body, req.session.username))));

router.post('/contract/take', auth, contractRoute(async req => {
  const c = await contracts.takeContract(req.session.username, req.body.id, req.body.ticker);
  return `${c.executor} взяла контракт «${c.title}»`;
}));

router.post('/contract/supply', auth, contractRoute(async (req, io) => {
  const { contract, amount, cost } = await contracts.supplyContract(req.session.username, req.body.id, req.body.amount);
  if (cost > 0) io.emit('priceUpdate', await getAllPrices());
  if (contract.status === 'done') { await contracts.announce(io, contract); return; }
  return `${contract.executor} поставила ${Number(amount.toFixed(4))} ${contract.coin} по контракту «${contract.title}»`;
}));

router.post('/contract/submit', auth, contractRoute(async req => {
  const c = await contracts.submitContract(req.session.username, req.body.id);
  return `${c.executor} сдала работу «${c.title}», ждёт решения ГМа`;
}));

router.post('/contract/cancel', auth, contractRoute(async (req, io) => {
  await contracts.announce(io, await contracts.withdrawContract(req.session.username, req.body.id), 'заказчик передумал');
}));

router.post('/company/sell', auth, contractRoute(async (req, io) => {
  const { ticker, coin, amount } = req.body;
  const sold = await contracts.sellStock(req.session.username, ticker, coin, amount);
  io.emit('priceUpdate', await getAllPrices());
  return `${String(ticker).toUpperCase()} сбыла со склада ${Number(sold.amount.toFixed(4))} ${String(coin).toUpperCase()} за $${sold.proceeds.toFixed(2)}`;
}));

// ── ЗАЯВКИ НА СОЗДАНИЕ КОМПАНИИ (game/founding.js) ────────────────────────────
router.get('/founding', auth, async (req, res) => {
  try { res.json(await founding.playerInfo(req.session.username)); }
  catch(e) { res.status(500).json({ error: e.message }); }
});
router.post('/founding/apply',  auth, contractRoute(async req => { await founding.apply(req.session.username, req.body); }));
router.post('/founding/cancel', auth, contractRoute(async req => { await founding.cancel(req.session.username); }));

router.get('/admin/founding', auth, adminOnly, async (req, res) => {
  try { res.json({ settings: await founding.getSettings(), applications: await founding.listPending() }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});
router.post('/admin/founding/settings', auth, adminOnly, contractRoute(async req => { await founding.setSettings(req.body); }));
router.post('/admin/founding/reject',   auth, adminOnly, contractRoute(async req => { await founding.reject(req.body.id, req.body.reason); }));
router.post('/admin/founding/approve',  auth, adminOnly, contractRoute(async (req, io) => {
  const a = await founding.approve(req.body.id);
  io.emit('priceUpdate', await getAllPrices());
  io.emit('coinsUpdated', { coins: await getAllCoins() });
  await emitPlayersUpdate(io);
  return `${a.username} основал компанию «${a.name}» (${a.ticker})`;
}, '🏢'));

// ── РЕСУРСЫ И ПРОИЗВОДСТВО (game/production.js) ───────────────────────────────
router.get('/admin/resources', auth, adminOnly, async (req, res) => {
  try {
    res.json(await production.listResources());
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/resource/save', auth, adminOnly, contractRoute(async (req, io) => {
  const { ticker, name, created, renamed } = await production.saveResource(req.body);
  io.emit('coinsUpdated', { coins: await getAllCoins() });
  if (renamed) return `Админ переименовал ресурс ${ticker}: теперь это ${name}`;
  if (!created) return `Админ изменил производство ${ticker}`;
  io.emit('priceUpdate', await getAllPrices());
  return `На рынке новый ресурс: ${name} (${ticker})`;
}, '🏭'));

router.post('/admin/resource/expand', auth, adminOnly, contractRoute(async (req, io) => {
  const { ticker, amount } = await production.expandVault(req.body.ticker, req.body.amount);
  io.emit('coinsUpdated', { coins: await getAllCoins() }); // сделки теперь двигают цену слабее
  return `Админ расширил хранилище ${ticker} на ${Number(amount.toFixed(4))}`;
}, '🏭'));

router.post('/admin/company/resource', auth, adminOnly, contractRoute(async req => {
  const c = await production.assignResource(req.body.ticker, req.body.resource);
  return c.resource ? `${c.name} (${c.ticker}) теперь может производить ${c.resource}` : `${c.name} (${c.ticker}) больше ничего не производит`;
}, '🏭'));

router.post('/company/build', auth, contractRoute(async req => {
  const { company, level } = await production.buildLevel(req.session.username, req.body.ticker);
  return `${company.name} (${company.ticker}) построила уровень ${level}: ${company.resource}`;
}, '🏭'));

router.post('/company/producing', auth, contractRoute(async req => {
  await production.setProducing(req.session.username, req.body.ticker, req.body.on === true);
}, '🏭'));

router.post('/company/buy', auth, contractRoute(async (req, io) => {
  const { company, coin, amount, cost } = await production.buyInput(req.session.username, req.body.ticker, req.body.coin, req.body.amount);
  io.emit('priceUpdate', await getAllPrices());
  return `${company.name} (${company.ticker}) взяла сырьё: ${Number(amount.toFixed(4))} ${coin} за $${cost.toFixed(2)}`;
}, '🏭'));

router.post('/admin/company/listing', auth, adminOnly, async (req, res) => {
  try {
    const { ticker, unionCode, remove } = req.body;
    const company = remove
      ? await removeCompanyUnionListing(ticker, unionCode)
      : await addCompanyUnionListing(ticker, unionCode);
    const ev = {
      ts: Date.now(),
      text: remove
        ? `Админ снял компанию ${ticker} с биржи союза ${unionCode}`
        : `Админ вынес компанию ${ticker} на биржу союза ${unionCode}`,
    };
    await db.events.insert(ev);
    const io = req.app.get('io');
    io.emit('newEvent', ev);
    await emitPlayersUpdate(io);
    res.json({ ok: true, company });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

// ── АДМИН: союзы ───────────────────────────────────────────────────────────────
router.get('/admin/unions', auth, adminOnly, async (req, res) => {
  try {
    res.json(await listUnionsAdmin());
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/union/create', auth, adminOnly, async (req, res) => {
  try {
    const union = await createUnion(req.body);
    const ev = { ts: Date.now(), text: `Админ создал союз: ${union.name} (${union.code}), участники: ${union.members.join(', ')}` };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true, union });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.post('/admin/union/member', auth, adminOnly, async (req, res) => {
  try {
    const { code, username, action } = req.body;
    const union = action === 'remove' ? await removeMember(code, username) : await addMember(code, username);
    const ev = {
      ts: Date.now(),
      text: `Админ ${action === 'remove' ? 'исключил' : 'добавил'} ${username} ${action === 'remove' ? 'из' : 'в'} союз ${code}`,
    };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true, union });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.post('/admin/union/bot-member', auth, adminOnly, async (req, res) => {
  try {
    const { code, botName, action } = req.body;
    const union = action === 'remove' ? await removeBotMember(code, botName) : await addBotMember(code, botName);
    const ev = {
      ts: Date.now(),
      text: `Админ ${action === 'remove' ? 'исключил' : 'добавил'} бота ${botName} ${action === 'remove' ? 'из' : 'в'} союз ${code}`,
    };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true, union });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.delete('/admin/union/:code', auth, adminOnly, async (req, res) => {
  try {
    const code = (req.params.code || '').toUpperCase();
    const union = await db.unions.findOne({ code });
    if (!union) return res.status(404).json({ error: 'Союз не найден' });
    await deleteUnion(code);
    const ev = { ts: Date.now(), text: `Админ распустил союз: ${code}` };
    await db.events.insert(ev);
    const io = req.app.get('io');
    io.emit('newEvent', ev);
    await emitPlayersUpdate(io);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/unions', auth, async (req, res) => {
  try {
    res.json(await listUnions(req.session.username));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: точечные торговые запреты ─────────────────────────────────────────
router.get('/admin/restrictions', auth, adminOnly, async (req, res) => {
  try {
    res.json(await listRestrictions());
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/restriction', auth, adminOnly, async (req, res) => {
  try {
    const { username, ticker, reason } = req.body;
    const restriction = await banAsset(username, ticker, reason);
    const ev = { ts: Date.now(), text: `Админ запретил ${username} торговать ${(ticker || '').toUpperCase()}${reason ? ` (${reason})` : ''}` };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true, restriction });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.delete('/admin/restriction/:id', auth, adminOnly, async (req, res) => {
  try {
    await unbanAsset(req.params.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// История цен (db.priceHistory) больше не удаляется никаким путём — ни при
// удалении самой монеты (см. buybackAndRemoveAsset выше), ни вручную из
// админки: соответствующие эндпоинты очистки истории убраны намеренно.

// ── АДМИН: тик, скорость ───────────────────────────────────────────────────────
router.post('/admin/tick', auth, adminOnly, async (req, res) => {
  try {
    await tick(req.app.get('io'));
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/admin/tick-speed', auth, adminOnly, (req, res) => {
  res.json({ ms: req.app.get('getTickSpeed')() });
});

router.post('/admin/set-tick-speed', auth, adminOnly, (req, res) => {
  try {
    const ms = Math.max(500, Math.min(120000, parseInt(req.body.ms) || 25000));
    req.app.get('setTickSpeed')(ms);
    const label = ms < 1000 ? ms + 'мс' : (ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1) + 'с';
    const ev = { ts: Date.now(), text: `Админ изменил скорость тика: ${label}` };
    db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    res.json({ ok: true, ms });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: баланс биржи ────────────────────────────────────────────────────────
router.get('/admin/exchange', auth, adminOnly, async (req, res) => {
  try {
    const wallet = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
    res.json({ usd: wallet ? wallet.usd : 0 });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: все активы биржи (USD + монеты) ─────────────────────────────────────
router.get('/admin/exchange-assets', auth, adminOnly, async (req, res) => {
  try {
    const wallet   = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
    const prices   = await getAllPrices();
    const allCoins = await getAllCoins();
    const custom   = await db.customCoins.find({});
    const customMap = {};
    custom.forEach(c => { customMap[c.ticker] = { name: c.name }; });

    const coinAssets = allCoins.map(coin => {
      const qty      = wallet ? (wallet[coin] || 0) : 0;
      const price    = prices[coin] || 0;
      const usdValue = qty * price;
      const isBase   = COINS.includes(coin);
      const name     = isBase ? (COIN_META[coin]?.name || coin) : (customMap[coin]?.name || coin);
      return { coin, name, qty, price, usdValue };
    });

    const totalCoinValue = coinAssets.reduce((s, a) => s + a.usdValue, 0);
    const usd = wallet ? (wallet.usd || 0) : 0;

    res.json({ usd, coinAssets, totalCoinValue, totalAssets: usd + totalCoinValue });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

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
    if (!(await amm.isAmmEnabled())) return res.json({ error: 'AMM-рынок временно отключён ГМом' });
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
    if (!(await amm.isAmmEnabled())) return res.json({ error: 'AMM-рынок временно отключён ГМом' });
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
    if (!(await amm.isAmmEnabled())) return res.json({ error: 'AMM-рынок временно отключён ГМом' });
    const { ticker, action } = req.body;
    const clean = String(ticker || '').toUpperCase();
    const result = await amm.swap(req.session.username, clean, action, req.body.amount);
    const wallet = await db.wallets.findOne({ username: req.session.username });
    const io = req.app.get('io');
    const txt = action === 'buy'
      ? `${req.session.username} купил ${result.received.toFixed(6)} ${clean} на AMM за ${result.spent.toFixed(2)} USC`
      : `${req.session.username} продал ${result.spent.toFixed(6)} ${clean} на AMM за ${result.received.toFixed(2)} USC`;
    const ev = { ts: Date.now(), text: txt };
    await db.events.insert(ev);
    io.emit('newEvent', ev);
    io.emit('walletUpdate', { username: req.session.username, wallet });
    io.emit('ammPoolUpdate', { ticker: clean });
    res.json({ ok: true, ...result, wallet });
  } catch(e) { res.json({ error: e.message }); }
});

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
      const txt = `🛑 ГМ принудительно удалил AMM-пул ${ticker} — ликвидность возвращена ${refunds.length} держател${refunds.length === 1 ? 'ю' : 'ям'} (${refunds.map(r => `${r.username}: ${r.coinOut.toFixed(4)} ${ticker} + ${r.usdOut.toFixed(2)} USC`).join(', ')})`;
      const ev = { ts: Date.now(), text: txt };
      await db.events.insert(ev);
      io.emit('newEvent', ev);
    }

    io.emit('ammPoolUpdate', { ticker });
    res.json({ ok: true, refunds });
  } catch(e) { res.json({ error: e.message }); }
});

module.exports = router;
