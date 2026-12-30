/* ===== ЛЕНТА СОБЫТИЙ И ЛИЧНЫЕ УВЕДОМЛЕНИЯ =====
 *
 * postEvent      — общая лента, её видят все;
 * postAdminEvent — действия ГМа: видны только в админке. В текстах бывают
 *                  базовая цена и прочие настройки, игрокам их знать нельзя;
 * notify         — личное уведомление одному игроку (колокольчик). Только важное:
 *                  деньги, долг, исполненный ордер, контракты, цена. Хранится
 *                  в базе, поэтому дождётся игрока, даже если он не в игре.
 */
const { db } = require('../db');

async function postEvent(io, text) {
  const ev = { ts: Date.now(), text };
  await db.events.insert(ev);
  if (io) io.emit('newEvent', ev);
}

async function postAdminEvent(io, text) {
  const ev = { ts: Date.now(), text, admin: true };
  await db.events.insert(ev);
  if (io) io.toAdmins('newEvent', ev);
}

// link — адрес экрана, который откроется по нажатию
async function notify(io, username, text, link) {
  const { _id, ...note } = await db.notifications.insert({ username, ts: Date.now(), text, link, read: false });
  if (io) io.toUser(username, 'notification', note);
}

// Владельцам компаний. Биржа и уже удалённые компании пропускаются.
async function notifyOwners(io, tickers, text, link) {
  const companies = await db.companies.find({ ticker: { $in: tickers } });
  for (const username of new Set(companies.map(c => c.ownerNation))) await notify(io, username, text, link);
}

module.exports = { postEvent, postAdminEvent, notify, notifyOwners };
