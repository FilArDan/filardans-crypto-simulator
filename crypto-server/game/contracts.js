/* ===== КОНТРАКТЫ =====
 *
 * Заказчик (биржа от имени ГМа или компания) обещает награду, другая компания
 * берёт контракт под залог и выполняет его:
 *  • supply — поставить заказчику монеты. Проверяет сама игра. Монеты компания
 *    берёт со своего склада, недостающие покупает у биржи на деньги кассы;
 *  • story  — сюжетное задание. Исполнитель сдаёт работу, решает ГМ.
 *
 * Деньги не создаются: награда уходит со счёта заказчика при создании
 * контракта, залог — из кассы исполнителя, когда он его берёт. До завершения
 * обе суммы числятся только в самом контракте.
 *
 * Премия за скорость (premium) — прибавка к награде, если сдать в первой
 * половине срока. Заказчик откладывает её вместе с наградой; не заработанная
 * возвращается ему. Заказы, которые создаёт сама игра (auto), — autoContracts.js:
 * их берут только компании, которые делают этот товар, и сдают только со склада.
 *
 * Состояния: open → active (→ review, только story) → done | failed;
 *            cancelled — снят без последствий: каждому возвращается своё.
 *
 * Склад компании (company.held) — монеты, которые ей принадлежат: полученные
 * по контрактам, оставшиеся от сорванной поставки и произведённые (production.js).
 */
const { db, EXCHANGE_USERNAME, DEFAULT_SPREAD } = require('../db');
const { postEvent, notifyOwners } = require('./events');
const { TRADE_FEE, quoteTrade, clipToBalance } = require('./pricing');

const HOUR_MS      = 3_600_000;
const MAX_HOURS    = 24 * 30;
const MAX_REWARD   = 1e12;
const AMOUNT_EPS   = 1e-6;            // хвосты округления, а не настоящий остаток
const LONG_STOP_MS = 10 * 60_000;     // простой длиннее (пауза, выключенный сервер) продлевает срок
const LIVE         = ['open', 'active', 'review'];
const CLOSED_SHOWN = 20;

const EXCHANGE = EXCHANGE_USERNAME;

function cleanTicker(value) { return String(value || '').toUpperCase(); }

async function findContract(id) {
  const contract = await db.contracts.findOne({ _id: String(id || '') });
  if (!contract) throw new Error('Контракт не найден');
  return contract;
}

async function findOwnCompany(username, ticker) {
  const company = await db.companies.findOne({ ticker: cleanTicker(ticker) });
  if (!company) throw new Error('Компания не найдена');
  if (company.ownerNation !== username) throw new Error('Это может только владелец компании');
  return company;
}

// Деньги заказчика или исполнителя: у биржи — её счёт, у компании — касса
async function addMoney(party, amount) {
  if (!amount) return;
  if (party === EXCHANGE) await db.wallets.update({ username: EXCHANGE }, { $inc: { usd: amount } });
  else await db.companies.update({ ticker: party }, { $inc: { cash: amount } });
}

async function addCoins(party, coin, amount) {
  if (!amount) return;
  if (party === EXCHANGE) await db.wallets.update({ username: EXCHANGE }, { $inc: { [coin]: amount } });
  else await db.companies.update({ ticker: party }, { $inc: { [`held.${coin}`]: amount } });
}

async function customerName(contract) {
  if (contract.customer === EXCHANGE) return 'Биржа';
  return (await db.companies.findOne({ ticker: contract.customer }))?.name || contract.customer;
}

