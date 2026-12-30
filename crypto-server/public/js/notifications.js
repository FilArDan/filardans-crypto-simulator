/* ===== КОЛОКОЛЬЧИК =====
 * Личные уведомления (их присылает сервер, см. game/events.js#notify) и
 * оповещения о цене, которые игрок ставит у актива. И те и другие хранятся на
 * сервере, поэтому одинаковы на всех устройствах. Подключается до app.js и
 * пользуется его функциями (api, prices, fmtRef…) уже после запуска.
 */
const NOTIF_LIMIT = 50;
const TOAST_MS    = 7000;
let notifications = []; // от новых к старым: { ts, text, link, read }
let priceAlerts   = []; // { id, coin, price, up }
let notifTab      = 'news';

const notifPanel = document.getElementById('notifPanel');
const isNotifPanelOpen = () => !notifPanel.classList.contains('hidden');

async function loadNotifications() {
  const res = await api('GET', '/api/notifications');
  if (res.error) return;
  notifications = res.notifications;
  setAlerts(res.alerts);
  renderNotifications();
}

function setAlerts(list) {
  priceAlerts = list;
  if (isNotifPanelOpen()) renderNotifPanel();
  renderAlertButton();
  renderAlertDialog();
}

function renderNotifications() {
  const badge = document.getElementById('notifBadge');
  const unread = notifications.filter(n => !n.read).length;
  badge.classList.toggle('hidden', !unread);
  badge.textContent = unread > 9 ? '9+' : unread;
  if (isNotifPanelOpen()) renderNotifPanel();
}

function onNotification(note) {
  notifications = [note, ...notifications].slice(0, NOTIF_LIMIT);
  renderNotifications();
  if (!isNotifPanelOpen()) showToast(note);
}

