/* ===== СЕРВЕРНЫЕ БОТЫ (порт из singleplayer/js/bots.js) ===== */

const { db, EXCHANGE_USERNAME } = require('../db');
const { postEvent } = require('./events');
const { TRADE_FEE, quoteTrade, afterTrade, amountForBudget, impactFactor } = require('./pricing');
const { shareTradeFee } = require('./companies');
const { isOpenCompany } = require('./unions');
const { levelOf } = require('./levels');

// Комиссия, удержанная при продаже, по полученной на руки сумме
const feeOf = proceeds => proceeds / (1 - TRADE_FEE) * TRADE_FEE;
const BOT_EMOJI = { bull: '\uD83D\uDC02', fox: '\uD83E\uDD8A', croc: '\uD83D\uDC0A', fan: '\uD83E\uDD29' };
const HIST_LEN = 30;
const priceHistory = {};

// Обычная цена монеты: дешевле неё боты считают покупку выгодной. Это нынешний
// уровень, а не базовая цена, иначе боты тянули бы цену назад после его смены.
async function getUsualPrice(coin) {
  const doc = await db.prices.findOne({ coin });
  return doc ? levelOf(doc) : null;
}

// ── Ресурсы и акции: боты не скупают рынок ───────────────────────────────────
// Ресурсы нужны компаниям как сырьё, акции и токены игроков — игрокам, а боты без ограничения
// выкупают с биржи всё. Поэтому на бирже должна оставаться доля EXCHANGE_FLOOR
// от всего, что туда вышло: покупку, которая уводит запас ниже, бот не делает,
// а уже купленное лишнее боты понемногу продают обратно.
const EXCHANGE_FLOOR = 0.5;
// На столько продажа лишнего сдвигает цену за тик. Цена при этом тянется к
// базовой (market.js), поэтому опускается максимум примерно на 10% ниже неё.
const RETURN_IMPACT = 0.0002;
const TOKEN_BITE = 0.1; // какую часть доступного запаса токена игрока бот берёт за раз

// Сколько должно оставаться на бирже; для обычных монет 0. company — запись из
// db.companies, если тикер — компания, creatorHeld — сколько токена у его создателя.
function exchangeFloor(doc, company, creatorHeld = 0) {
  const supply = doc.supply || 0;
  if (doc.production) return Math.max(0, supply - (doc.vaultRemaining || 0)) * EXCHANGE_FLOOR;
  if (doc.playerToken) return Math.max(0, supply - creatorHeld) * EXCHANGE_FLOOR;
  if (!company) return 0;
  // Из закрытой компании боты выходят полностью
  if (!isOpenCompany(company) && !(company.unionCodes || []).length) return supply;
  return supply * (1 - (company.statePct || 0) / 100) * EXCHANGE_FLOOR;
}

const creatorHeldOf = async doc =>
  (doc.creator && (await db.wallets.findOne({ username: doc.creator }))?.[doc.coin]) || 0;

// Какую долю своего запаса каждый бот продаёт за этот тик: { OIL: 0.0003 }
async function excessReturns(bots) {
  const exch = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
  const companies = new Map((await db.companies.find({})).map(c => [c.ticker, c]));
  const shares = {};
  for (const doc of await db.prices.find({})) {
    const missing = exchangeFloor(doc, companies.get(doc.coin), await creatorHeldOf(doc)) - (exch?.[doc.coin] || 0);
    const held    = bots.reduce((sum, b) => sum + (b.held?.[doc.coin] || 0), 0);
    const k       = impactFactor(doc);
    if (missing > 0 && held > 0 && k > 0)
      shares[doc.coin] = Math.min(missing, held, RETURN_IMPACT / k) / held;
  }
  return shares;
}

// Обновляет баланс EXCHANGE симметрично сделке бота:
//   buy  → бот платит cost USD, получает amt монет
//          EXCHANGE получает +cost USD, отдаёт -amt монет
//   sell → бот получает proc USD, отдаёт amt монет
//          EXCHANGE платит -proc USD, получает +amt монет
async function syncExchange(action, usdAmount, coin, coinAmt) {
  if (!usdAmount || usdAmount <= 0) return;
  const usdDelta  = action === 'buy' ? +usdAmount : -usdAmount;
  const coinDelta = coin && coinAmt > 0
    ? (action === 'buy' ? -coinAmt : +coinAmt)
    : null;

  const inc = { usd: usdDelta };
  if (coinDelta !== null) inc[coin] = coinDelta;

  await db.wallets.update(
    { username: EXCHANGE_USERNAME },
    { $inc: inc }
  );

  // Единая точка входа для ВСЕХ сделок ботов (bull/fox/croc/fan) — удобно
  // учитывать объём торгов здесь один раз, а не в каждом пресете отдельно.
  require('./volume').recordTrade(coin, usdAmount);
}

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

