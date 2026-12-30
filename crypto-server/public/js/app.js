const socket = io();
let myUsername = '';
let myProfile = { displayName: '', avatarUrl: null, uiMode: 'full' };
let prices = {};
let currentCoins = [];
let marketStats = {}; // ticker -> { marketCap, change1h, change24h, volume24, holders, icon, … } (game/marketStats.js) — из /api/state и сокета marketStats
let ammEnabled = false; // AMM (альтернативный рынок) — ГМ может отключить целиком, тогда вкладка скрыта
let ammPools   = [];

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ── Сортировка списка активов ─────────────────────────────────────────────────
let assetSortKey = 'marketCap';
let assetSortDir = -1; // 1 = по возрастанию, -1 = по убыванию

let lastPlayers   = null;
let lastWallet    = null;
let lastDebt      = 0;
let lastCompanies = [];
let lastUnions    = [];
// Полная классификация тикеров (не только тех, что доступны игроку) — нужна,
// чтобы верно исключить из «Акций» компании, к которым у игрока нет
// доступа (иначе они по ошибке попали бы в общий список).
let allCompanyTickers = [];
let resources = {}; // тикер ресурса → { name, unit }

// ── Рынки и навигация по активам ─────────────────────────────────────────────
// «Рынок» — чисто клиентская группировка тикеров: токены, акции
// (все доступные игроку компании), ресурсы и по одному разделу на каждый союз, в
// котором состоит игрок (компании, вынесенные на этот союз — у самого союза
// своего тикера/токена нет, это просто группа доступа). Сервер уже
// фильтрует companies/unions по доступу конкретного игрока — здесь просто
// раскладываем то, что он и так видит, по вкладкам.
let currentMarket = 'TOKENS';
let currentAsset  = null;
let currentCompany = null; // тикер компании, чья страница открыта

// Избранное хранится в этом браузере, у каждого игрока своё
let favorites = new Set();
function loadFavorites() {
  try { favorites = new Set(JSON.parse(localStorage.getItem(`favorites:${myUsername}`)) || []); } catch (_) { favorites = new Set(); }
}
function toggleFavorite(ticker) {
  if (!favorites.delete(ticker)) favorites.add(ticker);
  try { localStorage.setItem(`favorites:${myUsername}`, JSON.stringify([...favorites])); } catch (_) {}
  renderMarketNav();
  renderAssetList();
}

// Местная валюта государства — чисто отображаемый «скин»: внутри всё считается
// в общем расчётном юните, здесь только конвертация для показа игроку.
let myCurrency = { code: 'USC', name: 'Единый кредит', symbol: 'USC ', rate: 1 };
function toLocal(refAmount) { return (Number(refAmount) || 0) / (myCurrency.rate || 1); }
function fmtLocal(refAmount, dec = 2) { return myCurrency.symbol + fmt(toLocal(refAmount), dec); }

// Главная референсная валюта — «Единый кредит» (United Standardised Credit,
// USC): тот самый общий расчётный юнит, в котором всё считается на бэкенде.
const REF_SYMBOL = 'USC ';
function fmtRef(refAmount, dec = 2) { return REF_SYMBOL + fmt(refAmount, dec); }

// Компактная запись больших чисел (тыс./млн/млрд/трлн) — для Market Cap:
// с ростом кастомных монет и компаний цельные суммы (десятки миллиардов
// с разрядами) в списке активов трудно читать на глаз.
function fmtCompact(n) {
  const v = Number(n) || 0;
  const sign = v < 0 ? '-' : '';
  const abs = Math.abs(v);
  const units = [[1e12, 'трлн'], [1e9, 'млрд'], [1e6, 'млн'], [1e3, 'тыс']];
  for (const [div, suf] of units) {
    if (abs >= div) {
      const rounded = Math.round((abs / div) * 100) / 100; // до 2 знаков, без хвостовых нулей
      return `${sign}${rounded.toLocaleString(LOCALE, { maximumFractionDigits: 2 })} ${suf}`;
    }
  }
  return sign + fmt(abs, 0);
}
function fmtCompactRef(refAmount) { return REF_SYMBOL + fmtCompact(refAmount); }

// Средства, зарезервированные под лимитные ордера (в кошельке их уже нет)
let lastLockedUsd   = 0;
let lastLockedCoins = {};

// ── Константы торговли (должны совпадать с game.js на сервере) ────────────────
const TRADE_FEE     = 0.004;   // 0.4% комиссия
const DEFAULT_SPREAD = 0.0015; // дефолт для активов без своего спреда (см. spreads)
let spreads = {}; // per-актив спред, задаётся ГМом точечно — приходит в /api/state
// Влияние объёма на цену: те же формулы, что на сервере (game/pricing.js).
// Сделка идёт по средней цене на пути от текущей до новой.
let priceImpacts = {};
function tradeUsdForQty(coin, action, qty) {
  const sign = action === 'buy' ? 1 : -1;
  const x    = (priceImpacts[coin] || 0) * qty * sign;
  const avg  = (prices[coin] || 0) * (x === 0 ? 1 : Math.expm1(x) / x);
  return qty * avg * (1 + sign * spreadFor(coin)) * (1 + sign * TRADE_FEE);
}
// Обратная задача. Infinity — такую сумму за продажу не выручить никаким объёмом.
function tradeQtyForUsd(coin, action, usd) {
  const sign = action === 'buy' ? 1 : -1;
  const k    = priceImpacts[coin] || 0;
  const flat = usd / ((prices[coin] || 0) * (1 + sign * spreadFor(coin)) * (1 + sign * TRADE_FEE));
  if (k === 0) return flat;
  return sign * k * flat <= -1 ? Infinity : sign * Math.log1p(sign * k * flat) / k;
}
// Чуть меньше расчётного: иначе «на все деньги» не проходило бы из-за округления
const TRADE_ROUNDING = 1 - 1e-9;
function impactNote(coin, action, qty) {
  const pct = Math.expm1((priceImpacts[coin] || 0) * qty * (action === 'buy' ? 1 : -1)) * 100;
  return Math.abs(pct) < 0.1 ? '' : `, цена сдвинется на ${pct > 0 ? '+' : ''}${fmt(pct, 1)}%`;
}
function spreadFor(coin) { return spreads[coin] > 0 ? spreads[coin] : DEFAULT_SPREAD; }

async function api(method, path, body) {
  const r = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  return r.json();
}

