/* ===== МЕМТОКЕНЫ (ТОКЕНЫ ИГРОКОВ) =====
 *
 * Игрок покупает у биржи весь тираж разом: сам решает, сколько будет токенов и
 * сколько он за них платит. Это обычная монета, у документа которой в db.prices есть:
 *   playerToken: true, creator: 'имя' (null, если игрока удалили), paid — оплата,
 *   royalty: { day, today, total, pending, paidAt }
 * Чтобы токеном начали торговать, создатель продаёт часть бирже или другим игрокам.
 *
 * Чтобы токен не стал станком для денег:
 *  — сделки сдвигают и базовую цену (pricing.js#afterTrade): продав весь тираж
 *    бирже, создатель вернёт около половины оплаты, а не будет продавать по
 *    восстановившейся цене;
 *  — сделки между игроками цену не двигают (orders.js);
 *  — токены игроков не считаются залогом (bank.js#collateralCoins);
 *  — создатель получает долю комиссии только с чужих сделок, с ботов намного
 *    меньше: они наторговывают миллионы в день;
 *  — боты не выкупают больше половины того, что продал создатель (bots.js#exchangeFloor).
 */
const { db, COINS, getAllCoins, clearHoldings, EXCHANGE_USERNAME, sanitizeIconUrl } = require('../db');
const { TRADE_FEE } = require('./pricing');
const { numberFrom } = require('./recipes');
const { notify } = require('./events');
const { getAssetNames } = require('./marketStats');
const { checkName, checkTicker, RESERVED } = require('./founding');

const HOUR_MS = 3_600_000;
const DAY_MS  = 24 * HOUR_MS;

// playerShare и botShare — доля от суммы сделки в процентах
const DEFAULTS = { enabled: true, limit: 2, minPay: 10_000, maxPay: 10_000_000, playerShare: 0.1, botShare: 0.003, dayCap: 1000 };
const MAX_SHARE = TRADE_FEE * 100; // больше самой комиссии отдать нельзя
const FIELDS = [
  ['limit',       1, 20,        'токенов на игрока'],
  ['minPay',      100, 1e12,    'наименьшая оплата'],
  ['maxPay',      100, 1e12,    'наибольшая оплата'],
  ['playerShare', 0, MAX_SHARE, 'доля со сделок игроков'],
  ['botShare',    0, MAX_SHARE, 'доля со сделок ботов'],
  ['dayCap',      0, 1e12,      'предел дохода в день'],
];

const CHARACTERS = {
  calm:   { vol: 0.02,  swing: 0.25 },
  normal: { vol: 0.045, swing: 0.5 },
  wild:   { vol: 0.09,  swing: 1 },
};
const LIMITS = { minPrice: 0.01, maxPrice: 1_000_000, minSupply: 1000, maxSupply: 1e9 };

// ── Настройки ГМа ────────────────────────────────────────────────────────────
async function getSettings() {
  const doc = await db.settings.findOne({ _id: 'playerTokens' });
  return { ...DEFAULTS, ...(doc?.value || {}) };
}

async function setSettings(body) {
  const value = { enabled: !!body.enabled };
  for (const [key, min, max, label] of FIELDS) value[key] = numberFrom(body[key], min, max, label);
  value.limit = Math.floor(value.limit);
  if (value.maxPay < value.minPay) throw new Error('Наибольшая оплата меньше наименьшей');
  await db.settings.update({ _id: 'playerTokens' }, { _id: 'playerTokens', value }, { upsert: true });
}

async function setBlocked(username, blocked) {
  if (!(await db.users.findOne({ username, role: 'player' }))) throw new Error('Игрок не найден');
  await db.users.update({ username }, { $set: { tokensBlocked: !!blocked } });
}

async function describe() {
  return { ...await getSettings(), blocked: (await db.users.find({ tokensBlocked: true })).map(u => u.username) };
}

// ── Выпуск ───────────────────────────────────────────────────────────────────
const tokensOf = username => db.prices.find({ playerToken: true, creator: username });

async function playerInfo(username) {
  const [settings, mine, user] = await Promise.all([getSettings(), tokensOf(username), db.users.findOne({ username })]);
  const day = dayOf(Date.now());
  return {
    ...settings, limits: LIMITS, count: mine.length, blocked: !!user?.tokensBlocked,
    mine: mine.map(d => ({ ticker: d.coin, today: d.royalty?.day === day ? d.royalty.today : 0, total: d.royalty?.total || 0 })),
  };
}

