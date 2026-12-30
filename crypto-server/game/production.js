/* ===== РЕСУРСЫ И ПРОИЗВОДСТВО =====
 *
 * Ресурс — обычная монета, у документа которой в db.prices есть рецепт:
 *   production: { buildCost, perHour, unitCost, inputs: { OIL: 1 }, unit: 'барр.' }
 * unit — в чём ресурс измеряется; на расчёты не влияет, только на показ.
 * Компании ресурс назначает ГМ (company.resource). Владелец строит предприятие
 * уровнями на деньги кассы, и раз в час оно выпускает товар на склад компании.
 *
 * Общий выпуск ресурса при этом не растёт: товар берётся из хранилища монеты
 * (vaultRemaining, «недра»), а потраченное сырьё возвращается в своё хранилище.
 * Плата за стройку и расходы уходят бирже, она же потом покупает товар.
 *
 * Вместо ресурса у компании может быть услуга (services.js): уровни, запуск,
 * закупка сырья и часовой отсчёт у них общие.
 */
const { db, clearHoldings, EXCHANGE_USERNAME, sanitizeIconUrl } = require('../db');
const { postEvent, notify } = require('./events');
const { cleanTicker, numberFrom, readInputs } = require('./recipes');
const services = require('./services');

const HOUR_MS        = 3_600_000;
const MAX_LEVEL      = 10;
const LEVEL_GROWTH   = 1.5;   // во столько раз каждый уровень дороже предыдущего
const STOCK_HOURS    = 24;    // склад вмещает столько часов выпуска
const EXCHANGE_SHARE = 0.1;   // доля нового ресурса, которая сразу поступает на биржу
const EPS            = 1e-9;

// ── ГМ: ресурс ───────────────────────────────────────────────────────────────
// Новый тикер — монета создаётся, существующая монета получает рецепт
async function saveResource(body) {
  const ticker = cleanTicker(body.ticker);
  if (!ticker) throw new Error('Укажи тикер (1–8 букв/цифр)');
  if (await db.companies.findOne({ ticker }) || ticker === EXCHANGE_USERNAME) throw new Error(`Тикер ${ticker} уже занят`);

  const production = {
    buildCost: numberFrom(body.buildCost, 0, 1e12, 'стоимость постройки'),
    perHour:   numberFrom(body.perHour, 0.0001, 1e9, 'выпуск в час'),
    unitCost:  numberFrom(body.unitCost, 0, 1e9, 'расходы на единицу'),
    inputs:    await readInputs(body.inputs, ticker),
    unit:      String(body.unit || '').trim().slice(0, 12),
  };
  // Одинаковые названия в списках не различить
  const name = String(body.name || '').trim().slice(0, 40);
  const twin = name && (await listResources()).find(r => r.ticker !== ticker && r.name.toLowerCase() === name.toLowerCase());
  if (twin) throw new Error(`Название «${name}» уже занято ресурсом ${twin.ticker}`);

  const existing = await db.prices.findOne({ coin: ticker });
  if (existing) {
    await db.prices.update({ coin: ticker }, { $set: { production } });
    // У базовых монет (BTC и др.) название задано в коде, их записи здесь нет
    const custom = name && await db.customCoins.findOne({ ticker });
    const renamed = !!custom && custom.name !== name;
    if (renamed) await db.customCoins.update({ ticker }, { $set: { name } });
    return { ticker, name, created: false, renamed };
  }

  const price  = numberFrom(body.price, 0.0001, 1e9, 'цена');
  const supply = numberFrom(body.supply, 1, 1e15, 'тираж');
  const vol    = numberFrom(body.vol, 0.005, 0.30, 'волатильность');
  const liquidity = numberFrom(body.liquidity ?? 1, 0.05, 20, 'ликвидность');
  const onExchange = supply * EXCHANGE_SHARE;
  await db.prices.insert({
    coin: ticker, price, basePrice: price, vol, drift: 0, liquidity, supply,
    vaultRemaining: supply - onExchange, icon: sanitizeIconUrl(body.icon), production,
  });
  await clearHoldings(ticker);
  await db.wallets.update({ username: EXCHANGE_USERNAME }, { $set: { [ticker]: onExchange } });
  await db.customCoins.insert({ ticker, name: name || ticker, createdAt: Date.now() });
  await db.priceHistory.insert({ coin: ticker, price, ts: Date.now() });
  return { ticker, name: name || ticker, created: true };
}

// Новые запасы в хранилище. Цена и всё, что уже вышло на рынок, не меняются.
// Тираж растёт вместе с хранилищем, поэтому сделки двигают цену слабее.
async function expandVault(rawTicker, rawAmount) {
  const ticker = cleanTicker(rawTicker);
  const doc    = await db.prices.findOne({ coin: ticker });
  if (!doc?.production) throw new Error('Такого ресурса нет');
  const amount = numberFrom(rawAmount, 0.0001, 1e15 - (doc.supply || 0), 'сколько добавить');
  await db.prices.update({ coin: ticker }, { $inc: { supply: amount, vaultRemaining: amount } });
  return { ticker, amount };
}

