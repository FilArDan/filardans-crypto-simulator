/* ===== ЗАЯВКИ ИГРОКОВ НА СОЗДАНИЕ КОМПАНИИ =====
 *
 * Игрок придумывает компанию и решает, сколько вложить, ГМ одобряет или
 * отклоняет. Деньги списываются только при одобрении: вложение идёт в кассу
 * компании, сбор — бирже. Цена акции считается от вложения, оплаты от биржи нет.
 *
 * Чтобы основатель не вернул вложенное из воздуха:
 *  — его доля сначала заморожена (companies.js#founderLock);
 *  — базовая цена акций следует за имуществом компании (companies.js#updateBookPrice),
 *    поэтому акции пустой компании ничего не стоят.
 */
const { db, getAllCoins, EXCHANGE_USERNAME, sanitizeIconUrl } = require('../db');
const { createCompany } = require('./companies');
const { findActivity, assignActivity, listResources } = require('./production');
const { listServices } = require('./services');

const TOTAL_SHARES = 100_000;
const FOUNDER_PCT  = 50;       // остальное поступает на биржу
const RESERVED     = new Set(['USD', 'USC', EXCHANGE_USERNAME]);
const DEFAULTS     = { enabled: true, fee: 2000, min: 8000, max: 1_000_000 };

// ── Настройки ГМа ────────────────────────────────────────────────────────────
async function getSettings() {
  const doc = await db.settings.findOne({ _id: 'companyFounding' });
  return { ...DEFAULTS, ...(doc?.value || {}) };
}

async function setSettings(body) {
  const value = { enabled: !!body.enabled };
  for (const [key, low, label] of [['fee', 0, 'сбор'], ['min', 100, 'наименьшее вложение'], ['max', 100, 'наибольшее вложение']]) {
    const n = Number(body[key]);
    if (body[key] === '' || body[key] == null || !(n >= low && n <= 1e12)) throw new Error(`Неверное значение: ${label}`);
    value[key] = n;
  }
  if (value.max < value.min) throw new Error('Наибольшее вложение меньше наименьшего');
  await db.settings.update({ _id: 'companyFounding' }, { _id: 'companyFounding', value }, { upsert: true });
}

// ── Проверки ─────────────────────────────────────────────────────────────────
// Название пишет игрок, а оно попадает в разметку и в ленту, поэтому только
// буквы, цифры, пробелы и простые знаки
function checkName(raw) {
  const name = String(raw || '').normalize('NFC').trim().replace(/\s+/g, ' ');
  if (name.length < 3 || name.length > 40) throw new Error('Название: от 3 до 40 символов');
  if (!/^[\p{L}\p{N} .,\-№!]+$/u.test(name) || !/\p{L}/u.test(name)) throw new Error('Название: только буквы, цифры, пробелы и знаки . , - № !');
  return name;
}

