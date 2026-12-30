/* ===== Админка: боты ===== */
const { createBot, deleteBot, setBotCash, setBotHoldings, updateBotPreset } = require('../../game/bots');
const { postAdminEvent } = require('../../game/events');
const { auth, adminOnly, moneyRouter } = require('../middleware');

const router = moneyRouter();

// ── АДМИН: боты ────────────────────────────────────────────────────────────────
router.post('/admin/bot/preset', auth, adminOnly, async (req, res) => {
  try {
    const { name, type } = req.body;
    if (!name) return res.json({ error: 'Укажи имя бота' });
    const updated = await updateBotPreset(name, type);
    const PRESET_LABELS = { bull: '🐂 Агрессор', fox: '🦊 Осторожный', croc: '🐊 Накопитель' };
    await postAdminEvent(req.app.get('io'), `Админ изменил пресет бота ${name}: ${PRESET_LABELS[type] || type}`);
    res.json({ ok: true, bot: updated });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/bot/cash', auth, adminOnly, async (req, res) => {
  try {
    const { name, usd } = req.body;
    if (!name) return res.json({ error: 'Укажи имя бота' });
    const updated = await setBotCash(name, usd);
    await postAdminEvent(req.app.get('io'), `Админ установил баланс бота ${name}: $${parseFloat(usd).toFixed(2)}`);
    res.json({ ok: true, bot: updated });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/bot/holdings', auth, adminOnly, async (req, res) => {
  try {
    const { name, held } = req.body;
    if (!name) return res.status(400).json({ error: 'Укажи имя бота' });
    const updated = await setBotHoldings(name, held || {});
    await postAdminEvent(req.app.get('io'), `Админ изменил активы бота ${name}`);
    res.json({ ok: true, bot: updated });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.post('/admin/bot/create', auth, adminOnly, async (req, res) => {
  try {
    const { name, type, usd } = req.body;
    const bot = await createBot({ name, type, usd });
    const PRESET_LABELS = { bull: '🐂 Агрессор', fox: '🦊 Осторожный', croc: '🐊 Накопитель' };
    await postAdminEvent(req.app.get('io'), `Админ создал бота: ${name} (${PRESET_LABELS[type] || type})`);
    res.json({ ok: true, bot });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/admin/bot/:name', auth, adminOnly, async (req, res) => {
  try {
    const name = decodeURIComponent(req.params.name);
    await deleteBot(name);
    await postAdminEvent(req.app.get('io'), `Админ удалил бота: ${name}`);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