async function listResources() {
  const [docs, custom] = await Promise.all([db.prices.find({ production: { $exists: true } }), db.customCoins.find({})]);
  const names = Object.fromEntries(custom.map(c => [c.ticker, c.name]));
  return docs.map(d => ({ ticker: d.coin, name: names[d.coin] || d.coin, vault: d.vaultRemaining || 0, supply: d.supply, ...d.production }));
}

// ── ГМ: чем занимается компания ──────────────────────────────────────────────
// Дело компании: тикер ресурса, «@код» услуги или пусто
async function findActivity(raw) {
  const value = String(raw || '');
  if (!value) return null;
  if (value.startsWith('@')) {
    const service = await db.services.findOne({ _id: value.slice(1) });
    if (!service) throw new Error('Такой услуги нет');
    return { service: service._id, name: service.name };
  }
  const resource = cleanTicker(value);
  const doc = await db.prices.findOne({ coin: resource });
  if (!doc?.production) throw new Error('Такого ресурса нет');
  return { resource, name: resource };
}

async function assignActivity(ticker, raw) {
  const company = await db.companies.findOne({ ticker: cleanTicker(ticker) });
  if (!company) throw new Error('Компания не найдена');
  const next = await findActivity(raw);
  if (next?.resource === company.resource && next?.service === company.service) return { company, name: next?.name };
  // Старое предприятие под другое дело не переделать
  await db.companies.update({ ticker: company.ticker }, {
    $unset: { resource: '', service: '', servicePrice: '', level: '', producing: '', lastRun: '', lastProductionAt: '', plantSpent: '' },
  });
  if (next) {
    const { resource, service } = next;
    await db.companies.update({ ticker: company.ticker }, { $set: { ...(service ? { service } : { resource }), level: 0, producing: false, plantSpent: 0 } });
  }
  return { company, name: next?.name };
}

// ── Владелец ─────────────────────────────────────────────────────────────────
async function findPlant(username, ticker) {
  const company = await db.companies.findOne({ ticker: cleanTicker(ticker) });
  if (!company) throw new Error('Компания не найдена');
  if (company.ownerNation !== username) throw new Error('Это может только владелец компании');
  const recipe = company.service ? await db.services.findOne({ _id: company.service })
    : company.resource && (await db.prices.findOne({ coin: company.resource }))?.production;
  if (!recipe) throw new Error('У компании нет производства');
  return { company, recipe };
}

function nextLevelCost(recipe, level) {
  return level < MAX_LEVEL ? Math.round(recipe.buildCost * LEVEL_GROWTH ** level * 100) / 100 : null;
}

async function buildLevel(username, ticker) {
  const { company, recipe } = await findPlant(username, ticker);
  const level = company.level || 0;
  const cost  = nextLevelCost(recipe, level);
  if (cost === null) throw new Error('Это максимальный уровень');
  if ((company.cash || 0) < cost) throw new Error(`В кассе $${(company.cash || 0).toFixed(2)}, а стройка стоит $${cost.toFixed(2)}`);
  await db.companies.update({ ticker: company.ticker }, {
    $inc: { cash: -cost, plantSpent: cost },
    $set: { level: level + 1, ...(level === 0 ? { producing: true, lastProductionAt: Date.now() } : {}) },
  });
  await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { usd: cost } });
  return { company, level: level + 1, what: recipe.name || company.resource };
}

async function setProducing(username, ticker, on) {
  const { company } = await findPlant(username, ticker);
  if (!(company.level > 0)) throw new Error('Сначала построй предприятие');
  if (!!company.producing === !!on) return;
  // Час отсчитывается заново, иначе простой оплачивался бы как работа
  await db.companies.update({ ticker: company.ticker }, { $set: { producing: !!on, lastProductionAt: Date.now() } });
}

async function setServicePrice(username, ticker, price) {
  const { company, recipe } = await findPlant(username, ticker);
  if (!company.service) throw new Error('Цену назначают только компании с услугами');
  await services.setPrice(company, recipe, price);
}

async function buyInput(username, ticker, rawCoin, rawAmount) {
  const { company, recipe } = await findPlant(username, ticker);
  const coin   = cleanTicker(rawCoin);
  const amount = Number(rawAmount);
  if (!Object.hasOwn(recipe.inputs, coin)) throw new Error('Это сырьё компании не нужно');
  if (!(amount > 0) || !Number.isFinite(amount)) throw new Error('Неверное количество');
  const cost = await require('./contracts').buyForCompany(company, coin, amount);
  await db.companies.update({ ticker: company.ticker }, { $inc: { [`held.${coin}`]: amount } });
  return { company, coin, amount, cost };
}