// ── Создание ─────────────────────────────────────────────────────────────────
// username не передан — заказчик биржа, создаёт ГМ или сама игра (extra.auto)
async function createContract(body, username, extra = {}) {
  const type = body.type === 'story' ? 'story' : 'supply';
  const customer = username ? (await findOwnCompany(username, body.customer)).ticker : EXCHANGE;

  const reward  = Number(body.reward);
  const deposit = Number(body.deposit) || 0;
  const hours   = Number(body.hours);
  const premiumPct = Number(body.premiumPct) || 0;
  if (!(reward >= 1 && reward <= MAX_REWARD)) throw new Error('Укажи награду: не меньше $1');
  if (!(deposit >= 0 && deposit <= MAX_REWARD)) throw new Error('Неверный залог');
  if (!(premiumPct >= 0 && premiumPct <= 100)) throw new Error('Премия — от 0 до 100% награды');
  if (!(hours > 0 && hours <= MAX_HOURS)) throw new Error(`Срок — от нуля до ${MAX_HOURS} часов`);

  const premium  = Math.round(reward * premiumPct) / 100;
  const contract = {
    ...extra,
    type, customer, reward, deposit, premium,
    durationMs:  Math.round(hours * HOUR_MS),
    description: String(body.description || '').trim().slice(0, 500),
    status:      'open',
    executor:    null,
    createdAt:   Date.now(),
  };

  if (type === 'supply') {
    const coin   = cleanTicker(body.coin);
    const amount = Number(body.amount);
    const doc    = await db.prices.findOne({ coin });
    if (!doc) throw new Error('Такой монеты нет');
    // Акции доступны не всем, и их скупка по заказу двигала бы чужую компанию
    if (await db.companies.findOne({ ticker: coin })) throw new Error('Поставлять можно только монеты, не акции');
    if (!(amount >= 0.0001) || !Number.isFinite(amount)) throw new Error('Неверное количество');
    if (doc.supply > 0 && amount > doc.supply) throw new Error(`Всего существует ${doc.supply} ${coin}`);
    Object.assign(contract, { coin, amount, delivered: 0, spent: 0, title: `Поставить ${amount} ${coin}` });
  } else {
    contract.title = String(body.title || '').trim().slice(0, 80);
    if (!contract.title) throw new Error('Укажи название задания');
  }

  const available = customer === EXCHANGE
    ? (await db.wallets.findOne({ username: EXCHANGE }))?.usd || 0
    : (await db.companies.findOne({ ticker: customer })).cash || 0;
  if (available < reward + premium)
    throw new Error(`${customer === EXCHANGE ? 'У биржи' : 'В кассе'} только $${available.toFixed(2)}, на награду не хватает`);

  await addMoney(customer, -(reward + premium));
  return db.contracts.insert(contract);
}

// ── Исполнитель ──────────────────────────────────────────────────────────────
async function takeContract(username, id, ticker) {
  const contract = await findContract(id);
  if (contract.status !== 'open') throw new Error('Контракт уже занят или закрыт');
  const company = await findOwnCompany(username, ticker);
  if (contract.auto && company.resource !== contract.coin) throw new Error(`Заказ биржи может взять только компания, которая производит ${contract.coin}`);
  if (contract.customer !== EXCHANGE) {
    const customer = await db.companies.findOne({ ticker: contract.customer });
    // Иначе владелец двух компаний переливал бы кассу одной в другую
    if (customer && customer.ownerNation === username) throw new Error('Нельзя взять контракт своей же компании');
  }
  if ((company.cash || 0) < contract.deposit)
    throw new Error(`На залог не хватает: в кассе $${(company.cash || 0).toFixed(2)}, нужно $${contract.deposit.toFixed(2)}`);

  const now = Date.now();
  await addMoney(company.ticker, -contract.deposit);
  await db.contracts.update({ _id: contract._id }, { $set: {
    status: 'active', executor: company.ticker, takenAt: now, seenAt: now, deadline: now + contract.durationMs,
  } });
  return findContract(id);
}

async function findActiveAsExecutor(username, id, type) {
  const contract = await findContract(id);
  if (contract.type !== type || contract.status !== 'active') throw new Error('Этот контракт сейчас не выполняется');
  const company = await findOwnCompany(username, contract.executor);
  if (contract.deadline <= Date.now()) throw new Error('Срок контракта вышел');
  return { contract, company };
}

