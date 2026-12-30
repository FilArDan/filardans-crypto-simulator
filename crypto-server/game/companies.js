/* ===== КОМПАНИИ =====
 *
 * Компания технически — обычный тикер в db.prices (та же модель, что у монет),
 * поэтому торгуется через существующий /api/trade и лимитные ордера без единой
 * новой строчки в матчинге. db.companies хранит только то, чего у монет нет:
 * владельца и кассу.
 *
 * Касса (company.cash) — отдельный счёт компании. Деньги в неё только переходят
 * с чужих счетов: плата владельца за его долю, капитал и взносы игроков,
 * половина комиссии за торговлю акциями, оплата от биржи. Дивиденды платятся
 * только из неё, поэтому денег в игре от них не прибавляется. Исключение —
 * ручная правка кассы ГМом. Награды и залоги по контрактам — game/contracts.js.
 */
const { db, getAllCoins, clearHoldings, EXCHANGE_USERNAME, sanitizeIconUrl } = require('../db');
const { postEvent } = require('./events');

const DIVIDEND_RATE       = 0.01;       // доля кассы, которая уходит на дивиденды за раз
const HOUR_MS             = 3_600_000;
const DIVIDEND_PERIOD_MS  = HOUR_MS;    // раз в час
const COMPANY_FEE_SHARE   = 0.5;        // часть биржевой комиссии, которую получает компания
const SUBSIDY_MIN_RESERVE = 500_000;    // ниже этого остатка биржа компаниям не платит

