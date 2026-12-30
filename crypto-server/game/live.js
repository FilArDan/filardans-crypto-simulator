/* ===== СВОДКИ ДЛЯ ЭКРАНОВ =====
 * Цены, список игроков и деньги биржи в том виде, в каком их ждёт браузер:
 * и для ответов на запросы (routes/), и для рассылки после сделок и тиков.
 */
const { db, EXCHANGE_USERNAME } = require('../db');
const { getBotStats } = require('./bots');

// Тикер → нынешняя цена
async function getAllPrices() {
  const docs = await db.prices.find({});
  return Object.fromEntries(docs.map(d => [d.coin, d.price]));
}

// Валюта игрока — только подпись и курс для показа: внутри всё считается в
// долларах. Пока админ не задал свою, действует обычная.
const DEFAULT_CURRENCY = { code: 'USD', name: 'Доллар', symbol: '$', rate: 1 };
async function getCurrency(username) {
  const doc = await db.currencies.findOne({ nation: username });
  return doc
    ? { code: doc.code, name: doc.name, symbol: doc.symbol, rate: doc.rate }
    : { ...DEFAULT_CURRENCY };
}

// Игроки и боты для таблицы лидеров и списка получателей перевода
async function listPlayers(prices) {
  const [wallets, users, bots] = await Promise.all([
    db.wallets.find({ username: { $ne: 'admin' } }),
    db.users.find({}),
    getBotStats(prices),
  ]);
  const profiles = Object.fromEntries(users.map(u => [u.username, {
    displayName: u.displayName || u.username,
    avatarUrl:   u.avatarPath ? `/avatars/${u.avatarPath}` : null,
  }]));
  return [
    ...wallets
      .filter(w => w.username !== EXCHANGE_USERNAME && !w.username.startsWith('UNION_'))
      .map(w => ({
        username: w.username,
        usd:      w.usd,
        coins:    w,
        isBot:    false,
        ...(profiles[w.username] || { displayName: w.username, avatarUrl: null }),
      })),
    ...bots.map(b => ({ username: b.username, usd: b.usd, coins: b.coins || {}, isBot: true, total: b.total })),
  ];
}

async function emitPlayersUpdate(io, prices) {
  try {
    io.emit('playersUpdate', await listPlayers(prices || await getAllPrices()));
  } catch (_) {}
}

async function emitBankUpdate(io) {
  try {
    const w = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
    const loans = await db.loans.find({ paid: { $ne: true } });
    const totalIssued = loans.reduce((s, l) => s + (l.principal || 0), 0);
    const totalDebt   = loans.reduce((s, l) => s + (l.due    || 0), 0);
    if (w) io.emit('bankUpdate', { usd: w.usd || 0, totalIssued, totalDebt });
  } catch (_) {}
}

module.exports = { DEFAULT_CURRENCY, getAllPrices, getCurrency, listPlayers, emitPlayersUpdate, emitBankUpdate };