// Покупка у биржи на деньги кассы по тем же правилам, что у игроков (средняя
// цена сделки + спред + комиссия). Куда положить монеты, решает вызывающий.
async function buyForCompany(company, coin, amount) {
  const doc  = await db.prices.findOne({ coin });
  const exch = await db.wallets.findOne({ username: EXCHANGE });
  if (!doc) throw new Error('Такой монеты больше нет');
  if ((exch[coin] || 0) < amount) throw new Error(`У биржи только ${(exch[coin] || 0).toFixed(4)} ${coin}`);
  const spread = doc.spread > 0 ? doc.spread : DEFAULT_SPREAD;
  const base   = quoteTrade(doc, amount, 'buy').avgPrice * (1 + spread) * amount;
  const cost   = base * (1 + TRADE_FEE);
  if ((company.cash || 0) < cost)
    throw new Error(`В кассе $${(company.cash || 0).toFixed(2)}, а закупка стоит $${cost.toFixed(2)}`);
  await addMoney(company.ticker, -cost);
  await db.wallets.update({ username: EXCHANGE }, { $inc: { usd: +cost, [coin]: -amount } });
  require('./volume').recordTrade(coin, base);
  await require('./market').applyTradePressure(coin, amount, 'buy');
  return cost;
}

// Поставка: сначала со склада, остальное покупается у биржи
async function supplyContract(username, id, rawAmount) {
  const { contract, company } = await findActiveAsExecutor(username, id, 'supply');
  const { coin } = contract;
  const wanted = Number(rawAmount);
  if (!(wanted > 0) || !Number.isFinite(wanted)) throw new Error('Неверное количество');
  const left = contract.amount - contract.delivered;
  // Почти весь остаток — это весь остаток, чтобы не застрять на последней крошке
  const amount    = wanted >= left - AMOUNT_EPS ? left : wanted;
  const fromStock = Math.min(amount, company.held?.[coin] || 0);
  const toBuy     = amount - fromStock > AMOUNT_EPS ? amount - fromStock : 0;

  // Иначе биржа платила бы наценку за товар, который сама только что продала
  if (contract.auto && toBuy > 0) throw new Error(`Заказ биржи сдают только со склада, а там ${fromStock.toFixed(4)} ${coin}`);
  const cost = toBuy > 0 ? await buyForCompany(company, coin, toBuy) : 0;
  await addCoins(company.ticker, coin, -fromStock);

  const complete = amount === left;
  await db.contracts.update({ _id: contract._id }, {
    $set: { delivered: complete ? contract.amount : contract.delivered + amount },
    $inc: { spent: cost },
  });
  const updated = await findContract(id);
  return {
    contract: complete ? await closeContract(updated, 'done') : updated,
    amount, cost, fromStock,
  };
}

async function submitContract(username, id) {
  const { contract } = await findActiveAsExecutor(username, id, 'story');
  await db.contracts.update({ _id: contract._id }, { $set: { status: 'review', submittedAt: Date.now() } });
  return findContract(id);
}

// Заказчик-компания может снять контракт, пока его никто не взял
async function withdrawContract(username, id) {
  const contract = await findContract(id);
  if (contract.customer === EXCHANGE) throw new Error('Этот контракт может снять только администратор');
  await findOwnCompany(username, contract.customer);
  if (contract.status !== 'open') throw new Error('Контракт уже занят, спор решает администратор');
  return closeContract(contract, 'cancelled');
}

// Решение ГМа: done — засчитать, failed — провал, cancelled — снять без последствий
async function resolveContract(id, result) {
  const contract = await findContract(id);
  if (!['done', 'failed', 'cancelled'].includes(result)) throw new Error('Неверное решение');
  if (!LIVE.includes(contract.status)) throw new Error('Контракт уже закрыт');
  if (contract.status === 'open' && result !== 'cancelled') throw new Error('Контракт ещё никто не взял');
  return closeContract(contract, result);
}

