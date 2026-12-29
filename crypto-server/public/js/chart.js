/* ===== CHART — Multiplayer (TradingView Lightweight Charts) ===== */
const BASE_COIN_COLORS = {
  BTC:  '#f7931a',
  ETH:  '#627eea',
  SOL:  '#9945ff',
  XRP:  '#00aae4',
  DOGE: '#c2a633'
};

function coinColor(ticker) {
  if (BASE_COIN_COLORS[ticker]) return BASE_COIN_COLORS[ticker];
  let hash = 0;
  for (let i = 0; i < ticker.length; i++) {
    hash = ticker.charCodeAt(i) + ((hash << 5) - hash);
  }
  const hue = ((hash % 360) + 360) % 360;
  return `hsl(${hue}, 65%, 58%)`;
}


// ── Данные графика ───────────────────────────────────────────────────────────
// Сервер отдаёт готовые свечи за выбранный период (/api/candles), дальше их
// продолжают тики из сокета. Линия рисуется по ценам закрытия тех же свечей.
// Третье число — сколько серверных свечей складывать в одну в режиме «Свечи»:
// для линии нужен мелкий шаг, а свечи при нём сливались бы в чёрточки.
const RANGES = [['1h', '1ч', 4], ['6h', '6ч', 5], ['24h', '24ч', 3], ['7d', '7д', 4], ['all', 'Всё', 3]];
const chartData = {}; // тикер → { range, step, bars: [{ t, o, h, l, c }] }
let chartRange  = '24h';

let selectedCoin = 'BTC';
let chart        = null;
let seriesMap    = {};   // тикер → серия на графике (только показанные активы)
let smaSeries    = null; // SMA(20) по закрытиям, только в режиме «Свечи»
const SMA_PERIOD = 20;
let chartMode    = 'line'; // 'line' | 'candles' | 'compare'
let chartCoins   = [];
let tooltipEl    = null;
let refreshLegendBox = null; // выставляется в setupTooltip(), дёргается из updateLiveSeries()

// ── Режим «Сравнение» ────────────────────────────────────────────────────────
// Несколько активов на одном графике в процентах от начала периода: в деньгах
// BTC по 40 000 задавил бы DOGE по 0,07.
let compareCoins = new Set();

// ── Инструменты рисования (линия тренда, горизонтальная линия) ───────────────
// Lightweight Charts (в отличие от платной TradingView Charting Library) не
// даёт готовых инструментов рисования "из коробки" — рисуем сами: отдельный
// прозрачный canvas поверх графика, координаты переводим через встроенные
// series.priceToCoordinate()/chart.timeScale().timeToCoordinate() и обратно.
// Хранится в localStorage (per-браузер, per-монета) — переживает перезагрузку
// страницы, но не синхронизируется между игроками (это личная разметка).
const DRAW_STORAGE_KEY = 'cryptoSimDrawings_v1';
let drawings      = loadDrawingsFromStorage(); // coin -> [{type:'trend',p1:{ts,price},p2:{ts,price}} | {type:'hline',price}]
let drawTool      = null;   // null (курсор) | 'trend' | 'hline' | 'erase'
let pendingPoint  = null;   // первая точка линии тренда, ждём вторую
let hoverPoint     = null;  // текущая позиция мыши над графиком (для резинки/подсветки ластика)
let overlayCanvas = null;
let overlayCtx    = null;
let overlayResizeObserver = null;

