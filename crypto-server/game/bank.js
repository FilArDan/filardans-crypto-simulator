/* ===== МИРОВОЙ БАНК — кредитная механика межгосударственного рынка ===== */
const { db, getAllCoins, EXCHANGE_USERNAME } = require('../db');
const { postEvent, notify } = require('./events');
const { TRADE_FEE, quoteTrade, afterTrade } = require('./pricing');
const { shareTradeFee } = require('./companies');

// Ставка начисляется каждый тик; в скобках — сколько выходит за час при тике 5 секунд
const BASE_RATE        = 0.00002;  // базовая (1,5%)
const MIN_RATE         = 0.000005; // минимум (0,4%)
const MAX_RATE         = 0.00008;  // максимум (6%)
const MAX_LOAN_RATIO   = 2.0;     // максимум займа = 2× национальные активы
const MARGIN_THRESHOLD = 0.80;    // порог долговой нагрузки → дефолт

// Комиссия за выдачу кредита (и игрокам, и ботам): удерживается из
// резерва биржи сразу при выдаче — реальный приток денег в казну,
// а не проценты, которые лишь копятся как долг заёмщика.
const LOAN_ORIGINATION_FEE = 0.01; // 1% от суммы займа

// ── Динамическая ключевая ставка МВФ ────────────────────────────────────────
function computeLoanRate(priceHistory) {
  const coins = Object.keys(priceHistory || {});
  if (!coins.length) return BASE_RATE;
  let totalVol = 0, count = 0;
  for (const coin of coins) {
    const hist = priceHistory[coin];
    if (!hist || hist.length < 5) continue;
    const p1 = hist[hist.length - 1];
    const p5 = hist[hist.length - Math.min(5, hist.length)];
    if (p5 > 0) { totalVol += Math.abs(p1 - p5) / p5; count++; }
  }
  const avgVol = count > 0 ? totalVol / count : 0;
  return Math.max(MIN_RATE, Math.min(MAX_RATE, BASE_RATE * (1 + avgVol * 5)));
}

// ── Стоимость активов без кредитов ───────────────────────────────────────────
function coinValue(wallet, prices, coins) {
  if (!wallet) return 0;
  let total = 0;
  for (const coin of coins) total += (wallet[coin] || 0) * (prices[coin] || 0);
  return total;
}

// ── Полный объём национальных активов (кредиты + ресурсы) ────────────────────
function portfolioValue(wallet, prices, coins) {
  if (!wallet) return 0;
  return (wallet.usd || 0) + coinValue(wallet, prices, coins);
}

// Что считается залогом. Токены игроков — нет: их цену легко разогнать самому.
// При маржин-колле продаются и они
async function collateralCoins() {
  return (await db.prices.find({ playerToken: { $ne: true } })).map(d => d.coin);
}

// ── Расчёт долговой нагрузки ─────────────────────────────────────────────────
function computeMarginRatio(wallet, prices, coins, loanDue) {
  if (!loanDue || loanDue <= 0) return 0;
  const total = portfolioValue(wallet, prices, coins);
  if (total <= 0) return 1;
  return loanDue / total;
}

// ── Начисление процентов (вызывается каждый торговый цикл из market.js) ──────
// Проценты только увеличивают долг. Деньги биржа получает при погашении: если
// зачислить их и здесь, одни и те же проценты придут дважды, причём первый раз —
// из ниоткуда. Кредиты ботов начисляются отдельно (bots.js#accrueBotsInterest).
async function accrueInterest(io, prices, priceHistory) {
  const coins = await getAllCoins();
  const loans = await db.loans.find({ paid: { $ne: true }, isBot: { $ne: true } });
  if (!loans.length) return;

  const rate = computeLoanRate(priceHistory || {});
  const collateral = await collateralCoins();

  for (const loan of loans) {
    // После маржин-колла остаток долга заморожен: взять с игрока уже нечего,
    // а проценты росли бы бесконечно
    const loanRate = loan.defaulted ? 0 : rate;
    const newDue   = loan.due * (1 + loanRate);
    if (!loan.defaulted) await db.loans.update({ _id: loan._id }, { $set: { due: newDue, rate } });

    const wallet = await db.wallets.findOne({ username: loan.username });
    if (!wallet) continue;

    const marginRatio = computeMarginRatio(wallet, prices, collateral, newDue);

    if (io) {
      io.emit('loanUpdate', { username: loan.username, due: newDue, rate: loanRate, marginRatio });
    }

    // Повторное взыскание — только если у игрока снова что-то появилось
    const nothingToTake = loan.defaulted && portfolioValue(wallet, prices, coins) < 1;
    if (marginRatio >= MARGIN_THRESHOLD && !nothingToTake) {
      await executeDefault(loan.username, wallet, newDue, prices, coins, io);
    }
  }
}