// Сколько премии заработано. Срок берём от конца: пауза в игре его отодвигает
function earnedPremium(contract) {
  const { premium = 0, deadline, durationMs, submittedAt } = contract;
  if (!premium || (submittedAt || Date.now()) > deadline - durationMs / 2) return 0;
  return premium;
}

// ── Завершение: единственное место, откуда награда и залог уходят дальше ─────
async function closeContract(contract, result) {
  const { customer, executor, reward, deposit, coin, delivered, premium = 0 } = contract;
  const premiumPaid = result === 'done' ? earnedPremium(contract) : 0;
  // Сначала статус: при сбое посередине повторная выплата страшнее недоплаты
  await db.contracts.update({ _id: contract._id }, { $set: { status: result, closedAt: Date.now(), premiumPaid } });

  await addMoney(result === 'done' ? executor : customer, reward);
  await addMoney(executor, premiumPaid);
  await addMoney(customer, premium - premiumPaid);
  if (executor) await addMoney(result === 'failed' ? customer : executor, deposit);
  if (delivered > 0) await addCoins(result === 'done' ? customer : executor, coin, delivered);
  return findContract(contract._id);
}

// ── Тик: сроки ───────────────────────────────────────────────────────────────
async function processContracts(io) {
  const now = Date.now();
  let changed = false;
  for (const contract of await db.contracts.find({ status: 'active' })) {
    // Пока игра стоит на паузе, срок не идёт
    const gap = now - contract.seenAt;
    const deadline = contract.deadline + (gap > LONG_STOP_MS ? gap : 0);
    if (deadline > now) {
      await db.contracts.update({ _id: contract._id }, { $set: { seenAt: now, deadline } });
      continue;
    }
    await announce(io, await closeContract(contract, 'failed'), 'срок вышел');
    changed = true;
  }
  if (changed && io) io.emit('contractsUpdate');
}

const RESULT_TEXT = {
  done:      c => `${c.executor} выполнила контракт «${c.title}» и получила $${(c.reward + c.premiumPaid).toFixed(2)}${c.premiumPaid > 0 ? ', включая премию за скорость' : ''}`,
  failed:    c => `${c.executor} сорвала контракт «${c.title}»${c.deposit > 0 ? `, залог $${c.deposit.toFixed(2)} достался заказчику` : ''}`,
  cancelled: c => `Контракт «${c.title}» снят`,
};

async function announce(io, contract, note) {
  const text = `📜 ${RESULT_TEXT[contract.status](contract)}${note ? ` (${note})` : ''}`;
  await postEvent(io, text);
  // Свободный контракт снимает сам заказчик, ему об этом сообщать незачем
  if (contract.executor) await notifyOwners(io, [contract.customer, contract.executor], text, '#/companies/contracts');
}

// ── Склад ────────────────────────────────────────────────────────────────────
async function sellStock(username, ticker, rawCoin, rawAmount) {
  const company = await findOwnCompany(username, ticker);
  const coin   = cleanTicker(rawCoin);
  const have   = Object.hasOwn(company.held || {}, coin) ? company.held[coin] : 0;
  const amount = clipToBalance(Number(rawAmount), have);
  if (!(amount > 0) || !Number.isFinite(amount)) throw new Error('Неверное количество');
  if (amount > have + AMOUNT_EPS) throw new Error(`На складе только ${have} ${coin}`);
  return sellToExchange(company, coin, have - amount < AMOUNT_EPS ? have : amount);
}

