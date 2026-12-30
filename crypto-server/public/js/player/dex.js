/* ===== DEX: пулы, обмен, ликвидность (правила — в game/amm.js) ===== */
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

const dex = { coin: null, side: 'buy', pct: null }; // что меняем; одна из сторон всегда USD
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
      <td class="k-name"><div class="coin-cell">${iconHtml(p.ticker)}<div class="coin-text"><b>${p.ticker}<span class="pair"> / USD</span></b><span class="coin-name">${escapeAttr(resources[p.ticker]?.name || marketStats[p.ticker]?.name || '')}</span></div></div></td>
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
  document.getElementById('dexFrom').textContent  = buy ? 'USD' : inUnit(coin);
  document.getElementById('dexTo').textContent    = buy ? inUnit(coin) : 'USD';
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
  document.getElementById('dexChartTitle').textContent = `${ticker} / USD`;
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
  document.getElementById('liqTitle').textContent = `Ликвидность ${coin} / USD`;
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
    dexChart = { chart, cex: add('#d163a7', 1), amm: add('#4c94ff', 2) };
  }
  dexChart.amm.setData(toLwcPoints(ammHist));
  dexChart.cex.setData(toLwcPoints(Array.isArray(cexHist) ? cexHist : []));
  dexChart.chart.timeScale().fitContent();
}
