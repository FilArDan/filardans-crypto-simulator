const { db, getAllCoins, EXCHANGE_USERNAME } = require('../db');
const { updatePriceHistory, botTick, priceHistory, getBotStats, forceBotUnfreeze } = require('./bots');
const { accrueInterest } = require('./bank');
const { getMarketStats } = require('./marketStats');
const { hasConfirmedNoVolume } = require('./volume');
const { quoteTrade } = require('./pricing');
const { swingOf, levelOf, nextLevel } = require('./levels');

function roundPrice(p) {
  if (p >= 1000) return Math.round(p * 100)   / 100;
  if (p >= 10)   return Math.round(p * 1000)  / 1000;
  if (p >= 0.1)  return Math.round(p * 10000) / 10000;
  return           Math.round(p * 100000)     / 100000;
}

async function emitPlayersUpdate(io, currentPrices) {
  try {
    const allWallets = await db.wallets.find({ username: { $ne: 'admin' } });
    const allUsers    = await db.users.find({});
    const profileByUsername = {};
    allUsers.forEach(u => {
      profileByUsername[u.username] = {
        displayName: u.displayName || u.username,
        avatarUrl:   u.avatarPath ? `/avatars/${u.avatarPath}` : null,
      };
    });
    const players = allWallets
      .filter(w => w.username !== EXCHANGE_USERNAME && !w.username.startsWith('UNION_'))
      .map(w => ({
        username: w.username,
        usd: w.usd,
        coins: w,
        isBot: false,
        ...(profileByUsername[w.username] || { displayName: w.username, avatarUrl: null }),
      }));
    const bots = (await getBotStats(currentPrices)).map(b => ({
      username: b.username,
      usd:      b.usd,
      coins:    b.coins || {},
      isBot:    true,
      total:    b.total,
    }));
    players.push(...bots);
    io.emit('playersUpdate', players);
  } catch (_) {}
}

// Сохраняет историю торгового цикла (безограничная история котировок)
async function savePriceHistoryTick(prices) {
  const ts = Date.now();
  for (const [coin, price] of Object.entries(prices)) {
    if (typeof price !== 'number' || !isFinite(price)) continue;
    await db.priceHistory.insert({ coin, price, ts });
  }
}

// ── Моментум и кластеризация волатильности ────────────────────────────────────
// Раньше шум каждого тика был независим от предыдущего — на графике не было
// вообще никакой инерции, поэтому любые "паттерны" (флаги, клинья) были чистой
// иллюзией, а не сигналом. Теперь:
//  1) MOMENTUM — доля предыдущего шага, переносимая в текущий: тренды реально
//     продолжаются несколько тиков подряд, а не гасятся случайностью тут же.
//  2) Кластеризация волатильности (GARCH-lite) — эффективный vol монеты сам
//     плавает вокруг базового значения, подскакивая после резких движений и
//     затухая на спокойном рынке (доп. поле volState в db.prices).
// Подобраны и проверены симуляцией на 5000+ тиков (autocorr шага ~0.35,
// autocorr |шага| ~0.15, цена не разбегается на реалистичных vol/drift).
const MOMENTUM           = 0.35;
const VOL_CLUSTER_DECAY  = 0.85;
const VOL_SHOCK_GAIN     = 2.2;
const VOL_MIN_MULT       = 0.3;
const VOL_MAX_MULT       = 3;
// Если по активу не было ни одной сделки за последнее окно объёма
// (game/volume.js, 10 тиков) — цена всё равно не должна блуждать так,
// будто рынок живой: движение цены должно быть следствием сделок, а не
// идти само по себе. Не гасим шум полностью (совсем плоский график
// выглядел бы подозрительно и терял инерцию/кластеризацию волатильности),
// а сильно уменьшаем его.
const DEAD_MARKET_NOISE_MULT = 0.12;

// К чему и как сильно тянет цену. Монеты с меняющимся уровнем (levels.js)
// держатся за него крепче и дрожат слабее, иначе уровней не было бы видно.
// Акции и монеты с размахом 0 медленно возвращаются к базовой цене.
const LEVEL_PULL = 0.01;
const LEVEL_NOISE_MULT = 0.5;
const BASE_PULL = 0.002;

