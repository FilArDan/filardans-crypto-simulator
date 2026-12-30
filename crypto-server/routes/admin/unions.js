/* ===== Админка: союзы и торговые запреты ===== */
const { db } = require('../../db');
const { createUnion, addMember, removeMember, addBotMember, removeBotMember, deleteUnion, banAsset, unbanAsset, listRestrictions, listUnionsAdmin } = require('../../game/unions');
const { postAdminEvent } = require('../../game/events');
const { emitPlayersUpdate } = require('../../game/live');
const { auth, adminOnly, moneyRouter } = require('../middleware');

const router = moneyRouter();

// ── АДМИН: союзы ───────────────────────────────────────────────────────────────
router.get('/admin/unions', auth, adminOnly, async (req, res) => {
  try {
    res.json(await listUnionsAdmin());
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/union/create', auth, adminOnly, async (req, res) => {
  try {
    const union = await createUnion(req.body);
    await postAdminEvent(req.app.get('io'), `Админ создал союз: ${union.name} (${union.code}), участники: ${union.members.join(', ')}`);
    res.json({ ok: true, union });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.post('/admin/union/member', auth, adminOnly, async (req, res) => {
  try {
    const { code, username, action } = req.body;
    const union = action === 'remove' ? await removeMember(code, username) : await addMember(code, username);
    await postAdminEvent(req.app.get('io'), `Админ ${action === 'remove' ? 'исключил' : 'добавил'} ${username} ${action === 'remove' ? 'из' : 'в'} союз ${code}`);
    res.json({ ok: true, union });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.post('/admin/union/bot-member', auth, adminOnly, async (req, res) => {
  try {
    const { code, botName, action } = req.body;
    const union = action === 'remove' ? await removeBotMember(code, botName) : await addBotMember(code, botName);
    await postAdminEvent(req.app.get('io'), `Админ ${action === 'remove' ? 'исключил' : 'добавил'} бота ${botName} ${action === 'remove' ? 'из' : 'в'} союз ${code}`);
    res.json({ ok: true, union });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.delete('/admin/union/:code', auth, adminOnly, async (req, res) => {
  try {
    const code = (req.params.code || '').toUpperCase();
    const union = await db.unions.findOne({ code });
    if (!union) return res.status(404).json({ error: 'Союз не найден' });
    await deleteUnion(code);
    const io = req.app.get('io');
    await postAdminEvent(io, `Админ распустил союз: ${code}`);
    await emitPlayersUpdate(io);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: точечные торговые запреты ─────────────────────────────────────────
router.get('/admin/restrictions', auth, adminOnly, async (req, res) => {
  try {
    res.json(await listRestrictions());
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/restriction', auth, adminOnly, async (req, res) => {
  try {
    const { username, ticker, reason } = req.body;
    const restriction = await banAsset(username, ticker, reason);
    await postAdminEvent(req.app.get('io'), `Админ запретил ${username} торговать ${(ticker || '').toUpperCase()}${reason ? ` (${reason})` : ''}`);
    res.json({ ok: true, restriction });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.delete('/admin/restriction/:id', auth, adminOnly, async (req, res) => {
  try {
    await unbanAsset(req.params.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// История цен (db.priceHistory) больше не удаляется никаким путём — ни при

module.exports = router;
