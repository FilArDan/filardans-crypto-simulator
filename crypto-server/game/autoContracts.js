/* ===== ЗАКАЗЫ БИРЖИ =====
 *
 * Раз в несколько часов биржа сама заказывает у компаний ресурс (contracts.js,
 * вид supply, пометка auto). Чаще всего то, что компании уже производят.
 *
 * Чтобы заказ не стал станком для денег:
 *  — цена берётся меньшая из текущей и средней за сутки, поэтому разогнать её
 *    перед заказом бесполезно;
 *  — за товар, купленный на бирже, премия не платится (contracts.js#earnedPremium);
 *  — за сутки биржа обещает не больше dailyLimit, считая премии;
 *  — невзятый заказ через сутки снимается, чтобы не ждали падения цены.
 */
const { db, EXCHANGE_USERNAME } = require('../db');
const { postEvent } = require('./events');
const { numberFrom } = require('./recipes');
const { averagePrice24, HOUR_MS, DAY_MS } = require('./marketHistory');
const contracts = require('./contracts');

const DEFAULTS      = { enabled: true, everyHours: 3, maxOpen: 3, markup: 5, premium: 20, dailyLimit: 100_000 };
const TERM_HOURS    = 24;       // срок после взятия
const OPEN_MS       = DAY_MS;   // сколько ждёт исполнителя
const DEPOSIT_SHARE = 0.1;      // залог от награды
const WORK_HOURS    = [4, 10];  // заказ — столько часов работы заводов
const MADE_CHANCE   = 0.75;     // как часто заказывают то, что уже производят
const MAX_SHARE     = 1 / 3;    // один заказ — не больше такой доли дневного предела
const MIN_REWARD    = 100;
const KEEP_RESERVE  = 500_000;  // ниже этого остатка биржа не заказывает, как и не платит за услуги

const FIELDS = [
  ['everyHours', 0.1, 168,  'раз в сколько часов'],
  ['maxOpen',    1,   20,   'сколько свободных заказов'],
  ['markup',     0,   100,  'наценка к рынку'],
  ['premium',    0,   100,  'премия за скорость'],
  ['dailyLimit', 100, 1e12, 'предел в сутки'],
];

// ── Настройки ГМа ────────────────────────────────────────────────────────────
async function getSettings() {
  const doc = await db.settings.findOne({ _id: 'autoContracts' });
  return { ...DEFAULTS, ...(doc?.value || {}) };
}

async function setSettings(body) {
  const value = { enabled: !!body.enabled };
  for (const [key, min, max, label] of FIELDS) value[key] = numberFrom(body[key], min, max, label);
  value.maxOpen = Math.floor(value.maxOpen);
  await db.settings.update({ _id: 'autoContracts' }, { _id: 'autoContracts', value }, { upsert: true });
}

// Обещанное и выплаченное за сутки. Сорванные и снятые вернули деньги бирже
async function spentToday(now = Date.now()) {
  const list = await db.contracts.find({ auto: true, createdAt: { $gt: now - DAY_MS }, status: { $nin: ['failed', 'cancelled'] } });
  return list.reduce((sum, c) => sum + c.reward + (c.status === 'done' ? c.premiumPaid : c.premium), 0);
}

async function describe() {
  return { ...await getSettings(), spent: await spentToday() };
}

// ── Подбор заказа ────────────────────────────────────────────────────────────
const pick = list => list[Math.floor(Math.random() * list.length)];

// 1234.5 → 1200: в заказе круглое число
function roundDown(n) {
  const step = 10 ** (Math.floor(Math.log10(n)) - 1);
  return Number((Math.floor(n / step) * step).toPrecision(2));
}

async function planOrder(settings, budget, busyCoins) {
  const resources = (await db.prices.find({ production: { $exists: true } })).filter(d => !busyCoins.has(d.coin));
  if (!resources.length) return null;
  const levels = {}; // ресурс → сумма уровней работающих заводов
  for (const c of await db.companies.find({ producing: true, level: { $gt: 0 } }))
    if (c.resource) levels[c.resource] = (levels[c.resource] || 0) + c.level;
  const made = resources.filter(d => levels[d.coin]);
  const doc  = pick(made.length && Math.random() < MADE_CHANCE ? made : resources);

  const unitPrice = Math.min(doc.price, averagePrice24(doc.coin) ?? doc.price) * (1 + settings.markup / 100);
  const hours  = WORK_HOURS[0] + Math.random() * (WORK_HOURS[1] - WORK_HOURS[0]);
  const money  = Math.min(budget, settings.dailyLimit * MAX_SHARE) / (1 + settings.premium / 100);
  const amount = roundDown(Math.min(doc.production.perHour * (levels[doc.coin] || 1) * hours, money / unitPrice));
  const reward = Math.floor(amount * unitPrice * 100) / 100;
  if (!(amount >= 0.0001) || reward < MIN_REWARD) return null;
  return {
    type: 'supply', coin: doc.coin, amount, reward,
    deposit: Math.round(reward * DEPOSIT_SHARE), premiumPct: settings.premium, hours: TERM_HOURS,
  };
}

// ── Тик ──────────────────────────────────────────────────────────────────────
async function processAutoContracts(io, now = Date.now()) {
  let changed = false;
  let open = await db.contracts.find({ auto: true, status: 'open' });
  for (const c of open.filter(c => c.createdAt <= now - OPEN_MS)) {
    await contracts.resolveContract(c._id, 'cancelled'); // никто не взял: в ленту не пишем
    changed = true;
  }
  open = open.filter(c => c.createdAt > now - OPEN_MS);

  const settings = await getSettings();
  if (settings.enabled && open.length < settings.maxOpen) {
    const [last] = await db.contracts.find({ auto: true }).sort({ createdAt: -1 }).limit(1);
    if (!last || now - last.createdAt >= settings.everyHours * HOUR_MS) {
      const cash   = (await db.wallets.findOne({ username: EXCHANGE_USERNAME }))?.usd || 0;
      const budget = Math.min(settings.dailyLimit - await spentToday(now), cash - KEEP_RESERVE);
      const order  = budget > 0 && await planOrder(settings, budget, new Set(open.map(c => c.coin)));
      if (order) {
        const contract = await contracts.createContract(order, null, { auto: true });
        await postEvent(io, `📜 ${await contracts.createdText(contract)}`);
        changed = true;
      }
    }
  }
  if (changed && io) io.emit('contractsUpdate');
}

module.exports = { setSettings, describe, processAutoContracts };