function sanitizeBot(bot) {
  return {
    name:   String(bot.name || '').trim(),
    type:   ['bull','fox','croc','fan'].includes(bot.type) ? bot.type : 'fox',
    usd:    Number(bot.usd)  || 0,
    held:   (bot.held   && typeof bot.held   === 'object') ? bot.held   : {},
    avgP:   (bot.avgP   && typeof bot.avgP   === 'object') ? bot.avgP   : {},
    target: (bot.target && typeof bot.target === 'object') ? bot.target : {},
  };
}

function updatePriceHistory(prices) {
  for (const [coin, price] of Object.entries(prices)) {
    if (!priceHistory[coin]) priceHistory[coin] = [];
    priceHistory[coin].push(price);
    if (priceHistory[coin].length > HIST_LEN) priceHistory[coin].shift();
  }
}

function getAvgPrice(coin, n) {
  const hist = priceHistory[coin];
  if (!hist || hist.length === 0) return null;
  const slice = hist.slice(-Math.min(n, hist.length));
  return slice.reduce((s, p) => s + p, 0) / slice.length;
}

// Сделки бота с биржей. Возвращают false, если сделка не состоялась (не хватает
// денег у бота, монет или денег у биржи). prices обновляется новой ценой.
async function botBuy(bot, coin, spend, prices) {
  const doc = await db.prices.findOne({ coin });
  if (!doc || !(doc.price > 0)) return false;
  let amt = amountForBudget(doc, spend);

  const exchWallet = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
  if (!exchWallet) return false;
  const free = (exchWallet[coin] || 0) - exchangeFloor(doc, await db.companies.findOne({ ticker: coin }), await creatorHeldOf(doc));
  // Токен игрока бывает мал для богатого бота: тогда бот берёт только часть
  if (doc.playerToken && amt > free * TOKEN_BITE) {
    amt = free * TOKEN_BITE;
    if (!(amt > 0)) return false;
    spend = amt * quoteTrade(doc, amt, 'buy').avgPrice;
    if (spend < 1) return false;
  }
  const cost = spend * (1 + TRADE_FEE);
  if (cost > bot.usd || free < amt) return false;

  const prevTotal = (bot.held[coin] || 0) * (bot.avgP[coin] || 0);
  bot.usd -= cost;
  bot.held[coin] = (bot.held[coin] || 0) + amt;
  bot.avgP[coin] = (prevTotal + spend) / bot.held[coin];
  await syncExchange('buy', cost, coin, amt);
  await shareTradeFee(coin, cost - spend);
  prices[coin] = await applyTP(coin, amt, 'buy');
  return true;
}

async function botSell(bot, coin, wantAmt, prices) {
  const held = bot.held[coin] || 0;
  // Пыль не обнуляем, а продаём вместе с остальным — иначе монеты исчезали бы
  const amt = held - wantAmt < 0.0001 ? held : wantAmt;
  const doc = await db.prices.findOne({ coin });
  if (!(amt > 0) || !doc || !(doc.price > 0)) return false;
  const proceeds = amt * quoteTrade(doc, amt, 'sell').avgPrice * (1 - TRADE_FEE);

  // Проверяем резерв USD у биржи — без этого её касса может уйти в минус
  const exchWallet = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
  if (!exchWallet || (exchWallet.usd || 0) < proceeds) return false;

  bot.usd += proceeds;
  bot.held[coin] = held - amt;
  if (bot.held[coin] === 0) bot.avgP[coin] = 0;
  await syncExchange('sell', proceeds, coin, amt);
  await shareTradeFee(coin, feeOf(proceeds));
  prices[coin] = await applyTP(coin, amt, 'sell');
  return true;
}

async function applyTP(coin, amt, action) {
  const { applyTradePressure } = require('./market');
  return applyTradePressure(coin, amt, action);
}