// Полная монополизация актива — на бирже больше нечего продавать (резерв
// биржи == 0): весь circulating supply уже разошёлся по игрокам/ботам, не
// важно, одному покупателю или группе (вместе они держат все 100%). Новому
// покупателю взять актив просто неоткуда, поэтому цена замирает — не просто
// гасится шум (как для мёртвого, но не выкупленного рынка), а не меняется
// совсем, пока расклад не изменится: ГМ выпустит ещё из хранилища, или
// кто-то из держателей продаст обратно на биржу (тогда резерв станет > 0).
// P2P-сделки МЕЖДУ существующими держателями по-прежнему двигают цену через
// свой собственный механизм (nudgePriceTowardTrade в orders.js) — заморожен
// только фоновый шум/дрейф самого тика, а не реальные сделки.
// Порог "нулевого" остатка — после тысяч $inc-сделок баланс биржи по монете
// накапливает пренебрежимо малый мусор плавающей точки (например, 3e-13
// вместо ровного 0), который на экране округляется до "0,00", но без этого
// порога проходил бы проверку exchangeReserve <= 0 как положительный запас —
// рынок в такой ситуации выглядел бы выкупленным, а на деле не замирал.
const RESERVE_EPS = 1e-6;

// Сколько тиков подряд рынок может простоять полностью замороженным, прежде
// чем крупнейший бот-держатель сам продаст часть позиции обратно на биржу
// (game/bots.js#forceBotUnfreeze) — иначе, не будь этого предохранителя,
// полностью выкупленный актив замер бы навсегда: досыпать supply не
// решение (max supply конечен, см. обсуждение с автором). Считается в
// db.prices.frozenTicks — просто счётчик, обнуляется как только резерв
// снова становится ненулевым (сам собой либо через разморозку).
const FROZEN_UNFREEZE_TICKS = 18;

async function isMonopolized(coin) {
  const exch = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
  const exchangeReserve = (exch && exch[coin]) || 0;
  return exchangeReserve <= RESERVE_EPS;
}