function checkTicker(raw) {
  const ticker = String(raw || '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9]{1,7}$/.test(ticker)) throw new Error('Тикер: от 2 до 8 латинских букв и цифр, первая — буква');
  return ticker;
}

// Всё, что могло измениться между заявкой и одобрением
async function checkFree({ username, ticker, name, resource }) {
  if (await db.companies.findOne({ ownerNation: username })) throw new Error('У игрока может быть только одна компания');
  if (RESERVED.has(ticker) || (await getAllCoins()).includes(ticker)) throw new Error(`Тикер ${ticker} уже занят`);
  if ((await db.companies.find({})).some(c => c.name.toLowerCase() === name.toLowerCase())) throw new Error(`Название «${name}» уже занято`);
  await findActivity(resource);
}

async function checkMoney({ username, amount, fee }) {
  // Иначе заёмные деньги можно было бы спрятать в кассе и не вернуть бирже
  if (await db.loans.findOne({ username, paid: { $ne: true } })) throw new Error('Сначала погаси кредит');
  const usd = (await db.wallets.findOne({ username }))?.usd || 0;
  if (usd < amount + fee) throw new Error(`Недостаточно USD: нужно $${(amount + fee).toFixed(2)}, есть $${usd.toFixed(2)}`);
}

// ── Игрок ────────────────────────────────────────────────────────────────────
async function apply(username, body) {
  const { enabled, fee, min, max } = await getSettings();
  if (!enabled) throw new Error('Заявки сейчас не принимаются');
  if (await db.companyApplications.findOne({ username, status: 'pending' })) throw new Error('Твоя заявка уже на рассмотрении');
  const amount = Number(body.amount);
  if (!(amount >= min && amount <= max)) throw new Error(`Вложить можно от $${min} до $${max}`);
  if (!body.resource) throw new Error('Выбери, чем займётся компания');
  const application = {
    username, amount, fee,
    ticker:     checkTicker(body.ticker),
    name:       checkName(body.name),
    resource:   body.resource === '-' ? '' : String(body.resource), // тикер ресурса, «@код» услуги, «-» — пока ничего
    visibility: body.visibility === 'private' ? 'private' : 'public',
    icon:       sanitizeIconUrl(body.icon),
  };
  await checkFree(application);
  await checkMoney(application);
  // Храним только последнюю заявку игрока
  await db.companyApplications.remove({ username }, { multi: true });
  await db.companyApplications.insert({ ...application, status: 'pending', createdAt: Date.now() });
}

async function cancel(username) {
  await db.companyApplications.remove({ username, status: 'pending' }, { multi: true });
}

async function playerInfo(username) {
  const [settings, application, company, resources, services] = await Promise.all([
    getSettings(),
    db.companyApplications.findOne({ username }),
    db.companies.findOne({ ownerNation: username }),
    listResources(),
    listServices(),
  ]);
  return {
    ...settings, ownsCompany: !!company, totalShares: TOTAL_SHARES, founderPct: FOUNDER_PCT,
    resources: resources.map(r => ({ ticker: r.ticker, name: r.name, buildCost: r.buildCost })),
    services: services.map(s => ({ id: s.id, name: s.name, buildCost: s.buildCost })),
    application: application && application.status !== 'approved'
      ? { status: application.status, name: application.name, ticker: application.ticker, amount: application.amount, fee: application.fee, reason: application.reason || '' }
      : null,
  };
}

// ── ГМ ───────────────────────────────────────────────────────────────────────
async function listPending() {
  const list = await db.companyApplications.find({ status: 'pending' }).sort({ createdAt: 1 });
  return Promise.all(list.map(async a => ({
    id: String(a._id), username: a.username, name: a.name, ticker: a.ticker, icon: a.icon, resource: a.resource,
    visibility: a.visibility, amount: a.amount, fee: a.fee, createdAt: a.createdAt,
    usd: (await db.wallets.findOne({ username: a.username }))?.usd || 0,
  })));
}

async function findPending(id) {
  const application = (await db.companyApplications.find({ status: 'pending' })).find(a => String(a._id) === String(id));
  if (!application) throw new Error('Заявка не найдена');
  return application;
}

async function approve(id) {
  const a = await findPending(id);
  await checkFree(a);
  await checkMoney(a);
  await createCompany({
    ticker: a.ticker, name: a.name, ownerNation: a.username, icon: a.icon, visibility: a.visibility,
    totalShares: TOTAL_SHARES, statePct: FOUNDER_PCT, startPrice: a.amount / (TOTAL_SHARES * FOUNDER_PCT / 100),
  });
  await db.companies.update({ ticker: a.ticker }, { $set: {
    founder: { username: a.username, shares: TOTAL_SHARES * FOUNDER_PCT / 100, since: Date.now() },
  } });
  if (a.fee > 0) {
    await db.wallets.update({ username: a.username }, { $inc: { usd: -a.fee } });
    await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { usd: +a.fee } });
  }
  if (a.resource) await assignActivity(a.ticker, a.resource);
  await db.companyApplications.update({ _id: a._id }, { $set: { status: 'approved' } });
  return a;
}

async function reject(id, reason) {
  const a = await findPending(id);
  const rejected = { status: 'rejected', reason: String(reason || '').trim().slice(0, 200) };
  await db.companyApplications.update({ _id: a._id }, { $set: rejected });
  return { ...a, ...rejected };
}

module.exports = { checkName, checkTicker, RESERVED, getSettings, setSettings, apply, cancel, playerInfo, listPending, approve, reject };
