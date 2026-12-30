/* ===== Банк: переводы, кредиты, местная валюта ===== */
const { db, EXCHANGE_USERNAME } = require('../db');
const { priceHistory } = require('../game/bots');
const { withoutLockedShares } = require('../game/companies');
const { postEvent, notify } = require('../game/events');
const { getAllPrices, getCurrency, emitPlayersUpdate, emitBankUpdate } = require('../game/live');
const { auth, moneyRouter } = require('./middleware');

const router = moneyRouter();

// ── ПЕРЕВОД ────────────────────────────────────────────────────────────────────
router.post('/transfer', auth, async (req, res) => {
  try {
    const { to } = req.body;
    const numAmount = parseFloat(req.body.amount);
    if (!Number.isFinite(numAmount) || numAmount <= 0)
      return res.json({ error: 'Неверная сумма' });
    if (to === req.session.username) return res.json({ error: 'Нельзя переводить себе' });
    if (to === EXCHANGE_USERNAME)    return res.json({ error: 'Нельзя переводить на системный счёт' });

    const from = await db.wallets.findOne({ username: req.session.username });
    if (from.usd < numAmount) return res.json({ error: 'Недостаточно USD' });

    const toUser = await db.wallets.findOne({ username: to });
    const toBot  = !toUser ? await db.bots.findOne({ name: to }) : null;
    if (!toUser && !toBot) return res.json({ error: 'Получатель не найден' });

    await db.wallets.update({ username: req.session.username }, { $inc: { usd: -numAmount } });
    if (toUser) {
      await db.wallets.update({ username: to }, { $inc: { usd: numAmount } });
    } else {
      await db.bots.update({ name: to }, { $inc: { usd: numAmount } });
    }

    const io = req.app.get('io');
    await postEvent(io, `${req.session.username} перевёл $${numAmount} → ${to}${toBot ? ' (бот)' : ''}`);
    if (toUser) {
      await notify(io, to, `Перевод от ${req.session.username}: $${numAmount.toFixed(2)}`, '#/bank');
      io.emit('walletUpdate', { username: to, wallet: await db.wallets.findOne({ username: to }) });
    }
    await emitPlayersUpdate(io);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── КРЕДИТЫ ────────────────────────────────────────────────────────────────────
router.get('/loan/info', auth, async (req, res) => {
  try {
    const { collateralCoins, computeLoanRate, computeMarginRatio, portfolioValue, MAX_LOAN_RATIO, MARGIN_THRESHOLD, LOAN_ORIGINATION_FEE } = require('../game/bank');
    const rate    = computeLoanRate(priceHistory);
    const wallet  = await db.wallets.findOne({ username: req.session.username });
    const prices  = await getAllPrices();
    const coins   = await collateralCoins();
    const portVal = portfolioValue(await withoutLockedShares(wallet), prices, coins);
    const maxLoan = Math.floor(portVal * MAX_LOAN_RATIO);
    const loan    = await db.loans.findOne({ username: req.session.username, paid: { $ne: true } });
    const marginRatio = loan ? computeMarginRatio(wallet, prices, coins, loan.due) : 0;
    res.json({ loan: loan || null, rate: loan && loan.defaulted ? 0 : rate, maxLoan, portVal, marginThreshold: MARGIN_THRESHOLD, marginRatio, fee: LOAN_ORIGINATION_FEE });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/loan', auth, async (req, res) => {
  try {
    const num = parseFloat(req.body.amount);
    if (!num || num < 100) return res.json({ error: 'Минимум $100' });
    const existing = await db.loans.findOne({ username: req.session.username, paid: { $ne: true } });
    if (existing) return res.json({ error: `Сначала погаси текущий долг ($${existing.due.toFixed(2)})` });
    const { collateralCoins, computeLoanRate, portfolioValue, MAX_LOAN_RATIO, LOAN_ORIGINATION_FEE } = require('../game/bank');
    const wallet  = await db.wallets.findOne({ username: req.session.username });
    const prices  = await getAllPrices();
    const coins   = await collateralCoins();
    const portVal = portfolioValue(await withoutLockedShares(wallet), prices, coins);
    const maxLoan = Math.floor(portVal * MAX_LOAN_RATIO);
    if (num > maxLoan) return res.json({ error: `Максимум $${maxLoan.toLocaleString('ru')} (${MAX_LOAN_RATIO}× портфель $${portVal.toFixed(0)})` });
    const exchangeWallet = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
    if (!exchangeWallet || exchangeWallet.usd < num) {
      return res.json({ error: 'Биржа временно не может выдать кредит. Попробуй позже.' });
    }
    const rate = computeLoanRate(priceHistory);
    // Комиссия за выдачу удерживается сразу — реальный приток в казну.
    // Заёмщик всё равно должен вернуть полную сумму (due = num).
    const originationFee = num * LOAN_ORIGINATION_FEE;
    const payout          = num - originationFee;
    await db.loans.insert({ username: req.session.username, principal: num, due: num, rate, ts: Date.now(), paid: false });
    await db.wallets.update({ username: req.session.username }, { $inc: { usd: +payout } });
    await db.wallets.update({ username: EXCHANGE_USERNAME },    { $inc: { usd: -payout } });
    const updated = await db.wallets.findOne({ username: req.session.username });
    const io = req.app.get('io');
    const terms = `(на руки $${payout.toFixed(2)}, комиссия $${originationFee.toFixed(2)}, ставка ${(((1 + rate) ** (3600000 / req.app.get('getTickSpeed')()) - 1) * 100).toFixed(2)}%/час)`;
    await postEvent(io, `${req.session.username} взял кредит $${num.toFixed(2)} ${terms}`);
    await notify(io, req.session.username, `Взят кредит $${num.toFixed(2)} ${terms}`, '#/bank');
    await emitBankUpdate(io);
    res.json({ wallet: updated, rate, due: num });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/repay', auth, async (req, res) => {
  try {
    const loan = await db.loans.findOne({ username: req.session.username, paid: { $ne: true } });
    if (!loan) return res.json({ error: 'Нет активного кредита' });
    const wallet   = await db.wallets.findOne({ username: req.session.username });
    const wantPay  = req.body.amount
      ? Math.min(parseFloat(req.body.amount), loan.due)
      : loan.due;
    if (!wantPay || wantPay <= 0) return res.json({ error: 'Неверная сумма' });
    if (wallet.usd < wantPay) return res.json({ error: `Недостаточно USD. Нужно $${wantPay.toFixed(2)}, есть $${wallet.usd.toFixed(2)}` });
    await db.wallets.update({ username: req.session.username }, { $inc: { usd: -wantPay } });
    await db.wallets.update({ username: EXCHANGE_USERNAME },    { $inc: { usd: +wantPay } });
    const remaining = loan.due - wantPay;
    if (remaining < 0.01) {
      await db.loans.update({ _id: loan._id }, { $set: { due: 0, paid: true } });
    } else {
      await db.loans.update({ _id: loan._id }, { $set: { due: remaining } });
    }
    const updated = await db.wallets.findOne({ username: req.session.username });
    const io = req.app.get('io');
    await postEvent(io, `${req.session.username} погасил $${wantPay.toFixed(2)} (остаток: $${Math.max(0, remaining).toFixed(2)})`);
    await notify(io, req.session.username, remaining < 0.01 ? `Кредит погашен полностью: $${wantPay.toFixed(2)}`
      : `Погашено $${wantPay.toFixed(2)} кредита, остаток долга $${remaining.toFixed(2)}`, '#/bank');
    await emitBankUpdate(io);
    res.json({ wallet: updated, remaining: Math.max(0, remaining) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/currency', auth, async (req, res) => {
  try {
    res.json(await getCurrency(req.session.username));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
