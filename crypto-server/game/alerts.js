/* ===== ОПОВЕЩЕНИЯ О ЦЕНЕ =====
 * Игрок задаёт цену актива, а игра сообщает, когда рынок до неё дойдёт. Куда
 * ждать движения (up — вверх, иначе вниз), видно из цены в момент создания.
 * Оповещение срабатывает один раз и удаляется. Проверяется раз в тик.
 */
const { db } = require('../db');
const { notify } = require('./events');

const MAX_ALERTS = 20; // на игрока

async function listAlerts(username) {
  const alerts = await db.priceAlerts.find({ username }).sort({ createdAt: -1 });
  return alerts.map(({ _id, coin, price, up }) => ({ id: _id, coin, price, up }));
}

async function createAlert(username, rawCoin, rawPrice) {
  const coin  = String(rawCoin || '');
  const price = Number(rawPrice);
  if (!(price > 0) || !Number.isFinite(price)) throw new Error('Укажи цену');
  const doc = await db.prices.findOne({ coin });
  if (!doc) throw new Error('Неизвестная монета');
  if (price === doc.price) throw new Error('Цена и так такая, укажи другую');
  const mine = await db.priceAlerts.find({ username });
  if (mine.some(a => a.coin === coin && a.price === price)) throw new Error('Такое оповещение уже есть');
  if (mine.length >= MAX_ALERTS) throw new Error(`Не больше ${MAX_ALERTS} оповещений, удали лишние`);
  await db.priceAlerts.insert({ username, coin, price, up: price > doc.price, createdAt: Date.now() });
}

async function deleteAlert(username, id) {
  await db.priceAlerts.remove({ _id: String(id), username });
}

async function checkAlerts(io, prices) {
  for (const alert of await db.priceAlerts.find({})) {
    const { _id, username, coin, up } = alert;
    const price = prices[coin];
    if (price == null || (up ? price < alert.price : price > alert.price)) continue;
    await db.priceAlerts.remove({ _id });
    await notify(io, username, `${up ? '📈' : '📉'} Цена ${coin} ${up ? 'поднялась' : 'опустилась'} до $${price} (оповещение на $${alert.price})`, `#/asset/${coin}`);
    if (io) io.toUser(username, 'alertsUpdate');
  }
}

// Актив удалён: ждать больше нечего
async function releaseCoin(coin, io) {
  const alerts = await db.priceAlerts.find({ coin });
  await db.priceAlerts.remove({ coin }, { multi: true });
  for (const username of new Set(alerts.map(a => a.username))) io.toUser(username, 'alertsUpdate');
}

module.exports = { listAlerts, createAlert, deleteAlert, checkAlerts, releaseCoin };