async function sellToExchange(company, coin, amount, { force = false } = {}) {
  const doc  = await db.prices.findOne({ coin });
  const exch = await db.wallets.findOne({ username: EXCHANGE });
  if (!doc) throw new Error('Такой монеты больше нет');
  const spread = doc.spread > 0 ? doc.spread : DEFAULT_SPREAD;
  const base   = quoteTrade(doc, amount, 'sell').avgPrice * (1 - spread) * amount;
  let proceeds = base * (1 - TRADE_FEE);
  if ((exch.usd || 0) < proceeds) {
    if (!force) throw new Error('У биржи сейчас не хватает денег на эту покупку');
    proceeds = Math.max(0, exch.usd || 0);
  }
  await addCoins(company.ticker, coin, -amount);
  await db.wallets.update({ username: EXCHANGE }, { $inc: { usd: -proceeds, [coin]: +amount } });
  await addMoney(company.ticker, proceeds);
  require('./volume').recordTrade(coin, base);
  await require('./market').applyTradePressure(coin, amount, 'sell');
  return { amount, proceeds };
}

// ── Удаление компании или монеты ─────────────────────────────────────────────
// Никто не виноват: каждому возвращается своё. Вызывать до раздела кассы.
async function releaseCompany(ticker, io) {
  for (const contract of await db.contracts.find({ status: { $in: LIVE }, $or: [{ customer: ticker }, { executor: ticker }] }))
    await announce(io, await closeContract(contract, 'cancelled'), `${ticker} ликвидирована`);
  const company = await db.companies.findOne({ ticker });
  for (const [coin, amount] of Object.entries(company?.held || {}))
    if (amount > 0) await sellToExchange(company, coin, amount, { force: true });
  if (io) io.emit('contractsUpdate');
}

// Монета исчезает: склады выкупаются по той же цене, что и кошельки игроков
async function releaseCoin(coin, price, io) {
  await require('./production').releaseCoin(coin);
  for (const contract of await db.contracts.find({ status: { $in: LIVE }, coin }))
    await announce(io, await closeContract(contract, 'cancelled'), `монета ${coin} удалена`);
  for (const company of await db.companies.find({ [`held.${coin}`]: { $exists: true } })) {
    const payout = Math.max(0, company.held[coin]) * price;
    await addMoney(EXCHANGE, -payout);
    await addMoney(company.ticker, payout);
    await db.companies.update({ ticker: company.ticker }, { $unset: { [`held.${coin}`]: '' } });
  }
  if (io) io.emit('contractsUpdate');
}

// ── Список ───────────────────────────────────────────────────────────────────
// Свободные видны всем, остальные — ГМу и владельцам компаний-участников
async function listContracts(username) {
  const companies = await db.companies.find({});
  const byTicker  = Object.fromEntries(companies.map(c => [c.ticker, c]));
  const mine      = companies.filter(c => c.ownerNation === username).map(c => c.ticker);
  const access    = username ? { $or: [{ customer: { $in: mine } }, { executor: { $in: mine } }] } : {};
  const [open, busy, closed] = await Promise.all([
    db.contracts.find({ status: 'open' }).sort({ createdAt: -1 }),
    db.contracts.find({ status: { $in: ['active', 'review'] }, ...access }).sort({ deadline: 1 }),
    db.contracts.find({ status: { $nin: LIVE }, ...access }).sort({ closedAt: -1 }).limit(CLOSED_SHOWN),
  ]);
  const label = t => (t === EXCHANGE ? 'Биржа' : byTicker[t] ? `${byTicker[t].name} (${t})` : t);
  return [...busy, ...open, ...closed].map(({ _id, seenAt, ...c }) => ({
    id: _id, ...c,
    customerLabel: label(c.customer),
    executorLabel: c.executor ? label(c.executor) : null,
    isCustomer:    mine.includes(c.customer),
    isExecutor:    mine.includes(c.executor),
  }));
}

// Строка для ленты о новом контракте
const createdText = async c =>
  `Новый контракт «${c.title}»: заказчик — ${await customerName(c)}, награда $${c.reward.toFixed(2)}${c.premium > 0 ? `, премия за скорость до $${c.premium.toFixed(2)}` : ''}`;

module.exports = {
  createdText,
  createContract, takeContract, supplyContract, submitContract, withdrawContract, resolveContract,
  processContracts, announce, buyForCompany, sellStock, releaseCompany, releaseCoin, listContracts, customerName,
};