async function tick(io) {
  const coins  = await getAllCoins();
  const prices = {};
  const companies = new Set((await db.companies.find({})).map(c => c.ticker));

  for (const coin of coins) {
    const doc = await db.prices.findOne({ coin });
    if (!doc) continue;

    if (await isMonopolized(coin)) {
      prices[coin] = doc.price; // торговать нечем — цена замирает как есть

      const frozenTicks = (doc.frozenTicks || 0) + 1;
      if (frozenTicks >= FROZEN_UNFREEZE_TICKS) {
        prices[coin] = await forceBotUnfreeze(coin, prices, io);
        await db.prices.update({ coin }, { $set: { frozenTicks: 0 } });
      } else {
        await db.prices.update({ coin }, { $set: { frozenTicks } });
      }
      continue;
    }
    if (doc.frozenTicks) await db.prices.update({ coin }, { $set: { frozenTicks: 0 } });

    const baseVol = doc.vol       || 0.04;  // базовая нестабильность (задаётся ГМом)
    const drift   = doc.drift     || 0;     // тренд развития
    const base    = doc.basePrice || doc.price; // базовая стоимость
    const level   = !companies.has(coin) && swingOf(doc) > 0 ? nextLevel(doc) : null;

    const prevVolState = doc.volState > 0 ? doc.volState : baseVol;
    // "Истинный" шум — независим от того, торговали активом или нет. Именно
    // он (а не задавленная версия ниже) должен питать кластеризацию
    // волатильности (shock/volState) — иначе на мёртвом рынке volState сам
    // схлопывался бы к минимуму, и подавление на следующих тиках множилось
    // само на себя (рынок "устаканивался" гораздо сильнее заложенных 12%).
    const rawNoise = (Math.random() - 0.5) * prevVolState;
    const noiseMult = hasConfirmedNoVolume(coin) ? DEAD_MARKET_NOISE_MULT : level ? LEVEL_NOISE_MULT : 1;
    const appliedNoise = rawNoise * noiseMult;
    const momentum = (doc.momentum || 0) * MOMENTUM + appliedNoise * (1 - MOMENTUM);

    const pull  = level
      ? Math.log(levelOf({ ...doc, level }) / doc.price) * LEVEL_PULL
      : (base - doc.price) / base * BASE_PULL;
    const newPrice = Math.max(0.0001, roundPrice(doc.price * (1 + momentum + drift + pull)));

    const shock = Math.abs(rawNoise);
    let nextVolState = prevVolState * VOL_CLUSTER_DECAY
      + (baseVol * 0.4 + shock * VOL_SHOCK_GAIN) * (1 - VOL_CLUSTER_DECAY);
    nextVolState = Math.min(Math.max(nextVolState, baseVol * VOL_MIN_MULT), baseVol * VOL_MAX_MULT);

    await db.prices.update({ coin }, { $set: { price: newPrice, momentum, volState: nextVolState, level } });
    prices[coin] = newPrice;
  }

  await db.events.insert({ ts: Date.now(), text: 'Торговый цикл завершён 📈' });
  if (io) io.emit('priceUpdate', prices);

  updatePriceHistory(prices);

  // Сохраняем тик в persistent DB для чарта
  await savePriceHistoryTick(prices);

  await botTick(io, prices);

  let updatedDocs = await db.prices.find({});
  let updatedPrices = {};
  updatedDocs.forEach(d => { updatedPrices[d.coin] = d.price; });

  // Исполняем лимитные ордера по новым котировкам
  const { runMatching } = require('./orders');
  const matched = await runMatching(io, updatedPrices);
  if (matched.fills > 0) {
    updatedDocs   = await db.prices.find({});
    updatedPrices = {};
    updatedDocs.forEach(d => { updatedPrices[d.coin] = d.price; });
  }

  if (io) io.emit('priceUpdate', updatedPrices);

  // Δ1/Δ10/marketCap/volume в списке активов раньше пересчитывались у
  // клиента только при вызове /api/state (по клику игрока) — сама цена уже
  // обновлялась каждый тик через priceUpdate, а Δ так и оставалась
  // «замороженной» до следующего действия игрока. Шлём отдельным событием
  // на каждый тик — так же, как выше price/bank/players.
  if (io) io.emit('marketStats', await getMarketStats());

  // Снимок объёма торгов за этот тик (боты + матчинг лимитных ордеров уже
  // отработали выше) — в скользящее окно последних тиков для списка активов.
  const volumes = require('./volume').rotateTick(coins);
  await require('./marketHistory').recordTick(updatedPrices, volumes);

  await accrueInterest(io, updatedPrices, priceHistory);

  // Оплата от биржи в кассы компаний и дивиденды из них
  const { processCompanies } = require('./companies');
  await processCompanies(io);
  await require('./contracts').processContracts(io);
  await require('./production').processProduction(io);

  // Заставляем резервный фонд МТП после каждого цикла
  if (io) {
    try {
      const exchWallet = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
      const loans = await db.loans.find({ paid: { $ne: true } });
      const totalIssued = loans.reduce((s, l) => s + (l.principal || 0), 0);
      const totalDebt   = loans.reduce((s, l) => s + (l.due    || 0), 0);
      if (exchWallet) io.emit('bankUpdate', { usd: exchWallet.usd || 0, totalIssued, totalDebt });
    } catch (_) {}
  }

  if (io) await emitPlayersUpdate(io, updatedPrices);
}

// Двигает цену после сделки. Саму сделку считать по quoteTrade() ДО вызова.
async function applyTradePressure(coin, amount, action) {
  const doc = await db.prices.findOne({ coin });
  if (!doc) return 0;
  const { endPrice } = quoteTrade(doc, amount, action);
  await db.prices.update({ coin }, { $set: { price: endPrice } });
  return endPrice;
}

module.exports = { tick, applyTradePressure };
