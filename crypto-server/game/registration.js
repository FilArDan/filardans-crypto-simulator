/* ===== РЕГИСТРАЦИЯ ПО КОДАМ ПРИГЛАШЕНИЯ =====
 * ГМ создаёт в админке код, игрок сам заводит с ним аккаунт на #/register.
 * У кода есть число использований, срок и стартовый баланс. Приглашения не
 * удаляются, а отзываются — в списке остаётся, кто по какому коду пришёл.
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db, getAllCoins, EXCHANGE_USERNAME } = require('../db');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // без похожих I/1 и O/0
const CODE_LENGTH   = 8;
const MAX_USES = 100;
const MAX_DAYS = 365;
const MAX_START_USD = 1_000_000_000;
const DEFAULT_START_USD = 10000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Ошибка, текст которой можно показать игроку как есть
class RegistrationError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// ── Коды ─────────────────────────────────────────────────────────────────────
function generateCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code;
}
function normalizeCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 32);
}
function formatCode(code) { return `${code.slice(0, 4)}-${code.slice(4)}`; }

function activeFilter() {
  return { revoked: false, usesLeft: { $gt: 0 }, expiresAt: { $gt: Date.now() } };
}

function publicInvite(inv) {
  let status = 'active';
  if (inv.usesLeft <= 0) status = 'used';
  else if (inv.revoked) status = 'revoked';
  else if (inv.expiresAt <= Date.now()) status = 'expired';
  return {
    id: inv._id, code: formatCode(inv.code), status, maxUses: inv.maxUses, usesLeft: inv.usesLeft,
    startUsd: inv.startUsd, note: inv.note, createdAt: inv.createdAt, expiresAt: inv.expiresAt,
    usedBy: inv.usedBy || [],
  };
}

function numberInRange(value, fallback, min, max, label, integer) {
  const num = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isFinite(num) || num < min || num > max || (integer && !Number.isInteger(num)))
    throw new RegistrationError(`${label}: от ${min.toLocaleString('ru')} до ${max.toLocaleString('ru')}`);
  return num;
}

async function createInvite({ maxUses, days, startUsd, note } = {}) {
  const uses = numberInRange(maxUses, 1, 1, MAX_USES, 'Число использований', true);
  const life = numberInRange(days, 7, 1, MAX_DAYS, 'Срок в днях', true);
  const usd  = numberInRange(startUsd, DEFAULT_START_USD, 0, MAX_START_USD, 'Стартовый баланс');
  const now  = Date.now();
  const invite = await db.invites.insert({
    code: generateCode(), maxUses: uses, usesLeft: uses, startUsd: usd,
    note: String(note || '').trim().slice(0, 60),
    createdAt: now, expiresAt: now + life * DAY_MS, revoked: false, usedBy: [],
  });
  return publicInvite(invite);
}

async function listInvites() {
  const [active, recent] = await Promise.all([
    db.invites.find(activeFilter()).sort({ createdAt: -1 }),
    db.invites.find({}).sort({ createdAt: -1 }).limit(50),
  ]);
  const seen = new Set(active.map(i => i._id));
  return [...active, ...recent.filter(i => !seen.has(i._id))].map(publicInvite);
}

async function revokeInvite(id) {
  const invite = await db.invites.findOne({ _id: String(id) });
  if (!invite) throw new RegistrationError('Приглашение не найдено', 404);
  await db.invites.update({ _id: invite._id }, { $set: { revoked: true } });
}

// ── Общий выключатель ────────────────────────────────────────────────────────
async function isRegistrationEnabled() {
  const doc = await db.settings.findOne({ _id: 'registrationEnabled' });
  return !doc || doc.value !== false;
}
async function setRegistrationEnabled(enabled) {
  await db.settings.update({ _id: 'registrationEnabled' },
    { _id: 'registrationEnabled', value: !!enabled }, { upsert: true });
}

// ── Имя и пароль ─────────────────────────────────────────────────────────────
// Имя придумывает посторонний человек, а оно попадает в разметку админки и в
// тексты ленты. Поэтому только буквы, цифры и «_»; алфавит один, чтобы нельзя
// было выдать себя за другого, подменив букву похожей.
const RESERVED = new Set([EXCHANGE_USERNAME, 'WARDEN', 'ADMIN', 'ADMINISTRATOR', 'SYSTEM', 'АДМИН', 'АДМИНИСТРАТОР', 'ГМ', 'БАНК', 'БИРЖА']
  .map(nameKey));

function nameKey(name) { return String(name || '').normalize('NFC').toLowerCase(); }

function checkName(raw) {
  const name = String(raw || '').normalize('NFC').trim();
  if (name.length < 3 || name.length > 24) throw new RegistrationError('Имя: от 3 до 24 символов');
  if (!/^(?:[\p{Script=Latin}0-9_]+|[\p{Script=Cyrillic}0-9_]+)$/u.test(name) || !/\p{L}/u.test(name))
    throw new RegistrationError('Имя: буквы одного алфавита (латиница или кириллица), цифры и «_», без пробелов');
  const key = nameKey(name);
  if (RESERVED.has(key) || key.startsWith('union_')) throw new RegistrationError('Это имя зарезервировано');
  return name;
}

function checkPassword(raw) {
  const password = typeof raw === 'string' ? raw : '';
  if (password.length < 8) throw new RegistrationError('Пароль слишком короткий (мин. 8 символов)');
  if (password.length > 64) throw new RegistrationError('Пароль слишком длинный (макс. 64 символа)');
  return password;
}

// Занято, если так (без учёта регистра) зовут игрока, бота или счёт либо кто-то
// уже взял это отображаемым именем.
async function isNameTaken(name) {
  const key = nameKey(name);
  const [users, bots, wallets] = await Promise.all([
    db.users.find({}), db.bots.find({}), db.wallets.find({}),
  ]);
  return users.some(u => nameKey(u.username) === key || nameKey(u.displayName) === key)
    || bots.some(b => nameKey(b.name) === key)
    || wallets.some(w => nameKey(w.username) === key);
}

// ── Регистрация ──────────────────────────────────────────────────────────────
async function findActiveInvite(rawCode) {
  const code = normalizeCode(rawCode);
  return code ? db.invites.findOne({ code, ...activeFilter() }) : null;
}

// Имена, которые регистрируются прямо сейчас: два одновременных запроса не
// должны создать двух игроков с одним именем.
const pendingNames = new Set();

async function registerPlayer({ invite, username, password }) {
  const name = checkName(username);
  const pass = checkPassword(password);
  const key  = nameKey(name);
  if (pendingNames.has(key)) throw new RegistrationError('Это имя уже занято', 409);
  pendingNames.add(key);
  try {
    if (await isNameTaken(name)) throw new RegistrationError('Это имя уже занято', 409);
    const passwordHash = await bcrypt.hash(pass, 10);

    // Списываем использование одной атомарной операцией: одноразовый код не
    // сработает дважды, даже если запросы пришли одновременно.
    const claimed = await db.invites.raw.updateOne(
      { _id: invite._id, ...activeFilter() },
      { $inc: { usesLeft: -1 }, $push: { usedBy: { username: name, ts: Date.now() } } }
    );
    if (claimed.modifiedCount !== 1) throw new RegistrationError('Код приглашения уже использован или истёк');

    try {
      const wallet = { username: name, usd: invite.startUsd };
      for (const coin of await getAllCoins()) wallet[coin] = 0;
      await db.wallets.insert(wallet);
      return await db.users.insert({ username: name, passwordHash, role: 'player' });
    } catch (e) {
      // Аккаунт не создался — убираем кошелёк и возвращаем использование кода
      await db.wallets.remove({ username: name });
      await db.invites.update({ _id: invite._id }, { $inc: { usesLeft: 1 }, $pull: { usedBy: { username: name } } });
      throw e;
    }
  } finally {
    pendingNames.delete(key);
  }
}

module.exports = {
  RegistrationError, createInvite, listInvites, revokeInvite,
  isRegistrationEnabled, setRegistrationEnabled, findActiveInvite, registerPlayer,
};
