/* ===== РЫНОК ЗА СУТКИ =====
 *
 * Цены и объёмы торгов кусочками по 5 минут — для колонок «1 ч», «24 ч»,
 * «Объём 24 ч», суточных минимума и максимума, мини-графиков в списке активов. Живёт в памяти: обращаться к
 * истории цен в базе на каждый тик слишком дорого (см. game/marketStats.js).
 * При старте цены восстанавливаются из db.priceHistory, объёмы — из
 * db.volumeHistory, куда каждый кусочек пишется, когда закончился, и при
 * остановке сервера.
 */
const { db, getAllCoins } = require('../db');

const BUCKET_MS = 5 * 60_000;
const HOUR_MS   = 60 * 60_000;
const DAY_MS    = 24 * HOUR_MS;
const SPARK_POINTS = 48;

const priceSeries  = new Map(); // coin → [{ t, p, h, l }] — последняя, наибольшая и наименьшая цена кусочка
const volumeSeries = new Map(); // coin → [{ t, usd }]
let currentBucket  = 0;

const bucketOf = ts => Math.floor(ts / BUCKET_MS) * BUCKET_MS;

function seriesOf(map, coin) {
  if (!map.has(coin)) map.set(coin, []);
  return map.get(coin);
}

// Одну точку старше суток оставляем: от неё считается изменение, если игра стояла
function prune(series, now) {
  while (series.length > 1 && series[1].t <= now - DAY_MS - BUCKET_MS) series.shift();
}

async function loadMarketHistory(now = Date.now()) {
  const [coins, custom, companies, volumes] = await Promise.all([
    getAllCoins(), db.customCoins.find({}), db.companies.find({}),
    db.volumeHistory.find({ t: { $gt: now - DAY_MS } }).sort({ t: 1 }),
  ]);
  // Тикер мог принадлежать удалённой монете — её цены новой не нужны
  const born = Object.fromEntries([...custom, ...companies].map(c => [c.ticker, c.createdAt || 0]));
  await Promise.all(coins.map(async coin => {
    const from = Math.max(now - DAY_MS - BUCKET_MS, born[coin] || 0);
    const rows = await db.priceHistory.raw.aggregate([
      { $match: { coin, ts: { $gte: from } } },
      { $sort: { ts: 1 } },
      { $group: { _id: { $floor: { $divide: ['$ts', BUCKET_MS] } }, p: { $last: '$price' }, h: { $max: '$price' }, l: { $min: '$price' } } },
      { $sort: { _id: 1 } },
    ]).toArray();
    const [older] = await db.priceHistory.find({ coin, ts: { $lt: from, $gte: born[coin] || 0 } }).sort({ ts: -1 }).limit(1);
    priceSeries.set(coin, [
      ...(older ? [{ t: bucketOf(older.ts), p: older.price, h: older.price, l: older.price }] : []),
      ...rows.map(r => ({ t: r._id * BUCKET_MS, p: r.p, h: r.h, l: r.l })),
    ]);
  }));
  for (const v of volumes)
    if (coins.includes(v.coin) && v.t >= (born[v.coin] || 0) - BUCKET_MS) seriesOf(volumeSeries, v.coin).push({ t: v.t, usd: v.usd });
}

// Раз в тик: prices — цены всех монет, volumes — сколько наторговали за тик
async function recordTick(prices, volumes, now = Date.now()) {
  const t = bucketOf(now);
  if (currentBucket && t !== currentBucket) await saveVolumes(currentBucket, now);
  currentBucket = t;

  for (const map of [priceSeries, volumeSeries])
    for (const coin of map.keys()) if (!(coin in prices)) map.delete(coin); // монету удалили

  for (const [coin, price] of Object.entries(prices)) {
    const series = seriesOf(priceSeries, coin);
    const last   = series[series.length - 1];
    if (last && last.t === t) {
      last.p = price;
      last.h = Math.max(last.h, price);
      last.l = Math.min(last.l, price);
    } else series.push({ t, p: price, h: price, l: price });
    prune(series, now);

    if (!(volumes[coin] > 0)) continue;
    const vols    = seriesOf(volumeSeries, coin);
    const lastVol = vols[vols.length - 1];
    if (lastVol && lastVol.t === t) lastVol.usd += volumes[coin]; else vols.push({ t, usd: volumes[coin] });
    while (vols[0].t <= now - DAY_MS) vols.shift();
  }
}