// ── Выпуск за час ────────────────────────────────────────────────────────────
// Не хватает чего-то одного — выпускаем столько, на сколько хватает
function planRun(company, doc) {
  const { perHour, unitCost, inputs } = doc.production;
  const held   = company.held || {};
  const target = perHour * company.level;
  const limits = [
    ['склад полон',             target * STOCK_HOURS - (held[doc.coin] || 0)],
    ['месторождение исчерпано', doc.vaultRemaining || 0],
    ['нет денег в кассе',       unitCost > 0 ? (company.cash || 0) / unitCost : Infinity],
    ...Object.entries(inputs).map(([coin, need]) => [`не хватает сырья: ${coin}`, (held[coin] || 0) / need]),
  ];
  const [reason, max] = limits.reduce((a, b) => (b[1] < a[1] ? b : a));
  return max >= target - EPS ? { made: target, reason: null } : { made: Math.max(0, max), reason };
}

async function announceIdle(io, company, what) {
  const text = `🏭 ${company.name} (${company.ticker}) ${what}`;
  await postEvent(io, text);
  await notify(io, company.ownerNation, text, `#/company/${company.ticker}`);
}

async function processProduction(io) {
  const now = Date.now();
  for (const company of await db.companies.find({ producing: true, level: { $gt: 0 } })) {
    // Как и дивиденды: часы, пропущенные на паузе, не навёрстываются
    if (now - (company.lastProductionAt || 0) < HOUR_MS) continue;
    if (company.service) {
      const service = await db.services.findOne({ _id: company.service });
      if (!service) continue;
      const { made, reason } = await services.runService(company, service, now);
      // Как и у заводов: о простое один раз. Обычные часы видны на странице компании
      if (made === 0 && company.lastRun?.made !== 0) await announceIdle(io, company, `осталась без работы: ${reason}`);
      continue;
    }
    const doc = await db.prices.findOne({ coin: company.resource });
    if (!doc?.production) continue;
    const { made, reason } = planRun(company, doc);
    const { unitCost, inputs } = doc.production;
    const cost = made * unitCost;

    const inc = { cash: -cost, [`held.${doc.coin}`]: made };
    for (const [coin, need] of Object.entries(inputs)) inc[`held.${coin}`] = -made * need;
    await db.companies.update({ ticker: company.ticker }, {
      $set: { lastProductionAt: now, lastRun: { made, reason } },
      ...(made > 0 ? { $inc: inc } : {}),
    });
    if (made > 0) {
      await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { usd: cost } });
      await db.prices.update({ coin: doc.coin }, { $inc: { vaultRemaining: -made } });
      for (const [coin, need] of Object.entries(inputs)) await db.prices.update({ coin }, { $inc: { vaultRemaining: made * need } });
    }

    // О простое пишем один раз, а не каждый час
    const idle = made < 0.0001;
    if (idle && company.lastRun && company.lastRun.made < 0.0001) continue;
    if (idle) {
      await announceIdle(io, company, `остановила производство: ${reason}`);
    } else {
      await postEvent(io, `🏭 ${company.name} (${company.ticker}) выпустила ${Number(made.toFixed(4))} ${doc.coin}`);
    }
  }
}

// ── Монета удаляется: предприятия закрываются, рецепты теряют это сырьё ──────
async function releaseCoin(coin) {
  await db.companies.update({ resource: coin }, { $unset: { resource: '', level: '', producing: '', lastRun: '', lastProductionAt: '', plantSpent: '' } }, { multi: true });
  await db.prices.update({ [`production.inputs.${coin}`]: { $exists: true } }, { $unset: { [`production.inputs.${coin}`]: '' } }, { multi: true });
  await db.services.update({ [`inputs.${coin}`]: { $exists: true } }, { $unset: { [`inputs.${coin}`]: '' } }, { multi: true });
}

// Для карточки компании
function describePlant(company, { doc, service, companies }) {
  const recipe = service || doc?.production;
  if (!recipe) return null;
  const level = company.level || 0;
  return {
    ...(service ? { service: services.describeService(company, service, companies) }
      : { resource: doc.coin, unitCost: recipe.unitCost, stockCap: recipe.perHour * level * STOCK_HOURS }),
    level, maxLevel: MAX_LEVEL,
    producing: !!company.producing,
    perHour:   recipe.perHour,
    inputs:    recipe.inputs,
    nextCost:  nextLevelCost(recipe, level),
    nextAt:    (company.lastProductionAt || 0) + HOUR_MS,
    lastRun:   company.lastRun || null,
  };
}

module.exports = {
  saveResource, expandVault, listResources, findActivity, assignActivity, buildLevel, setProducing, setServicePrice, buyInput,
  processProduction, releaseCoin, describePlant,
};