function loadDrawingsFromStorage() {
  try {
    const raw = localStorage.getItem(DRAW_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (_) { return {}; }
}

function saveDrawingsToStorage() {
  try { localStorage.setItem(DRAW_STORAGE_KEY, JSON.stringify(drawings)); } catch (_) { /* приватный режим/квота — просто не сохраняем */ }
}

function drawingsFor(coin) {
  if (!drawings[coin]) drawings[coin] = [];
  return drawings[coin];
}

function shownCoins() {
  return chartMode === 'compare' ? [...compareCoins] : [selectedCoin];
}

function barsOf(coin) {
  const data = chartData[coin];
  return data && data.range === chartRange ? data.bars : [];
}

// Цена начала периода. Закрытие первой свечи, а не открытие: от неё же сервер
// считает изменение за 24 ч (changeOver), и цвет графика совпадает с процентом.
const startPrice = coin => barsOf(coin)[0]?.c ?? 0;

// То, что рисуется: в режиме «Свечи» — укрупнённые свечи
function viewBars(coin) {
  const bars = barsOf(coin);
  if (chartMode !== 'candles' || !bars.length) return bars;
  const size = chartData[coin].step * RANGES.find(([range]) => range === chartRange)[2];
  const out = [];
  for (const b of bars) {
    const t = Math.floor(b.t / size) * size;
    const last = out.at(-1);
    if (last && last.t === t) {
      last.h = Math.max(last.h, b.h);
      last.l = Math.min(last.l, b.l);
      last.c = b.c;
    } else out.push({ ...b, t });
  }
  return out;
}

function updateChartCoins(coins) {
  chartCoins = coins;
  Object.keys(chartData).forEach(c => { if (!coins.includes(c)) delete chartData[c]; });
  if (!coins.includes(selectedCoin)) selectedCoin = coins[0] || 'BTC';
  const before = compareCoins.size;
  compareCoins.forEach(c => { if (!coins.includes(c)) compareCoins.delete(c); });
  renderChartTabs();
  if (chart && compareCoins.size !== before) showChart();
}

function addPricePoint(prices) {
  const now = Date.now();
  for (const [coin, data] of Object.entries(chartData)) {
    const price = prices[coin];
    if (price == null) continue;
    const last = data.bars[data.bars.length - 1];
    // Время не должно идти назад (часы игрока могут отставать от серверных) —
    // иначе Lightweight Charts отклонит точку с исключением
    const t = Math.max(Math.floor(now / data.step) * data.step, last ? last.t : 0);
    if (last && last.t === t) {
      last.h = Math.max(last.h, price);
      last.l = Math.min(last.l, price);
      last.c = price;
    } else {
      const o = last ? last.c : price;
      data.bars.push({ t, o, h: Math.max(o, price), l: Math.min(o, price), c: price });
    }
  }
  updateLiveSeries();
}

async function fetchBars(coin, range) {
  const resp = await fetch(`/api/candles?coin=${encodeURIComponent(coin)}&range=${range}`);
  const data = await resp.json();
  if (!resp.ok || data.error) throw new Error(data.error || resp.status);
  // Свеча открывается ценой закрытия предыдущей, иначе между ними видны ступеньки
  let prev = null;
  const bars = data.bars.map(([t, open, h, l, c]) => {
    const o = prev ?? open;
    prev = c;
    return { t, o, h: Math.max(h, o), l: Math.min(l, o), c };
  });
  return { range, step: data.step, bars };
}

// Загрузить недостающие данные и перерисовать. force — перезапросить всё.
async function loadBars({ force = false, fit = true } = {}) {
  const range  = chartRange;
  const needed = shownCoins().filter(c => force || chartData[c]?.range !== range);
  let failed = false;
  await Promise.all(needed.map(async c => {
    try {
      const data = await fetchBars(c, range);
      if (range === chartRange) chartData[c] = data; // период могли сменить, пока шёл запрос
    } catch (_) { failed = true; }
  }));
  if (range !== chartRange) return;
  if (chart) rebuildAllSeriesData(fit);
  updateInfoLabel(failed);
}

// Открыть график выбранного актива
function showChart() {
  createChartInstance();
  return loadBars();
}

// Пока планшет спит или вкладка в фоне, тики до клиента не доходят — после
// переподключения берём свежие свечи, масштаб игрока не сбрасываем.
function reloadHistoryAfterGap() {
  const shown = shownCoins();
  Object.keys(chartData).forEach(c => { if (!shown.includes(c)) delete chartData[c]; });
  if (chart) return loadBars({ force: true, fit: false });
}

// ── Кнопки над графиком ──────────────────────────────────────────────────────
function renderChartButtons() {
  const button = (on, action, text) => `<button type="button" class="seg-btn${on ? ' on' : ''}" onclick="${action}">${text}</button>`;
  document.getElementById('chartModeToggle').innerHTML =
    [['line', 'Линия'], ['candles', 'Свечи'], ['compare', 'Сравнение']]
      .map(([mode, text]) => button(chartMode === mode, `setChartMode('${mode}')`, text)).join('');
  document.getElementById('chartRanges').innerHTML =
    RANGES.map(([range, text]) => button(chartRange === range, `setChartRange('${range}')`, text)).join('');
}

// Выбор активов нужен только для сравнения
function renderChartTabs() {
  const legend = document.getElementById('chartLegend');
  legend.classList.toggle('hidden', chartMode !== 'compare');
  legend.innerHTML = chartCoins.map(c =>
    `<button type="button" class="ctab${compareCoins.has(c) ? ' on' : ''}" onclick="toggleCompareCoin('${c}')">${c}</button>`).join('');
}

function setChartMode(mode) {
  if (mode === chartMode) return;
  chartMode = mode;
  if (mode === 'compare') {
    compareCoins = new Set([selectedCoin]);
    drawTool = null; // рисование недоступно в «Сравнении»
    cancelPendingDrawing();
  }
  renderChartButtons();
  renderChartTabs();
  showChart();
}

function setChartRange(range) {
  if (range === chartRange) return;
  chartRange = range;
  cancelPendingDrawing();
  renderChartButtons();
  showChart();
}

function toggleCompareCoin(coin) {
  if (!compareCoins.has(coin)) compareCoins.add(coin);
  else if (compareCoins.size > 1) compareCoins.delete(coin); // хотя бы один остаётся
  else return;
  renderChartTabs();
  showChart();
}

function initChart() {
  renderChartButtons();
  renderChartTabs();
}

const toLwcTime = ts => Math.floor(ts / 1000);

// Копейки важны только у дешёвых активов
const chartDecimals = coin => ((barsOf(coin).at(-1)?.c ?? 1) < 1 ? 4 : 2);
const chartPrice = (v, coin) => {
  const dec = chartDecimals(coin);
  return Number(v).toLocaleString(LOCALE, { minimumFractionDigits: dec, maximumFractionDigits: dec });
};

// Для точек моложе суток — только время, для старых ещё и дата
function formatTickTime(ts) {
  const d = new Date(ts);
  const isOld = Date.now() - ts > 24 * 60 * 60 * 1000;
  return d.toLocaleString(LOCALE, isOld
    ? { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }
    : { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function getUpDownColors() {
  const cs = getComputedStyle(document.documentElement);
  const up = cs.getPropertyValue('--ok').trim()  || '#26a69a';
  const dn = cs.getPropertyValue('--dan').trim() || '#ef5350';
  return { up, dn };
}

function computeSMA(bars, period) {
  const out = [];
  let sum = 0;
  bars.forEach((b, i) => {
    sum += b.c;
    if (i >= period) sum -= bars[i - period].c;
    if (i >= period - 1) out.push({ time: toLwcTime(b.t), value: sum / period });
  });
  return out;
}

// Точка серии для свечи — в том виде, который нужен текущему режиму
function seriesPoint(coin, bar) {
  const time = toLwcTime(bar.t);
  if (chartMode === 'candles') return { time, open: bar.o, high: bar.h, low: bar.l, close: bar.c };
  if (chartMode === 'compare') return { time, value: (bar.c / startPrice(coin)) * 100 };
  return { time, value: bar.c };
}

function createChartInstance() {
  const container = document.getElementById('priceChart');
  if (!container) return;

  const css  = getComputedStyle(document.documentElement);
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  const gc   = dark ? 'rgba(255,255,255,.06)' : 'rgba(0,0,0,.06)';

  if (chart) chart.remove(); // вместе с ним исчезают и все серии
  smaSeries = null;

  chart = LightweightCharts.createChart(container, {
    layout: { background: { type: 'solid', color: 'transparent' }, textColor: css.getPropertyValue('--mu').trim(), fontFamily: 'Inter, sans-serif' },
    grid: { vertLines: { visible: false }, horzLines: { color: gc } },
    rightPriceScale: { borderVisible: false },
    // Библиотека считает время в UTC, показываем местное
    localization: { timeFormatter: time => formatTickTime(time * 1000) },
    timeScale: {
      borderColor: gc,
      timeVisible: true,
      secondsVisible: false,
      tickMarkFormatter: (time, tickMarkType) => {
        const d = new Date(time * 1000);
        const { Year, Month, DayOfMonth } = LightweightCharts.TickMarkType;
        if (tickMarkType === Year)       return String(d.getFullYear());
        if (tickMarkType === Month)      return d.toLocaleDateString(LOCALE, { month: 'short' });
        if (tickMarkType === DayOfMonth) return d.toLocaleDateString(LOCALE, { day: '2-digit', month: '2-digit' });
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      },
    },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    autoSize: true,
  });

  setupTooltip(container, gc);
  setupDrawing(container);
  renderDrawToolbar();
  rebuildAllSeriesData();
}

function createSeriesForCoin(coin) {
  const { up, dn } = getUpDownColors();
  if (chartMode === 'compare') {
    return chart.addSeries(LightweightCharts.LineSeries, {
      color: coinColor(coin), lineWidth: 2, priceLineVisible: false,
      priceFormat: { type: 'custom', formatter: v => (v >= 100 ? '+' : '') + (v - 100).toFixed(2) + '%' },
    });
  }
  const priceFormat = { type: 'custom', minMove: 10 ** -chartDecimals(coin), formatter: v => chartPrice(v, coin) };
  if (chartMode === 'candles') {
    return chart.addSeries(LightweightCharts.CandlestickSeries, {
      upColor: up, downColor: dn, borderUpColor: up, borderDownColor: dn, wickUpColor: up, wickDownColor: dn, priceFormat,
    });
  }
  // Выше цены начала периода — зелёное, ниже — красное
  const start  = startPrice(coin);
  const series = chart.addSeries(LightweightCharts.BaselineSeries, {
    baseValue: { type: 'price', price: start },
    topLineColor: up, topFillColor1: up + '55', topFillColor2: up + '0d',
    bottomLineColor: dn, bottomFillColor1: dn + '0d', bottomFillColor2: dn + '55',
    lineWidth: 2, priceLineVisible: false, priceFormat,
  });
  series.createPriceLine({
    price: start, color: getComputedStyle(document.documentElement).getPropertyValue('--mu').trim(),
    lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dotted, axisLabelVisible: false,
  });
  return series;
}

// ── Полная перезаливка серий: сменились данные, актив, период или режим ──────
function rebuildAllSeriesData(fit = true) {
  const visible = fit ? null : chart.timeScale().getVisibleRange();
  Object.values(seriesMap).forEach(s => { try { chart.removeSeries(s); } catch (_) { /* серия прошлого графика */ } });
  if (smaSeries) { chart.removeSeries(smaSeries); smaSeries = null; }
  seriesMap = {};

  shownCoins().forEach(c => {
    const bars = viewBars(c);
    if (!bars.length) return;
    seriesMap[c] = createSeriesForCoin(c);
    seriesMap[c].setData(bars.map(b => seriesPoint(c, b)));
  });
  if (chartMode === 'candles' && viewBars(selectedCoin).length) {
    smaSeries = chart.addSeries(LightweightCharts.LineSeries, {
      color: 'rgba(130,170,255,.9)', lineWidth: 1,
      priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
    });
    smaSeries.setData(computeSMA(viewBars(selectedCoin), SMA_PERIOD));
  }
  if (visible) chart.timeScale().setVisibleRange(visible); else chart.timeScale().fitContent();
  updateInfoLabel();
  redrawOverlay();
  if (refreshLegendBox) refreshLegendBox();
}

// ── Точечное обновление на каждый тик ────────────────────────────────────────
function updateLiveSeries() {
  if (!chart) return;
  Object.entries(seriesMap).forEach(([c, s]) => {
    const last = viewBars(c).at(-1);
    if (last) s.update(seriesPoint(c, last));
  });
  if (smaSeries) {
    const point = computeSMA(viewBars(selectedCoin).slice(-SMA_PERIOD), SMA_PERIOD)[0];
    if (point) smaSeries.update(point);
  }
  redrawOverlay();
  if (refreshLegendBox) refreshLegendBox();
}

function updateInfoLabel(failed = false) {
  document.getElementById('cinfo').textContent = failed ? 'Не удалось загрузить график'
    : chartMode === 'compare' ? 'Изменение цены от начала выбранного периода' : '';
}

// ── Плашка в углу графика: последние данные или то, на что наведён курсор ────
function setupTooltip(container, gc) {
  if (!tooltipEl || !container.contains(tooltipEl)) {
    tooltipEl = document.createElement('div');
    tooltipEl.className = 'chart-legend-box';
    container.appendChild(tooltipEl);
  }
  tooltipEl.style.borderColor = gc;

  function renderLegend(param) {
    const hovering = !!(param && param.point && param.time);
    const dataOf = c => (hovering && seriesMap[c] && param.seriesData.get(seriesMap[c])) || null;
    const time   = hovering ? `<div class="legend-time">${formatTickTime(param.time * 1000)}</div>` : '';
    const lines  = shownCoins().filter(c => viewBars(c).length && (seriesMap[c])).map(c => {
      const d = dataOf(c) || seriesPoint(c, viewBars(c).at(-1));
      if (chartMode === 'compare') {
        const pct = d.value - 100;
        return `<div style="color:${coinColor(c)}">${c} ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%</div>`;
      }
      if (chartMode === 'candles') {
        const sma = smaSeries && (hovering ? param.seriesData.get(smaSeries)?.value : computeSMA(viewBars(c).slice(-SMA_PERIOD), SMA_PERIOD)[0]?.value);
        return `<div>O ${chartPrice(d.open, c)} H ${chartPrice(d.high, c)} L ${chartPrice(d.low, c)} C ${chartPrice(d.close, c)}</div>`
          + (sma ? `<div class="legend-sma">SMA ${SMA_PERIOD}: ${chartPrice(sma, c)}</div>` : '');
      }
      return hovering ? `<div>USC ${chartPrice(d.value, c)}</div>` : ''; // текущая цена и так на виду
    }).join('');
    tooltipEl.innerHTML = lines && lines + time;
    tooltipEl.classList.toggle('hidden', !lines);
  }

  chart.subscribeCrosshairMove(renderLegend);
  refreshLegendBox = () => renderLegend(null);
}

// ── ИНСТРУМЕНТЫ РИСОВАНИЯ ────────────────────────────────────────────────────
// В режиме "Сравнение" рисование отключено — там серия в процентах от
// базовой точки, а не в абсолютной цене, привязка линий к цене там не имеет
// смысла (и меняется от состава/порядка выбранных монет).
const DRAW_HIT_PX = 6; // порог "попадания" ластиком по линии, в пикселях

function drawingModeAvailable() {
  return chartMode !== 'compare';
}

function armTool(tool) {
  drawTool = (drawTool === tool) ? null : tool;
  pendingPoint = null;
  hoverPoint = null;
  if (overlayCanvas) overlayCanvas.style.pointerEvents = drawTool ? 'auto' : 'none';
  renderDrawToolbar();
  redrawOverlay();
}

function cancelPendingDrawing() {
  pendingPoint = null;
  hoverPoint = null;
}

function clearCurrentDrawings() {
  if (!drawingModeAvailable()) return;
  if (!drawingsFor(selectedCoin).length) return;
  if (!confirm(`Стереть все линии для ${selectedCoin}? Это нельзя отменить.`)) return;
  drawings[selectedCoin] = [];
  saveDrawingsToStorage();
  redrawOverlay();
}

function renderDrawToolbar() {
  const wrap = document.getElementById('drawToolbar');
  if (!wrap) return;
  if (!drawingModeAvailable()) { wrap.innerHTML = ''; return; }
  const icon = path => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  const btn = (on, action, title, path) =>
    `<button type="button" class="draw-tool-btn${on ? ' on' : ''}" title="${title}" aria-label="${title}" onclick="${action}">${icon(path)}</button>`;
  const tool = (name, title, path) => btn(drawTool === name, `armTool('${name}')`, title, path);
  wrap.innerHTML = [
    tool('trend', 'Линия тренда: клик — первая точка, клик — вторая', '<path d="M6 18 18 6"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="5" r="2"/>'),
    tool('hline', 'Горизонтальный уровень: один клик', '<path d="M3 12h18"/>'),
    tool('erase', 'Ластик: клик по линии — удалить её', '<path d="m7 20-4-4a2 2 0 0 1 0-3l9-9a2 2 0 0 1 3 0l5 5a2 2 0 0 1 0 3l-8 8M20 20H7M8 8l8 8"/>'),
    btn(false, 'clearCurrentDrawings()', `Стереть все линии для ${selectedCoin}`, '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'),
  ].join('');
}

// ── Overlay-canvas поверх графика ─────────────────────────────────────────────
function setupDrawing(container) {
  ensureOverlayCanvas(container);
  chart.timeScale().subscribeVisibleTimeRangeChange(redrawOverlay);
}

function ensureOverlayCanvas(container) {
  if (overlayResizeObserver) { overlayResizeObserver.disconnect(); overlayResizeObserver = null; }
  // createChartInstance() пересоздаёт весь график (в т.ч. при смене режима
  // Линия/Свечи/Сравнение) — chart.remove() чистит только сам чарт, наш
  // canvas в него не входит и без явного удаления копился бы поверх старого.
  if (overlayCanvas && overlayCanvas.parentNode) overlayCanvas.parentNode.removeChild(overlayCanvas);

  overlayCanvas = document.createElement('canvas');
  overlayCanvas.className = 'draw-overlay';
  overlayCanvas.style.pointerEvents = drawTool ? 'auto' : 'none';
  container.style.position = 'relative';
  container.appendChild(overlayCanvas);
  overlayCtx = overlayCanvas.getContext('2d');

  resizeOverlayCanvas(container);
  overlayResizeObserver = new ResizeObserver(() => { resizeOverlayCanvas(container); redrawOverlay(); });
  overlayResizeObserver.observe(container);

  overlayCanvas.addEventListener('click', onOverlayClick);
  overlayCanvas.addEventListener('mousemove', onOverlayMouseMove);
  overlayCanvas.addEventListener('mouseleave', () => { hoverPoint = null; redrawOverlay(); });
}

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && (drawTool || pendingPoint)) {
    armTool(null);
  }
});

function resizeOverlayCanvas(container) {
  if (!overlayCanvas) return;
  const dpr = window.devicePixelRatio || 1;
  const w = container.clientWidth;
  const h = container.clientHeight;
  overlayCanvas.width  = Math.max(1, Math.round(w * dpr));
  overlayCanvas.height = Math.max(1, Math.round(h * dpr));
  overlayCanvas.style.width  = w + 'px';
  overlayCanvas.style.height = h + 'px';
  if (overlayCtx) overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

// (time_ms, price) -> координаты канваса, или null если точка сейчас не видна
function pointToCoords(ts, price) {
  const s = seriesMap[selectedCoin];
  if (!chart || !s) return null;
  // Ближайшая точка шкалы, а не точное совпадение: линия, проведённая по тикам,
  // должна оставаться на месте и в режиме «Свечи» (и наоборот).
  const index = chart.timeScale().timeToIndex(toLwcTime(ts), true);
  const x = index == null ? null : chart.timeScale().logicalToCoordinate(index);
  const y = s.priceToCoordinate(price);
  if (x == null || y == null) return null;
  return { x, y };
}

// Концы линии тренда на экране. Часть линии левее загруженного периода
// отрезаем, сохраняя наклон; линию, которая целиком левее, не показываем.
function trendCoords({ p1, p2 }) {
  const start = barsOf(selectedCoin)[0]?.t;
  if (start == null) return null;
  let [a, b] = p1.ts <= p2.ts ? [p1, p2] : [p2, p1];
  if (b.ts < start) return null;
  if (a.ts < start) a = { ts: start, price: a.price + (b.price - a.price) * (start - a.ts) / (b.ts - a.ts) };
  const c1 = pointToCoords(a.ts, a.price), c2 = pointToCoords(b.ts, b.price);
  return c1 && c2 ? [c1, c2] : null;
}

// Только цена -> y. В отличие от pointToCoords не зависит от того, видно ли
// сейчас конкретное время — горизонтальная линия висит на всей ширине
// графика независимо от того, куда игрок проскроллил ось времени, и не
// должна исчезать только потому, что "сейчас" (или момент проведения линии)
// временно не в кадре.
function priceToY(price) {
  const s = seriesMap[selectedCoin];
  if (!chart || !s) return null;
  return s.priceToCoordinate(price);
}

// координаты канваса -> (time_ms, price), или null вне графика/шкалы
function coordsToPoint(x, y) {
  const s = seriesMap[selectedCoin];
  if (!chart || !s) return null;
  const t = chart.timeScale().coordinateToTime(x);
  const price = s.coordinateToPrice(y);
  if (t == null || price == null) return null;
  return { ts: t * 1000, price };
}

function mousePos(e) {
  const rect = overlayCanvas.getBoundingClientRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

function onOverlayMouseMove(e) {
  if (!drawTool) return;
  const { x, y } = mousePos(e);
  hoverPoint = { x, y };
  redrawOverlay();
}

function onOverlayClick(e) {
  if (!drawTool || !drawingModeAvailable()) return;
  const { x, y } = mousePos(e);

  if (drawTool === 'erase') {
    const idx = hitTestDrawing(x, y);
    if (idx >= 0) {
      drawingsFor(selectedCoin).splice(idx, 1);
      saveDrawingsToStorage();
      redrawOverlay();
    }
    return;
  }

  const point = coordsToPoint(x, y);
  if (!point) return;

  if (drawTool === 'hline') {
    drawingsFor(selectedCoin).push({ type: 'hline', price: point.price });
    saveDrawingsToStorage();
    armTool('hline'); // возвращаемся к курсору — один клик и готово
    return;
  }

  if (drawTool === 'trend') {
    if (!pendingPoint) {
      pendingPoint = point;
    } else {
      drawingsFor(selectedCoin).push({ type: 'trend', p1: pendingPoint, p2: point });
      saveDrawingsToStorage();
      pendingPoint = null;
      armTool('trend'); // завершили линию — возвращаемся к курсору
    }
    redrawOverlay();
  }
}

// Расстояние от точки (px,py) до отрезка (x1,y1)-(x2,y2)
function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq > 0 ? ((px - x1) * dx + (py - y1) * dy) / lenSq : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = x1 + t * dx, cy = y1 + t * dy;
  return Math.hypot(px - cx, py - cy);
}

function hitTestDrawing(x, y) {
  const list = drawingsFor(selectedCoin);
  for (let i = list.length - 1; i >= 0; i--) {
    const d = list[i];
    if (d.type === 'hline') {
      const ly = priceToY(d.price);
      if (ly != null && Math.abs(y - ly) <= DRAW_HIT_PX) return i;
    } else if (d.type === 'trend') {
      const [c1, c2] = trendCoords(d) || [];
      if (c1 && distToSegment(x, y, c1.x, c1.y, c2.x, c2.y) <= DRAW_HIT_PX) return i;
    }
  }
  return -1;
}

function redrawOverlay() {
  if (!overlayCtx || !overlayCanvas) return;
  const w = overlayCanvas.clientWidth;
  const h = overlayCanvas.clientHeight;
  overlayCtx.clearRect(0, 0, w, h);
  if (!drawingModeAvailable()) return;

  const cs = getComputedStyle(document.documentElement);
  const lineColor  = cs.getPropertyValue('--pri').trim() || '#3b82f6';
  const eraseColor = cs.getPropertyValue('--dan').trim() || '#ef5350';

  const list = drawingsFor(selectedCoin);
  const hoverIdx = (drawTool === 'erase' && hoverPoint) ? hitTestDrawing(hoverPoint.x, hoverPoint.y) : -1;

  list.forEach((d, i) => {
    const highlighted = i === hoverIdx;
    overlayCtx.strokeStyle = highlighted ? eraseColor : lineColor;
    overlayCtx.lineWidth   = highlighted ? 2.5 : 1.5;
    overlayCtx.setLineDash(d.type === 'hline' ? [5, 4] : []);

    if (d.type === 'hline') {
      const ly = priceToY(d.price);
      if (ly == null) return;
      overlayCtx.beginPath();
      overlayCtx.moveTo(0, ly);
      overlayCtx.lineTo(w, ly);
      overlayCtx.stroke();
    } else if (d.type === 'trend') {
      const [c1, c2] = trendCoords(d) || [];
      if (!c1) return;
      overlayCtx.beginPath();
      overlayCtx.moveTo(c1.x, c1.y);
      overlayCtx.lineTo(c2.x, c2.y);
      overlayCtx.stroke();
      [c1, c2].forEach(c => {
        overlayCtx.beginPath();
        overlayCtx.arc(c.x, c.y, 3, 0, Math.PI * 2);
        overlayCtx.fillStyle = highlighted ? eraseColor : lineColor;
        overlayCtx.fill();
      });
    }
  });

  // Резинка — линия тренда в процессе рисования, от первой точки до курсора
  if (drawTool === 'trend' && pendingPoint && hoverPoint) {
    const c1 = pointToCoords(pendingPoint.ts, pendingPoint.price);
    if (c1) {
      overlayCtx.setLineDash([4, 4]);
      overlayCtx.strokeStyle = lineColor;
      overlayCtx.lineWidth = 1.5;
      overlayCtx.beginPath();
      overlayCtx.moveTo(c1.x, c1.y);
      overlayCtx.lineTo(hoverPoint.x, hoverPoint.y);
      overlayCtx.stroke();
    }
  }
  overlayCtx.setLineDash([]);
}