async function launchToken(username, body) {
  const settings = await getSettings();
  const user = await db.users.findOne({ username });
  if (!settings.enabled) throw new Error('Выпуск токенов сейчас закрыт');
  if (user?.role !== 'player') throw new Error('Токены выпускают только игроки');
  if (user.tokensBlocked) throw new Error('Администратор запретил вам выпускать токены');
  const count = (await tokensOf(username)).length;
  if (count >= settings.limit) throw new Error(`Больше токенов выпустить нельзя, предел: ${settings.limit}`);

  const name   = checkName(body.name);
  const ticker = checkTicker(body.ticker);
  const character = Object.hasOwn(CHARACTERS, body.character) ? CHARACTERS[body.character] : null;
  if (!character) throw new Error('Выбери характер токена');
  const supply = Math.floor(numberFrom(body.supply, LIMITS.minSupply, LIMITS.maxSupply, 'тираж'));
  const paid   = numberFrom(body.amount, settings.minPay, settings.maxPay, 'оплата');
  const price  = paid / supply;
  if (!(price >= LIMITS.minPrice && price <= LIMITS.maxPrice))
    throw new Error(`Цена одного токена должна быть от $${LIMITS.minPrice} до $${LIMITS.maxPrice}`);

  // Базовые монеты могли удалить, но при запуске сервера они появятся снова
  if (RESERVED.has(ticker) || COINS.includes(ticker) || (await getAllCoins()).includes(ticker)
    || await db.companyApplications.findOne({ ticker, status: 'pending' })) throw new Error(`Тикер ${ticker} уже занят`);
  if (Object.values(await getAssetNames()).some(n => n.toLowerCase() === name.toLowerCase())) throw new Error(`Название «${name}» уже занято`);

  // Токены не залог, поэтому заём, потраченный на них, сразу кончился бы маржин-коллом
  if (await db.loans.findOne({ username, paid: { $ne: true } })) throw new Error('Сначала погаси кредит');
  const usd = (await db.wallets.findOne({ username }))?.usd || 0;
  if (usd < paid) throw new Error(`Недостаточно USD: нужно $${paid.toFixed(2)}, есть $${usd.toFixed(2)}`);

  const now = Date.now();
  await clearHoldings(ticker);
  await db.wallets.update({ username }, { $inc: { usd: -paid }, $set: { [ticker]: supply } });
  await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { usd: +paid } });
  await db.customCoins.insert({ ticker, name, createdAt: now });
  await db.priceHistory.insert({ coin: ticker, price, ts: now });
  await db.prices.insert({
    coin: ticker, price, basePrice: price, supply, paid, ...character, drift: 0, liquidity: 1, vaultRemaining: 0,
    icon: sanitizeIconUrl(body.icon), playerToken: true, creator: username,
    royalty: { day: dayOf(now), today: 0, total: 0, pending: 0, paidAt: now },
  });
  return { ticker, name, paid };
}

// ── Доля создателя ───────────────────────────────────────────────────────────
function dayOf(ts) { return Math.floor(ts / DAY_MS); }

// После каждой сделки, когда комиссия fee уже у биржи. traders — игроки, которые
// её заплатили; без них торговал бот. Деньги пока остаются у биржи и копятся в
// pending: выплачивать с каждой сделки — лишние записи и обновления экрана.
async function accrueRoyalty(doc, fee, traders, now = Date.now()) {
  if (!doc.creator) return;
  const settings = await getSettings();
  const amount = fee / TRADE_FEE; // сумма сделки (у сделки двух игроков — обе стороны)
  const share  = traders?.length
    ? settings.playerShare * traders.filter(name => name !== doc.creator).length / traders.length
    : settings.botShare;
  const { day, today } = doc.royalty;
  const already = day === dayOf(now) ? today : 0;
  const add = Math.min(amount * share / 100, settings.dayCap - already);
  if (!(add > 0)) return;
  await db.prices.update({ coin: doc.coin }, {
    $set: { 'royalty.day': dayOf(now), 'royalty.today': already + add },
    $inc: { 'royalty.total': add, 'royalty.pending': add },
  });
}

async function payPending(doc, io, now = Date.now()) {
  const pending = doc.royalty?.pending || 0;
  if (!doc.creator || !(pending > 0)) return;
  const exch = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
  if ((exch?.usd || 0) < pending || !(await db.wallets.findOne({ username: doc.creator }))) return;
  await db.prices.update({ coin: doc.coin }, { $set: { 'royalty.paidAt': now }, $inc: { 'royalty.pending': -pending } });
  await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { usd: -pending } });
  await db.wallets.update({ username: doc.creator }, { $inc: { usd: +pending } });
  if (io) io.emit('walletUpdate', { username: doc.creator, wallet: await db.wallets.findOne({ username: doc.creator }) });
}

// Раз в тик: накопленное выплачивается каждый час
async function processTokens(io, now = Date.now()) {
  for (const doc of await db.prices.find({ playerToken: true, 'royalty.paidAt': { $lte: now - HOUR_MS } })) await payPending(doc, io, now);
}

// ── Удаление ─────────────────────────────────────────────────────────────────
// Монету удаляет админ: создатель получает накопленное и узнаёт об этом
async function releaseCoin(ticker, io) {
  const doc = await db.prices.findOne({ coin: ticker });
  if (!doc?.playerToken || !doc.creator) return;
  await payPending(doc, io);
  await notify(io, doc.creator, `Администратор удалил ваш токен ${ticker}, биржа выкупила его у всех по текущей цене`, '#/cex');
}

// Игрока удалили: токен остаётся на рынке без создателя
async function releaseCreator(username) {
  await db.prices.update({ playerToken: true, creator: username }, { $set: { creator: null } }, { multi: true });
}

module.exports = {
  setSettings, setBlocked, describe, playerInfo, launchToken, accrueRoyalty, processTokens, releaseCoin, releaseCreator,
};