// Кусочек, прерванный перезапуском, пишется дважды — поэтому замена, а не вставка
async function saveVolumes(t = currentBucket, now = Date.now()) {
  for (const [coin, series] of volumeSeries) {
    const v = series.find(x => x.t === t);
    if (v) await db.volumeHistory.update({ coin, t }, { $set: { usd: v.usd } }, { upsert: true });
  }
  await db.volumeHistory.remove({ t: { $lte: now - DAY_MS } }, { multi: true });
}

// Изменение цены в процентах; null, если монета моложе этого срока
function changeOver(coin, ms, price, now = Date.now()) {
  const old = (priceSeries.get(coin) || []).findLast(x => x.t <= now - ms);
  return old && old.p > 0 ? (price - old.p) / old.p * 100 : null;
}

function volume24(coin, now = Date.now()) {
  return (volumeSeries.get(coin) || []).reduce((sum, v) => sum + (v.t > now - DAY_MS ? v.usd : 0), 0);
}

// Наибольшая и наименьшая цена за сутки
function range24(coin, price, now = Date.now()) {
  let high = price, low = price;
  for (const x of priceSeries.get(coin) || []) {
    if (x.t <= now - DAY_MS) continue;
    high = Math.max(high, x.h);
    low  = Math.min(low, x.l);
  }
  return { high, low };
}

// Средняя цена за сутки; null, если истории нет
function averagePrice24(coin, now = Date.now()) {
  const points = (priceSeries.get(coin) || []).filter(x => x.t > now - DAY_MS);
  return points.length ? points.reduce((sum, x) => sum + x.p, 0) / points.length : null;
}

// ── График на странице актива ────────────────────────────────────────────────
// Период → шаг свечи; шаг подобран так, чтобы на экране было 200–400 свечей
const MINUTE = 60_000;
const CHART_RANGES = {
  '1h':  { span: HOUR_MS,     step: 15_000 },
  '6h':  { span: 6 * HOUR_MS, step: MINUTE },
  '24h': { span: DAY_MS,      step: 5 * MINUTE },
  '7d':  { span: 7 * DAY_MS,  step: 30 * MINUTE },
};
const ALL_STEPS = [MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR_MS, 4 * HOUR_MS, 12 * HOUR_MS, DAY_MS];

// { step, bars: [[время, открытие, максимум, минимум, закрытие], …] }
async function getCandles(coin, range, now = Date.now()) {
  // Тикер мог принадлежать удалённой монете — её цены новой не нужны
  const doc  = await db.customCoins.findOne({ ticker: coin }) || await db.companies.findOne({ ticker: coin });
  const born = (doc && doc.createdAt) || 0;
  let from, step;
  if (CHART_RANGES[range]) {
    step = CHART_RANGES[range].step;
    from = now - CHART_RANGES[range].span;
  } else {
    const [first] = await db.priceHistory.find({ coin, ts: { $gte: born } }).sort({ ts: 1 }).limit(1);
    from = first ? first.ts : now;
    step = ALL_STEPS.find(s => (now - from) / s <= 400) || 7 * DAY_MS;
  }
  const rows = await db.priceHistory.raw.aggregate([
    { $match: { coin, ts: { $gte: Math.max(born, Math.floor(from / step) * step) } } },
    { $sort: { ts: 1 } },
    { $group: {
      _id: { $floor: { $divide: ['$ts', step] } },
      o: { $first: '$price' }, h: { $max: '$price' }, l: { $min: '$price' }, c: { $last: '$price' },
    } },
    { $sort: { _id: 1 } },
  ]).toArray();
  return { step, bars: rows.map(r => [r._id * step, r.o, r.h, r.l, r.c]) };
}

// Мини-график за сутки: каждые полчаса одна точка
function sparkline(coin, now = Date.now()) {
  const series = priceSeries.get(coin) || [];
  const points = [];
  for (let i = SPARK_POINTS - 1; i >= 0; i--) {
    const point = series.findLast(x => x.t <= now - i * DAY_MS / SPARK_POINTS);
    if (point) points.push(Number(point.p.toPrecision(6)));
  }
  return points;
}

function allSparklines() {
  return Object.fromEntries([...priceSeries.keys()].map(coin => [coin, sparkline(coin)]));
}

module.exports = { loadMarketHistory, recordTick, saveVolumes, changeOver, volume24, range24, averagePrice24, getCandles, allSparklines, HOUR_MS, DAY_MS };
