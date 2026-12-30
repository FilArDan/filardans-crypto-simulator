/* ===== Торговля: быстрая сделка, форма на странице актива, лимитные ордера ===== */
// ── Быстрая сделка по рынку: покупка из списка, в упрощённом режиме и продажа ──
// Покупаем на сумму в USD, продаём количество.
const quick = { coin: null, side: 'buy', pct: null };
const quickDialog = document.getElementById('quickBuy');
const quickInput  = document.getElementById('quickBuyUsd');

function openQuickTrade(coin, side) {
  Object.assign(quick, { coin, side, pct: null });
  const buy = side === 'buy';
  document.getElementById('quickBuyTitle').textContent = `${buy ? 'Купить' : 'Продать'} ${coin}`;
  document.getElementById('quickBuyAvail').textContent = buy ? fmtRef(lastWallet?.usd || 0) : fmtGoods(lastWallet?.[coin] || 0, coin);
  document.getElementById('quickBuyLbl').textContent   = buy ? 'Сумма' : 'Кол-во';
  document.getElementById('quickBuyUnit').textContent  = buy ? 'USD' : resources[coin]?.unit || coin;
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

  const usdOf = qty => limit ? qty * limit * (buy ? 1 + tradeFee : 1 - tradeFee) : tradeUsdForQty(coin, side, qty);
  const qtyOf = usd => (limit ? usd / (limit * (buy ? 1 + tradeFee : 1 - tradeFee)) : tradeQtyForUsd(coin, side, usd)) * TRADE_ROUNDING;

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
  document.getElementById('tradeUnit').textContent = `${unit === 'usd' ? 'USD' : resources[coin]?.unit || coin} ⇄`;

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
