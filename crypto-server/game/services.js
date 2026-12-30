/* ===== УСЛУГИ =====
 *
 * Услуга — вид бизнеса без товара: авиаперевозки, электростанция, стройка.
 * Виды создаёт ГМ (db.services), компании их назначают так же, как ресурс
 * (company.service). Уровни, запуск и закупка сырья общие с заводами
 * (production.js), а раз в час вместо товара на склад приходят деньги в кассу.
 *
 *   { name, unit: 'пассажиров', price: 100, demand: 200,   — рынок услуги
 *     perHour: 40, upkeep: 1500, buildCost, inputs: { OIL: 0.5 } } — один уровень
 *
 * Клиентов в игре нет, за них платит биржа. Чтобы услуга не стала станком для
 * денег, спрос (demand, клиентов в час по обычной цене) один на все компании, и
 * при любых ценах биржа тратит за час не больше demand × price (см. clientsFor).
 * Содержание (upkeep) платится за каждый уровень, даже если клиентов нет.
 * Потраченное сырьё возвращается в своё хранилище, как на заводе.
 */
const { db, EXCHANGE_USERNAME } = require('../db');
const { numberFrom, readInputs } = require('./recipes');

const PRICE_LIMIT  = 2;       // во столько раз дороже обычного уже никто не покупает
const KEEP_RESERVE = 500_000; // ниже этого остатка биржа за услуги не платит, как и за тик

// ── ГМ: виды услуг ───────────────────────────────────────────────────────────
async function listServices() {
  return (await db.services.find({})).map(({ _id, ...s }) => ({ id: _id, ...s }));
}

async function saveService(body) {
  const service = {
    name:      String(body.name || '').trim().slice(0, 40),
    unit:      String(body.unit || '').trim().slice(0, 16) || 'клиентов',
    price:     numberFrom(body.price, 0.01, 1e9, 'обычная цена'),
    demand:    numberFrom(body.demand, 1, 1e9, 'спрос в час'),
    perHour:   numberFrom(body.perHour, 1, 1e9, 'клиентов в час на уровень'),
    upkeep:    numberFrom(body.upkeep, 0, 1e9, 'содержание уровня'),
    buildCost: numberFrom(body.buildCost, 0, 1e12, 'стоимость постройки'),
    inputs:    await readInputs(body.inputs),
  };
  if (!service.name) throw new Error('Укажи название');
  const id = body.id ? String(body.id) : null;
  const all = await db.services.find({});
  if (all.some(s => s._id !== id && s.name.toLowerCase() === service.name.toLowerCase())) throw new Error(`Услуга «${service.name}» уже есть`);
  if (id && !all.some(s => s._id === id)) throw new Error('Такой услуги нет');
  if (id) await db.services.update({ _id: id }, { $set: service });
  else    await db.services.insert({ ...service, createdAt: Date.now() });
  return { name: service.name, created: !id };
}

async function deleteService(id) {
  const service = await db.services.findOne({ _id: String(id) });
  if (!service) throw new Error('Такой услуги нет');
  await db.companies.update({ service: service._id }, {
    $unset: { service: '', servicePrice: '', level: '', producing: '', lastRun: '', lastProductionAt: '', plantSpent: '' },
  }, { multi: true });
  await db.services.remove({ _id: service._id });
  return service;
}

// ── Рынок услуги ─────────────────────────────────────────────────────────────
const priceOf = (company, service) => company.servicePrice ?? service.price;
// 1 при обычной цене, 0 при двойной, до 2 — если почти даром
const appeal  = (price, service) => Math.max(0, PRICE_LIMIT - price / service.price);

// Соперники — работающие компании с той же услугой. Стоящие без топлива клиентов не занимают.
function rivalsOf(company, service, companies) {
  const list = companies.filter(c => c.service === service._id && c.ticker !== company.ticker
    && c.producing && c.level > 0 && !(c.lastRun && c.lastRun.made === 0));
  return {
    count:  list.length,
    weight: list.reduce((sum, c) => sum + service.perHour * c.level * appeal(priceOf(c, service), service), 0),
  };
}

// Сколько клиентов придёт за час. Спрос делится по числу мест и привлекательности
// цены. Дешевле обычного — клиентов больше, дороже — часть мест пустует.
// Та же формула в public/js/player/company.js#serviceClients.
function clientsFor(service, level, price, rivalsWeight) {
  const seats = service.perHour * level, pull = appeal(price, service);
  const weight = seats * pull;
  if (!(weight > 0)) return 0;
  const demand = service.demand * weight / (weight + rivalsWeight) * Math.max(1, pull);
  return Math.floor(Math.min(seats, demand) * Math.min(1, pull) + 1e-6);
}

async function setPrice(company, service, rawPrice) {
  const price = numberFrom(rawPrice, 0.01, 1e12, 'цена');
  if (price >= service.price * PRICE_LIMIT) throw new Error(`По такой цене никто не купит: она должна быть ниже $${service.price * PRICE_LIMIT}`);
  await db.companies.update({ ticker: company.ticker }, { $set: { servicePrice: price } });
}

// ── Час работы ───────────────────────────────────────────────────────────────
async function runService(company, service, now) {
  const price  = priceOf(company, service);
  const upkeep = service.upkeep * company.level;
  const exch   = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
  const wanted = clientsFor(service, company.level, price, rivalsOf(company, service, await db.companies.find({})).weight);

  let made = wanted, reason = wanted > 0 ? null : 'нет клиентов';
  const limit = (max, why) => { if (max < made) { made = Math.max(0, Math.floor(max + 1e-6)); reason = why; } };
  for (const [coin, need] of Object.entries(service.inputs)) limit((company.held?.[coin] || 0) / need, `не хватает сырья: ${coin}`);
  limit(((exch?.usd || 0) - KEEP_RESERVE) / price, 'у биржи мало денег');
  const broke = (company.cash || 0) < upkeep;
  if (broke) { made = 0; reason = 'нет денег в кассе'; }

  const income = made * price, paid = broke ? 0 : upkeep;
  const inc = { cash: income - paid };
  for (const [coin, need] of Object.entries(service.inputs)) inc[`held.${coin}`] = -made * need;
  await db.companies.update({ ticker: company.ticker }, { $set: { lastProductionAt: now, lastRun: { made, reason, income } }, $inc: inc });
  await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { usd: paid - income } });
  for (const [coin, need] of Object.entries(service.inputs)) await db.prices.update({ coin }, { $inc: { vaultRemaining: made * need } });
  return { made, reason };
}

// Для карточки компании
function describeService(company, service, companies) {
  const { name, unit, price, demand, upkeep } = service;
  return { id: service._id, name, unit, price, demand, upkeep, myPrice: priceOf(company, service), rivals: rivalsOf(company, service, companies) };
}

module.exports = { listServices, saveService, deleteService, clientsFor, setPrice, runService, describeService };
