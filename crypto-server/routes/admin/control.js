/* ===== Админка: пауза, скорость игры и деньги биржи ===== */
const { db, EXCHANGE_USERNAME } = require('../../db');
const { tick } = require('../../game/market');
const { postAdminEvent } = require('../../game/events');
const { emitBankUpdate } = require('../../game/live');
const { auth, adminOnly, moneyRouter } = require('../middleware');

const router = moneyRouter();

// ── АДМИН: пауза ───────────────────────────────────────────────────────────────
router.get('/admin/pause-status', auth, adminOnly, (req, res) => {
  res.json({ paused: req.app.get('isPaused')() });
});

router.post('/admin/pause', auth, adminOnly, async (req, res) => {
  try {
    req.app.get('setPaused')(true);
    await postAdminEvent(req.app.get('io'), '⏸️ Админ поставил игру на паузу');
    res.json({ ok: true, paused: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/resume', auth, adminOnly, async (req, res) => {
  try {
    req.app.get('setPaused')(false);
    await postAdminEvent(req.app.get('io'), '▶️ Админ возобновил игру');
    res.json({ ok: true, paused: false });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: тик, скорость ───────────────────────────────────────────────────────
router.post('/admin/tick', auth, adminOnly, async (req, res) => {
  try {
    await tick(req.app.get('io'));
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/admin/tick-speed', auth, adminOnly, (req, res) => {
  res.json({ ms: req.app.get('getTickSpeed')() });
});

router.post('/admin/set-tick-speed', auth, adminOnly, async (req, res) => {
  try {
    const ms = Math.max(500, Math.min(120000, parseInt(req.body.ms) || 25000));
    req.app.get('setTickSpeed')(ms);
    const label = ms < 1000 ? ms + 'мс' : (ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1) + 'с';
    await postAdminEvent(req.app.get('io'), `Админ изменил скорость тика: ${label}`);
    res.json({ ok: true, ms });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: баланс биржи ────────────────────────────────────────────────────────
router.get('/admin/exchange', auth, adminOnly, async (req, res) => {
  try {
    const wallet = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
    res.json({ usd: wallet ? wallet.usd : 0 });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Единственное разрешённое место для ручной правки казны биржи (EXCHANGE) —
// обычный редактор кошелька игрока (/admin/player/wallet)
// намеренно блокирует EXCHANGE, чтобы её не задели случайно вместе с игроком.
router.post('/admin/bank/balance', auth, adminOnly, async (req, res) => {
  try {
    const delta = parseFloat(req.body.delta);
    if (!Number.isFinite(delta) || delta === 0) return res.status(400).json({ error: 'Неверная сумма' });
    const exchWallet = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
    if (!exchWallet) return res.status(404).json({ error: 'Кошелёк биржи не найден' });
    const newUsd = (exchWallet.usd || 0) + delta;
    if (newUsd < 0) return res.status(400).json({ error: `Итоговый баланс ушёл бы в минус ($${newUsd.toFixed(2)})` });
    await db.wallets.update({ username: EXCHANGE_USERNAME }, { $set: { usd: newUsd } });

    const io = req.app.get('io');
    await postAdminEvent(io, `Админ ${delta > 0 ? 'пополнил' : 'уменьшил'} баланс биржи на $${Math.abs(delta).toFixed(2)} (новый баланс: $${newUsd.toFixed(2)})`);
    await emitBankUpdate(io);
    res.json({ ok: true, usd: newUsd });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
