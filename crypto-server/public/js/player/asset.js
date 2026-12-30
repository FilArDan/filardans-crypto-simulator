/* ===== Страница актива: шапка, вкладки, держатели ===== */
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

  renderAlertButton();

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
    ...(stats.playerToken ? [['Создатель', stats.creator ? escapeAttr(stats.creator) : 'удалён']] : []),
    ['Спред биржи', `${fmt(spreadFor(ticker) * 100, 2)}%`],
  ];
  setHtml('assetFacts', factsHtml(facts.map(([label, value]) => [label, value || '—'])));
  document.getElementById('assetCompanyLink').href = companyRoute(ticker);
  document.getElementById('assetCompanyLink').classList.toggle('hidden',
    !computeMarkets().some(m => m.assets.some(a => a.ticker === ticker && a.isCompany)));
}

document.getElementById('assetStar').addEventListener('click', () => { toggleFavorite(currentAsset); renderAssetHeader(); });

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