function botPortfolioValue(bot, prices) {
  let total = Number(bot.usd) || 0;
  for (const [coin, amt] of Object.entries(bot.held || {})) {
    if (amt > 0 && prices[coin]) total += amt * prices[coin];
  }
  return total;
}

// ── Кредиты ботов ─────────────────────────────────────────────────────────────
// Константы: максимальный кредит и минимальный порог USD для запроса
const BOT_MIN_USD_THRESH = 50;     // ниже этого порога бот рассматривает кредит
const BOT_LOAN_MULT      = 2;      // берёт до 2× текущего USD (но не более MAX) — было 3×
const BOT_LOAN_MAX       = 3000;   // максимальный размер кредита бота — было 5000
const BOT_LOAN_MIN       = 100;    // минимум — как у игрока

/**
 * Пытается выдать боту кредит из казны биржи.
 * bull  берёт кредит при сильном падении (belowBase).
 * croc  берёт кредит при глубокой просадке (belowBase).
 * fox   никогда не берёт.
 * Возвращает сумму выданного кредита (0 если отказано).
 */
async function tryBotLoan(botName, currentUsd, requestAmount) {
  // Уже есть активный кредит — не выдаём второй
  const existing = await db.loans.findOne({ username: botName, paid: { $ne: true } });
  if (existing) return 0;

  const amount = Math.min(Math.max(Math.floor(requestAmount), BOT_LOAN_MIN), BOT_LOAN_MAX);
  if (amount < BOT_LOAN_MIN) return 0;

  // Проверяем, есть ли деньги в казне
  const exchWallet = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
  if (!exchWallet || exchWallet.usd < amount) return 0;

  // Выдаём кредит: биржа отдаёт USD боту за вычетом комиссии за выдачу
  // (тот же LOAN_ORIGINATION_FEE, что и у игроков) — due остаётся полной
  // суммой, комиссия оседает в казне сразу.
  const { LOAN_ORIGINATION_FEE, BASE_RATE } = require('./bank');
  const payout = amount - amount * LOAN_ORIGINATION_FEE;
  await db.loans.insert({
    username:  botName,
    principal: amount,
    due:       amount,
    rate:      BASE_RATE,
    ts:        Date.now(),
    paid:      false,
    isBot:     true,
  });
  await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { usd: -payout } });
  return payout;
}

// ── Дефолт бота (аналог executeDefault для игрока в game/bank.js) ───────────
// Принудительно реализует все активы бота на биржу и гасит долг настолько,
// насколько хватает вырученного + имеющегося USD.
async function executeBotDefault(botName, bot, loanDue, prices, io) {
  let proceeds = 0;
  const held = { ...(bot.held || {}) };
  for (const [coin, amt] of Object.entries(held)) {
    const doc = amt > 0 ? await db.prices.findOne({ coin }) : null;
    if (doc && doc.price > 0) {
      const { avgPrice, endPrice } = quoteTrade(doc, amt, 'sell');
      const coinProceeds = amt * avgPrice * (1 - TRADE_FEE);
      proceeds += coinProceeds;
      held[coin] = 0;
      await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { [coin]: +amt, usd: -coinProceeds } });
      await shareTradeFee(coin, feeOf(coinProceeds));
      await db.prices.update({ coin }, { $set: afterTrade(doc, endPrice) });
      prices[coin] = endPrice;
    }
  }
  const usdAfterSale = (Number(bot.usd) || 0) + proceeds;
  await db.bots.update({ name: botName }, { $set: { usd: usdAfterSale, held } });

  const pay = Math.min(usdAfterSale, loanDue);
  if (pay > 0) {
    await db.bots.update({ name: botName }, { $inc: { usd: -pay } });
    await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { usd: +pay } });
  }
  const remaining = Math.max(0, loanDue - pay);
  // defaulted:true — помечаем как «списано» независимо от того, погашен ли
  // остаток полностью: у бота больше нет и не может появиться активов (новый
  // кредит недоступен, пока висит непогашенный, а торговать без стартового
  // капитала боты не умеют), так что повторный дефолт на каждом следующем
  // тике ничего не изменит, а только заспамит ленту событий тем же текстом.
  await db.loans.update(
    { username: botName, paid: { $ne: true } },
    { $set: remaining < 0.01 ? { due: 0, paid: true, defaulted: true } : { due: remaining, defaulted: true } }
  );

  await postEvent(io, `⚠️ МАРЖИН-КОЛЛ БОТА! ${botName} не смог обслуживать кредит — активы принудительно проданы ($${proceeds.toFixed(2)}). Остаток задолженности: $${remaining.toFixed(2)}`);
}