// ── Государственный дефолт ────────────────────────────────────────────────────
async function executeDefault(username, wallet, loanDue, prices, coins, io) {
  // Снимаем лимитные ордера: активы в резерве тоже подлежат реализации,
  // иначе долг можно было бы «спрятать» в стакане
  const { cancelOrdersForUser } = require('./orders');
  await cancelOrdersForUser(username, io);
  const freed = await db.wallets.findOne({ username });
  if (freed) wallet = freed;

  // Принудительно продаём все монеты игрока — они физически переходят на счёт биржи
  let proceeds = 0;
  for (const coin of coins) {
    const amt = wallet[coin] || 0;
    const doc = amt > 0 ? await db.prices.findOne({ coin }) : null;
    if (doc && doc.price > 0) {
      const { avgPrice, endPrice } = quoteTrade(doc, amt, 'sell');
      const coinProceeds = amt * avgPrice * (1 - TRADE_FEE);
      proceeds += coinProceeds;
      // Монеты переходят к бирже, биржа платит игроку USD (минус комиссия)
      await db.wallets.update({ username },            { $set:  { [coin]: 0 } });
      await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { [coin]: +amt, usd: -coinProceeds } });
      await shareTradeFee(coin, amt * avgPrice * TRADE_FEE, [username]);
      await db.prices.update({ coin }, { $set: afterTrade(doc, endPrice) });
      prices[coin] = endPrice;
    }
  }
  // Зачисляем вырученное игроку
  await db.wallets.update({ username }, { $inc: { usd: proceeds } });

  const freshWallet = await db.wallets.findOne({ username });
  const pay = Math.min(freshWallet.usd || 0, loanDue);
  if (pay > 0) {
    await db.wallets.update({ username },            { $inc: { usd: -pay } });
    await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { usd: +pay } });
  }
  const remaining = Math.max(0, loanDue - pay);

  if (remaining < 0.01) {
    await db.loans.update({ username, paid: { $ne: true } }, { $set: { due: 0, paid: true } });
  } else {
    await db.loans.update({ username, paid: { $ne: true } }, { $set: { due: remaining, defaulted: true } });
  }

  await postEvent(io, `⚠️ МАРЖИН-КОЛЛ! ${username} — активы принудительно проданы ($${proceeds.toFixed(2)}). Остаток долга: $${remaining.toFixed(2)}`);
  await notify(io, username, `⚠️ Маржин-колл: активы принудительно проданы на $${proceeds.toFixed(2)}, остаток долга $${remaining.toFixed(2)}`, '#/bank');

  if (io) {
    const finalWallet = await db.wallets.findOne({ username });
    io.emit('marginCall',   { username, remaining });
    io.emit('walletUpdate', { username, wallet: finalWallet });
    io.emit('loanUpdate',   { username, due: remaining, rate: 0, marginRatio: 0 });
  }
}

module.exports = {
  BASE_RATE,
  accrueInterest,
  collateralCoins,
  computeLoanRate,
  computeMarginRatio,
  coinValue,
  portfolioValue,
  MARGIN_THRESHOLD,
  MAX_LOAN_RATIO,
  LOAN_ORIGINATION_FEE,
};
