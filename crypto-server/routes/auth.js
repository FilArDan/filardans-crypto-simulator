const express = require('express');
const bcrypt = require('bcryptjs');
const router = express.Router();
const { db } = require('../db');

// ── Защита от подбора пароля ──────────────────────────────────────────────────
// Считаем только неудачные попытки: по паре «адрес + логин» и по адресу целиком.
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS_USER = 8;
const MAX_FAILS_IP   = 30;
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
  } catch(e) { res.status(500).json({ error: e.message }); }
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