// ── Создание компании ────────────────────────────────────────────────────────
async function createCompany({ ticker, name, ownerNation, totalShares, startPrice, vol, drift, revenuePerTick, statePct, startCapital, icon, visibility }) {
  const cleanTicker = String(ticker || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (!cleanTicker) throw new Error('Укажи тикер (1–8 букв/цифр)');
  const allCoins = await getAllCoins();
  if (allCoins.includes(cleanTicker) || cleanTicker === EXCHANGE_USERNAME) throw new Error(`Тикер ${cleanTicker} уже занят`);

  const cleanName = String(name || '').trim() || cleanTicker;

  const owner = String(ownerNation || '').trim();
  if (!owner) throw new Error('Укажи владельца компании');
  const ownerUser = await db.users.findOne({ username: owner });
  if (!ownerUser) throw new Error('Владелец не найден');

  const shares = Math.max(1, Math.floor(Number(totalShares)) || 1000);
  const price  = Math.max(0.0001, Number(startPrice) || 1);
  const volume = Math.max(0.005, Math.min(0.30, Number(vol) || 0.03));
  const drft   = Math.max(-0.10, Math.min(0.10, Number(drift) || 0));
  const rev    = Math.max(0, Number(revenuePerTick) || 0);
  const pct    = Math.max(0, Math.min(100, Number(statePct ?? 50) || 0));
  const stateShares    = Math.floor(shares * (pct / 100));
  const exchangeShares = shares - stateShares;

  const capital = Number(startCapital) || 0;
  if (capital < 0) throw new Error('Неверный стартовый капитал');
  // Свою долю владелец покупает по стартовой цене, деньги идут в кассу компании.
  // Бесплатные акции были бы деньгами из ничего: их можно продать бирже или
  // взять под них кредит.
  const payment  = stateShares * price + capital;
  const ownerUsd = (await db.wallets.findOne({ username: owner }))?.usd || 0;
  if (ownerUsd < payment)
    throw new Error(`У владельца не хватает денег: доля и капитал стоят $${payment.toFixed(2)}, есть $${ownerUsd.toFixed(2)}`);

  await db.prices.insert({ coin: cleanTicker, price, basePrice: price, vol: volume, drift: drft, supply: shares, icon: sanitizeIconUrl(icon) });
  await clearHoldings(cleanTicker);

  // Стартовый флоат: доля государства сразу зачисляется владельцу, остаток — в резерв биржи (публичный float)
  if (stateShares > 0) {
    await db.wallets.update({ username: owner }, { $inc: { [cleanTicker]: stateShares } });
  }
  // exchangeShares уже посчитан как shares - stateShares (0, если ГМ оставил
  // государству все 100% акций) — раньше здесь была подстраховка
  // "|| EXCHANGE_CUSTOM_COIN_SUPPLY", которая при exchangeShares===0
  // подменяла честный ноль на 1 000 000: биржа могла продать акции сверх
  // totalShares компании, которых физически не существовало.
  await db.wallets.update({ username: EXCHANGE_USERNAME }, { $set: { [cleanTicker]: exchangeShares } });

  await db.priceHistory.insert({ coin: cleanTicker, price, ts: Date.now() });

  if (payment > 0) await db.wallets.update({ username: owner }, { $inc: { usd: -payment } });
  await db.companies.insert({
    ticker: cleanTicker,
    name:   cleanName,
    ownerNation: owner,
    statePct: pct,
    revenuePerTick: rev,
    cash: payment,
    lastDividendAt: Date.now(), // первая выплата — через час после основания
    visibility: visibility === 'public' ? 'public' : 'private', // открыта всем или только владельцу и союзам
    unionCodes: [],          // публикуется на союзные биржи отдельным действием ГМа
    createdAt: Date.now(),
  });

  return db.companies.findOne({ ticker: cleanTicker });
}

// ── Правка компании (доход/владелец/иконка) ──────────────────────────────────
async function updateCompany(ticker, { revenuePerTick, ownerNation, icon, visibility }) {
  const t = String(ticker || '').toUpperCase();
  const company = await db.companies.findOne({ ticker: t });
  if (!company) throw new Error('Компания не найдена');

  const patch = {};
  if (revenuePerTick != null) {
    const rev = Number(revenuePerTick);
    if (!Number.isFinite(rev) || rev < 0) throw new Error('Неверная оплата от биржи');
    patch.revenuePerTick = rev;
  }
  if (ownerNation != null && ownerNation !== '') {
    const owner = String(ownerNation).trim();
    const ownerUser = await db.users.findOne({ username: owner });
    if (!ownerUser) throw new Error('Владелец не найден');
    patch.ownerNation = owner;
  }
  if (visibility != null) {
    if (!['public', 'private'].includes(visibility)) throw new Error('Неверный доступ к акциям');
    patch.visibility = visibility;
  }
  if (Object.keys(patch).length) await db.companies.update({ ticker: t }, { $set: patch });

  // Иконка компании — то же поле, что и у монет, живёт в db.prices (общая
  // модель актива), а не в db.companies (там только метаданные компании).
  if (icon != null) await db.prices.update({ coin: t }, { $set: { icon: sanitizeIconUrl(icon) } });

  return db.companies.findOne({ ticker: t });
}

// ── Список компаний с рыночными данными ──────────────────────────────────────
// Игроку (username передан) возвращаются только доступные ему компании —
// открытые видны всем, закрытые — владельцу, участникам перечисленных союзов и
// тем, у кого уже есть акции. Админ (username не передан) видит все.
async function listCompanies(prices, username) {
  const companies = await db.companies.find({});
  const { canTrade, isOpenCompany } = require('./unions');
  const wallet = username ? await db.wallets.findOne({ username }) : null;

  let visible = companies;
  if (username) {
    const checks = await Promise.all(companies.map(c => canTrade(username, c.ticker)));
    visible = companies.filter((c, i) => checks[i].ok || wallet?.[c.ticker] > 0);
  }

  const priceDocs = await db.prices.find({});
  const docByTicker = Object.fromEntries(priceDocs.map(d => [d.coin, d]));
  const services = Object.fromEntries((await db.services.find({})).map(s => [s._id, s]));
  const { describePlant } = require('./production');

  return visible.map(c => {
    const price = (prices && prices[c.ticker]) || 0;
    return {
      ticker:         c.ticker,
      name:           c.name,
      ownerNation:    c.ownerNation,
      revenuePerTick: c.revenuePerTick,
      visibility:     isOpenCompany(c) ? 'public' : 'private',
      unionCodes:     c.unionCodes || [],
      icon:           docByTicker[c.ticker]?.icon || null,
      supply:         docByTicker[c.ticker]?.supply || 0,
      cash:           c.cash || 0,
      held:           Object.fromEntries(Object.entries(c.held || {}).filter(([, amount]) => amount > 0)),
      plant:          describePlant(c, { doc: docByTicker[c.resource], service: services[c.service], companies }),
      dividendRate:   DIVIDEND_RATE,
      nextDividendAt: (c.lastDividendAt || c.createdAt || 0) + DIVIDEND_PERIOD_MS,
      lock:           c.founder && c.founder.username === username ? founderLock(c) : null,
      price,
      myShares:       wallet ? (wallet[c.ticker] || 0) : 0,
    };
  });
}

// ── Доля основателя (компании по заявкам игроков, game/founding.js) ───────────
// Первую неделю доля заморожена целиком, потом каждый день освобождается 10%.
const DAY_MS = 24 * HOUR_MS;
const LOCK_DAYS = 7;
const RELEASE_PER_DAY = 0.1;

function founderLock(company, now = Date.now()) {
  if (!company?.founder) return { shares: 0, nextAt: null };
  const { shares, since } = company.founder;
  const days     = Math.floor((now - since) / DAY_MS);
  const released = days < LOCK_DAYS ? 0 : Math.min(1, (days - LOCK_DAYS + 1) * RELEASE_PER_DAY);
  if (released >= 1) return { shares: 0, nextAt: null };
  return { shares: Math.round(shares * (1 - released)), nextAt: since + Math.max(LOCK_DAYS, days + 1) * DAY_MS };
}

// Проверка перед любой продажей акций: рынок, лимитный ордер, DEX
async function assertCanSell(wallet, ticker, amount) {
  const company = await db.companies.findOne({ ticker, 'founder.username': wallet.username });
  const { shares } = founderLock(company);
  const free = Math.max(0, (wallet[ticker] || 0) - shares);
  if (shares > 0 && amount > free + 1e-9)
    throw new Error(`Доля основателя заморожена: сейчас можно продать ${Number(free.toFixed(4))} ${ticker}`);
}

// Кошелёк без замороженных акций: под них кредит не выдают
async function withoutLockedShares(wallet) {
  const result = { ...wallet };
  for (const c of await db.companies.find({ 'founder.username': wallet.username }))
    result[c.ticker] = Math.max(0, (result[c.ticker] || 0) - founderLock(c).shares);
  return result;
}

// Базовая цена таких акций следует за имуществом компании: касса, завод и склад.
// Иначе основатель забрал бы кассу дивидендами, а потом продал бы бирже акции
// пустой компании по старой цене. При основании она равна цене из заявки.
async function updateBookPrice(company) {
  const docs   = await db.prices.find({ coin: { $in: [company.ticker, ...Object.keys(company.held || {})] } });
  const byCoin = Object.fromEntries(docs.map(d => [d.coin, d]));
  const doc    = byCoin[company.ticker];
  if (!(doc?.supply > 0)) return;
  const stock = Object.entries(company.held || {}).reduce((sum, [coin, amount]) => sum + amount * (byCoin[coin]?.price || 0), 0);
  const value = (company.cash || 0) + (company.plantSpent || 0) + stock;
  const basePrice = Math.max(0.0001, value / (doc.supply * company.statePct / 100));
  await db.prices.update({ coin: company.ticker }, { $set: { basePrice } });
}

async function getCompanySupply(ticker) {
  const doc = await db.prices.findOne({ coin: ticker });
  return doc ? (doc.supply || 0) : 0;
}

// ── Касса ────────────────────────────────────────────────────────────────────
// Взнос игрока. Вернуть его нельзя: деньги принадлежат компании и выходят из
// неё только дивидендами.
async function depositToCompany(username, ticker, rawAmount) {
  const t = String(ticker || '').toUpperCase();
  const amount = Number(rawAmount);
  if (!Number.isFinite(amount) || amount < 0.01) throw new Error('Неверная сумма');
  const company = await db.companies.findOne({ ticker: t });
  if (!company) throw new Error('Компания не найдена');
  const { canTrade } = require('./unions');
  const access = await canTrade(username, t);
  if (!access.ok) throw new Error(access.reason);
  // Иначе заёмные деньги можно было бы спрятать в кассе и не вернуть бирже
  if (await db.loans.findOne({ username, paid: { $ne: true } }))
    throw new Error('Сначала погаси кредит');
  const wallet = await db.wallets.findOne({ username });
  if (!wallet || (wallet.usd || 0) < amount) throw new Error('Недостаточно USD');

  await db.wallets.update({ username }, { $inc: { usd: -amount } });
  await db.companies.update({ ticker: t }, { $inc: { cash: +amount } });
  return db.companies.findOne({ ticker: t });
}

// Ручная правка ГМом: плюс — внести, минус — изъять
async function adjustCompanyCash(ticker, rawDelta) {
  const t = String(ticker || '').toUpperCase();
  const delta = Number(rawDelta);
  if (!Number.isFinite(delta) || delta === 0) throw new Error('Неверная сумма');
  const company = await db.companies.findOne({ ticker: t });
  if (!company) throw new Error('Компания не найдена');
  if ((company.cash || 0) + delta < 0) throw new Error(`В кассе только $${(company.cash || 0).toFixed(2)}`);
  await db.companies.update({ ticker: t }, { $inc: { cash: delta } });
  return db.companies.findOne({ ticker: t });
}

// Перевод со счёта биржи в кассу. keep — сколько у биржи должно остаться.
async function payFromExchange(ticker, amount, keep = 0) {
  const exch = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
  const pay  = Math.min(amount, (exch?.usd || 0) - keep);
  if (!(pay > 0)) return;
  await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { usd: -pay } });
  await db.companies.update({ ticker }, { $inc: { cash: +pay } });
}

