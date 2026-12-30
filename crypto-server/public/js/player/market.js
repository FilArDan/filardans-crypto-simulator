/* ===== Рынок: список активов, поиск, карта рынка, упрощённый режим ===== */
// ── Сортировка списка активов ─────────────────────────────────────────────────
let assetSortKey = 'marketCap';
let assetSortDir = -1; // 1 = по возрастанию, -1 = по убыванию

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

const PLAYER_MARKET = 'PLAYER_TOKENS'; // подчёркивание: код союза таким не бывает

// ── РЫНКИ ─────────────────────────────────────────────────────────────────────
function computeMarkets() {
  const companyByTicker = {};
  lastCompanies.forEach(c => { companyByTicker[c.ticker] = c; });
  const companyTickers = new Set(allCompanyTickers);

  const tokens = [], stocks = [], goods = [], playerTokens = [];
  currentCoins.forEach(ticker => {
    if (resources[ticker]) { goods.push({ ticker, ...resources[ticker], isCompany: false }); return; }
    if (marketStats[ticker]?.playerToken) { playerTokens.push({ ticker, name: null, isCompany: false }); return; }
    if (!companyTickers.has(ticker)) { tokens.push({ ticker, name: null, isCompany: false }); return; }
    const comp = companyByTicker[ticker];
    if (comp) stocks.push({ ticker, name: comp.name, isCompany: true }); // без доступа — не показываем нигде
  });

  const markets = [{ id: 'TOKENS', name: 'Токены', assets: tokens }];
  if (stocks.length) markets.push({ id: 'STOCKS', name: 'Акции', assets: stocks });
  if (playerTokens.length || tokenInfo?.enabled) markets.push({ id: PLAYER_MARKET, name: 'Токены игроков', assets: playerTokens });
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
  renderTokenBar();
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
      ? 'Отметьте актив звёздочкой, и он появится здесь' : market.id === PLAYER_MARKET ? 'Токенов игроков пока нет. Выпустите первый!' : 'На этом рынке пока нет активов'}</td></tr>`;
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

// ── КАРТА РЫНКА (раскладка плиток — в treemap.js) ────────────────────────────
// Показываем публичную сводку по видимым игроку активам: marketStats уже
// отфильтрован сервером, компании без доступа сюда не попадут.
const map = { market: 'TOKENS', period: 'change24h' };

function renderPlayerTreemap() {
  if (!isShown('treemapView')) return;
  const markets = computeMarkets().filter(m => ['TOKENS', 'STOCKS', PLAYER_MARKET, 'RESOURCES'].includes(m.id));
  if (!markets.some(m => m.id === map.market)) map.market = 'TOKENS';
  setHtml('mapMarkets', markets.map(m =>
    `<button type="button" class="market-tab${m.id === map.market ? ' on' : ''}" data-market="${m.id}">${m.name}</button>`).join(''));
  document.getElementById('mapMin').textContent = `−${MAP_LIMIT[map.period]}%`;
  document.getElementById('mapMax').textContent = `+${MAP_LIMIT[map.period]}%`;

  const box = document.getElementById('playerTreemapContainer');
  setHtml('playerTreemapContainer', treemapHtml(box, markets.find(m => m.id === map.market).assets.map(a => a.ticker), marketStats, map.period, {
    attrs: t => `href="${escapeAttr(assetRoute(t))}"`,
    money: v => fmtRef(v, 0),
    price: t => fmtRef(prices[t] || 0, priceDecimals(prices[t] || 0)),
  }) || '<div class="empty-note">На этом рынке пока нет активов</div>');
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

const BELL_ICON = document.getElementById('assetAlert').innerHTML;

// ── УПРОЩЁННЫЙ РЕЖИМ: список активов и кнопки ────────────────────────────
function renderSimpleAssetList() {
  if (!isShown('simpleView')) return;
  const cap = a => marketStats[a.ticker]?.marketCap || 0;
  setHtml('simpleAssetBody', visibleAssets().sort((a, b) => cap(b) - cap(a)).map(a => {
    const price = prices[a.ticker] || 0, held = lastWallet?.[a.ticker] || 0;
    return `<tr>
      <td class="k-name"><div class="coin-cell">${iconHtml(a.ticker)}<div class="coin-text"><b>${a.ticker}</b><span class="coin-name">${escapeAttr(a.name || marketStats[a.ticker]?.name || '')}</span>${held > 0 ? `<span class="cell-note held-note">есть ${fmtGoods(held, a.ticker)}</span>` : ''}</div><button type="button" class="star alert-btn" data-alert="${a.ticker}" title="Оповещение о цене" aria-label="Оповещение о цене">${BELL_ICON}</button></div></td>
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