function fmt(n, dec = 2) {
  return Number(n || 0).toLocaleString(LOCALE, { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

function showApp(username, profile) {
  myUsername = username;
  myProfile = {
    displayName: (profile && profile.displayName) || username,
    avatarUrl:   (profile && profile.avatarUrl) || null,
    uiMode:      (profile && profile.uiMode === 'simple') ? 'simple' : 'full',
  };
  loadFavorites();
  loadSparklines();
  renderProfileChip();
  document.getElementById('loginScreen').classList.add('hidden');
  document.getElementById('appScreen').classList.remove('hidden');
  initChart();
  leaveLoginRoute();
  applyRoute();
  const stateLoaded = loadState().then(() => { loadOrders(); });
  // loadAmmPools тоже определяет, показывать ли вкладку "AMM" в сайдбаре
  Promise.allSettled([stateLoaded, loadAmmPools()]).then(() => {
    routerReady = true;
    if (routePending) applyRoute();
  });
}

// ── АДРЕСА ЭКРАНОВ ───────────────────────────────────────────────────────────
// У каждого раздела и актива свой адрес в хэше: #/cex, #/treemap, #/dex,
// #/bank, #/companies, #/companies/contracts, #/company/AMD, #/profile, #/asset/ETH. Адрес — единственный источник правды:
// кнопки только меняют его через navigate(), а экран переключает applyRoute().
// Поэтому работают «Назад»/«Вперёд», обновление страницы, ссылки и вкладки.
// Именно хэш, а не отдельные страницы: сокет и загруженные данные не теряются.
// Новые монеты получают адрес сами — тикер проверяется по currentCoins.
const TAB_SLUGS = { trading: 'cex', treemap: 'treemap', amm: 'dex', bank: 'bank', companies: 'companies' };
const APP_TITLE = document.title;
let routerReady  = false; // список монет и настройки DEX уже загружены
let routePending = false; // текущему адресу нужны данные, которых ещё нет
let routeBeforeProfile = null;

function tabRoute(tab)      { return '#/' + (TAB_SLUGS[tab] || TAB_SLUGS.trading); }
function assetRoute(ticker) { return '#/asset/' + encodeURIComponent(ticker); }
function companyRoute(ticker) { return '#/company/' + encodeURIComponent(ticker); }

function parseRoute(hash) {
  const [section, arg] = String(hash || '').replace(/^#\/?/, '').split('/');
  if (section === 'profile') return { view: 'profile' };
  if ((section === 'asset' || section === 'company') && arg) {
    try { return { view: section, ticker: decodeURIComponent(arg).toUpperCase() }; } catch (_) { return null; }
  }
  const tab = Object.keys(TAB_SLUGS).find(t => TAB_SLUGS[t] === section);
  return tab ? { view: 'tab', tab, pane: arg } : null;
}

function navigate(route) {
  if (location.hash === route) applyRoute();
  else location.hash = route; // дальше сработает hashchange
  window.scrollTo(0, 0);
}

// Заменяет адрес без новой записи в истории — чтобы «Назад» не возвращал
// на несуществующую монету или отключённый раздел.
function redirect(route) {
  history.replaceState(null, '', route);
  applyRoute();
}

function savedTab() {
  try {
    const tab = localStorage.getItem('playerActiveTab');
    if (TAB_SLUGS[tab]) return tab;
  } catch (_) {}
  return 'trading';
}

// Экран входа живёт на #/login. Адрес, с которого сюда попали (например,
// ссылка на монету), запоминаем и открываем после входа. sessionStorage —
// чтобы он пережил обновление страницы.
const LOGIN_ROUTE = '#/login';
const AFTER_LOGIN_KEY = 'routeAfterLogin';
let loginShown = false; // проверка сессии прошла, игрок не вошёл

// Регистрация — #/register, а в ссылке-приглашении сразу и код: #/register/ABCD-EFGH
function isAuthRoute(hash) { return /^#\/(login|register)(\/|$)/.test(hash); }

function showLoginRoute() {
  if (!loginShown) loadRegistrationStatus();
  loginShown = true;
  if (!isAuthRoute(location.hash)) {
    if (parseRoute(location.hash)) {
      try { sessionStorage.setItem(AFTER_LOGIN_KEY, location.hash); } catch (_) {}
    }
    history.replaceState(null, '', LOGIN_ROUTE);
  }
  renderAuthForm();
}

function renderAuthForm() {
  const [, section, code] = location.hash.split('/');
  const registering = section === 'register';
  document.getElementById('loginForm').classList.toggle('hidden', registering);
  document.getElementById('registerForm').classList.toggle('hidden', !registering);
  if (registering && code) {
    try { document.getElementById('regCode').value = decodeURIComponent(code).slice(0, 16); } catch (_) {}
  }
}

async function loadRegistrationStatus() {
  const res = await api('GET', '/auth/registration').catch(() => null);
  if (!res || res.error) return;
  document.getElementById('registerLinkRow').classList.toggle('hidden', !res.enabled);
  document.getElementById('registerBtn').disabled = !res.enabled;
  if (!res.enabled) document.getElementById('registerError').textContent = 'Регистрация сейчас закрыта';
}

function leaveLoginRoute() {
  loginShown = false;
  let saved = null;
  try {
    saved = sessionStorage.getItem(AFTER_LOGIN_KEY);
    sessionStorage.removeItem(AFTER_LOGIN_KEY);
  } catch (_) {}
  if (!isAuthRoute(location.hash)) return;
  history.replaceState(null, '', parseRoute(saved) ? saved : tabRoute(savedTab()));
}

function applyRoute() {
  if (!myUsername) { if (loginShown) showLoginRoute(); return; }
  const route = parseRoute(location.hash);
  if (!route) { redirect(tabRoute(savedTab())); return; }

  const needsData = route.view === 'asset' || route.view === 'company' || route.tab === 'amm' || route.tab === 'treemap';
  routePending = needsData && !routerReady;
  if (routePending) { hideViews(); return; }

  if (route.view === 'profile') {
    openProfile();
  } else if (route.view === 'asset') {
    if (!currentCoins.length) { showTab('trading'); return; } // список не загрузился — адрес не теряем
    if (!currentCoins.includes(route.ticker)) { redirect(tabRoute('trading')); return; }
    openAsset(route.ticker);
  } else if (route.view === 'company') {
    if (!lastCompanies.some(c => c.ticker === route.ticker)) { redirect(tabRoute('companies')); return; }
    openCompany(route.ticker);
  } else {
    if (route.tab === 'amm' && !ammEnabled) { redirect(tabRoute('trading')); return; }
    showTab(route.tab, route.pane);
  }
  if (route.view !== 'profile') routeBeforeProfile = location.hash;
  updateTitle();
}

function updateTitle() {
  if (!currentAsset) { document.title = APP_TITLE; return; }
  const price = prices[currentAsset] || 0;
  document.title = `${currentAsset} ${fmt(price, price < 1 ? 4 : 2)} — Mothership Crypto`;
}

window.addEventListener('hashchange', applyRoute);
// Обычная ссылка меняет адрес сама, а экран остался бы прокрученным, как был
document.addEventListener('click', e => { if (e.target.closest('a[href^="#/"]')) window.scrollTo(0, 0); });

// ── ПРОФИЛЬ (отображаемое имя, аватарка, режим интерфейса) ───────────────────
function initials(name) {
  return String(name || '').trim().slice(0, 2).toUpperCase() || '?';
}

function renderAvatarInto(imgEl, fallbackEl, avatarUrl, name) {
  if (!imgEl || !fallbackEl) return;
  if (avatarUrl) {
    imgEl.src = avatarUrl;
    imgEl.hidden = false;
    fallbackEl.hidden = true;
  } else {
    imgEl.hidden = true;
    fallbackEl.hidden = false;
    fallbackEl.textContent = initials(name);
  }
}

function renderProfileChip() {
  const nameEl = document.getElementById('playerName');
  if (nameEl) nameEl.textContent = myProfile.displayName;
  renderAvatarInto(
    document.getElementById('profileAvatar'),
    document.getElementById('profileAvatarFallback'),
    myProfile.avatarUrl, myProfile.displayName
  );
}

function renderProfileView() {
  const nameInput = document.getElementById('displayNameInput');
  if (nameInput) nameInput.value = myProfile.displayName;
  renderAvatarInto(
    document.getElementById('profileViewAvatar'),
    document.getElementById('profileViewAvatarFallback'),
    myProfile.avatarUrl, myProfile.displayName
  );
  document.getElementById('profileViewName').textContent  = myProfile.displayName;
  document.getElementById('profileViewLogin').textContent = `Логин: ${myUsername}`;
  document.querySelectorAll('.ui-mode-btn').forEach(b =>
    b.classList.toggle('on', b.dataset.mode === myProfile.uiMode));
}

// ── БОКОВОЕ МЕНЮ ИГРОКА (Трейдинг / Треймап / Банк) ──────────────────────────
// Раньше был единственный «домашний» экран (homeView/simpleView в
// зависимости от режима интерфейса) плюс отдельные страницы (актив/профиль).
// Теперь верхнеуровневых вкладок три — переводы/кредиты переехали в «Банк»,
// добавилась «Треймап» — переключение между ними работает так же, как
// homeView/simpleView раньше: просто показать/скрыть нужный div.
let currentTab = 'trading';

const VIEW_IDS = ['homeView', 'simpleView', 'bankView', 'treemapView', 'ammView', 'companiesView', 'companyView', 'assetView', 'profileView'];

function hideViews() {
  VIEW_IDS.forEach(id => document.getElementById(id)?.classList.add('hidden'));
  currentAsset = null;
  currentCompany = null;
  toggleTradeSheet(false);
}

function showView(id) {
  hideViews();
  document.getElementById(id)?.classList.remove('hidden');
  placeStats(id === 'homeView');
}

// Баланс один на всю игру: на главной он в карточке, в других разделах — строкой
function placeStats(home) {
  document.getElementById(home ? 'statsHome' : 'statsStrip').append(document.getElementById('stats'));
}

function setActiveTab(tab) {
  currentTab = tab;
  document.querySelectorAll('#playerSidebar .side-link').forEach(l =>
    l.classList.toggle('active', l.dataset.tab === tab));
}

// Только показывает экран. Чтобы перейти на вкладку, нужен navigate().
function showTab(tab, pane) {
  const simple = myProfile.uiMode === 'simple';
  showView({ bank: 'bankView', treemap: 'treemapView', amm: 'ammView', companies: 'companiesView' }[tab] || (simple ? 'simpleView' : 'homeView'));
  setActiveTab(tab);
  renderSimpleAssetList();
  if (tab === 'treemap') renderPlayerTreemap();
  if (tab === 'amm') { renderDex(); loadDexChart(); loadAmmPools(); }
  if (tab === 'companies') { showCompaniesPane(pane); refreshCompanies(); }
  if (tab === 'bank') renderBank();

  try { localStorage.setItem('playerActiveTab', tab); } catch (_) {}
}

document.querySelectorAll('#playerSidebar .side-link').forEach(btn => {
  btn.addEventListener('click', () => navigate(tabRoute(btn.dataset.tab)));
});

function openProfile() {
  renderProfileView();
  document.getElementById('profileNameDone').textContent = '';
  showView('profileView');
}

document.getElementById('profileBtn')?.addEventListener('click', () => navigate('#/profile'));
document.getElementById('profileBackBtn')?.addEventListener('click', () =>
  navigate(routeBeforeProfile || tabRoute(currentTab)));

document.getElementById('profileNameForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const err = document.getElementById('profileNameError');
  const done = document.getElementById('profileNameDone');
  err.textContent = done.textContent = '';
  const displayName = document.getElementById('displayNameInput').value.trim();
  const res = await api('POST', '/api/profile', { displayName });
  if (res.error) { err.textContent = res.error; return; }
  myProfile.displayName = res.displayName;
  done.textContent = 'Имя сохранено';
  renderProfileChip();
  renderProfileView();
});

document.getElementById('avatarInput')?.addEventListener('change', async e => {
  const err = document.getElementById('avatarError');
  err.textContent = '';
  const file = e.target.files[0];
  if (!file) return;
  const form = new FormData();
  form.append('avatar', file);
  const r = await fetch('/api/profile/avatar', { method: 'POST', body: form });
  const res = await r.json();
  e.target.value = '';
  if (res.error) { err.textContent = res.error; return; }
  myProfile.avatarUrl = res.avatarUrl;
  renderProfileChip();
  renderProfileView();
});

document.querySelectorAll('.ui-mode-btn').forEach(btn => {
  btn.addEventListener('click', async () => {
    const mode = btn.dataset.mode;
    if (mode === myProfile.uiMode) return;
    const res = await api('POST', '/api/profile', { uiMode: mode });
    if (res.error) return;
    myProfile.uiMode = res.uiMode;
    renderProfileView(); // меняется только раздел «Рынок», из профиля не уходим
  });
});

// ── УВЕДОМЛЕНИЯ ───────────────────────────────────────────────────────────────
// Персональная лента: те же события общего фида (ts+text), отфильтрованные по
// упоминанию моего логина — своя сделка/перевод/кредит/дефолт и т.п. Хранится
// только в памяти вкладки (сбрасывается перезагрузкой/логаутом), т.к. это
// уведомление о недавней активности, а не постоянный журнал.
let myNotifications = [];
let notifSeeded = false;
const notifSeenKeys = new Set();

function isMyNotification(text) {
  if (!myUsername || !text) return false;
  // Сравниваем целыми словами (юникод-safe разбивка), а не подстрокой —
  // иначе логин одного игрока мог бы случайно совпасть с частью чужого текста.
  return text.split(/[^\p{L}\p{N}_]+/u).includes(myUsername);
}

function notifKey(ev) { return ev.ts + '|' + ev.text; }

function seedNotifications(events) {
  if (notifSeeded || !Array.isArray(events)) return;
  notifSeeded = true;
  events.forEach(ev => { // приходит отсортированным от новых к старым
    if (!isMyNotification(ev.text)) return;
    const key = notifKey(ev);
    if (notifSeenKeys.has(key)) return;
    notifSeenKeys.add(key);
    myNotifications.push(ev);
  });
  renderNotifBadge();
}

function addNotification(ev) {
  if (!isMyNotification(ev.text)) return;
  const key = notifKey(ev);
  if (notifSeenKeys.has(key)) return;
  notifSeenKeys.add(key);
  myNotifications.unshift(ev);
  if (myNotifications.length > 100) myNotifications.length = 100;
  renderNotifBadge();

  const panel = document.getElementById('notifPanel');
  const list  = document.getElementById('notifList');
  if (panel && list && !panel.classList.contains('hidden')) {
    // Точечная вставка вместо renderNotifList() — не сбрасывает скролл,
    // если ГМ в этот момент листает более старые уведомления.
    if (list.querySelector('.notif-empty')) list.innerHTML = '';
    list.insertAdjacentHTML('afterbegin', notifItemHtml(ev));
  }
}

function notifItemHtml(ev) {
  const t = new Date(ev.ts);
  const time = t.toLocaleString(LOCALE, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `<div class="feed-item"><span>${escapeAttr(ev.text)}</span><span class="feed-time">${time}</span></div>`;
}

function renderNotifBadge() {
  const badge = document.getElementById('notifBadge');
  if (!badge) return;
  const n = myNotifications.length;
  badge.classList.toggle('hidden', n === 0);
  badge.textContent = n > 5 ? '5+' : String(n);
}

function renderNotifList() {
  const list = document.getElementById('notifList');
  if (!list) return;
  if (!myNotifications.length) {
    list.innerHTML = '<div class="notif-empty">Уведомлений пока нет</div>';
    return;
  }
  list.innerHTML = myNotifications.map(notifItemHtml).join('');
}

function toggleNotifPanel(forceOpen) {
  const panel = document.getElementById('notifPanel');
  if (!panel) return;
  const willOpen = forceOpen !== undefined ? forceOpen : panel.classList.contains('hidden');
  panel.classList.toggle('hidden', !willOpen);
  if (willOpen) { renderNotifList(); toggleUserMenu(false); }
}

document.getElementById('notifBtn')?.addEventListener('click', e => {
  e.stopPropagation();
  toggleNotifPanel();
});
document.getElementById('notifClearBtn')?.addEventListener('click', e => {
  e.stopPropagation();
  myNotifications = [];
  notifSeenKeys.clear();
  renderNotifBadge();
  renderNotifList();
});
document.getElementById('notifPanel')?.addEventListener('click', e => e.stopPropagation());
document.addEventListener('click', () => { toggleNotifPanel(false); toggleUserMenu(false); });

// ── МЕНЮ ИГРОКА ──────────────────────────────────────────────────────────────
function toggleUserMenu(open) {
  const menu = document.getElementById('userMenu');
  const show = open !== undefined ? open : menu.classList.contains('hidden');
  menu.classList.toggle('hidden', !show);
  document.getElementById('userMenuBtn').setAttribute('aria-expanded', String(show));
  if (show) toggleNotifPanel(false);
}
document.getElementById('userMenuBtn').addEventListener('click', e => { e.stopPropagation(); toggleUserMenu(); });
document.getElementById('userMenu').addEventListener('click', e => { if (!e.target.closest('#profileBtn')) e.stopPropagation(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') { toggleUserMenu(false); toggleNotifPanel(false); } });

// ── РЕНДЕР ────────────────────────────────────────────────────────────────────
function renderTicker(p, prev) {
  prices = p;
  const el = document.getElementById('ticker');
  if (!el) return;
  el.innerHTML = Object.entries(p).map(([coin, price]) => {
    const dec = price < 1 ? 4 : 2;
    const dir = prev && prev[coin] != null
      ? (price > prev[coin] ? 'up' : price < prev[coin] ? 'dn' : '')
      : '';
    return `<div class="tick ${dir}"><div class="coin">${coin}</div><div class="price">${fmtRef(price, dec)}</div></div>`;
  }).join('');
}

// Рендерится не таблицей, а списком карточек-строк (.leader-list/.leader-item)
// — таблица с 4 колонками (#/государство/капитал/полоска) в узкой боковой
// колонке рядом со списком активов (см. .trading-top-grid) ломалась: длинные
// названия государств и большие суммы капитала не помещались в колонки
// фиксированной ширины и переносились вперемешку с полоской прогресса.
// Список без табличной сетки переносит длинное имя как обычный текст, а
// сумма и полоска всегда остаются на своих строках независимо от ширины card.
function renderLeaderboard(players, currentPrices) {
  const list = document.getElementById('leaderBody');
  if (!list || !players) return;
  const p = currentPrices || prices;
  const withTotal = players.map(pl => {
    let coinsVal = 0;
    const coinData = pl.coins || {};
    for (const [coin, amt] of Object.entries(coinData)) {
      if (coin === 'username' || coin === '_id' || coin === 'usd') continue;
      if (typeof amt !== 'number') continue; // защита от нечисловых/вложенных полей кошелька
      coinsVal += amt * (p[coin] || 0);
    }
    const total = pl.total != null ? pl.total : (pl.usd || 0) + coinsVal;
    return { ...pl, total };
  });
  const sorted = [...withTotal].sort((a, b) => b.total - a.total);
  const maxTotal = sorted[0] ? sorted[0].total : 1;
  list.innerHTML = sorted.map((pl, i) => {
    const isMine = pl.username === myUsername;
    const rank = i + 1;
    const medal = i === 0 ? 'gold' : i === 1 ? 'silver' : i === 2 ? 'bronze' : '';
    const barW = maxTotal > 0 ? Math.round(pl.total / maxTotal * 100) : 0;
    const botBadge = pl.isBot ? ' <span style="font-size:11px;color:var(--mu);opacity:.7">[бот]</span>' : '';
    const shownName = pl.displayName || pl.username;
    return `<div class="leader-item${isMine ? ' me' : ''}">
      <div class="leader-name-row">
        <span class="rank ${medal}">${rank}</span>
        <span class="${isMine ? 'inv-name me' : 'inv-name'}">${escapeAttr(shownName)}${botBadge}</span>
      </div>
      <div class="leader-bottom-row">
        <span class="leader-total">${fmtRef(pl.total)}</span>
        <span class="leader-bar"><span style="width:${barW}%"></span></span>
      </div>
    </div>`;
  }).join('');
}

function renderTransferSelect(players) {
  const sc = document.getElementById('transferTarget');
  if (!sc || !players) return;

  const prevValue = sc.value;

  const others = players.filter(p => p.username !== myUsername);
  sc.innerHTML = '';
  if (!others.length) {
    const o = document.createElement('option');
    o.disabled = true; o.textContent = 'Нет других игроков';
    sc.appendChild(o);
    return;
  }
  others
    .sort((a, b) => {
      if (a.isBot !== b.isBot) return a.isBot ? 1 : -1;
      return a.username.localeCompare(b.username);
    })
    .forEach(p => {
      const o = document.createElement('option');
      o.value = p.username;
      const shownName = p.displayName || p.username;
      o.textContent = p.isBot ? `${shownName} [бот]` : shownName;
      sc.appendChild(o);
    });

  if (prevValue && [...sc.options].some(o => o.value === prevValue)) {
    sc.value = prevValue;
  }
}

function renderPortfolio(wallet, coins) {
  const activeCoinsList = coins || currentCoins;
  const body = document.getElementById('portfolioBody');
  if (!body) return;
  const rows = activeCoinsList
    .filter(c => (wallet[c] || 0) > 0 || (lastLockedCoins[c] || 0) > 0)
    .map(c => {
      const free   = wallet[c] || 0;
      const locked = lastLockedCoins[c] || 0;
      const val    = (free + locked) * (prices[c] || 0);
      const dec    = (prices[c] || 0) < 1 ? 4 : 2;
      const lockNote = locked > 0
        ? ` <span class="muted" title="Зарезервировано под лимитные ордера">🔒${fmt(locked, 4)}</span>`
        : '';
      return `<tr><td data-label="Актив">${c}</td><td data-label="Кол-во">${fmt(free, 5)}${lockNote}</td><td data-label="Цена">${fmtRef(prices[c] || 0, dec)}</td><td data-label="Стоимость">${fmtRef(val)}</td></tr>`;
    });
  body.innerHTML = rows.length
    ? rows.join('')
    : '<tr><td colspan="4" style="color:var(--mu);text-align:center;padding:16px">Нет активов</td></tr>';
  const el = document.getElementById('sCash');
  if (el) {
    el.textContent = fmtLocal(wallet.usd);
    el.title = lastLockedUsd > 0.005 ? `+ ${fmtLocal(lastLockedUsd)} в резерве под ордера` : '';
  }
  const budgetEl = document.getElementById('sCashBudget');
  if (budgetEl) budgetEl.textContent = myCurrency.rate === 1 ? '' : `≈ ${fmtRef(wallet.usd)}`;
}

// ── РЫНКИ ─────────────────────────────────────────────────────────────────────
function computeMarkets() {
  const companyByTicker = {};
  lastCompanies.forEach(c => { companyByTicker[c.ticker] = c; });
  const companyTickers = new Set(allCompanyTickers);

  const tokens = [], stocks = [], goods = [];
  currentCoins.forEach(ticker => {
    if (resources[ticker]) { goods.push({ ticker, ...resources[ticker], isCompany: false }); return; }
    if (!companyTickers.has(ticker)) { tokens.push({ ticker, name: null, isCompany: false }); return; }
    const comp = companyByTicker[ticker];
    if (comp) stocks.push({ ticker, name: comp.name, isCompany: true }); // без доступа — не показываем нигде
  });

  const markets = [{ id: 'TOKENS', name: 'Токены', assets: tokens }];
  if (stocks.length) markets.push({ id: 'STOCKS', name: 'Акции', assets: stocks });
  if (goods.length) markets.push({ id: 'RESOURCES', name: 'Ресурсы', assets: goods });

  // У союза своего тикера/токена нет — это просто группа доступа, вкладка
  // показывает компании, вынесенные на его биржу.
  lastUnions.forEach(u => {
    const assets = [];
    lastCompanies.forEach(c => {
      if ((c.unionCodes || []).includes(u.code)) assets.push({ ticker: c.ticker, name: c.name, isCompany: true });
    });
    markets.push({ id: u.code, name: u.name, assets });
  });

  const all = new Map(markets.flatMap(m => m.assets).map(a => [a.ticker, a]));
  markets.unshift({ id: 'FAVORITES', name: '★ Избранное', assets: [...all.values()].filter(a => favorites.has(a.ticker)) });

  return markets;
}

function renderMarketNav() {
  const nav = document.getElementById('marketNav');
  if (!nav) return;
  const markets = computeMarkets();
  if (!markets.some(m => m.id === currentMarket)) currentMarket = 'TOKENS';
  nav.innerHTML = markets.map(m =>
    `<button type="button" class="market-tab${m.id === currentMarket ? ' on' : ''}" data-market="${m.id}">${escapeAttr(m.name)}</button>`
  ).join('');
}

// Переключение сортировки списка активов — повторный клик по той же колонке
// меняет направление. По умолчанию имя — по алфавиту, всё остальное — от
// большего к меньшему (крупнейший маркеткап/объём/рост первым).
function setAssetSort(key) {
  if (assetSortKey === key) {
    assetSortDir *= -1;
  } else {
    assetSortKey = key;
    assetSortDir = key === 'name' ? 1 : -1;
  }
  renderAssetList();
}

// null (нет данных, напр. у только что созданной монеты) всегда уходит в
// конец списка независимо от направления сортировки — иначе "нет данных"
// выглядело бы как "самое большое падение" при сортировке по убыванию.
function compareAssetRows(a, b) {
  if (assetSortKey === 'name') return assetSortDir * a.ticker.localeCompare(b.ticker);
  const av = a[assetSortKey], bv = b[assetSortKey];
  if (av == null && bv == null) return 0;
  if (av == null) return 1;
  if (bv == null) return -1;
  return assetSortDir * (av - bv);
}

// Доступные игроку активы, каждый один раз
function visibleAssets() {
  return [...new Map(computeMarkets().flatMap(m => m.assets).map(a => [a.ticker, a])).values()];
}

const priceDecimals = price => (price < 1 ? 4 : 2);

function pctHtml(v) {
  if (v == null) return '<span class="muted">—</span>';
  const dir = Math.abs(v) < 0.005 ? '' : v > 0 ? 'up' : 'dn';
  return `<span class="${dir}">${dir === 'up' ? '▲' : dir === 'dn' ? '▼' : ''} ${fmt(Math.abs(v), 2)}%</span>`;
}

// Меняет разметку, только если она стала другой: иначе каждый тик сбрасывал бы
// наведение и выделение
const shownHtml = new WeakMap();
function setHtml(id, html) {
  const el = document.getElementById(id);
  if (shownHtml.get(el) === html) return;
  shownHtml.set(el, html);
  el.innerHTML = html;
}
// Строки «подпись — значение»; без значения строка не выводится
const factsHtml = rows => rows.filter(([, value]) => value !== '' && value != null && value !== false)
  .map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join('');
const isShown = id => !document.getElementById(id).classList.contains('hidden');

function iconHtml(ticker) {
  const icon = marketStats[ticker]?.icon;
  const letter = `<span class="coin-letter">${escapeAttr(ticker.slice(0, 1))}</span>`;
  return `<span class="coin-badge">${letter}${icon ? `<img src="${escapeAttr(icon)}" alt="" onerror="this.remove()">` : ''}</span>`;
}

// ── Мини-графики за сутки ────────────────────────────────────────────────────
let sparklines = {}; // тикер → цены от старых к новым
async function loadSparklines() {
  try {
    const res = await api('GET', '/api/sparklines');
    if (!res.error) { sparklines = res; renderAssetList(); }
  } catch (_) { /* нарисуем при следующей загрузке */ }
}

function sparkHtml(ticker, price, change) {
  const points = [...(sparklines[ticker] || []), price];
  if (points.length < 3) return '<span class="muted">—</span>';
  const min = Math.min(...points), span = Math.max(...points) - min || 1;
  const path = points.map((p, i) => `${(i / (points.length - 1) * 100).toFixed(1)},${(27 - (p - min) / span * 24).toFixed(1)}`).join(' ');
  // Цвет — как у колонки «24 ч»; у молодых монет её нет, сравниваем с началом графика
  const up = (change ?? points[points.length - 1] - points[0]) >= 0;
  return `<svg class="spark ${up ? 'up' : 'dn'}" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true"><polyline points="${path}"/></svg>`;
}

function renderAssetList() {
  const body = document.getElementById('assetListBody');
  if (!body) return;
  renderOverview();

  document.querySelectorAll('.sort-arrow').forEach(el => {
    el.textContent = el.dataset.key === assetSortKey ? (assetSortDir === 1 ? '▲' : '▼') : '';
  });

  const markets = computeMarkets();
  const market = markets.find(m => m.id === currentMarket) || markets[0];
  if (!market.assets.length) {
    body.innerHTML = `<tr><td colspan="10" class="table-empty">${market.id === 'FAVORITES'
      ? 'Отметьте актив звёздочкой, и он появится здесь' : 'На этом рынке пока нет активов'}</td></tr>`;
    return;
  }

  const rows = market.assets.map(a => {
    const stats = marketStats[a.ticker] || {};
    return {
      ...a,
      name: a.name || stats.name,
      price: prices[a.ticker] || 0,
      change1h:  stats.change1h  ?? null,
      change24h: stats.change24h ?? null,
      marketCap: stats.marketCap ?? null,
      volume:    stats.volume24  ?? null,
      holders:   stats.holders   ?? null,
    };
  }).sort(compareAssetRows);

  body.innerHTML = rows.map(a => {
    const fav = favorites.has(a.ticker);
    return `<tr class="asset-row" data-asset="${a.ticker}">
      <td class="c-star"><button type="button" class="star${fav ? ' on' : ''}" data-star aria-pressed="${fav}" aria-label="${fav ? 'Убрать из избранного' : 'В избранное'}">${fav ? '★' : '☆'}</button></td>
      <td class="c-name"><div class="coin-cell">${iconHtml(a.ticker)}<div class="coin-text"><a class="asset-link" href="${escapeAttr(assetRoute(a.ticker))}">${a.ticker}</a><span class="coin-name">${escapeAttr(a.name || '')}</span></div></div></td>
      <td class="c-price"><b>${fmtRef(a.price, priceDecimals(a.price))}</b>${a.unit ? `<div class="cell-note">за 1 ${escapeAttr(a.unit)}</div>` : ''}</td>
      <td class="c-h1">${pctHtml(a.change1h)}</td>
      <td class="c-h24">${pctHtml(a.change24h)}</td>
      <td class="c-cap">${a.marketCap != null ? `<span title="${escapeAttr(fmtRef(a.marketCap, 0))}">${fmtCompactRef(a.marketCap)}</span>` : '<span class="muted">—</span>'}</td>
      <td class="c-vol">${a.volume != null ? fmtCompactRef(a.volume) : '<span class="muted">—</span>'}</td>
      <td class="c-hold">${a.holders != null ? fmt(a.holders, 0) : '<span class="muted">—</span>'}</td>
      <td class="c-spark">${sparkHtml(a.ticker, a.price, a.change24h)}</td>
      <td class="c-buy"><button type="button" class="buy-btn" data-buy>Купить</button></td>
    </tr>`;
  }).join('');
}

// ── Карточки над списком: состояние рынка и лидеры ───────────────────────────
const MOODS = [[20, 'Крайний страх'], [40, 'Страх'], [60, 'Нейтрально'], [80, 'Жадность'], [101, 'Крайняя жадность']];

function renderOverview() {
  const assets = visibleAssets().map(a => ({ ticker: a.ticker, ...marketStats[a.ticker] }));
  const known  = assets.filter(a => a.change24h != null);
  const sum    = (list, value) => list.reduce((s, a) => s + (value(a) || 0), 0);
  const set    = (id, text) => { document.getElementById(id).textContent = text; };

  set('ovCap', fmtCompactRef(sum(assets, a => a.marketCap)));
  set('ovVolume', fmtCompactRef(sum(assets, a => a.volume24)));
  const capNow = sum(known, a => a.marketCap);
  const capOld = sum(known, a => a.marketCap / (1 + a.change24h / 100));
  document.getElementById('ovCapChange').innerHTML = capOld > 0 ? pctHtml((capNow / capOld - 1) * 100) : '';

  // Страх и жадность: половину даёт перевес растущих активов над падающими,
  // половину — среднее изменение (±10% за сутки — это уже край шкалы)
  let mood = null;
  if (known.length) {
    const breadth = sum(known, a => Math.sign(a.change24h)) / known.length;
    const average = sum(known, a => a.change24h) / known.length;
    mood = Math.round(50 + 25 * breadth + 25 * Math.max(-1, Math.min(1, average / 10)));
  }
  set('gaugeValue', mood == null ? '—' : mood);
  set('gaugeLabel', mood == null ? 'Мало данных' : MOODS.find(([limit]) => mood < limit)[1]);
  document.getElementById('gaugeDot').classList.toggle('hidden', mood == null);
  document.getElementById('gaugeDot').setAttribute('transform', `rotate(${(mood ?? 50) * 1.8} 60 60)`);

  const movers = (id, list) => {
    document.getElementById(id).innerHTML = list.slice(0, 4).map(a =>
      `<a class="mover" href="${escapeAttr(assetRoute(a.ticker))}">${iconHtml(a.ticker)}<span class="mover-name">${a.ticker}</span>${pctHtml(a.change24h)}</a>`
    ).join('') || '<div class="muted mover">—</div>';
  };
  const sorted = [...known].sort((a, b) => b.change24h - a.change24h);
  movers('ovGainers', sorted.filter(a => a.change24h > 0));
  movers('ovLosers',  sorted.filter(a => a.change24h < 0).reverse());
}

// ── Поиск актива ─────────────────────────────────────────────────────────────
(function initSearch() {
  const input = document.getElementById('assetSearch');
  const box   = document.getElementById('searchResults');
  const close = () => box.classList.add('hidden');
  const update = () => {
    const q = input.value.trim().toLowerCase();
    if (!q) { close(); return; }
    // Ищем и по русскому названию, и по переведённому
    const found = visibleAssets()
      .map(a => ({ ticker: a.ticker, name: a.name || marketStats[a.ticker]?.name || '' }))
      .filter(a => [a.ticker, a.name, tr(a.name)].some(text => text.toLowerCase().includes(q)))
      .sort((a, b) => b.ticker.toLowerCase().startsWith(q) - a.ticker.toLowerCase().startsWith(q))
      .slice(0, 8);
    box.innerHTML = found.map(a => `<a class="search-item" href="${escapeAttr(assetRoute(a.ticker))}">${iconHtml(a.ticker)}<b>${a.ticker}</b><span class="muted">${escapeAttr(a.name)}</span></a>`).join('')
      || '<div class="search-item muted">Ничего не найдено</div>';
    box.classList.remove('hidden');
  };
  input.addEventListener('input', update);
  input.addEventListener('focus', update);
  input.addEventListener('keydown', e => {
    if (e.key === 'Escape') { close(); input.blur(); }
    const first = box.querySelector('a');
    if (e.key === 'Enter' && first && !box.classList.contains('hidden')) first.click();
  });
  box.addEventListener('click', e => { if (e.target.closest('a')) { input.value = ''; input.blur(); close(); } });
  document.addEventListener('click', e => { if (!e.target.closest('.search-wrap')) close(); });
  document.addEventListener('keydown', e => {
    if (e.key !== '/' || !myUsername || e.target.closest('input, textarea, select, dialog')) return;
    e.preventDefault();
    input.focus();
  });
})();

// ── Быстрая сделка по рынку: покупка из списка, в упрощённом режиме и продажа ──
// Покупаем на сумму в USC, продаём количество.
const quick = { coin: null, side: 'buy', pct: null };
const quickDialog = document.getElementById('quickBuy');
const quickInput  = document.getElementById('quickBuyUsd');

function openQuickTrade(coin, side) {
  Object.assign(quick, { coin, side, pct: null });
  const buy = side === 'buy';
  document.getElementById('quickBuyTitle').textContent = `${buy ? 'Купить' : 'Продать'} ${coin}`;
  document.getElementById('quickBuyAvail').textContent = buy ? fmtRef(lastWallet?.usd || 0) : fmtGoods(lastWallet?.[coin] || 0, coin);
  document.getElementById('quickBuyLbl').textContent   = buy ? 'Сумма' : 'Кол-во';
  document.getElementById('quickBuyUnit').textContent  = buy ? 'USC' : resources[coin]?.unit || coin;
  document.getElementById('quickBuyPresets').innerHTML = (buy ? [['100', '100'], ['1000', '1 000'], ['10000', '10 000'], ['100%', 'Max']]
    : ['25%', '50%', '75%', '100%'].map(p => [p, p]))
    .map(([value, text]) => `<button type="button" class="trade-preset-btn" data-quick="${value}">${text}</button>`).join('');
  const submit = document.getElementById('quickBuySubmit');
  submit.textContent = buy ? 'Купить' : 'Продать';
  submit.className   = `btn trade-btn-main ${side}`;
  quickInput.value = '';
  updateQuickHint();
  quickDialog.showModal();
}

// Доля берётся от точного остатка, а не от округлённого числа в поле.
// Купить можно не больше, чем есть у биржи.
function quickQty() {
  const { coin, side, pct } = quick, buy = side === 'buy';
  const value = pct ? (lastWallet?.[buy ? 'usd' : coin] || 0) * (pct / 100) : parseFloat(quickInput.value);
  if (!(value > 0)) return 0;
  return buy ? Math.min(tradeQtyForUsd(coin, 'buy', value) * TRADE_ROUNDING, marketStats[coin]?.exchangeReserve ?? Infinity) : value;
}

function updateQuickHint() {
  const { coin, side } = quick, qty = quickQty();
  document.getElementById('quickBuyError').textContent = '';
  setHtml('quickBuyHint', qty > 0 ? tradeRowsHtml(coin, side, qty) : '');
}

// Итог рыночной сделки: сколько получите, средняя цена и сдвиг рынка
function tradeRowsHtml(coin, side, qty) {
  const buy = side === 'buy', usd = tradeUsdForQty(coin, side, qty);
  const move = Math.expm1((priceImpacts[coin] || 0) * qty * (buy ? 1 : -1)) * 100;
  return summaryHtml([
    ['Получите', `≈ ${buy ? fmtGoods(qty, coin) : fmtRef(usd)}`],
    ['Цена с комиссией', fmtRef(usd / qty, usd / qty < 1 ? 5 : 2)],
    Math.abs(move) >= 0.1 && ['Сдвиг цены', `${move > 0 ? '+' : ''}${fmt(move, 1)}%`],
  ]);
}
const summaryHtml = rows => rows.filter(Boolean).map(([label, value]) => `<div><span>${label}</span><b>${escapeAttr(value)}</b></div>`).join('');

quickInput.addEventListener('input', () => { quick.pct = null; updateQuickHint(); });
quickDialog.addEventListener('click', e => {
  const preset = e.target.closest('[data-quick]')?.dataset.quick;
  if (!preset) return;
  quick.pct = preset.endsWith('%') ? parseFloat(preset) : null;
  const have = lastWallet?.[quick.side === 'buy' ? 'usd' : quick.coin] || 0;
  quickInput.value = !quick.pct ? preset : quick.side === 'buy' ? Math.floor(have * quick.pct) / 100 : Number((have * (quick.pct / 100)).toPrecision(8));
  updateQuickHint();
});
document.getElementById('quickBuyForm').addEventListener('submit', async e => {
  e.preventDefault();
  const err = document.getElementById('quickBuyError');
  const btn = document.getElementById('quickBuySubmit');
  const amount = quickQty();
  err.textContent = '';
  if (!(amount > 0)) { err.textContent = quick.pct ? 'Недостаточно средств' : 'Укажи сумму'; return; }
  btn.disabled = true; // двойное нажатие не должно провести две сделки
  try {
    const res = await api('POST', '/api/trade', { coin: quick.coin, amount, action: quick.side });
    if (res.error) { err.textContent = res.error; return; }
    if (res.wallet) lastWallet = res.wallet;
    quickDialog.close();
    if (isShown('simpleView')) renderSimpleAssetList();
    refreshAfterAction();
  } catch (_) {
    err.textContent = 'Нет связи с сервером';
  } finally {
    btn.disabled = false;
  }
});

// ── КАРТА РЫНКА (squarified treemap) ────────────────────────────────────────
// Тот же алгоритм и та же раскладка, что и в админке (public/js/admin.js) —
// игроку показываем публичную сводку по всем видимым ему активам (marketStats
// уже отфильтрован сервером по доступу конкретного игрока — компании и
// союзные токены, к которым он не допущен, сюда просто не попадут).
function worstAspectRatioPlayer(rowAreas, shortSide) {
  const sum = rowAreas.reduce((a, b) => a + b, 0);
  if (sum <= 0) return Infinity;
  const rMax = Math.max(...rowAreas);
  const rMin = Math.min(...rowAreas);
  const s2 = shortSide * shortSide;
  return Math.max((s2 * rMax) / (sum * sum), (sum * sum) / (s2 * rMin));
}

function squarifyPlayer(items, x, y, w, h) {
  const out = [];
  let remaining = items.slice();
  let rx = x, ry = y, rw = w, rh = h;
  while (remaining.length) {
    const shortSide = Math.min(rw, rh);
    let row = [remaining[0]];
    for (let i = 1; i < remaining.length; i++) {
      const candidate = row.concat(remaining[i]);
      if (worstAspectRatioPlayer(candidate.map(d => d.area), shortSide) <= worstAspectRatioPlayer(row.map(d => d.area), shortSide)) {
        row = candidate;
      } else break;
    }
    const rowSum = row.reduce((s, d) => s + d.area, 0);
    if (rw >= rh) {
      const rowWidth = rh > 0 ? rowSum / rh : 0;
      let cy = ry;
      row.forEach(item => {
        const itemH = rowWidth > 0 ? item.area / rowWidth : 0;
        out.push({ ...item, x: rx, y: cy, w: rowWidth, h: itemH });
        cy += itemH;
      });
      rx += rowWidth; rw -= rowWidth;
    } else {
      const rowHeight = rw > 0 ? rowSum / rw : 0;
      let cx = rx;
      row.forEach(item => {
        const itemW = rowHeight > 0 ? item.area / rowHeight : 0;
        out.push({ ...item, x: cx, y: ry, w: itemW, h: rowHeight });
        cx += itemW;
      });
      ry += rowHeight; rh -= rowHeight;
    }
    remaining = remaining.slice(row.length);
  }
  return out;
}

// Цвет плитки: сильнее изменение — ярче; за час край шкалы ближе, чем за сутки
const map = { market: 'TOKENS', period: 'change24h' };
const MAP_LIMIT = { change1h: 3, change24h: 10 };
function treemapColorPlayer(change) {
  if (change == null || !isFinite(change)) return 'hsl(220 10% 30%)';
  const t = Math.min(1, Math.abs(change) / MAP_LIMIT[map.period]);
  return `hsl(${change >= 0 ? 145 : 355} ${50 + t * 30}% ${26 + t * 16}%)`;
}

function renderPlayerTreemap() {
  if (!isShown('treemapView')) return;
  const markets = computeMarkets().filter(m => ['TOKENS', 'STOCKS', 'RESOURCES'].includes(m.id));
  if (!markets.some(m => m.id === map.market)) map.market = 'TOKENS';
  setHtml('mapMarkets', markets.map(m =>
    `<button type="button" class="market-tab${m.id === map.market ? ' on' : ''}" data-market="${m.id}">${m.name}</button>`).join(''));
  document.getElementById('mapMin').textContent = `−${MAP_LIMIT[map.period]}%`;
  document.getElementById('mapMax').textContent = `+${MAP_LIMIT[map.period]}%`;

  const box = document.getElementById('playerTreemapContainer');
  const w = box.clientWidth, h = box.clientHeight;
  const items = markets.find(m => m.id === map.market).assets
    .map(({ ticker }) => ({ ticker, value: marketStats[ticker]?.marketCap || 0, change: marketStats[ticker]?.[map.period] }))
    .filter(i => i.value > 0)
    .sort((a, b) => b.value - a.value);
  if (!items.length) { setHtml('playerTreemapContainer', '<div class="empty-note">На этом рынке пока нет активов</div>'); return; }

  // Корень, а не сама капитализация: иначе рядом с BTC мелкие активы не видны
  items.forEach(i => { i.area = Math.sqrt(i.value); });
  const scale = (w * h) / items.reduce((sum, i) => sum + i.area, 0);
  setHtml('playerTreemapContainer', squarifyPlayer(items.map(i => ({ ...i, area: i.area * scale })), 0, 0, w, h).map(t => {
    const pct  = t.change == null ? '' : `${t.change > 0 ? '+' : ''}${fmt(t.change, 2)}%`;
    const size = Math.max(11, Math.min(34, Math.sqrt(t.w * t.h) / 7));
    const line = t.h > size * 2.4 && t.w > size * 2.6;
    return `<a class="treemap-tile" href="${escapeAttr(assetRoute(t.ticker))}" style="left:${t.x.toFixed(1)}px;top:${t.y.toFixed(1)}px;width:${t.w.toFixed(1)}px;height:${t.h.toFixed(1)}px;font-size:${size.toFixed(0)}px;background:${treemapColorPlayer(t.change)}" title="${t.ticker}: ${fmtRef(t.value, 0)}${pct && `, ${pct}`}">${
      t.w > size * 2.2 && t.h > size * 1.2 ? `<span class="tt-ticker">${t.ticker}</span>` : ''}${
      line ? `<span class="tt-change">${pct}</span>` : ''}${
      line && t.h > size * 5 && t.w > size * 5 ? `<span class="tt-change">${fmtRef(prices[t.ticker] || 0, priceDecimals(prices[t.ticker] || 0))}</span>` : ''}</a>`;
  }).join(''));
}
document.getElementById('mapMarkets').addEventListener('click', e => {
  const id = e.target.closest('[data-market]')?.dataset.market;
  if (id) { map.market = id; renderPlayerTreemap(); }
});
document.getElementById('mapPeriod').addEventListener('click', e => {
  const btn = e.target.closest('[data-period]');
  if (!btn) return;
  map.period = btn.dataset.period;
  document.querySelectorAll('#mapPeriod button').forEach(b => b.classList.toggle('on', b === btn));
  renderPlayerTreemap();
});

let mapResizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(mapResizeTimer);
  mapResizeTimer = setTimeout(renderPlayerTreemap, 200);
});

// ── AMM (альтернативный/свободный рынок) ────────────────────────────────────
// Тот же тикер, что и на официальной бирже — просто другая площадка с ценой
// из соотношения резервов пула (constant product), независимой от db.prices.
// ГМ может отключить AMM целиком — тогда вкладка в сайдбаре скрывается сама.
async function loadAmmPools() {
  const res = await api('GET', '/api/amm/pools');
  if (res.error) return;
  ammEnabled = !!res.enabled;
  ammPools   = res.pools || [];
  document.getElementById('ammSideLink')?.classList.toggle('hidden', !ammEnabled);
  if (!ammEnabled && routerReady && parseRoute(location.hash)?.tab === 'amm') { redirect(tabRoute('trading')); return; }
  renderDex();
}

const dex = { coin: null, side: 'buy', pct: null }; // что меняем; одна из сторон всегда USC
const dexInput = document.getElementById('dexAmount');
const poolReady = p => p?.reserveCoin > 0 && p.reserveUsd > 0;
const dexPool   = () => ammPools.find(p => p.ticker === dex.coin);
const inUnit    = coin => resources[coin]?.unit || coin;

// Формула обмена та же, что в game/amm.js#swapOut; сервер всё равно считает сам
const AMM_FEE = 0.003;
function swapOut(reserveIn, reserveOut, amount) {
  const taxed = amount * (1 - AMM_FEE);
  return (taxed * reserveOut) / (reserveIn + taxed);
}

const dexBalance = () => lastWallet?.[dex.side === 'buy' ? 'usd' : dex.coin] || 0;
function dexPlan() {
  const p = dexPool(), buy = dex.side === 'buy';
  const amount = dex.pct ? dexBalance() * (dex.pct / 100) : parseFloat(dexInput.value);
  if (!poolReady(p) || !(amount > 0)) return null;
  const out   = buy ? swapOut(p.reserveUsd, p.reserveCoin, amount) : swapOut(p.reserveCoin, p.reserveUsd, amount);
  const after = buy ? (p.reserveUsd + amount) / (p.reserveCoin - out) : (p.reserveUsd - out) / (p.reserveCoin + amount);
  return { amount, out, price: buy ? amount / out : out / amount, move: (after / p.price - 1) * 100,
    exchange: buy ? tradeUsdForQty(dex.coin, 'buy', out) : tradeUsdForQty(dex.coin, 'sell', amount) };
}

function renderDex() {
  if (!isShown('ammView')) return;
  document.getElementById('dexEmpty').classList.toggle('hidden', ammPools.length > 0);
  document.getElementById('dexGrid').classList.toggle('hidden', !ammPools.length);
  if (!ammPools.length) return;
  if (!dexPool()) selectDexPool((ammPools.find(poolReady) || ammPools[0]).ticker);
  setHtml('dexPools', [...ammPools].sort((a, b) => b.reserveUsd - a.reserveUsd).map(p => {
    const ready = poolReady(p), diff = ready && prices[p.ticker] > 0 ? (p.price / prices[p.ticker] - 1) * 100 : null;
    return `<tr class="asset-row${p.ticker === dex.coin ? ' on' : ''}" data-pool="${p.ticker}">
      <td class="k-name"><div class="coin-cell">${iconHtml(p.ticker)}<div class="coin-text"><b>${p.ticker}<span class="pair"> / USC</span></b><span class="coin-name">${escapeAttr(resources[p.ticker]?.name || marketStats[p.ticker]?.name || '')}</span></div></div></td>
      <td class="k-price">${ready ? `<b>${fmtRef(p.price, priceDecimals(p.price))}</b>` : '<span class="muted">пул пуст</span>'}</td>
      <td class="k-h24">${pctHtml(diff)}</td>
      <td class="k-cap">${fmtCompactRef(p.reserveUsd * 2)}</td>
      <td class="k-mine">${p.myShares > 0 ? `<b>${fmt(p.myPct, 2)}%</b><div class="cell-note">${fmtCompactRef(p.reserveUsd * 2 * p.myPct / 100)}</div>` : '<span class="muted">—</span>'}</td>
      <td class="k-act"><button type="button" class="buy-btn" data-liq>Ликвидность</button></td>
    </tr>`;
  }).join(''));
  renderDexForm();
}

function renderDexForm() {
  const { coin, side, pct } = dex, buy = side === 'buy', plan = dexPlan(), ready = poolReady(dexPool());
  const have = dexBalance();
  document.getElementById('dexAvail').textContent = buy ? fmtRef(have) : fmtGoods(have, coin);
  document.getElementById('dexFrom').textContent  = buy ? 'USC' : inUnit(coin);
  document.getElementById('dexTo').textContent    = buy ? inUnit(coin) : 'USC';
  document.querySelectorAll('#dexForm [data-pct]').forEach(b => b.classList.toggle('on', Number(b.dataset.pct) === pct));
  if (pct) dexInput.value = buy ? Math.floor(have * pct) / 100 : Number((have * (pct / 100)).toPrecision(8));
  document.getElementById('dexOut').textContent = !plan ? '0' : buy ? fmtAmount(plan.out) : fmt(plan.out, 2);
  setHtml('dexSummary', !ready ? '<div class="note">В этом пуле пока нет ликвидности. Внесите её первым, и обмен заработает.</div>' : !plan ? '' : summaryHtml([
    ['Курс', `1 ${inUnit(coin)} = ${fmtRef(plan.price, priceDecimals(plan.price))}`],
    [buy ? 'На бирже это стоит' : 'На бирже дадут', `≈ ${fmtRef(plan.exchange)}`],
    Math.abs(plan.move) >= 0.1 && ['Сдвиг цены в пуле', `${plan.move > 0 ? '+' : ''}${fmt(plan.move, 1)}%`],
  ]));
  document.getElementById('dexSubmit').disabled = !ready;
}

function selectDexPool(ticker) {
  Object.assign(dex, { coin: ticker, pct: null });
  dexInput.value = '';
  document.getElementById('dexError').textContent = document.getElementById('dexDone').textContent = '';
  document.getElementById('dexChartTitle').textContent = `${ticker} / USC`;
  loadDexChart();
}

document.getElementById('dexPools').addEventListener('click', e => {
  const ticker = e.target.closest('[data-pool]')?.dataset.pool;
  if (!ticker) return;
  if (e.target.closest('[data-liq]')) { openLiquidity(ticker); return; }
  selectDexPool(ticker);
  renderDex();
});
document.getElementById('dexForm').addEventListener('click', e => {
  const btn = e.target.closest('button');
  if (!btn || btn.type === 'submit') return;
  if (btn.id === 'dexFlip') { dex.side = dex.side === 'buy' ? 'sell' : 'buy'; dex.pct = null; dexInput.value = ''; }
  else dex.pct = Number(btn.dataset.pct);
  document.getElementById('dexError').textContent = document.getElementById('dexDone').textContent = '';
  renderDexForm();
});
dexInput.addEventListener('input', () => {
  dex.pct = null;
  document.getElementById('dexError').textContent = document.getElementById('dexDone').textContent = '';
  renderDexForm();
});
document.getElementById('dexForm').addEventListener('submit', async e => {
  e.preventDefault();
  const err = document.getElementById('dexError'), btn = document.getElementById('dexSubmit');
  const plan = dexPlan(), { coin, side } = dex;
  err.textContent = document.getElementById('dexDone').textContent = '';
  if (!plan) { err.textContent = dex.pct ? 'Недостаточно средств' : 'Укажи сумму'; return; }
  btn.disabled = true;
  try {
    const res = await api('POST', '/api/amm/swap', { ticker: coin, action: side, amount: plan.amount });
    if (res.error) { err.textContent = res.error; return; }
    dex.pct = null;
    dexInput.value = '';
    document.getElementById('dexDone').textContent = `Получено: ${side === 'buy' ? fmtGoods(res.received, coin) : fmtRef(res.received)}`;
    await afterDexAction(res);
  } catch (_) { err.textContent = 'Нет связи с сервером'; } finally { btn.disabled = false; renderDexForm(); }
});

// Пулы и кошелёк приходят по сокету; сами спрашиваем, только если он отвалился
async function afterDexAction(res) {
  if (res.wallet) lastWallet = res.wallet;
  await Promise.all([refreshAfterAction(), !socket.connected && loadAmmPools()]);
}

// ── Ликвидность: внести или вывести ──
const liq = { coin: null, mode: 'add', pct: 100 };
const liqDialog = document.getElementById('liqDialog');
const liqPool   = () => ammPools.find(p => p.ticker === liq.coin);

function openLiquidity(coin) {
  Object.assign(liq, { coin, mode: 'add', pct: 100 });
  document.getElementById('liqTitle').textContent = `Ликвидность ${coin} / USC`;
  document.getElementById('liqCoinUnit').textContent = inUnit(coin);
  document.getElementById('liqUsd').value = document.getElementById('liqCoin').value = '';
  document.getElementById('liqError').textContent = '';
  renderLiquidity();
  liqDialog.showModal();
}

function renderLiquidity() {
  const p = liqPool(), add = liq.mode === 'add', ready = poolReady(p);
  if (!p) { liqDialog.close(); return; } // пул удалили
  document.querySelectorAll('#liqModes [data-mode]').forEach(b => {
    b.classList.toggle('on', b.dataset.mode === liq.mode);
    b.disabled = b.dataset.mode === 'remove' && !(p.myShares > 0);
  });
  document.getElementById('liqAdd').classList.toggle('hidden', !add);
  document.getElementById('liqRemove').classList.toggle('hidden', add);
  document.getElementById('liqCoinField').classList.toggle('hidden', ready); // дальше количество задаёт курс пула
  document.querySelectorAll('#liqRemove [data-pct]').forEach(b => b.classList.toggle('on', Number(b.dataset.pct) === liq.pct));
  document.getElementById('liqSubmit').textContent = add ? 'Внести' : 'Вывести';
  const usd = parseFloat(document.getElementById('liqUsd').value) || 0;
  const part = p.myPct / 100 * liq.pct / 100;
  setHtml('liqSummary', add ? summaryHtml([
    ready && usd > 0 && ['Вместе с ними уйдёт', `≈ ${fmtGoods(usd / p.price, liq.coin)}`],
    ['У вас есть', `${fmtRef(lastWallet?.usd || 0)}, ${fmtGoods(lastWallet?.[liq.coin] || 0, liq.coin)}`],
  ]) + (ready ? '' : '<div class="note">Пул пуст: ваши сумма и количество зададут начальную цену.</div>') : summaryHtml([
    ['Получите', `≈ ${fmtRef(p.reserveUsd * part)}`],
    ['И ещё', `≈ ${fmtGoods(p.reserveCoin * part, liq.coin)}`],
  ]));
}
document.getElementById('liqForm').addEventListener('click', e => {
  const btn = e.target.closest('button');
  if (btn?.dataset.mode) liq.mode = btn.dataset.mode;
  else if (btn?.dataset.pct) liq.pct = Number(btn.dataset.pct);
  else return;
  document.getElementById('liqError').textContent = '';
  renderLiquidity();
});
document.getElementById('liqForm').addEventListener('input', renderLiquidity);
document.getElementById('liqForm').addEventListener('submit', async e => {
  e.preventDefault();
  const err = document.getElementById('liqError'), btn = document.getElementById('liqSubmit');
  const add = liq.mode === 'add', usdAmt = parseFloat(document.getElementById('liqUsd').value);
  err.textContent = '';
  if (add && !(usdAmt > 0)) { err.textContent = 'Укажи сумму'; return; }
  btn.disabled = true;
  try {
    const res = add
      ? await api('POST', '/api/amm/liquidity/add', { ticker: liq.coin, usdAmt, coinAmt: parseFloat(document.getElementById('liqCoin').value) })
      : await api('POST', '/api/amm/liquidity/remove', { ticker: liq.coin, shares: liqPool().myShares * (liq.pct / 100) });
    if (res.error) { err.textContent = res.error; return; }
    liqDialog.close();
    await afterDexAction(res);
  } catch (_) { err.textContent = 'Нет связи с сервером'; } finally { btn.disabled = false; }
});

// ── График пула рядом с биржевой ценой ──
// Библиотека не принимает две точки с одной секундой — берём последнюю
function toLwcPoints(points) {
  const bySecond = new Map();
  (points || []).forEach(p => bySecond.set(Math.floor(p.ts / 1000), p.price));
  return [...bySecond.entries()].sort((a, b) => a[0] - b[0]).map(([time, value]) => ({ time, value }));
}

let dexChart = null; // { chart, amm, cex }
function dropDexChart() {
  dexChart?.chart.remove();
  dexChart = null;
}
async function loadDexChart() {
  const ticker = dex.coin;
  if (!ticker || typeof LightweightCharts === 'undefined') return;
  const [ammHist, cexHist] = await Promise.all([
    api('GET', `/api/amm/price-history?ticker=${encodeURIComponent(ticker)}&limit=500`),
    api('GET', `/api/price-history?coin=${encodeURIComponent(ticker)}&limit=500`),
  ]).catch(() => []);
  if (ticker !== dex.coin || !Array.isArray(ammHist) || !isShown('ammView')) return; // уже выбрали другой пул
  document.getElementById('dexChartNote').classList.toggle('hidden', ammHist.length > 0);
  document.getElementById('dexChart').classList.toggle('hidden', !ammHist.length);
  if (!ammHist.length) return;
  if (!dexChart) {
    const css = getComputedStyle(document.documentElement), line = css.getPropertyValue('--bd').trim();
    const chart = LightweightCharts.createChart(document.getElementById('dexChart'), {
      autoSize: true,
      layout: { background: { type: 'solid', color: 'transparent' }, textColor: css.getPropertyValue('--mu').trim() },
      grid: { vertLines: { color: line }, horzLines: { color: line } },
      rightPriceScale: { borderColor: line },
      timeScale: { borderColor: line, timeVisible: true, secondsVisible: false },
    });
    const add = (color, lineWidth) => chart.addSeries(LightweightCharts.LineSeries, { color, lineWidth, priceLineVisible: false });
    dexChart = { chart, cex: add('#d163a7', 1), amm: add('#4f98a3', 2) };
  }
  dexChart.amm.setData(toLwcPoints(ammHist));
  dexChart.cex.setData(toLwcPoints(Array.isArray(cexHist) ? cexHist : []));
  dexChart.chart.timeScale().fitContent();
}

// ── УПРОЩЁННЫЙ РЕЖИМ: список активов и две кнопки ────────────────────────────
function renderSimpleAssetList() {
  if (!isShown('simpleView')) return;
  const cap = a => marketStats[a.ticker]?.marketCap || 0;
  setHtml('simpleAssetBody', visibleAssets().sort((a, b) => cap(b) - cap(a)).map(a => {
    const price = prices[a.ticker] || 0, held = lastWallet?.[a.ticker] || 0;
    return `<tr>
      <td class="k-name"><div class="coin-cell">${iconHtml(a.ticker)}<div class="coin-text"><b>${a.ticker}</b><span class="coin-name">${escapeAttr(a.name || marketStats[a.ticker]?.name || '')}</span>${held > 0 ? `<span class="cell-note held-note">есть ${fmtGoods(held, a.ticker)}</span>` : ''}</div></div></td>
      <td class="k-price"><b>${fmtRef(price, priceDecimals(price))}</b>${a.unit ? `<div class="cell-note">за 1 ${escapeAttr(a.unit)}</div>` : ''}</td>
      <td class="k-h24">${pctHtml(marketStats[a.ticker]?.change24h)}</td>
      <td class="k-mine">${held > 0 ? `<b>${fmtAmount(held)}</b><div class="cell-note">${fmtCompactRef(held * price)}</div>` : '<span class="muted">—</span>'}</td>
      <td class="k-act"><button type="button" class="buy-btn" data-simple="buy" data-coin="${a.ticker}">Купить</button> ${held > 0 ? `<button type="button" class="buy-btn sell" data-simple="sell" data-coin="${a.ticker}">Продать</button>` : ''}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="5" class="table-empty">Активов пока нет</td></tr>');
}
document.getElementById('simpleAssetBody').addEventListener('click', e => {
  const btn = e.target.closest('[data-simple]');
  if (btn) openQuickTrade(btn.dataset.coin, btn.dataset.simple);
});

document.getElementById('marketNav')?.addEventListener('click', e => {
  const btn = e.target.closest('[data-market]');
  if (!btn) return;
  currentMarket = btn.dataset.market;
  renderMarketNav();
  renderAssetList();
});

document.getElementById('assetListBody')?.addEventListener('click', e => {
  const row = e.target.closest('[data-asset]');
  if (!row) return;
  if (e.target.closest('a')) return; // по ссылке перейдёт сам браузер (в т.ч. в новой вкладке)
  const star = e.target.closest('[data-star]'), buy = e.target.closest('[data-buy]');
  if (star) { toggleFavorite(row.dataset.asset); return; }
  if (buy)  { openQuickTrade(row.dataset.asset, 'buy'); return; }
  navigate(assetRoute(row.dataset.asset));
});

document.getElementById('assetBackBtn')?.addEventListener('click', () => navigate(tabRoute('trading')));

function renderAssetHeader() {
  const ticker = currentAsset;
  if (!ticker) return;
  updateTitle();
  const stats = marketStats[ticker] || {};
  const { name, unit } = resources[ticker] || stats;
  const price = prices[ticker] || 0;
  const dec   = priceDecimals(price);
  const fav   = favorites.has(ticker);
  const goods = n => `${fmtCompact(n)} ${escapeAttr(unit || ticker)}`;

  setHtml('assetIcon', iconHtml(ticker));

  document.getElementById('assetName').textContent   = name || ticker;
  document.getElementById('assetTicker').textContent = name ? ticker : '';
  document.getElementById('assetUnit').textContent   = unit ? `за 1 ${unit}` : '';
  const star = document.getElementById('assetStar');
  star.textContent = fav ? '★' : '☆';
  star.classList.toggle('on', fav);
  star.setAttribute('aria-pressed', fav);
  star.setAttribute('aria-label', fav ? 'Убрать из избранного' : 'В избранное');

  document.getElementById('assetPriceBig').textContent = fmtRef(price, dec);
  setHtml('assetChangeBig', stats.change24h == null ? '' : `${pctHtml(stats.change24h)} <span class="muted">24 ч</span>`);

  const high = Math.max(stats.high24 ?? price, price), low = Math.min(stats.low24 ?? price, price);
  document.getElementById('assetHigh24').textContent = fmtRef(high, dec);
  document.getElementById('assetLow24').textContent  = fmtRef(low, dec);
  document.getElementById('assetRangeDot').style.left = `${high > low ? (price - low) / (high - low) * 100 : 50}%`;

  const facts = [
    ['Капитализация', stats.marketCap != null && fmtCompactRef(stats.marketCap)],
    ['Объём за 24 ч', stats.volume24 != null && fmtCompactRef(stats.volume24)],
    ['Изменение за 1 ч', stats.change1h != null && pctHtml(stats.change1h)],
    ['В обращении', stats.circulating != null && goods(stats.circulating)],
    ['Всего выпущено', stats.supply != null && goods(stats.supply)],
    ['Запас биржи', stats.exchangeReserve != null && goods(stats.exchangeReserve)],
    ['Держатели', stats.holders != null && fmt(stats.holders, 0)],
    ['Спред биржи', `${fmt(spreadFor(ticker) * 100, 2)}%`],
  ];
  setHtml('assetFacts', factsHtml(facts.map(([label, value]) => [label, value || '—'])));
  document.getElementById('assetCompanyLink').href = companyRoute(ticker);
  document.getElementById('assetCompanyLink').classList.toggle('hidden',
    !computeMarkets().some(m => m.assets.some(a => a.ticker === ticker && a.isCompany)));
}

document.getElementById('assetStar').addEventListener('click', () => { toggleFavorite(currentAsset); renderAssetHeader(); });

// ── КОМПАНИИ: список ─────────────────────────────────────────────────────────
function showCompaniesPane(pane) {
  const contracts = pane === 'contracts';
  document.getElementById('companiesPane').classList.toggle('hidden', contracts);
  document.getElementById('contractsPane').classList.toggle('hidden', !contracts);
  document.querySelectorAll('#companiesTabs [data-route]').forEach(b => b.classList.toggle('on', b.dataset.route.endsWith('/contracts') === contracts));
  showFoundingButton();
  renderCompanies();
  renderContracts();
}
document.getElementById('companiesTabs').addEventListener('click', e => {
  const btn = e.target.closest('[data-route]');
  if (btn) navigate(btn.dataset.route);
});

const companyPrice = c => prices[c.ticker] ?? c.price ?? 0;
const companyShare = c => (c.supply > 0 ? c.myShares / c.supply : 0);
const plantGoods   = p => resources[p.resource]?.name || p.resource;

function renderCompanies() {
  if (currentCompany) renderCompanyPage();
  if (!isShown('companiesView')) return;
  // Сначала свои, потом те, где есть доля, дальше по капитализации
  const cap  = c => marketStats[c.ticker]?.marketCap || 0;
  const rank = c => (c.ownerNation === myUsername ? 2 : c.myShares > 0 ? 1 : 0);
  const list = [...lastCompanies].sort((a, b) => rank(b) - rank(a) || cap(b) - cap(a));
  setHtml('companiesBody', list.map(c => {
    const stats = marketStats[c.ticker] || {}, price = companyPrice(c), p = c.plant;
    return `<tr class="asset-row" data-company="${c.ticker}">
      <td class="k-name"><div class="coin-cell">${iconHtml(c.ticker)}<div class="coin-text"><a class="asset-link" href="${escapeAttr(companyRoute(c.ticker))}">${escapeAttr(c.name)}</a>
        <span class="coin-name"><span>${c.ticker}</span><span>${c.ownerNation === myUsername ? '<span class="chip mine">Ваша</span>' : escapeAttr(c.ownerNation)}</span></span></div></div></td>
      <td class="k-price"><b>${fmtRef(price, priceDecimals(price))}</b></td>
      <td class="k-h24">${pctHtml(stats.change24h)}</td>
      <td class="k-cap">${fmtCompactRef(stats.marketCap)}</td>
      <td class="k-cash">${fmtCompactRef(c.cash)}</td>
      <td class="k-plant">${p ? `<span class="dot${p.level && p.producing ? ' good' : ''}"></span>${escapeAttr(plantGoods(p))}<div class="cell-note">${p.level ? `уровень ${p.level}` : 'не построено'}</div>` : '<span class="muted">—</span>'}</td>
      <td class="k-mine">${c.myShares > 0 ? `<b>${fmt(companyShare(c) * 100, 2)}%</b><div class="cell-note">${fmtCompactRef(c.myShares * price)}</div>` : '<span class="muted">—</span>'}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="7" class="table-empty">Доступных вам компаний пока нет.</td></tr>');
}

document.getElementById('companiesBody').addEventListener('click', e => {
  const row = e.target.closest('[data-company]');
  if (row && !e.target.closest('a')) navigate(companyRoute(row.dataset.company));
});

// ── СТРАНИЦА КОМПАНИИ ────────────────────────────────────────────────────────
const openedCompany = () => lastCompanies.find(c => c.ticker === currentCompany);

function openCompany(ticker) {
  showView('companyView');
  setActiveTab('companies');
  currentCompany = ticker;
  for (const id of ['plantError', 'depositError', 'depositDone']) document.getElementById(id).textContent = '';
  document.getElementById('depositAmount').value = '';
  renderCompanyPage();
  refreshCompanies().catch(() => {});
}

function renderCompanyPage() {
  const c = openedCompany();
  if (!c) { redirect(tabRoute('companies')); return; } // компанию закрыли или к ней пропал доступ
  renderCompanyHead(c);
  renderPlant(c);
  renderStock(c);
  const time = new Date(c.nextDividendAt).toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit' });
  const pool = c.cash * c.dividendRate;
  document.getElementById('companyCash').textContent = fmtRef(c.cash);
  setHtml('companyDividends', factsHtml([
    ['Следующие дивиденды', `${fmtRef(pool)}`],
    ['Из них вам', fmtRef(pool * companyShare(c))],
    ['Выплата в', time],
  ]));
  setHtml('companyContracts', lastContracts.filter(x => x.customer === c.ticker || x.executor === c.ticker).map(x =>
    `<a class="contract-line asset-link" href="#/companies/contracts"><span>${escapeAttr(x.title)} <span class="chip">${CONTRACT_STATUS[x.status]}</span></span><b>${fmtRef(x.reward)}</b></a>`
  ).join('') || '<div class="muted">Контрактов пока нет.</div>');
}

// Цена и показатели — обновляются каждый тик
function renderCompanyHead(c = openedCompany()) {
  if (!c) return;
  const stats = marketStats[c.ticker] || {}, price = companyPrice(c);
  setHtml('companyIcon', iconHtml(c.ticker));
  document.getElementById('companyName').textContent   = c.name;
  document.getElementById('companyTicker').textContent = c.ticker;
  document.getElementById('companyPrice').textContent  = fmtRef(price, priceDecimals(price));
  document.getElementById('companyTrade').href = assetRoute(c.ticker);
  setHtml('companyChange', stats.change24h == null ? '' : `${pctHtml(stats.change24h)} <span class="muted">24 ч</span>`);
  setHtml('companyFacts', factsHtml([
    ['Капитализация', fmtCompactRef(stats.marketCap)],
    ['Владелец', c.ownerNation === myUsername ? '<span class="chip mine">Вы</span>' : escapeAttr(c.ownerNation)],
    ['Доступ к акциям', c.visibility === 'public' ? 'Для всех' : 'Только владелец и союзы'],
    ['Всего акций', fmtCompact(c.supply)],
    ['Ваши акции', c.myShares > 0 ? `${fmtAmount(c.myShares)} (${fmt(companyShare(c) * 100, 2)}%)` : '—'],
    ['Стоят сейчас', c.myShares > 0 && fmtRef(c.myShares * price)],
    ['Заморожено', c.lock?.shares > 0 && fmtAmount(c.lock.shares)],
    ['Часть освободится', c.lock?.shares > 0 && new Date(c.lock.nextAt).toLocaleDateString(LOCALE)],
  ]));
}

// Производство (правила — в game/production.js). До постройки показываем,
// что даст первый уровень.
function plantPlan(p) {
  const level  = Math.max(1, p.level);
  const output = p.perHour * level;
  const inputs = Object.entries(p.inputs).map(([coin, need]) => [coin, need * output]);
  const profit = tradeUsdForQty(p.resource, 'sell', output) - p.unitCost * output
    - inputs.reduce((sum, [coin, amount]) => sum + tradeUsdForQty(coin, 'buy', amount), 0);
  return { output, inputs, profit };
}

function renderPlant(c) {
  const p = c.plant;
  document.getElementById('plantCard').classList.toggle('hidden', !p);
  if (!p) return;
  const { output, inputs, profit } = plantPlan(p);
  document.getElementById('plantTitle').textContent = `Производство: ${plantGoods(p)}`;
  const state = document.getElementById('plantState');
  state.textContent = !p.level ? 'Не построено' : p.producing ? 'Работает' : 'Остановлено';
  state.className   = `chip${p.level ? (p.producing ? ' good' : ' bad') : ''}`;
  setHtml('plantLevel', `<span>Уровень ${p.level} из ${p.maxLevel}</span><span class="level-bar">${
    Array.from({ length: p.maxLevel }, (_, i) => `<i${i < p.level ? ' class="on"' : ''}></i>`).join('')}</span>`);
  setHtml('plantFacts', factsHtml([
    ['Выпуск в час', fmtGoods(output, p.resource)],
    ['Расходы в час', fmtRef(p.unitCost * output)],
    ['Сырьё в час', inputs.map(([coin, amount]) => fmtGoods(amount, coin)).join(', ')],
    ['Прибыль в час по рынку', `<span class="${profit < 0 ? 'dn' : 'up'}">${fmtRef(profit)}</span>`],
    ['Партия через', p.level && p.producing && '<span id="plantTimer"></span>'],
    ['Прошлая партия', p.lastRun && fmtGoods(p.lastRun.made, p.resource)],
    ['Что помешало', p.lastRun?.reason && `<span class="dn">${escapeAttr(p.lastRun.reason)}</span>`],
  ]));
  renderPlantTimer();
  document.getElementById('plantOwner').classList.toggle('hidden', c.ownerNation !== myUsername);
  const build = document.getElementById('plantBuild'), toggle = document.getElementById('plantToggle');
  build.classList.toggle('hidden', p.nextCost === null);
  build.textContent = p.level ? `Улучшить за ${fmtRef(p.nextCost)}` : `Построить за ${fmtRef(p.nextCost)}`;
  toggle.classList.toggle('hidden', !p.level);
  toggle.textContent = p.producing ? 'Остановить' : 'Запустить';
}

// Обратный отсчёт до партии. Её выпускает ближайший тик после нуля,
// поэтому на нуле переспрашиваем сервер, пока не придёт новый срок.
let batchAskedAt = 0;
function renderPlantTimer() {
  const el = document.getElementById('plantTimer'), plant = openedCompany()?.plant;
  if (!el || !plant) return;
  const left = Math.max(0, Math.ceil((plant.nextAt - Date.now()) / 1000));
  el.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  if (left === 0 && Date.now() - batchAskedAt > 5000) {
    batchAskedAt = Date.now();
    refreshCompanies().catch(() => {});
  }
}
setInterval(renderPlantTimer, 1000);

async function plantAction(question, path, body) {
  const err = document.getElementById('plantError');
  err.textContent = '';
  if (question && !confirm(question)) return;
  try {
    const res = await api('POST', path, { ticker: currentCompany, ...body });
    if (res.error) { err.textContent = res.error; return; }
    await refreshCompanies();
  } catch (_) { err.textContent = 'Нет связи с сервером'; }
}
document.getElementById('plantBuild').addEventListener('click', () => {
  const { ticker, plant: p } = openedCompany();
  plantAction(`Построить уровень ${p.level + 1} за ${fmtRef(p.nextCost)}?\nВыпуск станет ${fmtGoods(p.perHour * (p.level + 1), p.resource)} в час. Деньги уйдут из кассы ${ticker}.`, '/api/company/build');
});
document.getElementById('plantToggle').addEventListener('click', () => {
  const on = !openedCompany().plant.producing;
  plantAction(on ? '' : 'Остановить производство?\nНачатый час пропадёт.', '/api/company/producing', { on });
});

// Склад: сырьё, готовая продукция и монеты с контрактов (game/contracts.js)
function renderStock(c) {
  const own = c.ownerNation === myUsername, p = c.plant;
  const { inputs, output } = p ? plantPlan(p) : { inputs: [], output: 0 };
  const need  = Object.fromEntries(inputs);
  const coins = [...new Set([...(p ? [p.resource] : []), ...Object.keys(need), ...Object.keys(c.held)])];
  setHtml('stockBody', coins.map(coin => {
    const amount = c.held[coin] || 0, unit = resources[coin]?.unit || '';
    const flow   = coin === p?.resource ? `<span class="up">+${fmtAmount(output)}</span>` : need[coin] ? `<span class="dn">−${fmtAmount(need[coin])}</span>` : '—';
    const left   = coin === p?.resource ? (p.stockCap > 0 ? `занято ${fmt(amount / p.stockCap * 100, 0)}%` : '—')
      : need[coin] ? (amount > 0 ? `на ${fmtDuration(amount / need[coin] * 3_600_000)}` : '<span class="dn">пусто</span>') : '—';
    return `<tr>
      <td><span class="stock-coin">${iconHtml(coin)}${escapeAttr(resources[coin]?.name || coin)}</span></td>
      <td>${fmtAmount(amount)} ${escapeAttr(unit)}</td>
      <td class="s-wide">${flow}</td>
      <td>${left}</td>
      <td class="s-wide">${fmtCompactRef(amount * (prices[coin] || 0))}</td>
      <td class="stock-act">${own && need[coin] ? `<button type="button" class="buy-btn" data-stock="buy" data-coin="${coin}">Купить</button>` : ''}${
        own && amount > 0 ? `<button type="button" class="buy-btn" data-stock="sell" data-coin="${coin}">Продать</button>` : ''}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="6" class="table-empty">Склад пуст</td></tr>');
}

// ── Окно склада: закупка сырья и продажа ─────────────────────────────────────
const stockDeal   = { side: 'buy', coin: null, share: null };
const stockInput  = document.getElementById('stockAmount');
const stockDialog = document.getElementById('stockDialog');

document.getElementById('stockBody').addEventListener('click', e => {
  const btn = e.target.closest('[data-stock]');
  if (!btn) return;
  Object.assign(stockDeal, { side: btn.dataset.stock, coin: btn.dataset.coin, share: null });
  const buy = stockDeal.side === 'buy';
  document.getElementById('stockTitle').textContent    = `${buy ? 'Купить' : 'Продать'} ${resources[stockDeal.coin]?.name || stockDeal.coin}`;
  document.getElementById('stockAvailLbl').textContent = buy ? 'В кассе' : 'На складе';
  document.getElementById('stockUnit').textContent     = resources[stockDeal.coin]?.unit || stockDeal.coin;
  // Закупка — на сколько часов работы хватит, продажа — какая часть запаса
  document.getElementById('stockPresets').innerHTML = (buy ? [[6, '6 ч'], [24, '1 д'], [72, '3 д'], [168, '7 д']] : [[25, '25%'], [50, '50%'], [75, '75%'], [100, '100%']])
    .map(([value, text]) => `<button type="button" class="trade-preset-btn" data-share="${value}">${text}</button>`).join('');
  document.getElementById('stockSubmit').className = `btn trade-btn-main ${stockDeal.side}`;
  document.getElementById('stockSubmit').textContent = buy ? 'Купить на склад' : 'Продать';
  document.getElementById('stockError').textContent = '';
  stockInput.value = '';
  renderStockDeal();
  stockDialog.showModal();
});

// При выбранной доле берём точный запас, а не округлённое число из поля
function stockAmount() {
  const { side, coin, share } = stockDeal, c = openedCompany();
  if (!share) return parseFloat(stockInput.value) || 0;
  if (side === 'sell') return (c.held[coin] || 0) * (share / 100);
  return (Object.fromEntries(plantPlan(c.plant).inputs)[coin] || 0) * share;
}

function renderStockDeal() {
  const { side, coin, share } = stockDeal, c = openedCompany();
  if (!c) return;
  const amount = stockAmount(), buy = side === 'buy';
  document.getElementById('stockAvail').textContent = buy ? fmtRef(c.cash) : fmtGoods(c.held[coin] || 0, coin);
  document.querySelectorAll('#stockPresets [data-share]').forEach(b => b.classList.toggle('on', Number(b.dataset.share) === share));
  if (share) stockInput.value = Number(amount.toPrecision(8));
  const usd  = tradeUsdForQty(coin, side, amount);
  const move = Math.expm1((priceImpacts[coin] || 0) * amount * (buy ? 1 : -1)) * 100;
  setHtml('stockSummary', !(amount > 0) ? '' : [
    [buy ? 'Уйдёт из кассы' : 'Придёт в кассу', `≈ ${fmtRef(usd)}`],
    ['Цена с комиссией', fmtRef(usd / amount, usd / amount < 1 ? 5 : 2)],
    ...(Math.abs(move) >= 0.1 ? [['Сдвиг цены', `${move > 0 ? '+' : ''}${fmt(move, 1)}%`]] : []),
  ].map(([label, value]) => `<div><span>${label}</span><b>${value}</b></div>`).join(''));
}
document.getElementById('stockPresets').addEventListener('click', e => {
  const btn = e.target.closest('[data-share]');
  if (!btn) return;
  stockDeal.share = Number(btn.dataset.share);
  document.getElementById('stockError').textContent = '';
  renderStockDeal();
});
stockInput.addEventListener('input', () => { stockDeal.share = null; document.getElementById('stockError').textContent = ''; renderStockDeal(); });
document.getElementById('stockForm').addEventListener('submit', async e => {
  e.preventDefault();
  const err = document.getElementById('stockError'), btn = document.getElementById('stockSubmit');
  const amount = stockAmount();
  err.textContent = '';
  if (!(amount > 0)) { err.textContent = 'Укажи количество'; return; }
  btn.disabled = true;
  try {
    const res = await api('POST', `/api/company/${stockDeal.side}`, { ticker: currentCompany, coin: stockDeal.coin, amount });
    if (res.error) { err.textContent = res.error; return; }
    stockDialog.close();
    await refreshCompanies();
  } catch (_) { err.textContent = 'Нет связи с сервером'; } finally { btn.disabled = false; }
});

// Все окна закрываются крестиком и щелчком мимо
document.querySelectorAll('dialog').forEach(dialog => dialog.addEventListener('click', e => {
  if (e.target === dialog || e.target.closest('[data-close]')) dialog.close();
}));

// У дробей меньше единицы — четыре значащие цифры, иначе 0,00002 BTC стало бы нулём
function fmtAmount(n) {
  return Number(n || 0).toLocaleString(LOCALE, Math.abs(n) < 1 ? { maximumSignificantDigits: 4 } : { maximumFractionDigits: 4 });
}
// «20 барр. OIL», а у монет без единицы — «20 BTC»
function fmtGoods(n, coin) { return [fmtAmount(n), resources[coin]?.unit, coin].filter(Boolean).join(' '); }

async function refreshCompanies() {
  if (isShown('companiesView')) loadFounding().catch(() => {});
  const [companies, contracts] = await Promise.all([api('GET', '/api/companies'), api('GET', '/api/contracts')]);
  if (Array.isArray(contracts)) lastContracts = contracts;
  if (Array.isArray(companies)) lastCompanies = companies;
  renderCompanies();
  renderContracts();
}
// Касса растёт и без действий самого игрока — от комиссий и чужих взносов
const companiesOpen = () => isShown('companiesView') || isShown('companyView');
setInterval(() => { if (companiesOpen()) refreshCompanies().catch(() => {}); }, 30_000);

// ── СВОЯ КОМПАНИЯ: заявка (правила — в game/founding.js) ─────────────────────
let founding = null;

async function loadFounding() {
  const res = await api('GET', '/api/founding');
  if (res.error) return;
  founding = res;
  const a = res.application, pending = a?.status === 'pending';
  const show = (id, on) => document.getElementById(id).classList.toggle('hidden', !on);
  showFoundingButton();
  show('foundingBanner', pending || (a && !res.ownsCompany));
  show('foundingCancel', pending);
  document.getElementById('foundingStatus').textContent =
    pending ? `Заявка на компанию «${a.name}» (${a.ticker}) на рассмотрении. После одобрения спишется ${fmtRef(a.amount + a.fee)}.`
    : a ? `Заявка на компанию «${a.name}» (${a.ticker}) отклонена${a.reason ? `. Причина: ${a.reason}` : '.'}` : '';
  const field = document.getElementById('foundingForm').elements;
  fillOptions(field.resource, [
    ['', 'Выберите'],
    ...res.resources.map(r => [r.ticker, `${r.name} — завод ${fmtRef(r.buildCost)}`]),
    ['-', 'Пока ничего'],
  ]);
  field.amount.min = res.min;
  field.amount.max = res.max;
  field.amount.placeholder = res.min;
  updateFoundingHint();
}

function showFoundingButton() {
  const can = founding?.enabled && !founding.ownsCompany && founding.application?.status !== 'pending' && isShown('companiesPane');
  document.getElementById('foundingOpen').classList.toggle('hidden', !can);
}

function updateFoundingHint() {
  if (!founding) return;
  const amount  = parseFloat(document.getElementById('foundingForm').elements.amount.value) || 0;
  const mine    = founding.totalShares * founding.founderPct / 100;
  document.getElementById('foundingHint').textContent = amount > 0
    ? `Спишется ${fmtRef(amount + founding.fee)}, из них ${fmtRef(founding.fee)} — сбор биржи. Вы получите ${fmt(mine, 0)} акций по ${fmtRef(amount / mine, 4)}.`
    : `Вложить можно от ${fmtRef(founding.min)} до ${fmtRef(founding.max)}, сбор биржи ${fmtRef(founding.fee)}.`;
}

document.getElementById('foundingForm').addEventListener('input', updateFoundingHint);
document.getElementById('foundingForm').addEventListener('submit', async e => {
  e.preventDefault();
  const form = e.target, err = document.getElementById('foundingError');
  err.textContent = '';
  const res = await api('POST', '/api/founding/apply', Object.fromEntries(new FormData(form)));
  if (res.error) { err.textContent = res.error; return; }
  form.reset();
  document.getElementById('foundingDialog').close();
  await loadFounding();
});
document.getElementById('foundingOpen').addEventListener('click', () => document.getElementById('foundingDialog').showModal());
document.getElementById('foundingCancel').addEventListener('click', async () => {
  if (!confirm('Отозвать заявку?')) return;
  await api('POST', '/api/founding/cancel');
  await loadFounding();
});

document.getElementById('depositForm').addEventListener('submit', async e => {
  e.preventDefault();
  const ticker = currentCompany;
  const err    = document.getElementById('depositError'), done = document.getElementById('depositDone');
  const input  = document.getElementById('depositAmount');
  const amount = parseFloat(input.value);
  err.textContent = done.textContent = '';
  if (!(amount > 0)) { err.textContent = 'Укажи сумму'; return; }
  if (!confirm(`Внести ${fmtRef(amount)} в кассу ${ticker}?\nЗабрать взнос обратно нельзя.`)) return;
  const res = await api('POST', '/api/company/deposit', { ticker, amount });
  if (res.error) { err.textContent = res.error; return; }
  input.value = '';
  done.textContent = `Внесено: ${fmtRef(amount)}`;
  loadState();
});

// ── КОНТРАКТЫ ────────────────────────────────────────────────────────────────
let lastContracts = [];
const contractCards = new Map(); // id → { card, status }
const CONTRACT_STATUS = {
  open: 'Свободен', active: 'Выполняется', review: 'Ждёт решения ГМа',
  done: 'Выполнен', failed: 'Сорван', cancelled: 'Снят',
};
const myCompanies = () => lastCompanies.filter(c => c.ownerNation === myUsername);

function fmtDuration(ms) {
  const minutes = Math.max(0, Math.ceil(ms / 60_000));
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes / 60) % 24;
  return [days && `${days} д`, hours && `${hours} ч`, !days && minutes % 60 && `${minutes % 60} мин`].filter(Boolean).join(' ') || '0 мин';
}

// Сколько из amount придётся докупать: сначала расходуется склад
function supplyCost(contract, amount) {
  const stock = lastCompanies.find(c => c.ticker === contract.executor)?.held?.[contract.coin] || 0;
  const toBuy = Math.max(0, amount - stock);
  return { toBuy, fromStock: amount - toBuy, cost: toBuy > 0 ? tradeUsdForQty(contract.coin, 'buy', toBuy) : 0 };
}

// Что игрок может сделать с контрактом прямо сейчас
function contractAction(c) {
  if (c.status === 'open' && c.isCustomer) return 'cancel';
  if (c.status === 'open') return myCompanies().length ? 'take' : null;
  if (c.status === 'active' && c.isExecutor) return c.type === 'supply' ? 'supply' : 'submit';
  return null;
}
const CONTRACT_BUTTON = { cancel: 'Снять контракт', take: 'Взять контракт', supply: 'Закупить и сдать', submit: 'Сдать работу' };

const CONTRACT_FILTER = {
  all:  () => true,
  open: c => c.status === 'open',
  mine: c => c.isCustomer || c.isExecutor,
};
let contractFilter = 'all';
document.getElementById('contractFilter').addEventListener('click', e => {
  const btn = e.target.closest('[data-filter]');
  if (!btn) return;
  contractFilter = btn.dataset.filter;
  document.querySelectorAll('#contractFilter [data-filter]').forEach(b => b.classList.toggle('on', b === btn));
  renderContracts();
});
document.getElementById('contractOpen').addEventListener('click', () => document.getElementById('contractDialog').showModal());

function renderContracts() {
  const own = myCompanies();
  const shown = lastContracts.filter(CONTRACT_FILTER[contractFilter]);
  document.getElementById('contractsCount').textContent = lastContracts.filter(CONTRACT_FILTER.open).length || '';
  document.getElementById('contractsEmpty').classList.toggle('hidden', shown.length > 0);
  document.getElementById('contractOpen').classList.toggle('hidden', !own.length || !isShown('contractsPane'));
  const form = document.getElementById('newContractForm');
  fillOptions(form.elements.customer, own.map(c => [c.ticker, `${c.name} (${c.ticker}), в кассе ${fmtRef(c.cash)}`]));
  fillOptions(form.elements.coin, currentCoins.filter(t => !allCompanyTickers.includes(t)).map(t => [t, t]));

  const ids = new Set(shown.map(c => c.id));
  for (const [id, { card }] of contractCards) if (!ids.has(id)) { card.remove(); contractCards.delete(id); }

  const list = document.getElementById('contractsList');
  shown.forEach((c, i) => {
    let entry = contractCards.get(c.id);
    if (!entry) {
      const card = document.getElementById('contractTpl').content.firstElementChild.cloneNode(true);
      entry = { card };
      card.querySelector('form').addEventListener('submit', e => { e.preventDefault(); runContractAction(entry); });
      card.querySelector('[data-a=amount] input').addEventListener('input', () => renderSupplyHint(entry));
      contractCards.set(c.id, entry);
    }
    entry.contract = c;
    // Переставляем, только если порядок изменился: иначе поле ввода теряло бы фокус
    if (list.children[i] !== entry.card) list.insertBefore(entry.card, list.children[i] || null);
    renderContractCard(entry, own);
  });
}

function fillOptions(select, options) {
  const key = JSON.stringify(options);
  if (select.dataset.key === key) return;
  const old = select.value;
  select.replaceChildren(...options.map(([value, text]) => new Option(text, value)));
  if (options.some(([value]) => value === old)) select.value = old;
  select.dataset.key = key;
}

function renderContractCard(entry, own) {
  const { card, contract: c } = entry;
  const set = (field, text) => {
    const el = card.querySelector(`[data-f=${field}]`);
    el.textContent = text || '';
    el.classList.toggle('hidden', !text);
  };
  const live = c.status === 'open' || c.status === 'active';
  const left = c.type === 'supply' ? c.amount - c.delivered : 0;
  set('title',       c.title);
  set('description', c.description);
  set('status',      CONTRACT_STATUS[c.status]);
  card.querySelector('[data-f=status]').classList.toggle('good', c.status === 'open' || c.status === 'done');
  card.querySelector('[data-f=status]').classList.toggle('bad', c.status === 'failed');
  set('reward',      fmtRef(c.reward));
  set('deposit',     c.deposit > 0 ? fmtRef(c.deposit) : 'не нужен');
  card.querySelector('[data-f=facts]').innerHTML = factsHtml([
    ['Заказчик', escapeAttr(c.customerLabel)],
    ['Исполнитель', c.executorLabel && escapeAttr(c.executorLabel)],
    ['Срок', c.status === 'open' ? fmtDuration(c.durationMs) : c.status === 'active' && `осталось ${fmtDuration(c.deadline - Date.now())}`],
    ['Сдано', c.type === 'supply' && c.executor && `${fmtAmount(c.delivered)} из ${fmtGoods(c.amount, c.coin)}`],
    ['Закупка остатка сейчас', live && left > 0 && fmtRef(supplyCost(c, left).cost)],
  ]);

  const action = contractAction(c);
  const part   = name => card.querySelector(`[data-a=${name}]`);
  card.querySelector('form').classList.toggle('hidden', !action);
  part('company').classList.toggle('hidden', action !== 'take');
  part('amount').classList.toggle('hidden', action !== 'supply');
  part('submit').textContent = CONTRACT_BUTTON[action] || '';
  if (action === 'take') fillOptions(part('company').querySelector('select'), own.map(o => [o.ticker, `${o.name} (${o.ticker}), в кассе ${fmtRef(o.cash)}`]));
  if (action === 'supply') part('amount').querySelector('input').placeholder = `весь остаток: ${fmtAmount(left)}`;
  renderSupplyHint(entry);
}

function supplyAmount({ card, contract }) {
  const raw = card.querySelector('[data-a=amount] input').value;
  return raw === '' ? contract.amount - contract.delivered : parseFloat(raw);
}

function renderSupplyHint(entry) {
  const { card, contract } = entry;
  const hint = card.querySelector('[data-a=hint]');
  const amount = contractAction(contract) === 'supply' ? supplyAmount(entry) : 0;
  hint.classList.toggle('hidden', !(amount > 0));
  if (!(amount > 0)) return;
  const { toBuy, fromStock, cost } = supplyCost(contract, amount);
  hint.textContent = [
    fromStock > 0 && `Со склада ${fmtGoods(fromStock, contract.coin)}`,
    toBuy > 0 && `Из кассы уйдёт около ${fmtRef(cost)}${impactNote(contract.coin, 'buy', toBuy)}`,
  ].filter(Boolean).join('. ');
}

async function runContractAction(entry) {
  const { card, contract: c } = entry;
  const action = contractAction(c);
  const err    = card.querySelector('[data-f=error]');
  const button = card.querySelector('[data-a=submit]');
  const body   = { id: c.id };
  let question;
  err.textContent = '';
  if (action === 'take') {
    body.ticker = card.querySelector('[data-a=company] select').value;
    question = `Взять контракт «${c.title}» от имени ${body.ticker}?` + (c.deposit > 0 ? `\nИз кассы уйдёт залог ${fmtRef(c.deposit)}. Если не успеть, он достанется заказчику.` : '');
  } else if (action === 'supply') {
    body.amount = supplyAmount(entry);
    if (!(body.amount > 0)) { err.textContent = 'Укажи количество'; return; }
    question = `Сдать ${fmtGoods(body.amount, c.coin)}? Из кассы уйдёт около ${fmtRef(supplyCost(c, body.amount).cost)}.`;
  } else if (action === 'submit') question = `Сдать работу «${c.title}» на проверку ГМу?`;
  else if (action === 'cancel')   question = `Снять контракт «${c.title}»? Награда вернётся в кассу.`;
  else return;
  if (!confirm(question)) return;

  button.disabled = true;
  try {
    const res = await api('POST', `/api/contract/${action}`, body);
    if (res.error) { err.textContent = res.error; return; }
    card.querySelector('[data-a=amount] input').value = '';
    await refreshCompanies();
  } catch (_) { err.textContent = 'Нет связи с сервером'; } finally { button.disabled = false; }
}

(function initNewContractForm() {
  const form  = document.getElementById('newContractForm');
  const field = form.elements;
  const update = () => {
    form.querySelectorAll('[data-for]').forEach(el => el.classList.toggle('hidden', el.dataset.for !== field.type.value));
    const amount = parseFloat(field.amount.value);
    form.querySelector('[data-f=hint]').textContent = field.type.value === 'supply' && amount > 0
      ? `Купить столько на бирже сейчас стоит около ${fmtRef(tradeUsdForQty(field.coin.value, 'buy', amount))}. Награда должна быть выше, иначе контракт никому не выгоден.`
      : '';
  };
  form.addEventListener('input', update);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const err = form.querySelector('[data-f=error]');
    err.textContent = '';
    const res = await api('POST', '/api/contract/create', Object.fromEntries(new FormData(form)));
    if (res.error) { err.textContent = res.error; return; }
    ['amount', 'title', 'description', 'reward'].forEach(name => { field[name].value = ''; });
    update();
    document.getElementById('contractDialog').close();
    await refreshCompanies();
  });
})();

socket.on('contractsUpdate', () => { if (companiesOpen()) refreshCompanies().catch(() => {}); });

function openAsset(ticker) {
  if (!ticker || !currentCoins.includes(ticker)) return;
  showView('assetView');
  setActiveTab('trading');
  currentAsset = ticker;
  renderAssetHeader();
  selectedCoin = ticker;
  // Без библиотеки графиков (не загрузилась) торговать всё равно можно
  try { showChart().catch(console.error); } catch (e) { console.error('Не удалось построить график:', e); }
  setTradeSide('buy');
  document.getElementById('tradePrice').value = '';
  document.getElementById('tradeDone').textContent = '';
  document.getElementById('assetOrdersError').textContent = '';
  renderAssetOrders();
  loadOrderBook();
  loadTopHolders(ticker);
}

document.getElementById('assetTabs').addEventListener('click', e => {
  const btn = e.target.closest('[data-pane]');
  if (!btn) return;
  document.querySelectorAll('#assetTabs [data-pane]').forEach(b => {
    b.classList.toggle('on', b === btn);
    document.getElementById(b.dataset.pane).classList.toggle('hidden', b !== btn);
  });
  loadTopHolders(currentAsset);
});

// Обновляется каждый тик, поэтому только пока вкладка открыта
async function loadTopHolders(ticker) {
  const body = document.getElementById('topHoldersBody');
  if (document.getElementById('assetHoldersPane').classList.contains('hidden')) return;
  try {
    const res = await fetch(`/api/holders?coin=${encodeURIComponent(ticker)}`);
    const data = await res.json();
    const holders = Array.isArray(data) ? data : [];
    if (!holders.length) {
      body.innerHTML = '<tr><td colspan="3" style="color:var(--mu);text-align:center;padding:16px">Держателей пока нет</td></tr>';
      return;
    }
    const dec = (prices[ticker] || 0) < 1 ? 4 : 2;
    body.innerHTML = holders.map((h, i) => {
      // Основной процент — доля от Circulating Supply (совпадает с тем, от
      // чего считается Market Cap); доля от Max Supply — мелко рядом, в title.
      const pctStr = h.pct != null
        ? ` <span class="muted" title="${h.pctOfMax != null ? fmt(h.pctOfMax, h.pctOfMax < 1 ? 2 : 1) + '% от Max Supply' : ''}">(${fmt(h.pct, h.pct < 1 ? 2 : 1)}%)</span>`
        : '';
      return `<tr>
        <td>${i + 1}</td>
        <td>${h.isBot ? '🤖 ' : ''}${escapeAttr(h.username)}</td>
        <td>${fmt(h.amount, dec)}${pctStr}</td>
      </tr>`;
    }).join('');
  } catch (_) { /* нет доступа — оставляем как было */ }
}

function renderFeed(events) {
  const feed = document.getElementById('activityFeed');
  if (!feed) return;
  feed.innerHTML = events.map(e => // приходят от новых к старым
    {
    const t = new Date(e.ts);
    const time = t.getHours().toString().padStart(2,'0') + ':' + t.getMinutes().toString().padStart(2,'0');
    return `<div class="feed-item"><span>${escapeAttr(e.text)}</span><span class="feed-time">${time}</span></div>`;
  }).join('');
}

// Монеты = свободные монеты + зарезервированные под ордера
function portfolioCoinValue(wallet, p, coins) {
  return coins.reduce(
    (s, c) => s + ((wallet[c] || 0) + (lastLockedCoins[c] || 0)) * (p[c] || 0),
    0
  );
}

// Итого, монеты и наличные показываются в местной валюте
// игрока (её задаёт админ) — это то, что видит игрок каждый день.
// Референсный эквивалент в кредитах (USC) — мелким текстом снизу, только
// когда у игрока действительно свой курс (иначе строка не нужна).
function updateBudgetLocal(refTotal) {
  const elLocal = document.getElementById('sTotalLocal');
  if (!elLocal) return;
  elLocal.textContent = myCurrency.rate === 1 ? '' : `≈ ${fmtRef(refTotal)}`;
}

function recalcByPrices(p) {
  if (lastWallet) {
    renderPortfolio(lastWallet, currentCoins);
    const coinsVal = portfolioCoinValue(lastWallet, p, currentCoins);
    const total = lastWallet.usd + lastLockedUsd + coinsVal - lastDebt;
    const elTotal = document.getElementById('sTotal');
    const elPort  = document.getElementById('sPort');
    if (elTotal) elTotal.textContent = fmtLocal(total);
    if (elPort)  elPort.textContent  = fmtLocal(coinsVal);
    updateBudgetLocal(total);
  }
  if (lastPlayers) renderLeaderboard(lastPlayers, p);
  renderTradeForm();
}

// ── ТОРГОВАЯ ФОРМА ───────────────────────────────────────────────────────────
// Одна форма на всё: покупка или продажа, по рынку или по своей цене; объём
// вводится деньгами или количеством либо выбирается долей от доступного.
const trade = { side: 'buy', kind: 'market', unit: 'usd', pct: null };
const tradeInput = document.getElementById('tradeAmount');
const tradePrice = document.getElementById('tradePrice');

// На телефоне форма сделки спрятана и выезжает снизу; на широком экране класс open ничего не меняет
function toggleTradeSheet(open) { document.getElementById('tradeCard').classList.toggle('open', open); }
document.getElementById('tradeBar').addEventListener('click', e => {
  const side = e.target.closest('[data-sheet]')?.dataset.sheet;
  if (!side) return;
  e.stopPropagation(); // иначе это же нажатие сочтётся щелчком мимо формы
  document.getElementById('tradeDone').textContent = '';
  setTradeSide(side);
  renderTradeForm();
  toggleTradeSheet(true);
});
document.getElementById('tradeSheetClose').addEventListener('click', () => toggleTradeSheet(false));
document.addEventListener('click', e => { if (!e.target.closest('#tradeCard, .ob-row')) toggleTradeSheet(false); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') toggleTradeSheet(false); });

function setTradeSide(side) {
  trade.side = side;
  trade.unit = side === 'buy' ? 'usd' : 'qty';
  trade.pct  = null;
  tradeInput.value = '';
  renderTradeForm();
}

function setTradeKind(kind) {
  trade.kind = kind;
  if (kind === 'limit' && !tradePrice.value) {
    const price = prices[currentAsset] || 0;
    tradePrice.value = Number(price.toFixed(price < 1 ? 5 : 2)) || '';
  }
  renderTradeForm();
}

// Сколько получится по введённому: { qty, usd, price } или null, если не введено.
// qty = Infinity — такую сумму продажей не выручить.
function tradePlan() {
  const coin = currentAsset, { side, kind, unit, pct } = trade;
  const buy   = side === 'buy';
  const limit = kind === 'limit' ? parseFloat(tradePrice.value) : null;
  if (!(prices[coin] > 0) || (kind === 'limit' && !(limit > 0))) return null;

  const usdOf = qty => limit ? qty * limit * (buy ? 1 + TRADE_FEE : 1 - TRADE_FEE) : tradeUsdForQty(coin, side, qty);
  const qtyOf = usd => (limit ? usd / (limit * (buy ? 1 + TRADE_FEE : 1 - TRADE_FEE)) : tradeQtyForUsd(coin, side, usd)) * TRADE_ROUNDING;

  let qty;
  if (pct) {
    // Доля считается заново перед каждой сделкой: цена и кошелёк меняются.
    // По рынку нельзя купить больше, чем есть у биржи.
    qty = buy ? qtyOf((lastWallet?.usd || 0) * pct / 100) : (lastWallet?.[coin] || 0) * (pct / 100); // скобки важны: x * 100 / 100 бывает больше x
    if (buy && !limit) qty = Math.min(qty, marketStats[coin]?.exchangeReserve ?? Infinity);
  } else {
    const value = parseFloat(tradeInput.value);
    if (!(value > 0)) return null;
    qty = unit === 'usd' ? qtyOf(value) : value;
  }
  if (!(qty > 0)) return null;
  const usd = usdOf(qty);
  return { qty, usd, price: limit || usd / qty };
}

function renderTradeForm() {
  const coin = currentAsset;
  if (!coin) return;
  const { side, kind, unit, pct } = trade;
  const buy = side === 'buy';
  const on  = (id, key, value) => document.querySelectorAll(`#${id} [data-${key}]`).forEach(b => {
    b.classList.toggle('on', b.dataset[key] === String(value));
    b.setAttribute('aria-pressed', b.dataset[key] === String(value));
  });
  on('tradeSides', 'side', side);
  on('tradeKinds', 'kind', kind);
  on('tradePresets', 'pct', pct);

  const local = usd => myCurrency.rate === 1 ? '' : ` (≈ ${fmtLocal(usd)})`;
  const cash  = lastWallet?.usd || 0;
  document.getElementById('tradeSheetTitle').textContent = `${coin} ${fmtRef(prices[coin] || 0, priceDecimals(prices[coin] || 0))}`;
  document.getElementById('tradeAvail').textContent = buy ? fmtRef(cash) + local(cash) : fmtGoods(lastWallet?.[coin] || 0, coin);
  document.getElementById('tradePriceField').classList.toggle('hidden', kind !== 'limit');
  document.getElementById('tradeAmountLbl').textContent = unit === 'usd' ? 'Сумма' : 'Кол-во';
  document.getElementById('tradeUnit').textContent = `${unit === 'usd' ? 'USC' : resources[coin]?.unit || coin} ⇄`;

  const plan = tradePlan();
  if (pct) tradeInput.value = plan ? (unit === 'usd' ? plan.usd.toFixed(2) : Number(plan.qty.toPrecision(8))) : '';

  const rows = [];
  let note = '';
  if (plan && !Number.isFinite(plan.qty)) note = 'Столько за продажу не выручить: цена упадёт раньше';
  else if (plan) {
    const dec    = plan.price < 1 ? 5 : 2;
    const market = prices[coin];
    const total  = fmtRef(plan.usd) + local(plan.usd);
    rows.push(buy ? ['Получите', `≈ ${fmtGoods(plan.qty, coin)}`] : ['Продаёте', fmtGoods(plan.qty, coin)]);
    rows.push([buy ? (kind === 'limit' ? 'Резерв' : 'Заплатите') : 'Получите', `≈ ${total}`]);
    if (kind === 'market') {
      const move = Math.expm1((priceImpacts[coin] || 0) * plan.qty * (buy ? 1 : -1)) * 100;
      rows.push(['Цена с комиссией', fmtRef(plan.price, dec)]);
      if (Math.abs(move) >= 0.1) rows.push(['Сдвиг цены', `${move > 0 ? '+' : ''}${fmt(move, 1)}%`]);
    } else {
      const now = buy ? plan.price >= market * (1 + spreadFor(coin)) : plan.price <= market * (1 - spreadFor(coin));
      note = now ? 'Исполнится сразу' : 'Исполнится, когда цена дойдёт до указанной';
    }
  }
  document.getElementById('tradeSummary').innerHTML =
    rows.map(([label, value]) => `<div><span>${label}</span><b>${escapeAttr(value)}</b></div>`).join('') + (note && `<div class="note">${note}</div>`);

  const submit = document.getElementById('tradeSubmit');
  submit.textContent = kind === 'limit' ? 'Разместить ордер' : `${buy ? 'Купить' : 'Продать'} ${coin}`;
  submit.classList.toggle('buy', buy);
  submit.classList.toggle('sell', !buy);
}

document.getElementById('tradeForm').addEventListener('click', e => {
  const btn = e.target.closest('button');
  if (!btn || btn.type === 'submit') return;
  document.getElementById('tradeError').textContent = '';
  document.getElementById('tradeDone').textContent  = '';
  if (btn.dataset.side) setTradeSide(btn.dataset.side);
  if (btn.dataset.kind) setTradeKind(btn.dataset.kind);
  if (btn.dataset.pct)  { trade.pct = Number(btn.dataset.pct); tradeInput.value = ''; renderTradeForm(); }
  if (btn.id === 'tradeUnit') {
    // Введённое переводим в новую единицу, чтобы объём сделки не изменился
    const plan = tradePlan();
    trade.unit = trade.unit === 'usd' ? 'qty' : 'usd';
    if (!trade.pct) tradeInput.value = plan && Number.isFinite(plan.qty) ? Number((trade.unit === 'usd' ? plan.usd : plan.qty).toPrecision(8)) : '';
    renderTradeForm();
  }
});
document.getElementById('tradeForm').addEventListener('input', e => {
  if (e.target === tradeInput) trade.pct = null;
  document.getElementById('tradeError').textContent = '';
  document.getElementById('tradeDone').textContent  = '';
  renderTradeForm();
});

document.getElementById('tradeForm').addEventListener('submit', async e => {
  e.preventDefault();
  const err  = document.getElementById('tradeError');
  const done = document.getElementById('tradeDone');
  const btn  = document.getElementById('tradeSubmit');
  const coin = currentAsset, { side, kind } = trade;
  err.textContent = done.textContent = '';

  if (kind === 'limit' && !(parseFloat(tradePrice.value) > 0)) { err.textContent = 'Укажи цену исполнения'; return; }
  const plan = tradePlan();
  if (!plan) {
    err.textContent = !trade.pct ? 'Укажи сумму' : side === 'buy' ? 'Недостаточно денег' : `У вас нет ${coin}`;
    return;
  }
  if (!Number.isFinite(plan.qty)) return; // причина уже написана под полями

  btn.disabled = true; // двойное нажатие не должно провести две сделки
  try {
    const res = kind === 'limit'
      ? await api('POST', '/api/orders', { coin, side, price: plan.price, amount: plan.qty })
      : await api('POST', '/api/trade', { coin, amount: plan.qty, action: side });
    if (res.error) { err.textContent = res.error; return; }
    if (currentAsset === coin) {
      trade.pct = null;
      tradeInput.value = '';
      done.textContent = kind === 'limit' ? 'Ордер размещён' : `${side === 'buy' ? 'Куплено' : 'Продано'}: ${fmtGoods(plan.qty, coin)}`;
      loadTopHolders(coin);
    }
    if (res.wallet) lastWallet = res.wallet;
    await Promise.all([refreshAfterAction(), kind === 'limit' && loadOrders()]);
  } catch (_) {
    err.textContent = 'Нет связи с сервером';
  } finally {
    btn.disabled = false;
    renderTradeForm();
  }
});

// ── ЛИМИТНЫЕ ОРДЕРА ───────────────────────────────────────────────────────────
let lastBook   = null;
let maxOpenOrders = 20;

// Троттлинг сетевых обновлений: не чаще раза в 1.2с, с «хвостовым» вызовом
function throttled(fn, ms) {
  let last = 0, timer = null;
  return () => {
    const now = Date.now();
    if (now - last >= ms) { last = now; fn(); return; }
    if (timer) return;
    timer = setTimeout(() => { timer = null; last = Date.now(); fn(); }, ms - (now - last));
  };
}

function currentBookCoin() {
  return currentAsset || currentCoins[0] || '';
}

let lastOrders = null;

function renderOrders(data) {
  if (!data || data.error) return;
  lastOrders = data;
  if (data.maxOpen) maxOpenOrders = data.maxOpen;

  document.getElementById('ordersCount').textContent = `${(data.open || []).length} / ${maxOpenOrders}`;
  const parts = [];
  if ((data.lockedUsd || 0) > 0.005) parts.push(`${fmtRef(data.lockedUsd)}`);
  for (const [coin, amt] of Object.entries(data.lockedCoins || {})) {
    if (amt > 0) parts.push(`${fmt(amt, 6)} ${coin}`);
  }
  document.getElementById('ordersLocked').textContent = parts.length ? `🔒 В резерве под ордера: ${parts.join(' · ')}` : '';
  document.getElementById('ordersBody').innerHTML = orderRows(data.open || [], data.closed || []);
  renderAssetOrders();
}

// На странице актива — только ордера на него
function renderAssetOrders() {
  if (!currentAsset) return;
  const mine = list => (list || []).filter(o => o.coin === currentAsset);
  const open = mine(lastOrders?.open);
  document.getElementById('assetOrdersCount').textContent = open.length || '';
  document.getElementById('assetOrdersBody').innerHTML = orderRows(open, mine(lastOrders?.closed));
}

function orderRows(open, closed) {
  const rows = [];
  for (const o of open) {
    const dec  = o.price < 1 ? 5 : 2;
    const pct  = o.amount > 0 ? Math.min(100, Math.round(o.filled / o.amount * 100)) : 0;
    rows.push(`<tr>
      <td data-label="Актив">${o.coin}</td>
      <td data-label="Тип"><span class="${o.side === 'buy' ? 'ord-side-buy' : 'ord-side-sell'}">${o.side === 'buy' ? 'Покупка' : 'Продажа'}</span></td>
      <td data-label="Цена">${fmtRef(o.price, dec)}</td>
      <td data-label="Исполнено">${fmt(o.filled, 4)} / ${fmt(o.amount, 4)}<span class="ord-fill"><span style="width:${pct}%"></span></span></td>
      <td data-label="Действие"><button class="ord-cancel" data-cancel="${o._id}" aria-label="Отменить ордер">✕</button></td>
    </tr>`);
  }
  for (const o of closed.slice(0, 5)) {
    const dec = o.price < 1 ? 5 : 2;
    const st  = o.status === 'filled' ? 'исполнен ✅' : 'отменён';
    rows.push(`<tr class="ord-done">
      <td data-label="Актив">${o.coin}</td>
      <td data-label="Тип">${o.side === 'buy' ? 'Покупка' : 'Продажа'}</td>
      <td data-label="Цена">${fmtRef(o.price, dec)}</td>
      <td data-label="Исполнено">${fmt(o.filled, 4)} / ${fmt(o.amount, 4)}</td>
      <td data-label="Статус">${st}</td>
    </tr>`);
  }
  return rows.length ? rows.join('') : '<tr><td colspan="5" class="table-empty">Активных ордеров нет</td></tr>';
}

function renderOrderBook(book) {
  const asksEl = document.getElementById('obAsks');
  const bidsEl = document.getElementById('obBids');
  const midEl  = document.getElementById('obMid');
  if (!asksEl || !bidsEl || !midEl || !book || book.error) return;

  lastBook = book;
  const dec = book.price < 1 ? 5 : 2;
  const maxAmt = Math.max(
    ...(book.bids || []).map(l => l.amount),
    ...(book.asks || []).map(l => l.amount),
    0.000001
  );

  const row = (lvl, cls) => {
    const w = Math.min(100, Math.round(lvl.amount / maxAmt * 100));
    return `<div class="ob-row ${cls}${lvl.mine ? ' mine' : ''}" data-price="${lvl.price}">
      <span class="ob-depth" style="width:${w}%"></span>
      <span class="ob-price">${fmtRef(lvl.price, dec)}</span>
      <span>${fmt(lvl.amount, 4)}${lvl.count > 1 ? ` <span class="muted">×${lvl.count}</span>` : ''}</span>
    </div>`;
  };

  asksEl.innerHTML = (book.asks || []).length
    ? [...book.asks].reverse().map(l => row(l, 'ask')).join('')
    : '<div class="ob-empty">Нет заявок на продажу</div>';
  bidsEl.innerHTML = (book.bids || []).length
    ? book.bids.map(l => row(l, 'bid')).join('')
    : '<div class="ob-empty">Нет заявок на покупку</div>';

  midEl.innerHTML =
    `<span class="ob-last">${fmtRef(book.price, dec)}</span>` +
    `<span class="muted">биржа: ${fmt(book.bidPrice, dec)} / ${fmt(book.askPrice, dec)}</span>`;
}

async function loadOrders() {
  const data = await api('GET', '/api/orders');
  renderOrders(data);
}

async function loadOrderBook() {
  const coin = currentBookCoin();
  if (!coin) return;
  const book = await api('GET', '/api/orderbook?coin=' + encodeURIComponent(coin));
  // Защита от гонки: пока запрос летал, игрок мог открыть другой актив —
  // не затираем стакан чужими данными, если ответ уже устарел.
  if (book.coin !== currentBookCoin()) return;
  if (book && !book.error) renderOrderBook(book);
}

const refreshOrders   = throttled(loadOrders,   1200);
const refreshOrderBook = throttled(loadOrderBook, 1200);

// Обновляем только строку рыночной цены при тике — без лишнего запроса
function updateBookMid(p) {
  const midEl = document.getElementById('obMid');
  const coin  = currentBookCoin();
  if (!midEl || !lastBook || !coin || p[coin] == null) return;
  lastBook.price    = p[coin];
  lastBook.bidPrice = p[coin] * (1 - spreadFor(coin));
  lastBook.askPrice = p[coin] * (1 + spreadFor(coin));
  const dec = lastBook.price < 1 ? 5 : 2;
  midEl.innerHTML =
    `<span class="ob-last">${fmtRef(lastBook.price, dec)}</span>` +
    `<span class="muted">биржа: ${fmt(lastBook.bidPrice, dec)} / ${fmt(lastBook.askPrice, dec)}</span>`;
}

// Отмена ордера — из списка на главной и на странице актива
for (const [bodyId, errorId] of [['ordersBody', 'ordersError'], ['assetOrdersBody', 'assetOrdersError']]) {
  document.getElementById(bodyId).addEventListener('click', async e => {
    const btn = e.target.closest('[data-cancel]');
    if (!btn) return;
    const err = document.getElementById(errorId);
    err.textContent = '';
    btn.disabled = true;
    const res = await api('DELETE', '/api/orders/' + encodeURIComponent(btn.dataset.cancel));
    if (res.error) { err.textContent = res.error; btn.disabled = false; return; }
    await Promise.all([refreshAfterAction(), loadOrders()]);
  });
}

// Клик по заявке в стакане: встречный лимитный ордер по её цене
function pickBookPrice(e) {
  const row = e.target.closest('[data-price]');
  if (!row) return;
  tradePrice.value = row.dataset.price;
  setTradeSide(row.classList.contains('ask') ? 'buy' : 'sell');
  toggleTradeSheet(true);
  setTradeKind('limit');
}
document.getElementById('obAsks').addEventListener('click', pickBookPrice);
document.getElementById('obBids').addEventListener('click', pickBookPrice);

// ── БАНК ─────────────────────────────────────────────────────────────────────
// Правила — в game/bank.js: проценты растут каждый тик, при нагрузке
// marginThreshold (долг к капиталу) биржа продаёт все активы.
let bank = null;        // ответ /api/loan/info
let tickMs = 5000;      // длина тика приходит с сервера
socket.on('tickSpeedChanged', ({ ms }) => { tickMs = ms; renderBank(); });

function renderLoanInfo(info) {
  if (!info || info.error) return;
  bank = info;
  renderDebt();
}

function applyLoanUpdate(data) {
  if (data.username !== myUsername || !bank) return;
  const closed = data.due < 0.01;
  bank.loan = closed ? null : { ...bank.loan, due: data.due };
  if (!closed) bank.rate = data.rate;
  bank.marginRatio = data.marginRatio;
  renderDebt();
}

function renderDebt() {
  lastDebt = bank.loan ? bank.loan.due : 0;
  document.getElementById('sDebt').textContent = bank.loan ? fmtRef(lastDebt) : '—';
  renderBank();
}

// Каким станет долг через ms и когда нагрузка дойдёт до порога, если цены стоят
const debtAfter    = (due, ms) => due * (1 + bank.rate) ** (ms / tickMs);
const timeToMargin = ratio => (bank.rate > 0 && ratio > 0 ? Math.max(0, Math.log(bank.marginThreshold / ratio) / Math.log1p(bank.rate) * tickMs) : null);
const marginNote   = ratio => {
  const ms = timeToMargin(ratio);
  return ms === null ? '' : ms < 60_000 ? '<span class="dn">меньше минуты</span>' : `<span class="${ms < 3_600_000 ? 'dn' : ''}">≈ ${fmtDuration(ms)}</span>`;
};

function renderBank() {
  if (!bank || !isShown('bankView')) return;
  const { loan, rate, maxLoan, portVal, marginRatio, marginThreshold } = bank;
  const rateText = `${fmt(rate * 100, 3)}%/тик`;
  document.getElementById('transferAvail').textContent = fmtRef(lastWallet?.usd || 0);
  document.getElementById('repayForm').classList.toggle('hidden', !loan);
  document.getElementById('loanForm').classList.toggle('hidden', !!loan);
  if (loan) {
    const level = marginRatio >= 0.7 ? 'bad' : marginRatio >= 0.5 ? 'warn' : '';
    const fill  = document.getElementById('marginFill');
    fill.style.width = `${Math.min(100, marginRatio * 100)}%`;
    fill.className   = level;
    document.getElementById('loanDue').textContent = fmtRef(loan.due);
    setHtml('loanFacts', factsHtml([
      ['Взято', loan.principal > 0 && fmtRef(loan.principal)],
      ['Набежало процентов', loan.due > loan.principal && fmtRef(loan.due - loan.principal)],
      ['Ставка', loan.defaulted ? 'заморожена' : rateText],
      ['Долг через час', !loan.defaulted && `≈ ${fmtRef(debtAfter(loan.due, 3_600_000))}`],
      ['Долг к капиталу', `${fmt(marginRatio * 100, 0)}% из ${fmt(marginThreshold * 100, 0)}%`],
      ['До маржин-колла при тех же ценах', !loan.defaulted && marginNote(marginRatio)],
    ]));
    return;
  }
  document.getElementById('loanMax').textContent = fmtRef(maxLoan, 0);
  const amount = parseFloat(document.getElementById('loanAmount').value) || 0;
  const payout = amount * (1 - bank.fee);
  setHtml('loanPreview', factsHtml(amount > 0 ? [
    ['Получите на руки', fmtRef(payout)],
    ['Комиссия за выдачу', fmtRef(amount - payout)],
    ['Ставка', rateText],
    ['Долг через час', `≈ ${fmtRef(debtAfter(amount, 3_600_000))}`],
    ['До маржин-колла при тех же ценах', marginNote(amount / (portVal + payout))],
  ] : [['Капитал в залоге', fmtRef(portVal)], ['Ставка', rateText]]));
}

for (const [formId, inputId, limit] of [
  ['loanForm',  'loanAmount',  () => bank.maxLoan],
  ['repayForm', 'repayAmount', () => Math.min(bank.loan.due, lastWallet?.usd || 0)],
]) {
  const form = document.getElementById(formId), input = document.getElementById(inputId);
  form.addEventListener('click', e => {
    const btn = e.target.closest('[data-pct]');
    if (!btn || !bank) return;
    input.value = Math.floor(limit() * btn.dataset.pct) / 100;
    // «100%» — погасить всё: пока сумма вводится, долг успевает подрасти
    input.dataset.all = btn.dataset.pct === '100' ? '1' : '';
    renderBank();
  });
  input.addEventListener('input', () => { input.dataset.all = ''; renderBank(); });
}

// ── ЗАГРУЗКА СОСТОЯНИЯ ────────────────────────────────────────────────────────
// После своей сделки или ордера сервер сам присылает обновление через сокет
// (walletUpdate, orderbookUpdate). Запрашиваем вручную, только если
// связи нет: лишние запросы упираются в ограничение сервера.
async function refreshAfterAction() {
  if (!socket.connected) await Promise.all([loadState(), loadOrderBook()]);
}

async function loadState() {
  const [data, loanInfo, companies, currency, unions] = await Promise.all([
    api('GET', '/api/state'),
    api('GET', '/api/loan/info'),
    api('GET', '/api/companies'),
    api('GET', '/api/currency'),
    api('GET', '/api/unions'),
  ]);
  if (data.error) return;

  if (Array.isArray(companies)) lastCompanies = companies;
  if (Array.isArray(unions)) lastUnions = unions;
  if (currency && !currency.error) {
    myCurrency = currency;
    const lbl = document.getElementById('sCashLbl');
    if (lbl) lbl.textContent = myCurrency.rate === 1 ? 'Наличные' : `Наличные (${myCurrency.code})`;
  }

  if (data.coins) {
    currentCoins = data.coins;
    updateChartCoins(data.coins);
  }
  if (data.spreads) spreads = data.spreads;
  if (data.priceImpacts) priceImpacts = data.priceImpacts;
  if (data.marketStats) marketStats = data.marketStats;
  if (Array.isArray(data.companyTickers)) allCompanyTickers = data.companyTickers;
  if (data.resources) resources = data.resources;

  lastPlayers     = data.players;
  lastWallet      = data.wallet;
  lastLockedUsd   = data.lockedUsd   || 0;
  lastLockedCoins = data.lockedCoins || {};

  renderTicker(data.prices);
  renderPortfolio(data.wallet, data.coins);
  renderFeed(data.events || []);
  seedNotifications(data.events || []);
  renderLeaderboard(data.players, data.prices);
  renderTransferSelect(data.players);
  renderCompanies(); // в карточках нужны цены и названия ресурсов
  renderContracts();
  renderMarketNav();
  renderAssetList();
  if (currentAsset) { renderAssetHeader(); }
  renderSimpleAssetList();
  renderDex();
  renderLoanInfo(loanInfo);
  addPricePoint(data.prices);
  renderTradeForm();

  if (data.maxOpenOrders) maxOpenOrders = data.maxOpenOrders;

  const coinsVal = portfolioCoinValue(data.wallet, data.prices, data.coins || currentCoins);
  const debt = loanInfo && loanInfo.loan ? loanInfo.loan.due : 0;
  lastDebt = debt;

  const total = data.wallet.usd + lastLockedUsd + coinsVal - debt;
  const elTotal = document.getElementById('sTotal');
  const elPort  = document.getElementById('sPort');
  if (elTotal) elTotal.textContent = fmtLocal(total);
  if (elPort)  elPort.textContent  = fmtLocal(coinsVal);
  updateBudgetLocal(total);
}

// ── ЛОГИН ─────────────────────────────────────────────────────────────────────
document.getElementById('loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const username = document.getElementById('usernameInput').value.trim();
  const password = document.getElementById('passwordInput').value;
  const err = document.getElementById('loginError');
  err.textContent = '';
  const res = await api('POST', '/auth/login', { username, password });
  if (res.error) { err.textContent = res.error; return; }
  enterGame(res);
});

function enterGame(res) {
  if (res.role === 'admin') { window.location.href = '/admin.html'; return; }
  socket.disconnect().connect(); // переподключаемся уже с сессией, иначе сервер не пришлёт события
  showApp(res.username, res);
}

// ── РЕГИСТРАЦИЯ ПО КОДУ ПРИГЛАШЕНИЯ ──────────────────────────────────────────
document.getElementById('registerForm').addEventListener('submit', async e => {
  e.preventDefault();
  const err = document.getElementById('registerError');
  const btn = document.getElementById('registerBtn');
  const password = document.getElementById('regPassword').value;
  err.textContent = '';
  if (password !== document.getElementById('regPassword2').value) { err.textContent = 'Пароли не совпадают'; return; }
  btn.disabled = true; // двойное нажатие не должно потратить код дважды
  try {
    const res = await api('POST', '/auth/register', {
      code:     document.getElementById('regCode').value,
      username: document.getElementById('regUsername').value.trim(),
      password,
    });
    if (res.error) { err.textContent = res.error; return; }
    enterGame(res);
  } catch (_) {
    err.textContent = 'Нет связи с сервером. Попробуй ещё раз.';
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('logoutBtn').addEventListener('click', async () => {
  await api('POST', '/auth/logout');
  // Вышли сами — следующий вход начинается с раздела, а не с прошлой страницы
  history.replaceState(null, '', LOGIN_ROUTE);
  location.reload();
});

// ── ПЕРЕВОД И КРЕДИТ: отправка форм ─────────────────────────────────────────
function bankForm(formId, inputId, errorId, send) {
  document.getElementById(formId).addEventListener('submit', async e => {
    e.preventDefault();
    const input = document.getElementById(inputId), err = document.getElementById(errorId);
    const btn = e.submitter || e.target.querySelector('[type=submit]');
    const amount = parseFloat(input.value);
    err.textContent = '';
    if (!(amount > 0)) { err.textContent = 'Укажи сумму'; return; }
    btn.disabled = true; // двойное нажатие не должно отправить дважды
    try {
      const res = await send(amount, input);
      if (res.error) { err.textContent = res.error; return; }
      input.value = '';
      await loadState();
    } catch (_) { err.textContent = 'Нет связи с сервером'; } finally { btn.disabled = false; }
  });
}
bankForm('loanForm', 'loanAmount', 'loanError', amount => api('POST', '/api/loan', { amount }));
// Без суммы сервер гасит долг целиком
bankForm('repayForm', 'repayAmount', 'repayError', (amount, input) =>
  api('POST', '/api/repay', input.dataset.all && (lastWallet?.usd || 0) >= bank.loan.due ? {} : { amount }));
bankForm('transferForm', 'transferAmount', 'transferError', async amount => {
  const select = document.getElementById('transferTarget'), done = document.getElementById('transferDone');
  done.textContent = '';
  if (!select.value) return { error: 'Выберите получателя' };
  const name = select.selectedOptions[0].textContent;
  const res  = await api('POST', '/api/transfer', { to: select.value, amount });
  if (!res.error) done.textContent = `Отправлено: ${fmtRef(amount)} → ${name}`;
  return res;
});

// ── SOCKET ────────────────────────────────────────────────────────────────────
// После обрыва связи (планшет уснул, вкладка была в фоне, сервер перезапущен)
// догружаем пропущенное: цены на графике, кошелёк, ордера.
let connectionLost = false;
socket.on('disconnect', () => { if (myUsername) connectionLost = true; });
socket.on('connect', () => {
  if (!connectionLost) return;
  connectionLost = false;
  loadState().then(() => { loadOrders(); });
  reloadHistoryAfterGap();
});

let prevPrices = null;
socket.on('priceUpdate', p => {
  renderTicker(p, prevPrices);
  addPricePoint(p);
  prevPrices = { ...p };
  recalcByPrices(p);
  updateBookMid(p);
  renderAssetList();
  if (currentAsset) { renderAssetHeader(); loadTopHolders(currentAsset); }
  if (currentCompany) renderCompanyHead(); else renderCompanies();
  renderSimpleAssetList();
  renderDex();
});

socket.on('marketStats', s => {
  marketStats = s;
  renderAssetList();
  if (currentAsset) { renderAssetHeader(); }
  renderPlayerTreemap();
});

setInterval(() => { if (myUsername) loadSparklines(); }, 5 * 60_000);

socket.on('ammPoolUpdate', async ({ ticker } = {}) => {
  await loadAmmPools();
  if (liqDialog.open) renderLiquidity();
  if (isShown('ammView') && ticker === dex.coin) loadDexChart();
});
socket.on('ammSettingsUpdate', () => loadAmmPools());

socket.on('orderUpdate', ({ username }) => {
  if (username !== myUsername) return;
  refreshOrders();
  loadState();
});

socket.on('orderbookUpdate', ({ coin }) => {
  if (coin === currentBookCoin()) refreshOrderBook();
});

socket.on('newEvent', ev => {
  const feed = document.getElementById('activityFeed');
  if (!feed) return;
  const t = new Date(ev.ts);
  const time = t.getHours().toString().padStart(2,'0') + ':' + t.getMinutes().toString().padStart(2,'0');
  feed.insertAdjacentHTML('afterbegin',
    `<div class="feed-item"><span>${escapeAttr(ev.text)}</span><span class="feed-time">${time}</span></div>`);
  if (feed.children.length > 40) feed.lastChild.remove();
  addNotification(ev);
});

socket.on('walletUpdate', data => {
  if (data.username === myUsername) {
    lastWallet = data.wallet;
    renderPortfolio(data.wallet);
    loadState();
  }
});

socket.on('playersUpdate', players => {
  lastPlayers = players;
  renderLeaderboard(players, prices);
  renderTransferSelect(players);
});

socket.on('loanUpdate', applyLoanUpdate);

socket.on('marginCall', ({ username, remaining }) => {
  if (username !== myUsername) return;
  const msg = remaining > 0.01
    ? `🚨 МАРЖИН-КОЛЛ!\nВсе активы принудительно проданы.\nОсталось долга: ${fmtRef(remaining)}`
    : `🚨 МАРЖИН-КОЛЛ!\nВсе активы проданы — долг полностью погашен.`;
  alert(msg);
  loadState();
});

socket.on('coinsUpdated', ({ coins }) => {
  currentCoins = coins;
  updateChartCoins(coins);
  if (currentAsset && !coins.includes(currentAsset)) redirect(tabRoute('trading'));
  loadState();
  loadSparklines();
  loadOrders();
  loadOrderBook();
});

// ── ТЕМА: кнопка в меню и переключатель в профиле ────────────────────────────
// Текущую тему читаем с <html>: её ставит ещё скрипт в index.html
function setTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  try { localStorage.setItem('theme', theme); } catch (_) {}
  syncTheme();
  if (currentAsset) createChartInstance(); // цвета графиков берутся из темы
  dropDexChart();
  if (isShown('ammView')) loadDexChart();
}
function syncTheme() {
  const theme = document.documentElement.getAttribute('data-theme');
  document.getElementById('themeBtn').textContent = theme === 'dark' ? 'Светлая тема' : 'Тёмная тема';
  document.querySelectorAll('[data-set-theme]').forEach(b => b.classList.toggle('on', b.dataset.setTheme === theme));
}
syncTheme();
document.getElementById('themeBtn').addEventListener('click', () =>
  setTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'));
document.querySelectorAll('[data-set-theme]').forEach(b => b.addEventListener('click', () => setTheme(b.dataset.setTheme)));

// ── ПРОВЕРКА СЕССИИ ───────────────────────────────────────────────────────────
api('GET', '/auth/me').then(res => {
  if (res.username) {
    if (res.role === 'admin') { window.location.href = '/admin.html'; return; }
    showApp(res.username, res);
  } else {
    showLoginRoute();
  }
});