/**
 * Начисляет проценты по кредитам ботов: они увеличивают долг, а биржа получает
 * их при погашении (см. bank.js#accrueInterest).
 * Вызывается из botTick() после всех сделок. Если долговая нагрузка бота
 * (due / портфель) достигает MARGIN_THRESHOLD — как и у игрока — бот уходит
 * в принудительный дефолт вместо бесконечно растущего необслуживаемого долга.
 */
async function accrueBotsInterest(prices, io) {
  const { MARGIN_THRESHOLD, BASE_RATE } = require('./bank');
  // Уже дефолтнутые кредиты пропускаем — иначе проценты продолжали бы капать
  // на списанный долг бота без единого шанса его погасить, и дефолт (с
  // событием в ленту) заново срабатывал бы на каждом тике.
  const botLoans = await db.loans.find({ isBot: true, paid: { $ne: true }, defaulted: { $ne: true } });
  for (const loan of botLoans) {
    const newDue = loan.due * (1 + BASE_RATE); // боты всегда платят базовую ставку
    await db.loans.update({ _id: loan._id }, { $set: { due: newDue } });

    const botDoc = await db.bots.findOne({ name: loan.username });
    if (!botDoc) continue;
    const bot = sanitizeBot(botDoc);

    const portfolioValue = botPortfolioValue(bot, prices || {});
    const marginRatio = portfolioValue > 0 ? newDue / portfolioValue : 1;

    if (marginRatio >= MARGIN_THRESHOLD) {
      await executeBotDefault(loan.username, bot, newDue, prices || {}, io);
      continue;
    }

    // Авто-погашение: если у бота накопилось достаточно USD — гасим долг
    if ((Number(bot.usd) || 0) >= newDue * 1.5) {
      const repay = Math.min(Number(bot.usd) * 0.4, newDue);
      await db.bots.update({ name: loan.username }, { $inc: { usd: -repay } });
      await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { usd: repay } });
      const remaining = newDue - repay;
      if (remaining < 0.01) {
        await db.loans.update({ _id: loan._id }, { $set: { due: 0, paid: true } });
      } else {
        await db.loans.update({ _id: loan._id }, { $set: { due: remaining } });
      }
    }
  }
}

// ── Разморозка полностью выкупленного рынка ──────────────────────────────────
// Если резерв биржи по активу истощён (isMonopolized в market.js) — цена
// замирает, пока кто-то не продаст актив обратно. Досыпать supply не
// решение (max supply конечен, рано или поздно упрёмся в него окончательно).
// Вместо этого, если заморозка держится слишком долго, крупнейший
// бот-держатель сам продаёт часть позиции обратно на биржу — имитация
// фиксации прибыли, пополняет резерв и снимает заморозку без участия ГМа.
// Игроков это не касается: они всегда решают сами, продавать в застывший
// рынок или нет (сама по себе выгодная цена — уже стимул).
const FROZEN_UNFREEZE_SELL_FRACTION = 0.15;

async function forceBotUnfreeze(coin, prices, io) {
  const bots = await listBotsRaw();
  let biggest = null;
  for (const bot of bots) {
    const held = (bot.held && bot.held[coin]) || 0;
    if (held > 0 && (!biggest || held > biggest.held)) biggest = { name: bot.name, held };
  }
  if (!biggest) return prices[coin]; // актив держат только игроки — ботам разморозить нечем

  const price = prices[coin] || 0;
  const amt   = biggest.held * FROZEN_UNFREEZE_SELL_FRACTION;
  if (amt <= 0 || price <= 0) return prices[coin];
  const doc = await db.prices.findOne({ coin });
  const proceeds = amt * quoteTrade(doc, amt, 'sell').avgPrice * (1 - TRADE_FEE);

  // Как и в обычной продаже бота — не уводим кассу биржи в минус.
  const exchWallet = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
  if (!exchWallet || (exchWallet.usd || 0) < proceeds) return prices[coin];

  await db.bots.update({ name: biggest.name }, { $inc: { [`held.${coin}`]: -amt, usd: +proceeds } });
  await syncExchange('sell', proceeds, coin, amt);
  await shareTradeFee(coin, feeOf(proceeds));
  const newPrice = await applyTP(coin, amt, 'sell');

  await postEvent(io, `📤 Рынок ${coin} разморожен: ${biggest.name} зафиксировал часть прибыли (${amt.toFixed(4)} ${coin}) — резерв биржи пополнен.`);

  return newPrice;
}

