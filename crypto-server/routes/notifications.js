/* ===== КОЛОКОЛЬЧИК: личные уведомления и оповещения о цене ===== */
const express = require('express');
const router  = express.Router();
const { db }  = require('../db');
const { listAlerts, createAlert, deleteAlert } = require('../game/alerts');

const SHOWN = 50;

function auth(req, res, next) {
  if (!req.session.username) return res.status(401).json({ error: 'Не авторизован' });
  next();
}

router.get('/notifications', auth, async (req, res) => {
  try {
    const { username } = req.session;
    const [list, alerts] = await Promise.all([
      db.notifications.find({ username }).sort({ ts: -1 }).limit(SHOWN),
      listAlerts(username),
    ]);
    res.json({ notifications: list.map(({ ts, text, link, read }) => ({ ts, text, link, read })), alerts });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/notifications/read', auth, async (req, res) => {
  try {
    await db.notifications.update({ username: req.session.username, read: false }, { $set: { read: true } }, { multi: true });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/notifications', auth, async (req, res) => {
  try {
    await db.notifications.remove({ username: req.session.username }, { multi: true });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/alerts', auth, async (req, res) => {
  try {
    await createAlert(req.session.username, req.body.coin, req.body.price);
    res.json({ alerts: await listAlerts(req.session.username) });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.delete('/alerts/:id', auth, async (req, res) => {
  try {
    await deleteAlert(req.session.username, req.params.id);
    res.json({ alerts: await listAlerts(req.session.username) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
