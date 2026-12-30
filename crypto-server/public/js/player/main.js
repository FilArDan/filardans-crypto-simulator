/* ===== Запуск: вход, загрузка состояния, события сервера. Подключается последним ===== */
function showApp(username, profile) {
  myUsername = username;
  myProfile = {
    displayName: (profile && profile.displayName) || username,
    avatarUrl:   (profile && profile.avatarUrl) || null,
    uiMode:      (profile && profile.uiMode === 'simple') ? 'simple' : 'full',
  };
  loadFavorites();
  loadNotifications();
  loadSparklines();
  loadTokens();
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
  tradeFee = data.tradeFee;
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

// ── SOCKET ────────────────────────────────────────────────────────────────────
// После обрыва связи (планшет уснул, вкладка была в фоне, сервер перезапущен)
// догружаем пропущенное: цены на графике, кошелёк, ордера.
let connectionLost = false;
socket.on('disconnect', () => { if (myUsername) connectionLost = true; });
socket.on('connect', () => {
  if (!connectionLost) return;
  connectionLost = false;
  loadState().then(() => { loadOrders(); });
  loadNotifications();
  reloadHistoryAfterGap();
});

let prevPrices = null;
socket.on('priceUpdate', p => {
  renderTicker(p, prevPrices);
  addPricePoint(p);
  prevPrices = { ...p };
  renderAlertDialog();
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
});

socket.on('notification', onNotification);
socket.on('alertsUpdate', loadNotifications);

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
  loadTokens();
  loadSparklines();
  loadOrders();
  loadOrderBook();
});

socket.connect();

// ── ПРОВЕРКА СЕССИИ ───────────────────────────────────────────────────────────
api('GET', '/auth/me').then(res => {
  if (res.username) {
    if (res.role === 'admin') { window.location.href = '/admin.html'; return; }
    showApp(res.username, res);
  } else {
    showLoginRoute();
  }
});