// ── 🐂 Агрессор ────────────────────────────────────────────────────────────────────────────────────
async function bullTick(bot, coins, prices) {
  const coin = coins[Math.floor(Math.random() * coins.length)];
  const price = prices[coin];
  if (!price) return;
  const avgLong = getAvgPrice(coin, 20) || price;
  const base = await getUsualPrice(coin);
  const roll = Math.random();

  const belowAvg  = price < avgLong * 0.98;
  const belowBase = base && price < base * 0.85;

  // Если USD почти кончился, а ситуация очень привлекательная — берём кредит
  if (belowBase && bot.usd < BOT_MIN_USD_THRESH && roll < 0.60) {
    const loanAmt = await tryBotLoan(bot.name, bot.usd, bot.usd * BOT_LOAN_MULT + BOT_LOAN_MIN);
    bot.usd += loanAmt;
  }

  if ((belowAvg || belowBase) && roll < 0.85) {
    const urgency = belowBase ? 1.5 : 1.0;
    const spend = Math.min(bot.usd, bot.usd * (0.30 + Math.random() * 0.30) * urgency);
    if (spend < 1) return;
    await botBuy(bot, coin, spend, prices);
  } else if (price > avgLong * 1.03 && (bot.held[coin] || 0) > 0 && roll < 0.80) {
    const frac     = 0.50 + Math.random() * 0.40;
    await botSell(bot, coin, bot.held[coin] * frac, prices);
  }
}

// ── 🦊 Осторожный ──────────────────────────────────────────────────────────────────────────────────
async function foxTick(bot, coins, prices) {
  // fox никогда не берёт кредиты
  if (Math.random() > 0.40) return;
  const coin = coins[Math.floor(Math.random() * coins.length)];
  const price = prices[coin];
  if (!price) return;
  const avgLong = getAvgPrice(coin, 20) || price;
  const base = await getUsualPrice(coin);
  const roll = Math.random();

  const belowAvg  = price < avgLong * 0.97;
  const belowBase = base && price < base * 0.80;

  if ((belowAvg || belowBase) && roll < 0.60) {
    const spend = bot.usd * (0.02 + Math.random() * 0.06);
    if (spend < 1) return;
    await botBuy(bot, coin, spend, prices);
  } else if (price > avgLong * 1.05 && (bot.held[coin] || 0) > 0 && roll < 0.50) {
    const frac     = 0.10 + Math.random() * 0.20;
    await botSell(bot, coin, bot.held[coin] * frac, prices);
  }
}

// ── 🐊 Накопитель ───────────────────────────────────────────────────────────────────────────────────
// Крок покупает почти каждый тик, а продаёт по цели только при росте на
// 25–45%. Без пополнения наличных он за несколько сотен тиков тратил всё, сделки
// прекращались, включалось гашение шума мёртвого рынка (market.js), и при
// тихой цене остальным ботам тоже становилось не с чего торговать — рынок
// засыпал навсегда. Поэтому при нехватке наличных Крок продаёт часть монеты.
const CROC_MIN_CASH_SHARE = 0.05;

async function crocRaiseCash(bot, coin, prices) {
  const held = bot.held[coin] || 0;
  if (held <= 0 || bot.usd >= botPortfolioValue(bot, prices) * CROC_MIN_CASH_SHARE) return false;

  const amt = held * (0.10 + Math.random() * 0.10);
  if (amt * prices[coin] < 1) return false;
  return botSell(bot, coin, amt, prices);
}

