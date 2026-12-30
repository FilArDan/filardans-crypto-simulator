/* ===== Общее для всех экранов: состояние игры, запросы, деньги и числа ===== */
const socket = io({ autoConnect: false }); // соединяемся в main.js, когда обработчики уже готовы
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

// Местная валюта государства — чисто отображаемый «скин»: внутри всё считается
// в общем расчётном юните, здесь только конвертация для показа игроку.
let myCurrency = { code: 'USD', name: 'Доллар', symbol: '$', rate: 1 };
function toLocal(refAmount) { return (Number(refAmount) || 0) / (myCurrency.rate || 1); }
// Минус ставим перед знаком валюты: -$5
const withSymbol = (symbol, text) => (text.startsWith('-') ? '-' + symbol + text.slice(1) : symbol + text);
function fmtLocal(refAmount, dec = 2) { return withSymbol(myCurrency.symbol, fmt(toLocal(refAmount), dec)); }

// Главная валюта — доллар: в нём всё считается на сервере.
const REF_SYMBOL = '$';
function fmtRef(refAmount, dec = 2) { return withSymbol(REF_SYMBOL, fmt(refAmount, dec)); }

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
function fmtCompactRef(refAmount) { return withSymbol(REF_SYMBOL, fmtCompact(refAmount)); }

// Средства, зарезервированные под лимитные ордера (в кошельке их уже нет)
let lastLockedUsd   = 0;
let lastLockedCoins = {};

// ── Расчёт сделки ─────────────────────────────────────────────────────────────
let tradeFee = 0;               // комиссия, приходит с сервера в /api/state
const DEFAULT_SPREAD = 0.0015; // дефолт для активов без своего спреда (см. spreads)
let spreads = {}; // per-актив спред, задаётся ГМом точечно — приходит в /api/state
// Влияние объёма на цену: те же формулы, что на сервере (game/pricing.js).
// Сделка идёт по средней цене на пути от текущей до новой.
let priceImpacts = {};
function tradeUsdForQty(coin, action, qty) {
  const sign = action === 'buy' ? 1 : -1;
  const x    = (priceImpacts[coin] || 0) * qty * sign;
  const avg  = (prices[coin] || 0) * (x === 0 ? 1 : Math.expm1(x) / x);
  return qty * avg * (1 + sign * spreadFor(coin)) * (1 + sign * tradeFee);
}
// Обратная задача. Infinity — такую сумму за продажу не выручить никаким объёмом.
function tradeQtyForUsd(coin, action, usd) {
  const sign = action === 'buy' ? 1 : -1;
  const k    = priceImpacts[coin] || 0;
  const flat = usd / ((prices[coin] || 0) * (1 + sign * spreadFor(coin)) * (1 + sign * tradeFee));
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

const summaryHtml = rows => rows.filter(Boolean).map(([label, value]) => `<div><span>${label}</span><b>${escapeAttr(value)}</b></div>`).join('');

// У дробей меньше единицы — четыре значащие цифры, иначе 0,00002 BTC стало бы нулём
function fmtAmount(n) {
  return Number(n || 0).toLocaleString(LOCALE, Math.abs(n) < 1 ? { maximumSignificantDigits: 4 } : { maximumFractionDigits: 4 });
}
// «20 барр. OIL», а у монет без единицы — «20 BTC»
function fmtGoods(n, coin) { return [fmtAmount(n), resources[coin]?.unit, coin].filter(Boolean).join(' '); }

function fmtDuration(ms) {
  const minutes = Math.max(0, Math.ceil(ms / 60_000));
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes / 60) % 24;
  return [days && `${days} д`, hours && `${hours} ч`, !days && minutes % 60 && `${minutes % 60} мин`].filter(Boolean).join(' ') || '0 мин';
}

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