// Вызывается после каждой сделки, когда комиссия уже на счёте биржи.
// traders — игроки, заплатившие её; у сделок ботов не указываются
async function shareTradeFee(ticker, fee, traders) {
  if (!(fee > 0)) return;
  const doc = await db.prices.findOne({ coin: ticker });
  if (doc?.playerToken) { await require('./tokens').accrueRoyalty(doc, fee, traders); return; }
  if (await db.companies.findOne({ ticker })) await payFromExchange(ticker, fee * COMPANY_FEE_SHARE);
}

// ── Раздача денег из кассы держателям акций ──────────────────────────────────
// shareBase — на сколько акций делится сумма. Биржа и пулы DEX не получают
// ничего. Возвращает, сколько выплачено на самом деле.
async function payHolders(company, amount, shareBase, io) {
  const t = company.ticker;
  const [wallets, bots] = await Promise.all([
    db.wallets.find({ [t]: { $gt: 0 }, username: { $ne: EXCHANGE_USERNAME } }),
    db.bots.find({ [`held.${t}`]: { $gt: 0 } }),
  ]);
  const holders = [
    // Старые резервные счета союзов — не держатели
    ...wallets.filter(w => !w.username.startsWith('UNION_')).map(w => ({ col: db.wallets, id: w._id, shares: w[t], username: w.username })),
    ...bots.map(b => ({ col: db.bots, id: b._id, shares: b.held[t] })),
  ];
  const held = holders.reduce((sum, h) => sum + h.shares, 0);
  // Держателям не может достаться больше суммы, даже если ГМ уменьшил выпуск
  const perShare = held > 0 ? amount / Math.max(shareBase || 0, held) : 0;
  if (!(perShare > 0)) return { paid: 0, perShare: 0 };

  let paid = 0;
  for (const h of holders) {
    const payout = h.shares * perShare;
    await h.col.update({ _id: h.id }, { $inc: { usd: payout } });
    paid += payout;
    if (h.username && io) io.emit('walletUpdate', { username: h.username, wallet: await db.wallets.findOne({ _id: h.id }) });
  }
  return { paid, perShare };
}