async function crocTick(bot, coins, prices) {
  const coin = coins[Math.floor(Math.random() * coins.length)];
  const price = prices[coin];
  if (!price) return;
  if (await crocRaiseCash(bot, coin, prices)) return;
  if (!bot.target)        bot.target        = {};
  if (!bot.target[coin])  bot.target[coin]  = 1.25 + Math.random() * 0.20;

  const base = await getUsualPrice(coin);

  const belowBase    = base && price < base * 0.75;
  const buyChance    = belowBase ? 0.85 : 0.65;
  const spendFraction = belowBase
    ? (0.03 + Math.random() * 0.05)
    : (0.01 + Math.random() * 0.03);

  // croc берёт кредит при очень глубокой просадке и пустом кармане
  if (belowBase && bot.usd < BOT_MIN_USD_THRESH && Math.random() < 0.50) {
    const loanAmt = await tryBotLoan(bot.name, bot.usd, bot.usd * BOT_LOAN_MULT + BOT_LOAN_MIN);
    bot.usd += loanAmt;
  }

  if (Math.random() < buyChance) {
    const spend = bot.usd * spendFraction;
    if (spend >= 1) await botBuy(bot, coin, spend, prices);
  }

  const avg = bot.avgP[coin] || 0;
  if (avg > 0 && (bot.held[coin] || 0) > 0) {
    const targetMult = bot.target[coin] || 1.30;
    if (prices[coin] >= avg * targetMult) {
      if (await botSell(bot, coin, bot.held[coin] * 0.20, prices))
        bot.target[coin] = 1.25 + Math.random() * 0.20;
    }
  }
}

// ── 🤩 Фанат ─────────────────────────────────────────────────────────────────────────────────────────
// В отличие от bull/fox/croc (mean-reversion: покупают дешевле среднего,
// продают дороже среднего — тем самым гасят тренд), фанат — momentum-
// трейдер: покупает НА росте (короткая средняя заметно выше длинной —
// гонится за хайпом) и панически продаёт всё на развороте вниз. Такое
// поведение усиливает и продлевает тренды вместо того, чтобы их давить,
// поэтому у графика появляется реальная инерция, которую стоит читать.
async function fanTick(bot, coins, prices) {
  const coin = coins[Math.floor(Math.random() * coins.length)];
  const price = prices[coin];
  if (!price) return;

  const shortAvg = getAvgPrice(coin, 5)  || price;
  const longAvg  = getAvgPrice(coin, 20) || price;
  const uptrend   = shortAvg > longAvg * 1.005;
  const downtrend = shortAvg < longAvg * 0.995;
  const roll = Math.random();

  if (uptrend && roll < 0.75) {
    const spend = bot.usd * (0.20 + Math.random() * 0.30);
    if (spend < 1) return;
    await botBuy(bot, coin, spend, prices);
  } else if (downtrend && (bot.held[coin] || 0) > 0 && roll < 0.85) {
    // Паническая распродажа — фанат теряет веру резко и полностью
    await botSell(bot, coin, bot.held[coin], prices);
  }
}

// ── DB helpers ────────────────────────────────────────────────────────────────────────────────────
function listBotsRaw() {
  return db.bots.find({});
}

async function replaceBotState(name, state) {
  const clean = sanitizeBot(state);
  await db.bots.update({ name }, { $set: { usd: clean.usd, held: clean.held, avgP: clean.avgP, target: clean.target } });
}

// ── Допуск ботов к компаниям с ограниченным листингом ────────────────────────
// Обычные монеты и открытые компании доступны всем ботам, как и
// раньше. Приватная компания (без листинга на союз) боту недоступна вообще —
// боты ими не владеют; листинг на союз открывает доступ только ботам-
// участникам этого союза (game/unions.js#addBotMember). Строится один раз за
// тик (не на каждого бота отдельно), чтобы не плодить лишние запросы к БД.
async function buildBotCoinFilter(allCoins) {
  const companies = await db.companies.find({});
  if (!companies.length) return () => allCoins;

  const companyByTicker = new Map(companies.map(c => [c.ticker, c]));
  const unionCodes = [...new Set(companies.flatMap(c => c.unionCodes || []))];
  const unions = unionCodes.length ? await db.unions.find({ code: { $in: unionCodes } }) : [];
  const unionsByCode = new Map(unions.map(u => [u.code, u]));

  return (botName) => allCoins.filter(coin => {
    const company = companyByTicker.get(coin);
    if (!company || isOpenCompany(company)) return true;
    const codes = company.unionCodes || [];
    return codes.some(c => (unionsByCode.get(c)?.botMembers || []).includes(botName));
  });
}

