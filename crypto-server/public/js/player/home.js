/* ===== Сводка игрока: бегущая строка, портфель, лидеры, лента ===== */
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
// Референсный эквивалент в долларах — мелким текстом снизу, только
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