// ── Компании за один тик (вызывается из market.js#tick) ──────────────────────
async function processCompanies(io) {
  for (const company of await db.companies.find({})) {
    if (company.revenuePerTick > 0)
      await payFromExchange(company.ticker, company.revenuePerTick, SUBSIDY_MIN_RESERVE);

    if (company.founder) await updateBookPrice(company);

    // Пока игра на паузе, тиков нет: пропущенные часы не навёрстываются
    const now = Date.now();
    if (now - (company.lastDividendAt || company.createdAt || 0) < DIVIDEND_PERIOD_MS) continue;
    await db.companies.update({ ticker: company.ticker }, { $set: { lastDividendAt: now } });

    const cash = (await db.companies.findOne({ ticker: company.ticker })).cash || 0;
    if (cash * DIVIDEND_RATE < 0.01) continue;
    // Делим на весь выпуск: часть, которая приходится на акции у биржи,
    // остаётся в кассе
    const supply = await getCompanySupply(company.ticker);
    const { paid, perShare } = await payHolders(company, cash * DIVIDEND_RATE, supply, io);
    if (!(paid > 0)) continue;
    await db.companies.update({ ticker: company.ticker }, { $inc: { cash: -paid } });

    await postEvent(io, `${company.name} (${company.ticker}) выплатила дивиденды: $${paid.toFixed(2)}, по $${perShare.toFixed(4)} на акцию`);
  }
}

// ── Ликвидация ───────────────────────────────────────────────────────────────
// Касса целиком уходит держателям, а без них — бирже. Сами акции просто
// исчезают: биржа за них ничего не платит, ведь деньги за долю владельца лежат
// в кассе, и выкуп оплатил бы её второй раз.
// Вызывать после снятия ордеров. Возвращает, сколько получили держатели.
async function closeCompany(ticker, io) {
  const company = await db.companies.findOne({ ticker });
  const cash    = company.cash || 0;
  const { paid } = cash > 0 ? await payHolders(company, cash, 0, io) : { paid: 0 };
  if (cash - paid > 0)
    await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { usd: cash - paid } });

  await clearHoldings(ticker);
  await db.prices.remove({ coin: ticker }, {});
  await db.companies.remove({ ticker }, {});
  return paid;
}

module.exports = {
  createCompany,
  updateCompany,
  listCompanies,
  depositToCompany,
  adjustCompanyCash,
  shareTradeFee,
  processCompanies,
  closeCompany,
  founderLock,
  assertCanSell,
  withoutLockedShares,
};
