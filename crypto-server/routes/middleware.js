/* ===== ОБЩЕЕ ДЛЯ ВСЕХ ЗАПРОСОВ: кто вошёл, кто админ, очередь денег ===== */
const express = require('express');
const { withMoneyLock } = require('../game/lock');
const { postEvent } = require('../game/events');
const { emitBankUpdate } = require('../game/live');

function auth(req, res, next) {
  if (!req.session.username) return res.status(401).json({ error: 'Не авторизован' });
  next();
}
function adminOnly(req, res, next) {
  if (req.session.role !== 'admin') return res.status(403).json({ error: 'Только для администратора' });
  next();
}

// Router, у которого все изменяющие запросы выполняются по одному (см. game/lock.js).
// Любой запрос, меняющий деньги или активы, должен идти через него.
// Замок держим, пока не закончит сам обработчик, а не до закрытия соединения:
// иначе его можно было бы снять, оборвав запрос.
function moneyRouter() {
  const router = express.Router();
  for (const method of ['post', 'delete']) {
    const register = router[method].bind(router);
    router[method] = (path, ...handlers) => {
      const handler = handlers.pop();
      return register(path, ...handlers, (req, res, next) => withMoneyLock(() => handler(req, res, next)));
    };
  }
  return router;
}

// Обработчик для компаний и контрактов: action выполняет операцию и возвращает
// строку для ленты (или ничего)
function companyAction(action, icon = '📜', post = postEvent) {
  return async (req, res) => {
    try {
      const io   = req.app.get('io');
      const text = await action(req, io);
      if (text) await post(io, `${icon} ${text}`);
      io.emit('contractsUpdate');
      await emitBankUpdate(io);
      res.json({ ok: true });
    } catch(e) { res.status(400).json({ error: e.message }); }
  };
}

module.exports = { auth, adminOnly, moneyRouter, companyAction };
