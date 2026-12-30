/* ===== Админка: игроки, их кошельки, валюты, кредиты и приглашения ===== */
const bcrypt = require('bcryptjs');
const { db, getAllCoins, EXCHANGE_USERNAME } = require('../../db');
const { getBotStats } = require('../../game/bots');
const { cancelOrdersForUser } = require('../../game/orders');
const { returnHoldingsToReserve } = require('../../game/unions');
const { postAdminEvent } = require('../../game/events');
const registration = require('../../game/registration');
const tokens = require('../../game/tokens');
const { DEFAULT_CURRENCY, getAllPrices, emitBankUpdate } = require('../../game/live');
const { auth, adminOnly, moneyRouter } = require('../middleware');

const router = moneyRouter();

// ── АДМИН: игроки ──────────────────────────────────────────────────────────────
router.get('/admin/players', auth, adminOnly, async (req, res) => {
  try {
    const wallets = await db.wallets.find({});
    const loans   = await db.loans.find({ paid: { $ne: true } });
    const prices  = await getAllPrices();
    const bots    = await getBotStats(prices);
    const users   = await db.users.find({});
    const displayNames = {};
    users.forEach(u => { if (u.displayName) displayNames[u.username] = u.displayName; });
    // Отложенное в открытые ордера: в кошельке этого уже нет, но оно принадлежит игроку
    const locked = {};
    for (const o of await db.orders.find({ status: 'open' })) {
      const l = locked[o.username] = locked[o.username] || { usd: 0, coins: {} };
      l.usd += o.lockedUsd || 0;
      l.coins[o.coin] = (l.coins[o.coin] || 0) + (o.lockedCoin || 0);
    }
    res.json({ wallets, loans, bots, displayNames, locked, online: req.app.get('onlinePlayers')() });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/admin/currencies', auth, adminOnly, async (req, res) => {
  try {
    const wallets = await db.wallets.find({ username: { $nin: [EXCHANGE_USERNAME, 'WARDEN'] } });
    const docs    = await db.currencies.find({});
    const byNation = {};
    docs.forEach(d => { byNation[d.nation] = d; });
    const list = wallets.map(w => {
      const d = byNation[w.username];
      return d
        ? { nation: w.username, code: d.code, name: d.name, symbol: d.symbol, rate: d.rate }
        : { nation: w.username, ...DEFAULT_CURRENCY };
    });
    res.json(list);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/currency/params', auth, adminOnly, async (req, res) => {
  try {
    const { nation, code, name, symbol, rate } = req.body;
    if (!nation) return res.status(400).json({ error: 'Укажите игрока' });
    const user = await db.users.findOne({ username: nation });
    if (!user) return res.status(404).json({ error: 'Игрок не найден' });

    const numRate = parseFloat(rate);
    if (!Number.isFinite(numRate) || numRate <= 0) return res.status(400).json({ error: 'Неверный курс' });

    const patch = {
      code:   String(code   || 'USD').trim().slice(0, 8).toUpperCase(),
      name:   String(name   || 'Доллар').trim().slice(0, 32),
      symbol: String(symbol || '$').trim().slice(0, 4),
      rate:   numRate,
      updatedAt: Date.now(),
    };
    await db.currencies.update({ nation }, { $set: { nation, ...patch } }, { upsert: true });

    const io = req.app.get('io');
    await postAdminEvent(io, `Админ установил валюту игрока ${nation}: ${patch.name} (${patch.code}), курс 1 ${patch.code} = $${patch.rate}`);
    io.emit('currencyUpdate', { nation, currency: patch });
    res.json({ ok: true, currency: patch });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/player/wallet', auth, adminOnly, async (req, res) => {
  try {
    const { username, patch } = req.body;
    if (!username) return res.status(400).json({ error: 'Укажите игрока' });
    if (username === EXCHANGE_USERNAME) return res.status(403).json({ error: 'Нельзя менять баланс EXCHANGE вручную' });
    const wallet = await db.wallets.findOne({ username });
    if (!wallet) return res.status(404).json({ error: 'Кошелёк не найден' });

    const allCoins = await getAllCoins();
    const set = {};
    if (patch && patch.usd != null) {
      const usd = parseFloat(patch.usd);
      if (!Number.isFinite(usd) || usd < 0) return res.status(400).json({ error: 'Неверный баланс USD' });
      set.usd = usd;
    }
    for (const coin of allCoins) {
      if (!patch || patch[coin] == null) continue;
      const qty = parseFloat(patch[coin]);
      if (!Number.isFinite(qty) || qty < 0) return res.status(400).json({ error: `Неверное количество ${coin}` });
      set[coin] = qty;
    }
    if (Object.keys(set).length) {
      await db.wallets.update({ username }, { $set: set });
      const io = req.app.get('io');
      await postAdminEvent(io, `Админ изменил активы игрока ${username}`);
    }

    const updated = await db.wallets.findOne({ username });
    req.app.get('io').emit('walletUpdate', { username, wallet: updated });
    res.json({ ok: true, wallet: updated });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/player/create', auth, adminOnly, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const startUsd = parseFloat(req.body.startUsd);
    if (!username) return res.status(400).json({ error: 'Укажите имя игрока' });
    if (password.length < 8) return res.status(400).json({ error: 'Пароль слишком короткий (мин. 8 символов)' });
    if (username === EXCHANGE_USERNAME || username === 'WARDEN')
      return res.status(400).json({ error: 'Зарезервированное имя' });
    const exists = await db.users.findOne({ username });
    if (exists) return res.status(409).json({ error: 'Игрок с таким именем уже существует' });

    const hash = bcrypt.hashSync(password, 10);
    await db.users.insert({ username, passwordHash: hash, role: 'player' });
    const walletDoc = { username, usd: Number.isFinite(startUsd) && startUsd >= 0 ? startUsd : 10000 };
    for (const coin of await getAllCoins()) walletDoc[coin] = 0;
    await db.wallets.insert(walletDoc);

    await postAdminEvent(req.app.get('io'), `Админ создал игрока: ${username}`);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/player/password', auth, adminOnly, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (password.length < 8) return res.status(400).json({ error: 'Пароль слишком короткий (мин. 8 символов)' });
    const user = await db.users.findOne({ username });
    if (!user) return res.status(404).json({ error: 'Пользователь не найден' });

    const hash = bcrypt.hashSync(password, 10);
    await db.users.update({ username }, { $set: { passwordHash: hash } });
    await postAdminEvent(req.app.get('io'), `Админ сменил пароль игроку: ${username}`);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/admin/player/:username', auth, adminOnly, async (req, res) => {
  try {
    const { username } = req.params;
    if (username === 'admin' || username === 'WARDEN' || username === EXCHANGE_USERNAME)
      return res.status(403).json({ error: 'Системные аккаунты нельзя удалять' });
    const user = await db.users.findOne({ username });
    if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
    // Сначала снимаем ордера — резервы вернутся в кошелёк, который удаляется следом
    await cancelOrdersForUser(username, req.app.get('io'));
    await db.orders.remove({ username }, { multi: true });

    // Активы (монеты, акции компаний, союзные токены) возвращаются на резерв
    // биржи, а не пропадают вместе с удалённым аккаунтом — иначе холдинг
    // навсегда выпадает из обращения для активов с ограниченным supply.
    const wallet = await db.wallets.findOne({ username });
    if (wallet) {
      const holdings = { ...wallet };
      delete holdings._id;
      delete holdings.username;
      delete holdings.usd;
      await returnHoldingsToReserve(holdings);
    }

    await tokens.releaseCreator(username);
    await db.users.remove({ username }, {});
    await db.wallets.remove({ username }, {});
    await db.loans.remove({ username }, { multi: true });
    for (const name of ['companyApplications', 'notifications', 'priceAlerts']) await db[name].remove({ username }, { multi: true });
    await postAdminEvent(req.app.get('io'), `Админ удалил аккаунт: ${username}`);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: кредиты (работает и для игроков, и для ботов — общая коллекция) ──────
router.post('/admin/loan/repay', auth, adminOnly, async (req, res) => {
  try {
    const { username, amount } = req.body;
    if (!username) return res.status(400).json({ error: 'Укажите должника' });
    const loan = await db.loans.findOne({ username, paid: { $ne: true } });
    if (!loan) return res.status(404).json({ error: 'Активный кредит не найден' });

    const isBot  = !!loan.isBot;
    const holder = isBot ? await db.bots.findOne({ name: username }) : await db.wallets.findOne({ username });
    if (!holder) return res.status(404).json({ error: 'Должник не найден' });

    const wantPay = amount != null ? Math.min(parseFloat(amount), loan.due) : loan.due;
    if (!Number.isFinite(wantPay) || wantPay <= 0) return res.status(400).json({ error: 'Неверная сумма' });
    const balance = holder.usd || 0;
    if (balance < wantPay) return res.status(400).json({ error: `У ${username} недостаточно USD (есть $${balance.toFixed(2)})` });

    if (isBot) await db.bots.update({ name: username }, { $inc: { usd: -wantPay } });
    else       await db.wallets.update({ username },     { $inc: { usd: -wantPay } });
    await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { usd: +wantPay } });

    const remaining = Math.max(0, loan.due - wantPay);
    if (remaining < 0.01) await db.loans.update({ _id: loan._id }, { $set: { due: 0, paid: true } });
    else                  await db.loans.update({ _id: loan._id }, { $set: { due: remaining } });

    const io = req.app.get('io');
    await postAdminEvent(io, `Админ погасил $${wantPay.toFixed(2)} долга за ${username} (остаток: $${remaining.toFixed(2)})`);
    await emitBankUpdate(io);
    res.json({ ok: true, remaining });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/loan/forgive', auth, adminOnly, async (req, res) => {
  try {
    const { username } = req.body;
    if (!username) return res.status(400).json({ error: 'Укажите должника' });
    const loan = await db.loans.findOne({ username, paid: { $ne: true } });
    if (!loan) return res.status(404).json({ error: 'Активный кредит не найден' });

    await db.loans.update({ _id: loan._id }, { $set: { due: 0, paid: true } });
    await postAdminEvent(req.app.get('io'), `Админ списал долг ${username} ($${loan.due.toFixed(2)})`);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── АДМИН: приглашения ────────────────────────────────────────────────────────
router.get('/admin/invites', auth, adminOnly, async (req, res) => {
  try {
    const [enabled, invites] = await Promise.all([
      registration.isRegistrationEnabled(), registration.listInvites(),
    ]);
    res.json({ enabled, invites });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/invites', auth, adminOnly, async (req, res) => {
  try {
    res.json({ ok: true, invite: await registration.createInvite(req.body) });
  } catch(e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/admin/invites/revoke', auth, adminOnly, async (req, res) => {
  try {
    await registration.revokeInvite(req.body.id);
    res.json({ ok: true });
  } catch(e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/admin/registration', auth, adminOnly, async (req, res) => {
  try {
    const enabled = req.body.enabled === true;
    await registration.setRegistrationEnabled(enabled);
    res.json({ ok: true, enabled });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
