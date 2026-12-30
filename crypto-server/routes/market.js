/* ===== Рынок для игрока: состояние игры, графики, держатели ===== */
const { db, getAllCoins, EXCHANGE_USERNAME, DEFAULT_SPREAD } = require('../db');
const { listUserOrders, MAX_OPEN_ORDERS } = require('../game/orders');
const production = require('../game/production');
const { getMarketStats } = require('../game/marketStats');
const { allSparklines, getCandles } = require('../game/marketHistory');
const { TRADE_FEE, impactFactor } = require('../game/pricing');
const { getAllPrices, listPlayers } = require('../game/live');
const { auth, moneyRouter } = require('./middleware');

const router = moneyRouter();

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
    // Спред и чувствительность к объёму (k из game/pricing.js) у каждого актива свои:
    // нужны, чтобы подсказки в форме сделки совпадали с исполнением на сервере
    const priceDocs    = await db.prices.find({});
    const spreads      = Object.fromEntries(priceDocs.map(d => [d.coin, d.spread > 0 ? d.spread : DEFAULT_SPREAD]));
    const priceImpacts = Object.fromEntries(priceDocs.map(d => [d.coin, impactFactor(d)]));
    const wallet     = await db.wallets.findOne({ username: req.session.username });
    const loans      = await db.loans.find({ username: req.session.username, paid: { $ne: true } });
    // Отметки о тиках остались в базе от прошлых версий и вытеснили бы всё остальное
    const events     = await db.events.find({
      text: { $ne: 'Торговый цикл завершён 📈' },
      ...(req.session.role === 'admin' ? {} : { admin: { $ne: true } }),
    }).sort({ ts: -1 }).limit(25);
    const allCoins   = await getAllCoins();
    const players = await listPlayers(prices);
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
      prices, spreads, priceImpacts, wallet, loans, events, players, coins: allCoins, paused,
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

module.exports = router;
