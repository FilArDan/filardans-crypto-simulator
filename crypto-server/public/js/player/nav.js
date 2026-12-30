/* ===== Экраны: адреса, переключение вкладок, меню игрока, окна ===== */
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
  document.title = `${currentAsset} ${fmt(price, price < 1 ? 4 : 2)} — Orbitra`;
}

window.addEventListener('hashchange', applyRoute);
// Обычная ссылка меняет адрес сама, а экран остался бы прокрученным, как был
document.addEventListener('click', e => { if (e.target.closest('a[href^="#/"]')) window.scrollTo(0, 0); });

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

// Все окна закрываются крестиком и щелчком мимо
document.querySelectorAll('dialog').forEach(dialog => dialog.addEventListener('click', e => {
  if (e.target === dialog || e.target.closest('[data-close]')) dialog.close();
}));