// ── Панель ───────────────────────────────────────────────────────────────────
function notifItemHtml(n) {
  const time = new Date(n.ts).toLocaleString(LOCALE, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `<a class="feed-item${n.read ? '' : ' unread'}" href="${escapeAttr(n.link || '#/cex')}"><span>${escapeAttr(n.text)}</span><span class="feed-time">${time}</span></a>`;
}

const alertCondition = a => `${a.up ? '↑' : '↓'} ${fmtRef(a.price, alertDecimals(a.price))}`;
// Своя цена может быть точнее обычной: 0.08125 нельзя показать как 0.0813
const alertDecimals = price => Math.min(8, Math.max(priceDecimals(price), (String(price).split('.')[1] || '').length));
const alertRowHtml = (a, name) => `<div class="feed-item alert-row">${name}
  <button type="button" class="alert-del" data-alert-del="${a.id}" aria-label="Удалить оповещение">✕</button></div>`;

function renderNotifPanel() {
  const news = notifTab === 'news';
  notifPanel.querySelectorAll('[data-notif-tab]').forEach(b => b.classList.toggle('on', b.dataset.notifTab === notifTab));
  document.getElementById('notifClearBtn').classList.toggle('hidden', !news || !notifications.length);
  document.getElementById('notifList').innerHTML = news
    ? notifications.map(notifItemHtml).join('') || '<div class="notif-empty">Уведомлений пока нет</div>'
    : priceAlerts.map(a => alertRowHtml(a, `<a href="${assetRoute(a.coin)}"><b>${escapeAttr(a.coin)}</b></a><span>${alertCondition(a)}</span>`)).join('')
      || '<div class="notif-empty">Оповещений нет. Чтобы добавить, нажмите на колокольчик рядом с названием актива.</div>';
}

function toggleNotifPanel(open = !isNotifPanelOpen()) {
  if (open === isNotifPanelOpen()) return;
  notifPanel.classList.toggle('hidden', !open);
  if (open) {
    toggleUserMenu(false);
    document.getElementById('toasts').replaceChildren();
    renderNotifications();
  }
  // Открыл — значит прочитал. Точки у новых видны, пока панель не закроют.
  else if (notifications.some(n => !n.read)) {
    notifications.forEach(n => { n.read = true; });
    renderNotifications();
    api('POST', '/api/notifications/read').catch(() => {});
  }
}

document.getElementById('notifBtn').addEventListener('click', e => { e.stopPropagation(); toggleNotifPanel(); });
notifPanel.addEventListener('click', e => {
  e.stopPropagation();
  const tab = e.target.closest('[data-notif-tab]');
  if (tab) { notifTab = tab.dataset.notifTab; renderNotifPanel(); }
  if (e.target.closest('a')) toggleNotifPanel(false);
});
document.getElementById('notifClearBtn').addEventListener('click', async () => {
  const res = await api('DELETE', '/api/notifications');
  if (res.error) return;
  notifications = [];
  renderNotifications();
});

// ── Всплывающее сообщение ────────────────────────────────────────────────────
function showToast(note) {
  const box = document.getElementById('toasts');
  const toast = document.createElement('a');
  toast.className = 'toast';
  toast.href = note.link || '#/cex';
  toast.textContent = note.text;
  toast.addEventListener('click', () => toast.remove());
  box.prepend(toast);
  while (box.children.length > 3) box.lastChild.remove();
  setTimeout(() => toast.remove(), TOAST_MS);
}

// ── Оповещения о цене ────────────────────────────────────────────────────────
const alertDialog = document.getElementById('alertDialog');
const alertInput  = document.getElementById('alertPrice');
let alertCoin = null;

function openAlertDialog(coin) {
  alertCoin = coin;
  alertInput.value = '';
  document.getElementById('alertError').textContent = '';
  document.getElementById('alertTitle').textContent = `Оповещение о цене ${coin}`;
  renderAlertDialog();
  alertDialog.showModal();
}

// Вызывается и при каждой новой цене, поэтому поле ввода не трогает
function renderAlertDialog() {
  if (!alertCoin) return;
  const now = prices[alertCoin] || 0, target = parseFloat(alertInput.value);
  document.getElementById('alertNow').textContent = fmtRef(now, priceDecimals(now));
  const change = now > 0 ? (target / now - 1) * 100 : 0;
  document.getElementById('alertHint').textContent = !(target > 0) || !change ? 'Сработает один раз, когда цена дойдёт до указанной.'
    : `Сообщим, когда цена ${change > 0 ? 'поднимется' : 'опустится'} на ${fmt(Math.abs(change), 1)}%`;
  setHtml('alertList', priceAlerts.filter(a => a.coin === alertCoin).map(a => alertRowHtml(a, `<span>${alertCondition(a)}</span>`)).join(''));
}

// Колокольчик на странице актива горит, если у него есть оповещения
function renderAlertButton() {
  const btn = document.getElementById('assetAlert');
  btn.dataset.alert = currentAsset || '';
  btn.classList.toggle('on', priceAlerts.some(a => a.coin === currentAsset));
}

document.addEventListener('click', e => {
  const open = e.target.closest('[data-alert]');
  if (open) openAlertDialog(open.dataset.alert);
});
alertInput.addEventListener('input', renderAlertDialog);
alertDialog.addEventListener('close', () => { alertCoin = null; });
alertDialog.addEventListener('click', e => {
  const pct = e.target.closest('[data-alert-pct]')?.dataset.alertPct;
  if (!pct) return;
  alertInput.value = Number(((prices[alertCoin] || 0) * (1 + pct / 100)).toPrecision(5));
  renderAlertDialog();
});
for (const box of [alertDialog, notifPanel]) box.addEventListener('click', async e => {
  const id = e.target.closest('[data-alert-del]')?.dataset.alertDel;
  if (!id) return;
  const res = await api('DELETE', '/api/alerts/' + encodeURIComponent(id));
  if (res.alerts) setAlerts(res.alerts);
});
document.getElementById('alertForm').addEventListener('submit', async e => {
  e.preventDefault();
  const err = document.getElementById('alertError'), btn = e.submitter;
  err.textContent = '';
  if (btn) btn.disabled = true;
  try {
    const res = await api('POST', '/api/alerts', { coin: alertCoin, price: alertInput.value });
    if (res.error) { err.textContent = res.error; return; }
    alertInput.value = '';
    setAlerts(res.alerts);
  } catch (_) {
    err.textContent = 'Нет связи с сервером';
  } finally {
    if (btn) btn.disabled = false;
  }
});
