/* ===== Страница компании: завод или услуги, склад, касса ===== */
const openedCompany = () => lastCompanies.find(c => c.ticker === currentCompany);

function openCompany(ticker) {
  showView('companyView');
  setActiveTab('companies');
  currentCompany = ticker;
  for (const id of ['plantError', 'depositError', 'depositDone']) document.getElementById(id).textContent = '';
  document.getElementById('depositAmount').value = priceInput.value = '';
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
  if (p.service) return servicePlan(p, level, p.service.myPrice);
  const inputs = Object.entries(p.inputs).map(([coin, need]) => [coin, need * output]);
  const profit = tradeUsdForQty(p.resource, 'sell', output) - p.unitCost * output
    - inputs.reduce((sum, [coin, amount]) => sum + tradeUsdForQty(coin, 'buy', amount), 0);
  return { output, inputs, profit };
}

// Услуга: сколько клиентов придёт за час (та же формула в game/services.js#clientsFor)
function serviceClients(p, level, price) {
  const { demand, price: usual, rivals } = p.service;
  const seats = p.perHour * level, pull = Math.max(0, 2 - price / usual), weight = seats * pull;
  if (!(weight > 0)) return 0;
  const coming = demand * weight / (weight + rivals.weight) * Math.max(1, pull);
  return Math.floor(Math.min(seats, coming) * Math.min(1, pull) + 1e-6);
}
function servicePlan(p, level, price) {
  const output = serviceClients(p, level, price);
  const inputs = Object.entries(p.inputs).map(([coin, need]) => [coin, need * output]);
  const profit = output * price - p.service.upkeep * level
    - inputs.reduce((sum, [coin, amount]) => sum + (amount > 0 ? tradeUsdForQty(coin, 'buy', amount) : 0), 0);
  return { output, inputs, profit };
}
const clientsText = (n, s) => `${fmt(n, 0)} ${s.unit}`;

function renderPlant(c) {
  const p = c.plant;
  document.getElementById('plantCard').classList.toggle('hidden', !p);
  if (!p) return;
  const { output, inputs, profit } = plantPlan(p);
  const s = p.service, level = Math.max(1, p.level);
  document.getElementById('plantTitle').textContent = `${s ? 'Услуги' : 'Производство'}: ${plantGoods(p)}`;
  const state = document.getElementById('plantState');
  state.textContent = !p.level ? 'Не построено' : p.producing ? 'Работает' : 'Остановлено';
  state.className   = `chip${p.level ? (p.producing ? ' good' : ' bad') : ''}`;
  setHtml('plantLevel', `<span>Уровень ${p.level} из ${p.maxLevel}</span><span class="level-bar">${
    Array.from({ length: p.maxLevel }, (_, i) => `<i${i < p.level ? ' class="on"' : ''}></i>`).join('')}</span>`);
  const profitHtml = `<span class="${profit < 0 ? 'dn' : 'up'}">${fmtRef(profit)}</span>`;
  setHtml('plantFacts', factsHtml(s ? [
    ['Мест в час', escapeAttr(clientsText(p.perHour * level, s))],
    ['Спрос в час на всех', escapeAttr(clientsText(s.demand, s))],
    ['Соперников', fmt(s.rivals.count, 0)],
    ['Обычная цена', fmtRef(s.price)],
    ['Ваша цена', fmtRef(s.myPrice)],
    ['Клиентов ожидается', escapeAttr(clientsText(output, s))],
    ['Сырьё в час', inputs.map(([coin, amount]) => fmtGoods(amount, coin)).join(', ')],
    ['Содержание в час', fmtRef(s.upkeep * level)],
    ['Прибыль в час по рынку', profitHtml],
    ['Оплата через', p.level && p.producing && '<span id="plantTimer"></span>'],
    ['За прошлый час', p.lastRun && `${escapeAttr(clientsText(p.lastRun.made, s))}, +${fmtRef(p.lastRun.income)}`],
    ['Что помешало', p.lastRun?.reason && `<span class="dn">${escapeAttr(p.lastRun.reason)}</span>`],
  ] : [
    ['Выпуск в час', fmtGoods(output, p.resource)],
    ['Расходы в час', fmtRef(p.unitCost * output)],
    ['Сырьё в час', inputs.map(([coin, amount]) => fmtGoods(amount, coin)).join(', ')],
    ['Прибыль в час по рынку', profitHtml],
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
  document.getElementById('priceForm').classList.toggle('hidden', !s || c.ownerNation !== myUsername);
  if (s) renderPriceHint();
}

// Своя цена услуги: пока набирают, показываем, что изменится
const priceInput = document.getElementById('servicePrice');
function renderPriceHint() {
  const p = openedCompany()?.plant, price = parseFloat(priceInput.value);
  if (!p?.service) return;
  priceInput.placeholder = p.service.myPrice;
  const plan = price > 0 && servicePlan(p, Math.max(1, p.level), price);
  document.getElementById('priceHint').textContent = plan
    ? `Ожидается: ${clientsText(plan.output, p.service)}, прибыль ${fmtRef(plan.profit)} в час`
    : 'Дешевле обычного — клиентов больше, дороже — меньше. По двойной цене не придёт никто.';
}
priceInput.addEventListener('input', renderPriceHint);
document.getElementById('priceForm').addEventListener('submit', async e => {
  e.preventDefault();
  await plantAction('', '/api/company/price', { price: priceInput.value });
  if (!document.getElementById('plantError').textContent) { priceInput.value = ''; renderPriceHint(); }
});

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
  plantAction(`Построить уровень ${p.level + 1} за ${fmtRef(p.nextCost)}?\n${p.service ? 'Мест станет' : 'Выпуск станет'} ${p.service ? clientsText(p.perHour * (p.level + 1), p.service) : fmtGoods(p.perHour * (p.level + 1), p.resource)} в час. Деньги уйдут из кассы ${ticker}.`, '/api/company/build');
});
document.getElementById('plantToggle').addEventListener('click', () => {
  const { producing, service } = openedCompany().plant, on = !producing;
  plantAction(on ? '' : `${service ? 'Остановить работу?' : 'Остановить производство?'}\nНачатый час пропадёт.`, '/api/company/producing', { on });
});

// Склад: сырьё, готовая продукция и монеты с контрактов (game/contracts.js)
function renderStock(c) {
  const own = c.ownerNation === myUsername, p = c.plant;
  const { inputs, output } = p ? plantPlan(p) : { inputs: [], output: 0 };
  const need  = Object.fromEntries(inputs);
  const coins = [...new Set([...(p?.resource ? [p.resource] : []), ...Object.keys(need), ...Object.keys(c.held)])];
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
      <td class="stock-act">${own && coin in need ? `<button type="button" class="buy-btn" data-stock="buy" data-coin="${coin}">Купить</button>` : ''}${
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
  // У услуги без клиентов расход нулевой: считаем запас на полную загрузку
  const p = c.plant;
  return (Object.fromEntries(plantPlan(p).inputs)[coin] || p.inputs[coin] * p.perHour * Math.max(1, p.level) || 0) * share;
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
