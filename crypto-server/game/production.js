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
 */
const { db, clearHoldings, EXCHANGE_USERNAME, sanitizeIconUrl } = require('../db');
const { postEvent, notify } = require('./events');

const HOUR_MS        = 3_600_000;
const MAX_LEVEL      = 10;
const LEVEL_GROWTH   = 1.5;   // во столько раз каждый уровень дороже предыдущего
const STOCK_HOURS    = 24;    // склад вмещает столько часов выпуска
const EXCHANGE_SHARE = 0.1;   // доля нового ресурса, которая сразу поступает на биржу
const MAX_INPUTS     = 10;    // видов сырья в одном рецепте
const EPS            = 1e-9;

function cleanTicker(value) { return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8); }

function numberFrom(value, min, max, label) {
  const n = Number(value);
  if (value === '' || value == null || !(n >= min && n <= max)) throw new Error(`Неверное значение: ${label}`);
  return n;
}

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
    inputs:    {},
    unit:      String(body.unit || '').trim().slice(0, 12),
  };
  // inputs: [{ coin: 'IRON', amount: 1.5 }, …]
  const inputs = Array.isArray(body.inputs) ? body.inputs : [];
  if (inputs.length > MAX_INPUTS) throw new Error(`Видов сырья может быть не больше ${MAX_INPUTS}`);
  for (const { coin, amount } of inputs) {
    const input = cleanTicker(coin);
    if (!input) throw new Error('Выбери сырьё в каждой строке');
    if (production.inputs[input]) throw new Error(`Сырьё ${input} указано дважды`);
    if (input === ticker) throw new Error('Ресурс не может быть сырьём для самого себя');
    if (!(await db.prices.findOne({ coin: input })) || await db.companies.findOne({ ticker: input }))
      throw new Error(`Сырья ${input} нет на рынке`);
    production.inputs[input] = numberFrom(amount, 0.0001, 1e6, 'сырьё на единицу');
  }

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
async function assignResource(ticker, rawResource) {
  const company = await db.companies.findOne({ ticker: cleanTicker(ticker) });
  if (!company) throw new Error('Компания не найдена');
  const resource = cleanTicker(rawResource);
  if (resource === (company.resource || '')) return company;
  if (resource && !(await db.prices.findOne({ coin: resource }))?.production) throw new Error('Такого ресурса нет');
  // Старое предприятие под другой ресурс не переделать
  if (resource) await db.companies.update({ ticker: company.ticker }, { $set: { resource, level: 0, producing: false, plantSpent: 0 }, $unset: { lastRun: '' } });
  else await db.companies.update({ ticker: company.ticker }, { $unset: { resource: '', level: '', producing: '', lastRun: '', lastProductionAt: '', plantSpent: '' } });
  return db.companies.findOne({ ticker: company.ticker });
}

// ── Владелец ─────────────────────────────────────────────────────────────────
async function findPlant(username, ticker) {
  const company = await db.companies.findOne({ ticker: cleanTicker(ticker) });
  if (!company) throw new Error('Компания не найдена');
  if (company.ownerNation !== username) throw new Error('Это может только владелец компании');
  const doc = company.resource && await db.prices.findOne({ coin: company.resource });
  if (!doc?.production) throw new Error('У компании нет производства');
  return { company, recipe: doc.production };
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
  return { company, level: level + 1, cost };
}

async function setProducing(username, ticker, on) {
  const { company } = await findPlant(username, ticker);
  if (!(company.level > 0)) throw new Error('Сначала построй предприятие');
  if (!!company.producing === !!on) return;
  // Час отсчитывается заново, иначе простой оплачивался бы как работа
  await db.companies.update({ ticker: company.ticker }, { $set: { producing: !!on, lastProductionAt: Date.now() } });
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

async function processProduction(io) {
  const now = Date.now();
  for (const company of await db.companies.find({ producing: true, level: { $gt: 0 } })) {
    // Как и дивиденды: часы, пропущенные на паузе, не навёрстываются
    if (now - (company.lastProductionAt || 0) < HOUR_MS) continue;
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
      const text = `🏭 ${company.name} (${company.ticker}) остановила производство: ${reason}`;
      await postEvent(io, text);
      await notify(io, company.ownerNation, text, `#/company/${company.ticker}`);
    } else {
      await postEvent(io, `🏭 ${company.name} (${company.ticker}) выпустила ${Number(made.toFixed(4))} ${doc.coin}`);
    }
  }
}

// ── Монета удаляется: предприятия закрываются, рецепты теряют это сырьё ──────
async function releaseCoin(coin) {
  await db.companies.update({ resource: coin }, { $unset: { resource: '', level: '', producing: '', lastRun: '', lastProductionAt: '', plantSpent: '' } }, { multi: true });
  await db.prices.update({ [`production.inputs.${coin}`]: { $exists: true } }, { $unset: { [`production.inputs.${coin}`]: '' } }, { multi: true });
}

// Для карточки компании
function describePlant(company, doc) {
  if (!doc?.production) return null;
  const level = company.level || 0;
  return {
    resource: doc.coin, level, maxLevel: MAX_LEVEL,
    producing: !!company.producing,
    perHour:   doc.production.perHour,
    unitCost:  doc.production.unitCost,
    inputs:    doc.production.inputs,
    nextCost:  nextLevelCost(doc.production, level),
    stockCap:  doc.production.perHour * level * STOCK_HOURS,
    nextAt:    (company.lastProductionAt || 0) + HOUR_MS,
    lastRun:   company.lastRun || null,
  };
}

module.exports = {
  saveResource, expandVault, listResources, assignResource, buildLevel, setProducing, buyInput,
  processProduction, releaseCoin, describePlant,
};
