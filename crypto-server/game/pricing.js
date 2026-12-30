/* ===== ВЛИЯНИЕ СДЕЛКИ НА ЦЕНУ =====
 * Цена меняется по экспоненте: покупка q монет умножает её на e^(k·q), продажа
 * делит на столько же. Сделка идёт по средней цене на этом пути, а не по
 * цене «до сделки». Два следствия, ради которых формула именно такая:
 *  • дробление ничего не меняет: 50 мелких покупок стоят столько же, сколько
 *    одна большая;
 *  • купить и сразу продать обратно — всегда убыток на спред и комиссию.
 * Раньше влияние считалось логарифмом от размера сделки, и на активе с малым
 * выпуском можно было купить частями, продать разом и забрать деньги биржи.
 *
 * Те же формулы повторены в public/js/player/core.js для подсказки в форме сделки.
 */
const { DEFAULT_LIQUIDITY } = require('../db');

const TRADE_FEE = 0.004;     // комиссия 0,4% с каждой сделки: и у игроков, и у ботов, и у компаний
const IMPACT = 1.5;          // покупка 1% выпуска поднимает цену примерно на 1.5%
const MIN_PRICE = 0.0001;
const MAX_EXPONENT = 50;     // защита от переполнения, в игре недостижимо

// k для документа из db.prices; 0 — выпуск неизвестен, цена от сделок не зависит
function impactFactor(doc) {
  if (!doc || !(doc.supply > 0)) return 0;
  const liquidity = doc.liquidity > 0 ? doc.liquidity : DEFAULT_LIQUIDITY;
  return IMPACT / (liquidity * doc.supply);
}

// Без округления до «красивых» знаков: на дешёвых монетах оно само двигало бы
// цену сильнее, чем сделка. На экране цена и так форматируется.
function cleanPrice(price) {
  return Number(Math.max(MIN_PRICE, price).toPrecision(12));
}

// Средняя цена сделки и цена после неё (без спреда и комиссии)
function quoteTrade(doc, amount, side) {
  const x = Math.min(impactFactor(doc) * amount, MAX_EXPONENT) * (side === 'buy' ? 1 : -1);
  const factor = x === 0 ? 1 : Math.expm1(x) / x;
  return { avgPrice: doc.price * factor, endPrice: cleanPrice(doc.price * Math.exp(x)) };
}

// Что записать в db.prices после сделки. Обычную монету потом тянет обратно к
// базовой цене, а у токена игрока сделка сдвигает и её: его цену держит только
// спрос. Поэтому за весь тираж биржа не отдаст больше, чем получила при выпуске
function afterTrade(doc, endPrice) {
  return doc.playerToken ? { price: endPrice, basePrice: doc.basePrice * endPrice / doc.price } : { price: endPrice };
}

// Сколько монет можно купить на budget (без спреда и комиссии)
function amountForBudget(doc, budget) {
  const k = impactFactor(doc);
  const flat = budget / doc.price;
  return k > 0 ? Math.log1p(k * flat) / k : flat;
}

// Сколько монет можно продать, чтобы выручка не превысила budget
function amountForProceeds(doc, budget) {
  const k = impactFactor(doc);
  const flat = budget / doc.price;
  if (k === 0) return flat;
  return k * flat >= 1 ? Infinity : -Math.log1p(-k * flat) / k;
}

// Сколько монет можно купить или продать, пока цена не дойдёт до target
function amountToPrice(doc, target, side) {
  const k = impactFactor(doc);
  const distance = Math.log(target / doc.price) * (side === 'buy' ? 1 : -1);
  if (distance < 0) return 0;
  return k > 0 ? distance / k : Infinity;
}

// Продажа «всего»: игрок видит округлённый остаток, и запрошенное количество
// бывает чуть больше настоящего. Лишнее в пределах 0,1% — это округление,
// продаём ровно остаток. Больше остатка функция не разрешает никогда.
function clipToBalance(amount, have) {
  return amount > have && amount <= have * 1.001 ? have : amount;
}

module.exports = { TRADE_FEE, clipToBalance, impactFactor, cleanPrice, quoteTrade, afterTrade, amountForBudget, amountForProceeds, amountToPrice };