// ── Главный тик ──────────────────────────────────────────────────────────────────────────────────────
async function botTick(io, currentPrices) {
  if (!currentPrices || Object.keys(currentPrices).length === 0) return;
  const allCoins = Object.keys(currentPrices);
  const prices   = { ...currentPrices };
  const bots     = await listBotsRaw();
  const coinsFor = await buildBotCoinFilter(allCoins);
  const returns  = await excessReturns(bots);

  for (const bot of bots) {
    const b     = sanitizeBot(bot);
    const coins = coinsFor(b.name);
    if (!coins.length) continue; // боту физически нечем торговать
    try {
      for (const [coin, share] of Object.entries(returns)) await botSell(b, coin, (b.held[coin] || 0) * share, prices);
      if      (b.type === 'bull') await bullTick(b, coins, prices);
      else if (b.type === 'fox')  await foxTick (b, coins, prices);
      else if (b.type === 'croc') await crocTick(b, coins, prices);
      else if (b.type === 'fan')  await fanTick (b, coins, prices);
      await replaceBotState(b.name, b);
    } catch (_) {}
  }

  // Проценты, взыскание и авто-погашение кредитов ботов
  try { await accrueBotsInterest(prices, io); } catch (_) {}
}

// ── Статистика ──────────────────────────────────────────────────────────────────────────────────────
async function getBotStats(prices) {
  const bots = await listBotsRaw();
  return bots.map(bot => {
    const b = sanitizeBot(bot);
    return {
      username: b.name,
      isBot:    true,
      botType:  b.type,
      botEmoji: BOT_EMOJI[b.type] || '\uD83E\uDD16',
      usd:      round2(b.usd),
      total:    round2(botPortfolioValue(b, prices || {})),
      held:     { ...(b.held || {}) },
    };
  });
}

// ── CRUD ─────────────────────────────────────────────────────────────────────────────────────────
async function createBot({ name, type, usd }) {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Укажите имя бота');
  if (!['bull','fox','croc','fan'].includes(type)) throw new Error('Неизвестный пресет');
  const exists = await db.bots.findOne({ name: cleanName });
  if (exists) throw new Error('Бот с таким именем уже существует');
  const bot = sanitizeBot({ name: cleanName, type, usd: Number(usd) || 0, held: {}, avgP: {}, target: {} });
  await db.bots.insert(bot);
  return bot;
}

async function deleteBot(name) {
  const cleanName = String(name || '').trim();
  // При удалении бота гасим его кредиты (списываем)
  await db.loans.remove({ username: cleanName, isBot: true }, { multi: true });

  // Активы бота (монеты, акции компаний) возвращаются на резерв биржи, а не
  // пропадают вместе с удалённым ботом — см. ту же логику при удалении игрока.
  const bot = await db.bots.findOne({ name: cleanName });
  if (bot && bot.held) {
    const { returnHoldingsToReserve } = require('./unions');
    await returnHoldingsToReserve(bot.held);
  }

  return db.bots.remove({ name: cleanName }, {});
}

async function setBotCash(name, usd) {
  const n = String(name || '').trim();
  await db.bots.update({ name: n }, { $set: { usd: Number(usd) || 0 } });
  return db.bots.findOne({ name: n });
}

// ── Ручное редактирование активов бота (ГМ) ──────────────────────────────────
// held — объект { coin: qty }, значения мержатся с текущим held бота
async function setBotHoldings(name, held) {
  const n   = String(name || '').trim();
  const bot = await db.bots.findOne({ name: n });
  if (!bot) throw new Error('Бот не найден');
  const merged = { ...(bot.held || {}) };
  for (const [coin, val] of Object.entries(held || {})) {
    const qty = Number(val);
    if (!Number.isFinite(qty) || qty < 0) throw new Error(`Неверное количество ${coin}`);
    merged[coin] = qty;
  }
  await db.bots.update({ name: n }, { $set: { held: merged } });
  return db.bots.findOne({ name: n });
}

async function updateBotPreset(name, type) {
  const n = String(name || '').trim();
  if (!['bull','fox','croc','fan'].includes(type)) throw new Error('Неизвестный пресет');
  await db.bots.update({ name: n }, { $set: { type, target: {} } });
  return db.bots.findOne({ name: n });
}

module.exports = {
  botTick,
  updatePriceHistory,
  getBotStats,
  listBotsRaw,
  createBot,
  deleteBot,
  setBotCash,
  setBotHoldings,
  updateBotPreset,
  forceBotUnfreeze,
  priceHistory,
};
