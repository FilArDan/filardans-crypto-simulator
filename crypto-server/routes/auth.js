const express = require('express');
const bcrypt = require('bcryptjs');
const router = express.Router();
const { db } = require('../db');
const {
  RegistrationError, isRegistrationEnabled, findActiveInvite, registerPlayer,
} = require('../game/registration');

// ── Защита от подбора пароля ──────────────────────────────────────────────────
// Считаем только неудачные попытки: по паре «адрес + логин» и по адресу целиком.
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS_USER = 8;
const MAX_FAILS_IP   = 30;
const MAX_FAILS_CODE = 10; // неверных кодов приглашения с одного адреса
const fails = new Map();

function failCount(key) {
  const e = fails.get(key);
  return e && e.resetAt > Date.now() ? e.count : 0;
}
function addFail(key) {
  const e = fails.get(key);
  if (e && e.resetAt > Date.now()) e.count++;
  else fails.set(key, { count: 1, resetAt: Date.now() + FAIL_WINDOW_MS });
}
setInterval(() => {
  for (const [key, e] of fails) if (e.resetAt <= Date.now()) fails.delete(key);
}, 60_000).unref();

function startSession(req, res, user) {
  req.session.username = user.username;
  req.session.role = user.role;
  // Ждём записи сессии в store перед ответом — иначе /auth/me может
  // получить пустую сессию если store (MongoDB) ещё не успел сохранить.
  req.session.save(err => {
    if (err) return res.status(500).json({ error: 'Ошибка сессии' });
    res.json({
      username: user.username,
      role: user.role,
      displayName: user.displayName || user.username,
      avatarUrl: user.avatarPath ? `/avatars/${user.avatarPath}` : null,
      uiMode: user.uiMode === 'simple' ? 'simple' : 'full',
    });
  });
}

router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password)
      return res.status(400).json({ error: 'Укажите логин и пароль' });
    const ipKey   = `ip:${req.ip}`;
    const userKey = `user:${req.ip}:${username.slice(0, 64)}`;
    if (failCount(ipKey) >= MAX_FAILS_IP || failCount(userKey) >= MAX_FAILS_USER)
      return res.status(429).json({ error: 'Слишком много неудачных попыток. Попробуй через 15 минут.' });
    // Засчитываем попытку до проверки, чтобы параллельные запросы не обошли лимит
    addFail(ipKey); addFail(userKey);
    const user = await db.users.findOne({ username });
    if (!user || !(await bcrypt.compare(password, user.passwordHash)))
      return res.status(401).json({ error: 'Неверный логин или пароль' });
    fails.delete(userKey);
    const ipFails = fails.get(ipKey);
    if (ipFails) ipFails.count--;
    startSession(req, res, user);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Регистрация по коду приглашения ──────────────────────────────────────────
router.get('/registration', async (req, res) => {
  try {
    res.json({ enabled: await isRegistrationEnabled() });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/register', async (req, res) => {
  try {
    if (!(await isRegistrationEnabled())) return res.status(403).json({ error: 'Регистрация сейчас закрыта' });
    const { username, password, code } = req.body;
    const codeKey = `code:${req.ip}`;
    if (failCount(codeKey) >= MAX_FAILS_CODE)
      return res.status(429).json({ error: 'Слишком много неверных кодов. Попробуй через 15 минут.' });
    // Код проверяем первым: без него нельзя узнать, какие имена заняты.
    // Попытку засчитываем до проверки, как и при входе.
    addFail(codeKey);
    const invite = await findActiveInvite(code);
    if (!invite) return res.status(400).json({ error: 'Код приглашения неверный, уже использован или истёк' });
    const codeFails = fails.get(codeKey);
    if (codeFails) codeFails.count--;

    const user = await registerPlayer({ invite, username, password });
    const ev = { ts: Date.now(), text: `👋 Новый игрок: ${user.username}` };
    await db.events.insert(ev);
    req.app.get('io').emit('newEvent', ev);
    startSession(req, res, user);
  } catch(e) {
    if (e instanceof RegistrationError) return res.status(e.status).json({ error: e.message });
    console.error('Регистрация не удалась:', e);
    res.status(500).json({ error: 'Не удалось создать аккаунт. Попробуй ещё раз.' });
  }
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

router.get('/me', async (req, res) => {
  if (!req.session.username)
    return res.status(401).json({ error: 'Не авторизован' });
  const user = await db.users.findOne({ username: req.session.username });
  res.json({
    username: req.session.username,
    role: req.session.role,
    displayName: user && user.displayName || req.session.username,
    avatarUrl: user && user.avatarPath ? `/avatars/${user.avatarPath}` : null,
    uiMode: user && user.uiMode === 'simple' ? 'simple' : 'full',
  });
});

module.exports = router;
