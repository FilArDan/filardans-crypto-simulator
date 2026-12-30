const socket = io();
let prices     = {};
let coinMeta   = {};
let allWallets = [];
let allLoans   = [];
let allDisplayNames = {}; // username -> отображаемое имя, заданное игроком в профиле
let allBots    = [];
let allCurrencies = [];
let marketStatsData = {}; // ticker -> { marketCap, change1, ... } — для карты рынка
let lockedByUser = {}; // username -> { usd, coins } — отложено в открытые ордера
let onlineNames  = [];
let COINS      = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE'];
const BASE_COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE'];

// Иконки активов — URL задаёт ГМ и он уходит в src="..." всем игрокам, а не
// только автору, поэтому кавычки/скобки экранируем перед вставкой в атрибут.
function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const PRESET_INFO = {
  bull: { label: '🐂 Агрессор',    desc: 'Крупные сделки, высокий риск' },
  fox:  { label: '🦊 Осторожный',  desc: 'Редкие небольшие сделки' },
  croc: { label: '🐊 Накопитель',  desc: 'Накапливает, фиксирует по цели' },
  fan:  { label: '🤩 Фанат',       desc: 'Покупает на росте, панически продаёт на развороте' },
};

// ── МЕНЮ ─────────────────────────────────────────────────────────────────────
// У каждого раздела свой адрес: #/players → section-players. Вкладки раздела
// лежат в .market-nav[data-group], группа подсвечивается в шапке.
function openSection() {
  const wanted  = location.hash.slice(2);
  const id      = document.getElementById(`section-${wanted}`) ? wanted : 'overview';
  const link    = document.querySelector(`.market-tab[href="#/${id}"]`);
  const group   = link ? link.closest('.market-nav').dataset.group : id;
  document.querySelectorAll('.admin-section').forEach(s => { s.hidden = s.id !== `section-${id}`; });
  document.querySelectorAll('.market-nav').forEach(n => { n.hidden = n.dataset.group !== group; });
  document.querySelectorAll('.market-tab').forEach(t => t.classList.toggle('on', t === link));
  document.querySelectorAll('.top-nav .side-link').forEach(l => l.classList.toggle('active', l.dataset.group === group));
  link?.scrollIntoView({ block: 'nearest', inline: 'center' }); // на телефоне вкладки листаются вбок
  window.scrollTo(0, 0);
  // У скрытой карты ширина 0, поэтому раскладку считаем, когда раздел уже открыт
  if (id === 'treemap') renderTreemap();
}
window.addEventListener('hashchange', openSection);
openSection();

(function initUserMenu() {
  const button = document.getElementById('userMenuBtn');
  const menu   = document.getElementById('userMenu');
  const show   = open => { menu.classList.toggle('hidden', !open); button.setAttribute('aria-expanded', open); };
  button.addEventListener('click', () => show(menu.classList.contains('hidden')));
  document.addEventListener('click', e => { if (!e.target.closest('.user-menu-wrap')) show(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') show(false); });

  const theme  = document.getElementById('themeBtn');
  const isDark = () => document.documentElement.getAttribute('data-theme') === 'dark';
  const label  = () => { theme.textContent = isDark() ? 'Светлая тема' : 'Тёмная тема'; };
  theme.addEventListener('click', () => {
    const next = isDark() ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('theme', next); } catch (_) {}
    label();
  });
  label();
})();

// ── ОКНА ─────────────────────────────────────────────────────────────────────
// Все окна закрываются крестиком и щелчком мимо, кнопка [data-open] открывает
document.querySelectorAll('dialog').forEach(dialog => dialog.addEventListener('click', e => {
  if (e.target === dialog || e.target.closest('[data-close]')) dialog.close();
}));
document.addEventListener('click', e => {
  const id = e.target.closest('[data-open]')?.dataset.open;
  if (!id) return;
  const dialog = document.getElementById(id);
  dialog.querySelector('.err-msg').textContent = '';
  dialog.showModal();
});

// Окно с одной формой: send(поля, кнопка) возвращает ответ сервера. Ошибка
// остаётся в окне, при успехе форма очищается и окно закрывается.
function dialogForm(id, send, after) {
  const dialog = document.getElementById(id);
  const form   = dialog.querySelector('form');
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const button = e.submitter || form.querySelector('[type=submit]');
    const error  = form.querySelector('.err-msg');
    error.textContent = '';
    button.disabled = true;
    try {
      const res = await send(Object.fromEntries(new FormData(form)), button);
      if (res.error) { error.textContent = res.error; return; }
      form.reset();
      dialog.close();
      await after();
    } catch (_) {
      error.textContent = 'Нет связи с сервером';
    } finally {
      button.disabled = false;
    }
  });
}

// ── КАРТА РЫНКА (squarified treemap) ────────────────────────────────────────
// Классический алгоритм Bruls/Huizing/Wijk — на каждом шаге собираем "ряд"
// плиток, минимизирующий худшее соотношение сторон, и режем им прямоугольник
// поперёк более длинной стороны. Даёт куда более читаемую раскладку, чем
// наивное "нарезать по одной оси" (плитки не превращаются в тонкие полоски).
function worstAspectRatio(rowAreas, shortSide) {
  const sum = rowAreas.reduce((a, b) => a + b, 0);
  if (sum <= 0) return Infinity;
  const rMax = Math.max(...rowAreas);
  const rMin = Math.min(...rowAreas);
  const s2 = shortSide * shortSide;
  return Math.max((s2 * rMax) / (sum * sum), (sum * sum) / (s2 * rMin));
}

function squarify(items, x, y, w, h) {
  const out = [];
  let remaining = items.slice();
  let rx = x, ry = y, rw = w, rh = h;
  while (remaining.length) {
    const shortSide = Math.min(rw, rh);
    let row = [remaining[0]];
    for (let i = 1; i < remaining.length; i++) {
      const candidate = row.concat(remaining[i]);
      if (worstAspectRatio(candidate.map(d => d.area), shortSide) <= worstAspectRatio(row.map(d => d.area), shortSide)) {
        row = candidate;
      } else break;
    }
    const rowSum = row.reduce((s, d) => s + d.area, 0);
    if (rw >= rh) {
      const rowWidth = rh > 0 ? rowSum / rh : 0;
      let cy = ry;
      row.forEach(item => {
        const itemH = rowWidth > 0 ? item.area / rowWidth : 0;
        out.push({ ...item, x: rx, y: cy, w: rowWidth, h: itemH });
        cy += itemH;
      });
      rx += rowWidth; rw -= rowWidth;
    } else {
      const rowHeight = rw > 0 ? rowSum / rw : 0;
      let cx = rx;
      row.forEach(item => {
        const itemW = rowHeight > 0 ? item.area / rowHeight : 0;
        out.push({ ...item, x: cx, y: ry, w: itemW, h: rowHeight });
        cx += itemW;
      });
      ry += rowHeight; rh -= rowHeight;
    }
    remaining = remaining.slice(row.length);
  }
  return out;
}

// Цвет плитки по Δ за последний тик — красный/зелёный градиент, насыщеннее
// при более сильном движении; без данных (свежесозданный актив) — нейтральный серый.
function treemapColor(change) {
  if (change == null || !isFinite(change)) return 'hsl(220 10% 30%)';
  const clamped = Math.max(-10, Math.min(10, change));
  const t = Math.abs(clamped) / 10;
  const hue = clamped >= 0 ? 145 : 355;
  const sat = 50 + t * 30;
  const light = 26 + t * 16;
  return `hsl(${hue} ${sat}% ${light}%)`;
}

function renderTreemap() {
  const container = document.getElementById('treemapContainer');
  if (!container) return;
  const w = container.clientWidth;
  const h = container.clientHeight;
  if (w <= 0 || h <= 0) return; // секция скрыта — пересчитаем при активации вкладки

  const items = Object.entries(marketStatsData)
    .map(([ticker, s]) => ({ ticker, value: s.marketCap || 0, change: s.change1 }))
    .filter(i => i.value > 0)
    .sort((a, b) => b.value - a.value);

  if (!items.length) {
    container.innerHTML = '<div class="muted" style="padding:20px;text-align:center">Нет активов с рыночной капитализацией</div>';
    return;
  }

  const total = items.reduce((s, i) => s + i.value, 0);
  const scale = (w * h) / total;
  const withArea = items.map(i => ({ ...i, area: i.value * scale }));
  const tiles = squarify(withArea, 0, 0, w, h);

  container.innerHTML = tiles.map(t => {
    const changeTxt = t.change == null ? '' : `${t.change > 0 ? '▲' : t.change < 0 ? '▼' : ''} ${fmt(Math.abs(t.change), 2)}%`;
    const showLabel = t.w > 46 && t.h > 28;
    const title = `${t.ticker} — Market Cap: $${fmt(t.value, 0)}${t.change != null ? `, Δ1: ${fmt(t.change, 2)}%` : ''}`;
    return `<div class="treemap-tile" style="left:${t.x}px;top:${t.y}px;width:${t.w}px;height:${t.h}px;background:${treemapColor(t.change)}" title="${title}">
      ${showLabel ? `<span class="tt-ticker">${t.ticker}</span><span class="tt-change">${changeTxt}</span>` : ''}
    </div>`;
  }).join('');
}

window.addEventListener('resize', () => {
  clearTimeout(window.__treemapResizeTimer);
  window.__treemapResizeTimer = setTimeout(renderTreemap, 200);
});

// ── HELPERS ──────────────────────────────────────────────────────────────────
async function api(method, path, body) {
  const r = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  return r.json();
}

function fmt(n, dec = 2) {
  return Number(n || 0).toLocaleString(LOCALE, {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec
  });
}

// Короткая запись миллионов, миллиардов и триллионов
function fmtCompact(n) {
  const [div, unit] = [[1e12, ' трлн'], [1e9, ' млрд'], [1e6, ' млн']].find(([d]) => Math.abs(n) >= d) || [1, ''];
  return fmt(n / div) + unit;
}

function fmtTime(ts) {
  const t = new Date(ts);
  return t.getHours().toString().padStart(2,'0') + ':' +
         t.getMinutes().toString().padStart(2,'0');
}

function fmtDate(ts) {
  return new Date(ts).toLocaleString(LOCALE, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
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
// Список, который меняется каждый тик: строки остаются на месте, обновляется
// только их содержимое — выделенная строка и щелчок по ней не теряются
function setRows(id, rows, empty) {
  const body = document.getElementById(id);
  if (!rows.length) { setHtml(id, empty); return; }
  shownHtml.delete(body);
  const old = new Map([...body.children].map(tr => [tr.dataset.key, tr]));
  rows.forEach(({ key, html }, i) => {
    let tr = old.get(key);
    if (!tr) {
      tr = document.createElement('tr');
      tr.className = 'asset-row';
      tr.tabIndex = 0;
      tr.dataset.key = key;
    }
    old.delete(key);
    if (shownHtml.get(tr) !== html) { shownHtml.set(tr, html); tr.innerHTML = html; }
    if (body.children[i] !== tr) body.insertBefore(tr, body.children[i] || null);
  });
  old.forEach(tr => tr.remove());
  [...body.children].slice(rows.length).forEach(tr => tr.remove());
}
const factsHtml = rows => rows.map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join('');
const emptyRow  = (cols, text) => `<tr><td class="table-empty" colspan="${cols}">${text}</td></tr>`;

function iconHtml(ticker) {
  const icon = coinMeta[ticker]?.icon;
  return `<span class="coin-badge">${escapeAttr(ticker.slice(0, 1))}${icon ? `<img src="${escapeAttr(icon)}" alt="" onerror="this.remove()">` : ''}</span>`;
}

// Не перерисовываем контейнер (regenerate innerHTML), пока в нём есть
// несохранённая правка — иначе фоновое обновление (дивиденды компаний,
// сделки ботов и т.п. прилетают регулярно, каждые 15-25с) стирает то, что
// админ ещё не сохранил. Важно: триггер — именно РЕДАКТИРОВАНИЕ (событие
// input/change), а не просто фокус в поле — иначе достаточно один раз
// кликнуть в live-обновляемое поле (например, баланс бота), чтобы вся
// секция навсегда «замёрзла» до перезагрузки страницы. Правка считается
// сброшенной, как только контейнер успешно перерисован (см. вызовы ниже).
function hasUnsavedEdits(container) {
  return !!(container && container.dataset.dirty === '1');
}
function markContainerDirty(e) {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) {
    e.currentTarget.dataset.dirty = '1';
  }
}
['companiesBody', 'coinParamsBody', 'unionsBody'].forEach(id => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('input', markContainerDirty);
  el.addEventListener('change', markContainerDirty);
});

function priceDec(c) {
  const p = prices[c] || 0;
  if (p >= 10000) return 2;
  if (p >= 100)   return 2;
  if (p >= 1)     return 3;
  if (p >= 0.01)  return 4;
  return 5;
}

// ── ОБЗОР: деньги биржи, кредиты, что сейчас в игре ──────────────────────────
let exchange = { usd: 0, coins: 0 }; // деньги биржи и стоимость её активов
let pending  = { applications: 0, contracts: 0 }; // ждут решения админа

function renderOverview() {
  const sum = key => allLoans.reduce((s, l) => s + (l[key] || 0), 0);
  setHtml('bankBalance', '$' + fmt(exchange.usd));
  setHtml('bankFacts', factsHtml([
    ['Активы', '$' + fmtCompact(exchange.coins)],
    ['Всего', '$' + fmtCompact(exchange.usd + exchange.coins)],
  ]));
  setHtml('bankDebt', '$' + fmt(sum('due')));
  setHtml('loanFacts', factsHtml([
    ['Выдано', '$' + fmt(sum('principal'))],
    ['Должников', allLoans.length],
  ]));
  setHtml('nowFacts', factsHtml([
    ['Игроки в сети', onlineNames.length ? escapeAttr(onlineNames.join(', ')) : 'никого'],
    ['Оборот за 24 часа', '$' + fmt(Object.values(marketStatsData).reduce((s, m) => s + (m.volume24 || 0), 0))],
  ]));
  setHtml('todoList', [
    ['#/companies', 'Заявки на компании', pending.applications],
    ['#/contracts', 'Контракты ждут решения', pending.contracts],
  ].map(([href, label, n]) => `<a class="todo-link" href="${href}"><span>${label}</span>${n ? `<span class="nav-badge">${n}</span>` : '<b>0</b>'}</a>`).join(''));

  for (const [id, n] of [['foundingBadge', pending.applications], ['reviewBadge', pending.contracts], ['economyBadge', pending.applications + pending.contracts]]) {
    const badge = document.getElementById(id);
    badge.hidden = !n;
    badge.textContent = n;
  }
}

dialogForm('bankDialog',
  ({ amount }, button) => api('POST', '/api/admin/bank/balance', { delta: button.value * amount }),
  loadExchangeAssets);

async function loadExchangeAssets() {
  const res = await api('GET', '/api/admin/exchange-assets');
  if (res.error) return;
  exchange = { usd: res.usd, coins: res.totalCoinValue };
  renderOverview();
  setHtml('exchangeAssetsBody', [...res.coinAssets].sort((a, b) => b.usdValue - a.usdValue).map(a => `<tr>
    <td class="k-name"><div class="coin-cell">${iconHtml(a.coin)}<span class="coin-text"><strong>${a.coin}</strong><span class="coin-name">${escapeAttr(a.name)}</span></span></div></td>
    <td>${fmtCompact(a.qty)}</td>
    <td class="k-opt3">$${fmt(a.price, priceDec(a.coin))}</td>
    <td>$${fmtCompact(a.usdValue)}</td>
  </tr>`).join('') || emptyRow(4, 'Нет монет'));
}

// ── ПАУЗА ────────────────────────────────────────────────────────────────────
let gamePaused = false;
function applyPauseState(paused) {
  gamePaused = paused;
  document.getElementById('pauseStatus').classList.toggle('is-paused', paused);
  document.getElementById('pauseStatusText').textContent = paused ? 'На паузе' : 'Игра идёт';
  document.getElementById('pauseBtn').textContent = paused ? 'Продолжить игру' : 'Поставить на паузу';
  document.getElementById('pauseChip').hidden = !paused;
}
applyPauseState(false);

document.getElementById('pauseBtn').addEventListener('click', async () => {
  const pause = !gamePaused;
  const res = await api('POST', pause ? '/api/admin/pause' : '/api/admin/resume');
  if (res.error) { alert(res.error); return; }
  applyPauseState(pause);
});

socket.on('pauseChanged', ({ paused }) => applyPauseState(paused));

// ── ПРИГЛАШЕНИЯ ──────────────────────────────────────────────────────────────
const INVITE_STATUS = { active: 'Действует', used: 'Использован', revoked: 'Отозван', expired: 'Истёк' };
let registrationEnabled = true;

async function loadInvites() {
  const res = await api('GET', '/api/admin/invites');
  document.getElementById('inviteError').textContent = res.error || '';
  if (res.error) return;
  registrationEnabled = res.enabled;
  const status = document.getElementById('registrationStatus');
  status.textContent = `Регистрация: ${res.enabled ? 'открыта по кодам' : 'закрыта'}`;
  status.className = `chip ${res.enabled ? 'good' : 'bad'}`;
  const toggle = document.getElementById('registrationToggle');
  toggle.textContent = res.enabled ? 'Закрыть регистрацию' : 'Открыть регистрацию';
  toggle.disabled = false;
  setHtml('invitesBody', res.invites.map(inv => `<tr>
    <td class="k-text"><span class="coin-text"><strong style="font-family:monospace">${escapeAttr(inv.code)}</strong><span class="coin-name">${INVITE_STATUS[inv.status]}</span></span></td>
    <td class="k-name"><span class="coin-text"><span>${inv.usedBy.map(u => escapeAttr(u.username)).join(', ') || '—'}</span>${inv.note ? `<span class="coin-name">${escapeAttr(inv.note)}</span>` : ''}</span></td>
    <td class="k-opt3">${inv.usesLeft} из ${inv.maxUses}</td>
    <td class="k-opt2">$${fmt(inv.startUsd, 0)}</td>
    <td class="k-opt">${new Date(inv.expiresAt).toLocaleDateString(LOCALE)}</td>
    <td class="k-act">${inv.status === 'active' ? `<button class="btn btn-secondary btn-sm" type="button" data-copy-invite="${escapeAttr(inv.code)}">Ссылка</button>
      <button class="btn btn-dan btn-sm" type="button" data-revoke-invite="${escapeAttr(inv.id)}" data-code="${escapeAttr(inv.code)}">Отозвать</button>` : ''}</td>
  </tr>`).join('') || emptyRow(6, 'Приглашений пока нет'));
}

document.getElementById('invitesBody').addEventListener('click', e => {
  const copy   = e.target.closest('[data-copy-invite]');
  const revoke = e.target.closest('[data-revoke-invite]');
  if (copy)   copyInvite(copy, copy.dataset.copyInvite);
  if (revoke) revokeInvite(revoke.dataset.revokeInvite, revoke.dataset.code);
});

async function copyInvite(btn, code) {
  const link = `${location.origin}/#/register/${code}`;
  try {
    await navigator.clipboard.writeText(link);
    btn.textContent = 'Скопировано';
    setTimeout(() => { btn.textContent = 'Ссылка'; }, 1500);
  } catch (_) {
    prompt('Скопируй ссылку:', link); // буфер обмена недоступен, например внутри Foundry
  }
}

async function revokeInvite(id, code) {
  if (!confirm(`Отозвать приглашение ${code}?\nЗарегистрироваться по нему больше не получится. Уже созданные игроки останутся.`)) return;
  const res = await api('POST', '/api/admin/invites/revoke', { id });
  if (res.error) alert(res.error);
  await loadInvites();
}

dialogForm('inviteDialog', values => api('POST', '/api/admin/invites', values), loadInvites);

document.getElementById('registrationToggle').addEventListener('click', async () => {
  const res = await api('POST', '/api/admin/registration', { enabled: !registrationEnabled });
  if (res.error) alert(res.error);
  await loadInvites();
});

// ── СОЗДАНИЕ МОНЕТЫ ──────────────────────────────────────────────────────────
const BASE_COIN_DEFAULTS = {
  BTC:  { name: 'Bitcoin',  price: 45000, vol: 3,   supply: 21000000     },
  ETH:  { name: 'Ethereum', price: 2800,  vol: 4.5, supply: 120000000    },
  SOL:  { name: 'Solana',   price: 120,   vol: 7,   supply: 440000000    },
  XRP:  { name: 'XRP',      price: 0.52,  vol: 5,   supply: 45000000000  },
  DOGE: { name: 'Dogecoin', price: 0.08,  vol: 6,   supply: 140000000000 },
};

document.getElementById('newTicker').addEventListener('input', function () {
  const ticker = this.value.toUpperCase();
  const d = BASE_COIN_DEFAULTS[ticker];
  if (d) {
    document.getElementById('newName').value   = d.name;
    document.getElementById('newPrice').value  = d.price;
    document.getElementById('newVol').value    = d.vol;
    document.getElementById('newDrift').value  = 0;
    document.getElementById('newSupply').value = d.supply;
  }
});

document.getElementById('createCoinForm').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = document.getElementById('createCoinBtn');
  btn.disabled = true; btn.textContent = '⏳ Создание...';

  const body = {
    ticker: document.getElementById('newTicker').value.toUpperCase().trim(),
    name:   document.getElementById('newName').value.trim()   || undefined,
    price:  parseFloat(document.getElementById('newPrice').value),
    vol:    parseFloat(document.getElementById('newVol').value)   / 100,
    drift:  parseFloat(document.getElementById('newDrift').value) / 100,
    supply: parseFloat(document.getElementById('newSupply').value),
    icon:   document.getElementById('newIcon').value.trim() || undefined,
  };

  const res = await api('POST', '/api/admin/coin/create', body);
  if (res.error) {
    alert(res.error);
  } else {
    if (res.coins) COINS = res.coins;
    if (res.prices) prices = res.prices;
    document.getElementById('createCoinForm').reset();
    await loadAdminData();
  }
  btn.disabled = false; btn.textContent = '🚀 Создать монету';
});

// ── УДАЛЕНИЕ МОНЕТЫ ──────────────────────────────────────────────────────────
async function deleteCoin(ticker) {
  const isBase = BASE_COINS.includes(ticker);
  const warn = isBase
    ? `\n\n⚠️ Это базовая монета. После удаления её можно восстановить через форму создания (тикер ${ticker}).`
    : '';
  if (!confirm(`Удалить монету ${ticker}?\n\nИгрокам будут возвращены USD по текущей цене.${warn}`)) return;
  await removeCoin(ticker);
}

async function removeCoin(ticker) {
  const r = await fetch(`/api/admin/coin/${encodeURIComponent(ticker)}`, { method: 'DELETE' });
  const data = await r.json();
  if (data.error) { alert(data.error); return; }
  if (data.coins) COINS = data.coins;
  await loadAdminData();
}


// ── ПАРАМЕТРЫ МОНЕТ ──────────────────────────────────────────────────────────
// Раскрытые карточки (по тикеру) — сохраняем между перерисовками, иначе
// открытая карточка схлопывалась бы при каждом debouncedReload().
const expandedCoinParams = new Set();

function toggleCoinCard(coin) {
  const body = document.getElementById(`coin-body-${coin}`);
  const btn  = document.getElementById(`coin-toggle-${coin}`);
  if (!body) return;
  const willOpen = expandedCoinParams.has(coin) ? false : true;
  if (willOpen) expandedCoinParams.add(coin); else expandedCoinParams.delete(coin);
  body.style.display = willOpen ? 'block' : 'none';
  if (btn) btn.textContent = willOpen ? '▴' : '▾';
}

function renderCoinParams() {
  const list = document.getElementById('coinParamsBody');
  if (!list) return;
  if (hasUnsavedEdits(list)) return;
  list.dataset.dirty = '';

  list.innerHTML = COINS.map(coin => {
    const m        = coinMeta[coin] || {};
    const volPct   = +(((m.vol   || 0.04) * 100).toFixed(1));
    const driftPct = +(((m.drift || 0)    * 100).toFixed(1));
    const supply    = m.supply    || '';
    const base      = m.basePrice || '';
    const spreadPct = ((m.spread   != null ? m.spread   : 0.0015) * 100);
    const liquidity = (m.liquidity != null ? m.liquidity : 1);
    const driftCol = driftPct > 0 ? 'var(--ok)' : driftPct < 0 ? 'var(--dan)' : 'var(--mu)';
    const isCustom = m.isCustom || !BASE_COINS.includes(coin);
    const isBase   = BASE_COINS.includes(coin) && !m.isCustom;
    const label    = isBase
      ? `<strong>${coin}</strong>`
      : `${coin} <span class="tag-custom">custom</span>`;
    const isOpen   = expandedCoinParams.has(coin);
    const iconUrl  = m.icon || '';
    const iconImg  = iconUrl ? `<img src="${escapeAttr(iconUrl)}" class="coin-icon" onerror="this.style.display='none'">` : '';
    const vaultRemaining  = m.vaultRemaining || 0;
    const circulating     = Math.max(0, supply - vaultRemaining);
    const exchangeReserve = m.exchangeReserve || 0;

    return `<div class="coin-card" id="coin-row-${coin}">
      <div class="coin-card-summary" onclick="toggleCoinCard('${coin}')">
        <div class="coin-card-title">${iconImg}${label}</div>
        <div class="coin-card-price">$${fmt(prices[coin] || 0, priceDec(coin))}</div>
        <div class="coin-card-quick">
          <span>🔵 ${volPct}%</span>
          <span style="color:${driftCol}">🟢 ${driftPct > 0 ? '+' : ''}${driftPct}%</span>
        </div>
        <button type="button" class="coin-card-toggle" id="coin-toggle-${coin}">${isOpen ? '▴' : '▾'}</button>
      </div>

      <div class="coin-card-body" id="coin-body-${coin}" style="display:${isOpen ? 'block' : 'none'}">
        <div class="create-grid">
          <label class="fld">Волатильность
            <div style="display:flex;align-items:center;gap:6px">
              <input type="range" min="0.5" max="30" step="0.5" value="${volPct}"
                class="coin-slider" id="vol-${coin}"
                oninput="document.getElementById('vol-lbl-${coin}').textContent=this.value+'%'">
              <span class="vol-lbl" id="vol-lbl-${coin}">${volPct}%</span>
            </div>
          </label>

          <label class="fld">Тренд (drift)
            <div style="display:flex;align-items:center;gap:6px">
              <input type="range" min="-10" max="10" step="0.1" value="${driftPct}"
                class="coin-slider" id="drift-${coin}"
                oninput="
                  const v=parseFloat(this.value);
                  const lbl=document.getElementById('drift-lbl-${coin}');
                  lbl.textContent=(v>0?'+':'')+v.toFixed(1)+'%';
                  lbl.style.color=v>0?'var(--ok)':v<0?'var(--dan)':'var(--mu)';
                ">
              <span class="drift-lbl" id="drift-lbl-${coin}" style="color:${driftCol}">${driftPct > 0 ? '+' : ''}${driftPct}%</span>
            </div>
          </label>

          <label class="fld">Max Supply
            <input type="number" class="coin-input" id="supply-${coin}"
              value="${supply}" min="1" step="1" placeholder="Max Supply">
          </label>

          <label class="fld">Базовая цена
            <input type="number" class="coin-input" id="base-${coin}"
              value="${base}" min="0.0001" step="any" placeholder="Базовая цена">
          </label>

          <label class="fld">Спред
            <input type="number" class="coin-input" id="spread-${coin}"
              value="${(spreadPct).toFixed(2)}" min="0" max="20" step="0.01" placeholder="0.15" title="±% между ценой покупки и продажи">
          </label>

          <label class="fld">Ликвидность
            <input type="number" class="coin-input" id="liquidity-${coin}"
              value="${liquidity}" min="0.05" max="20" step="0.05" placeholder="1" title="Множитель глубины рынка: больше — слабее реагирует на объём сделок">
          </label>

          <label class="fld">Иконка (URL)
            <input type="url" class="coin-input" id="icon-${coin}"
              value="${escapeAttr(iconUrl)}" maxlength="500" placeholder="https://.../icon.png">
          </label>
        </div>

        <div style="display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap;padding:10px 0;border-top:1px dashed var(--bd);margin-top:4px">
          <div class="lbl" style="margin:0">
            🏦 В хранилище: <b>${fmt(vaultRemaining, 0)}</b> из ${fmt(supply, 0)}
            <div class="muted" style="font-size:11px">На бирже нераспродано: ${fmt(exchangeReserve, 0)} · в обращении всего: ${fmt(circulating, 0)}</div>
          </div>
          <label class="fld" style="margin:0">Выпустить на биржу
            <input type="number" class="coin-input" id="vault-release-${coin}" min="0" max="${vaultRemaining}" step="any" placeholder="0" style="width:120px">
          </label>
          <button class="btn btn-secondary btn-sm" onclick="releaseFromVault('${coin}')" ${vaultRemaining > 0 ? '' : 'disabled'}>Выпустить</button>
          <label class="fld" style="margin:0">Отозвать с биржи
            <input type="number" class="coin-input" id="vault-recall-${coin}" min="0" max="${exchangeReserve}" step="any" placeholder="0" style="width:120px">
          </label>
          <button class="btn btn-dan btn-sm" onclick="recallToVault('${coin}')" ${exchangeReserve > 0 ? '' : 'disabled'}>Отозвать</button>
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-secondary btn-sm" onclick="saveCoinParams('${coin}')">Сохранить</button>
          <button class="btn btn-dan btn-sm" onclick="deleteCoin('${coin}')">🗑️ Удалить монету</button>
        </div>
      </div>
    </div>`;
  }).join('');
}

async function saveCoinParams(coin) {
  const vol         = parseFloat(document.getElementById(`vol-${coin}`).value)   / 100;
  const drift       = parseFloat(document.getElementById(`drift-${coin}`).value) / 100;
  const supplyVal   = parseFloat(document.getElementById(`supply-${coin}`).value);
  const baseVal     = parseFloat(document.getElementById(`base-${coin}`).value);
  const spreadVal   = parseFloat(document.getElementById(`spread-${coin}`).value);
  const liquidityVal = parseFloat(document.getElementById(`liquidity-${coin}`).value);
  const iconVal      = document.getElementById(`icon-${coin}`).value.trim();

  const body = { coin, vol, drift, icon: iconVal };
  if (!isNaN(supplyVal)    && supplyVal    > 0) body.supply    = supplyVal;
  if (!isNaN(baseVal)      && baseVal      > 0) body.basePrice = baseVal;
  if (!isNaN(spreadVal)    && spreadVal    >= 0) body.spread    = spreadVal / 100;
  if (!isNaN(liquidityVal) && liquidityVal > 0) body.liquidity = liquidityVal;

  const btn = document.querySelector(`#coin-row-${coin} .btn`);
  if (btn) { btn.disabled = true; btn.textContent = '⏳...'; }

  const res = await api('POST', '/api/admin/coin/params', body);
  if (res.error) alert(res.error);
  else {
    if (res.prices) prices = res.prices;
    await loadAdminData();
  }
  if (btn) { btn.disabled = false; btn.textContent = 'Сохранить'; }
}

async function releaseFromVault(coin) {
  const input = document.getElementById(`vault-release-${coin}`);
  const amount = input ? parseFloat(input.value) : NaN;
  if (!Number.isFinite(amount) || amount <= 0) { alert('Укажи количество больше нуля'); return; }

  const res = await api('POST', '/api/admin/coin/release-vault', { coin, amount });
  if (res.error) { alert(res.error); return; }
  await loadAdminData();
}

async function recallToVault(coin) {
  const input = document.getElementById(`vault-recall-${coin}`);
  const amount = input ? parseFloat(input.value) : NaN;
  if (!Number.isFinite(amount) || amount <= 0) { alert('Укажи количество больше нуля'); return; }

  const res = await api('POST', '/api/admin/coin/recall-vault', { coin, amount });
  if (res.error) { alert(res.error); return; }
  await loadAdminData();
}

// ── СЛАЙДЕР СКОРОСТИ ТИКА ────────────────────────────────────────────────────
let sliderDebounce = null;

function updateSpeedLabel(ms) {
  const sec   = Math.round(ms / 1000);
  const label = ms < 1000 ? ms + ' мс'
    : sec >= 60 ? (sec / 60).toFixed(1).replace('.0','') + ' мин'
    : sec + ' сек';
  document.getElementById('speedLabel').textContent = label;
}

function setSliderValue(ms) {
  const s = document.getElementById('speedSlider');
  if (s) s.value = ms;
  updateSpeedLabel(ms);
}

async function loadTickSpeed() {
  const data = await api('GET', '/api/admin/tick-speed');
  if (data.ms) setSliderValue(data.ms);
}

document.getElementById('speedSlider').addEventListener('input', function () {
  updateSpeedLabel(parseInt(this.value));
  clearTimeout(sliderDebounce);
  sliderDebounce = setTimeout(async () => {
    await api('POST', '/api/admin/set-tick-speed', { ms: parseInt(this.value) });
  }, 400);
});

socket.on('tickSpeedChanged', ({ ms }) => setSliderValue(ms));

// ── ИГРОКИ, БОТЫ И КРЕДИТЫ ───────────────────────────────────────────────────
let allRestrictions = []; // точечные запреты на торговлю

const isPlayerWallet = w => !['WARDEN', 'EXCHANGE', 'admin'].includes(w.username) && !w.username.startsWith('UNION_');

// Игрок и бот в одном виде: деньги, активы, долг, капитал
function personOf(raw, bot) {
  const coins  = (bot ? raw.held : raw) || {};
  const usd    = raw.usd || 0;
  const worth  = held => COINS.reduce((s, c) => s + (held[c] || 0) * (prices[c] || 0), 0);
  const locked = !bot && lockedByUser[raw.username];
  const orders = locked ? locked.usd + worth(locked.coins) : 0;
  const assets = worth(coins);
  const loan   = allLoans.find(l => l.username === raw.username && !!l.isBot === bot);
  const debt   = loan ? loan.due : 0;
  return { name: raw.username, bot, usd, coins, assets, orders, loan, debt, total: usd + assets + orders - debt, raw };
}
const peopleList = bot => (bot ? allBots : allWallets.filter(isPlayerWallet)).map(raw => personOf(raw, bot)).sort((a, b) => b.total - a.total);

const moneyCell = (value, cls) => `<td class="${cls}">$${fmt(value)}</td>`;
const debtCell  = value => `<td class="k-opt2 ${value > 0 ? 'dn' : ''}">${value > 0 ? '$' + fmt(value) : '—'}</td>`;

function renderPeople() {
  for (const bot of [false, true]) {
    const all   = peopleList(bot);
    const query = document.getElementById(bot ? 'botSearch' : 'playerSearch').value.trim().toLowerCase();
    const list  = all.filter(p => `${p.name} ${bot ? '' : allDisplayNames[p.name] || ''}`.toLowerCase().includes(query));
    document.getElementById(bot ? 'botsCount' : 'playersCount').textContent = all.length;
    setRows(bot ? 'botsBody' : 'adminPlayersBody', list.map(p => {
      const note = bot ? '' : personNote(p);
      return { key: p.name, html: `
        <td class="k-name"><div class="coin-cell">${personIcon(p)}<span class="coin-text"><strong>${escapeAttr(p.name)}</strong>${note ? `<span class="coin-name">${note}</span>` : ''}</span></div></td>
        ${bot ? `<td class="k-text k-opt2">${PRESET_INFO[p.raw.botType]?.label || escapeAttr(p.raw.botType)}</td>` : ''}
        ${moneyCell(p.total, '')}${moneyCell(p.usd, 'k-opt3')}${moneyCell(p.assets, 'k-opt')}${debtCell(p.debt)}` };
    }), emptyRow(bot ? 6 : 5, all.length ? 'Никого не нашлось' : bot ? 'Ботов пока нет' : 'Игроков пока нет'));
  }
  renderLoans();
  updatePerson();
}
['playerSearch', 'botSearch'].forEach(id => document.getElementById(id).addEventListener('input', renderPeople));

const personIcon = p => `<span class="coin-badge">${p.bot ? p.raw.botEmoji : escapeAttr(p.name.slice(0, 1).toUpperCase())}</span>`;
function personNote(p) {
  if (p.bot) return PRESET_INFO[p.raw.botType]?.label || '';
  const bans  = allRestrictions.filter(r => r.username === p.name).length;
  const shown = allDisplayNames[p.name];
  return [
    shown && shown !== p.name ? escapeAttr(shown) : '',
    onlineNames.includes(p.name) ? '<span class="dot good"></span>в сети' : '',
    bans ? `<span>запретов: ${bans}</span>` : '',
  ].filter(Boolean).join(' · ');
}

function renderLoans() {
  document.getElementById('loansCount').textContent = allLoans.length;
  setHtml('adminLoansBody', [...allLoans].sort((a, b) => b.due - a.due).map(l => `<tr>
    <td class="k-name"><span class="coin-text"><strong>${escapeAttr(l.username)}</strong>${l.isBot ? '<span class="coin-name">бот</span>' : ''}</span></td>
    <td class="k-opt3">$${fmt(l.principal)}</td>
    <td class="dn">$${fmt(l.due)}</td>
    <td class="k-opt2">${fmtDate(l.ts)}</td>
    <td class="k-act"><button class="btn btn-secondary btn-sm" type="button" data-loan="repay" data-name="${escapeAttr(l.username)}">Погасить</button>
      <button class="btn btn-dan btn-sm" type="button" data-loan="forgive" data-name="${escapeAttr(l.username)}">Списать</button></td>
  </tr>`).join('') || emptyRow(5, 'Активных кредитов нет'));
}

function loanAction(action, username) {
  if (action === 'forgive' && !confirm(`Списать весь долг игрока/бота "${username}"?\nБаланс не изменится — задолженность просто аннулируется.`)) return null;
  return api('POST', `/api/admin/loan/${action}`, { username });
}

document.getElementById('adminLoansBody').addEventListener('click', async e => {
  const button = e.target.closest('[data-loan]');
  if (!button) return;
  button.disabled = true;
  const res = await loanAction(button.dataset.loan, button.dataset.name);
  button.disabled = false;
  if (!res) return;
  if (res.error) { alert(res.error); return; }
  await loadPeople();
});

function applyPeople(data) {
  if (data.error) return;
  allWallets      = data.wallets;
  allLoans        = data.loans;
  allBots         = data.bots;
  allDisplayNames = data.displayNames;
  lockedByUser    = data.locked;
  onlineNames     = data.online;
  renderPeople();
  renderOverview();
}
async function loadPeople() { applyPeople(await api('GET', '/api/admin/players')); }

async function loadCurrenciesData() {
  const res = await api('GET', '/api/admin/currencies');
  if (!res.error) allCurrencies = res;
}

async function loadRestrictionsData() {
  const res = await api('GET', '/api/admin/restrictions');
  if (!res.error) allRestrictions = res;
}

dialogForm('playerDialog', values => api('POST', '/api/admin/player/create', values), loadPeople);
dialogForm('botDialog',    values => api('POST', '/api/admin/bot/create', values),    loadPeople);
(function initBotType() {
  const select = document.querySelector('#botDialog [name=type]');
  select.replaceChildren(...Object.entries(PRESET_INFO).map(([key, info]) => new Option(info.label, key, key === 'fox', key === 'fox')));
  const hint = () => { document.getElementById('botTypeHint').textContent = PRESET_INFO[select.value].desc; };
  select.addEventListener('change', hint);
  select.form.addEventListener('reset', () => setTimeout(hint));
  hint();
})();

// ── ОКНО ИГРОКА ИЛИ БОТА ─────────────────────────────────────────────────────
// Цифры сверху обновляются каждый тик, а вкладка — только когда её открыли или
// сохранили: иначе фоновое обновление стирало бы то, что админ сейчас вводит.
const personDialog = document.getElementById('personDialog');
let opened = null; // { name, bot, tab }

const PERSON_TABS = {
  player: { assets: 'Баланс и активы', loan: 'Кредит', currency: 'Валюта', bans: 'Запреты', account: 'Аккаунт' },
  bot:    { preset: 'Поведение', assets: 'Баланс и активы', loan: 'Кредит', account: 'Удаление' },
};

function currentPerson() {
  const raw = opened && (opened.bot ? allBots : allWallets).find(w => w.username === opened.name);
  return raw ? personOf(raw, opened.bot) : null;
}

function openPerson(name, bot) {
  opened = { name, bot, tab: bot ? 'preset' : 'assets' };
  if (!currentPerson()) return;
  updatePerson();
  renderPersonTab();
  personDialog.showModal();
}
personDialog.addEventListener('close', () => { opened = null; });

function updatePerson() {
  if (!opened) return;
  const p = currentPerson();
  if (!p) { personDialog.close(); return; } // удалён
  setHtml('personIcon', p.bot ? p.raw.botEmoji : escapeAttr(p.name.slice(0, 1).toUpperCase()));
  setHtml('personName', escapeAttr(p.name));
  setHtml('personNote', personNote(p));
  setHtml('personFacts', factsHtml([
    ['Капитал', '$' + fmt(p.total)], ['Наличные', '$' + fmt(p.usd)], ['Активы', '$' + fmt(p.assets)],
    ...(p.orders > 0 ? [['В ордерах', '$' + fmt(p.orders)]] : []),
    ['Долг', p.debt > 0 ? `<span class="dn">$${fmt(p.debt)}</span>` : '—'],
  ]));
}

const assetInput = (name, value, unit) => `<label class="input-box"><span>${name === 'usd' ? 'Наличные' : name}</span><input name="${name}" type="number" min="0" step="any" value="${value}" required><span class="input-unit">${unit}</span></label>`;

const personTabHtml = {
  preset: p => `<div class="preset-list">${Object.entries(PRESET_INFO).map(([key, info]) =>
    `<button type="button" class="preset-option ${p.raw.botType === key ? 'on' : ''}" data-act="preset" data-preset="${key}" aria-pressed="${p.raw.botType === key}"><b>${info.label}</b><span>${info.desc}</span></button>`).join('')}</div>`,

  assets: p => {
    const held = COINS.filter(c => p.coins[c] > 0);
    return `<form class="trade-form" data-act="assets">
      ${assetInput('usd', p.usd, '$')}
      ${held.map(c => assetInput(c, p.coins[c], '')).join('')}
      <select data-add-asset aria-label="Добавить другой актив"><option value="">Добавить другой актив…</option>${COINS.filter(c => !held.includes(c)).map(c => `<option>${c}</option>`).join('')}</select>
      <p class="hint">Сохраняются только изменённые поля. Монеты и деньги при этом не берутся с биржи, а создаются или исчезают.</p>
      <button type="submit" class="btn btn-primary trade-btn-main">Сохранить</button>
    </form>`;
  },

  loan: p => p.loan ? `
    <dl class="plain-facts">${factsHtml([['Взял', '$' + fmt(p.loan.principal)], ['Когда взял', fmtDate(p.loan.ts)], ['Долг сейчас', '$' + fmt(p.debt)]])}</dl>
    <div class="btn-row"><button type="button" class="btn btn-secondary btn-sm" data-act="repay">Погасить с баланса</button></div>
    <div class="danger-zone"><b>Списать долг</b><p>Деньги бирже не вернутся, баланс не изменится.</p><button type="button" class="btn btn-dan btn-sm" data-act="forgive">Списать долг</button></div>`
    : '<div class="empty-note">Кредита нет</div>',

  currency: p => {
    const cur = allCurrencies.find(c => c.nation === p.name) || { code: 'USC', name: 'Единый кредит', symbol: 'USC ', rate: 1 };
    return `<form class="trade-form" data-act="currency">
      <p class="hint">В этой валюте игрок видит свои деньги. На цены и расчёты она не влияет.</p>
      <div class="g2">
        <label class="fld">Название<input name="name" type="text" maxlength="32" value="${escapeAttr(cur.name)}" required></label>
        <label class="fld">Код<input name="code" type="text" maxlength="8" value="${escapeAttr(cur.code)}" style="text-transform:uppercase" required></label>
        <label class="fld">Символ<input name="symbol" type="text" maxlength="4" value="${escapeAttr(cur.symbol)}" required></label>
        <label class="fld">Курс (1 своя = X общих)<input name="rate" type="number" min="0.0001" step="any" value="${cur.rate}" required></label>
      </div>
      <button type="submit" class="btn btn-primary trade-btn-main">Сохранить валюту</button>
    </form>`;
  },

  bans: p => {
    const bans = allRestrictions.filter(r => r.username === p.name);
    return `${bans.map(r => `<div class="ban-row"><span class="coin-text"><strong>${escapeAttr(r.ticker)}</strong>${r.reason ? `<span class="coin-name">${escapeAttr(r.reason)}</span>` : ''}</span><button type="button" class="btn btn-secondary btn-sm" data-act="unban" data-id="${escapeAttr(r._id)}">Снять запрет</button></div>`).join('') || '<div class="empty-note">Игрок может торговать всем, что ему доступно</div>'}
    <form class="trade-form" data-act="ban" style="margin-top:14px">
      <div class="g2">
        <label class="fld">Запретить торговлю<select name="ticker" required><option value="">Выберите</option>${COINS.filter(c => !bans.some(b => b.ticker === c)).map(c => `<option>${c}</option>`).join('')}</select></label>
        <label class="fld">Причина<input name="reason" type="text" maxlength="60" placeholder="по просьбе игрока"></label>
      </div>
      <button type="submit" class="btn btn-secondary">Запретить</button>
    </form>`;
  },

  account: p => p.bot
    ? `<div class="danger-zone" style="margin-top:0"><b>Удалить бота</b><p>Активы вернутся на биржу, наличные исчезнут, долг спишется. Отменить нельзя.</p><button type="button" class="btn btn-dan btn-sm" data-act="delete">Удалить бота</button></div>`
    : `<form class="trade-form" data-act="password" autocomplete="off">
      <label class="fld">Новый пароль<input name="password" type="text" minlength="8" maxlength="64" placeholder="Не короче 8 символов" autocomplete="off" required></label>
      <button type="submit" class="btn btn-secondary">Сменить пароль</button>
    </form>
    <div class="danger-zone"><b>Удалить аккаунт</b><p>Активы вернутся на биржу, наличные исчезнут, долг спишется. Отменить нельзя.</p><button type="button" class="btn btn-dan btn-sm" data-act="delete">Удалить аккаунт</button></div>`,
};

function renderPersonTab(done = '') {
  const p = currentPerson();
  if (!p) return;
  setHtml('personTabs', Object.entries(PERSON_TABS[p.bot ? 'bot' : 'player'])
    .map(([key, label]) => `<button type="button" data-tab="${key}" class="${key === opened.tab ? 'on' : ''}">${label}</button>`).join(''));
  document.getElementById('personBody').innerHTML = personTabHtml[opened.tab](p);
  document.getElementById('personError').textContent = '';
  document.getElementById('personDone').textContent  = done;
}

// Меняются только правленые поля: пока окно открыто, игрок мог торговать, и
// остальные цифры в форме уже устарели
async function saveAssets(form, p) {
  const changed = Object.fromEntries([...form.elements].filter(el => el.name && el.value !== el.defaultValue).map(el => [el.name, el.value]));
  const { usd, ...held } = changed;
  if (!p.bot) return Object.keys(changed).length ? api('POST', '/api/admin/player/wallet', { username: p.name, patch: changed }) : null;
  let res = null;
  if (usd !== undefined) res = await api('POST', '/api/admin/bot/cash', { name: p.name, usd });
  if (!res?.error && Object.keys(held).length) res = await api('POST', '/api/admin/bot/holdings', { name: p.name, held });
  return res;
}

// Каждое действие возвращает [ответ сервера, что показать при успехе]; без ответа — отмена
const PERSON_ACTIONS = {
  preset:   async (p, el) => [await api('POST', '/api/admin/bot/preset', { name: p.name, type: el.dataset.preset }), 'Поведение изменено'],
  assets:   async (p, el) => [await saveAssets(el, p), 'Сохранено'],
  repay:    async p => [await loanAction('repay', p.name), 'Долг погашен'],
  forgive:  async p => [await loanAction('forgive', p.name), 'Долг списан'],
  currency: async (p, el) => [await api('POST', '/api/admin/currency/params', { nation: p.name, ...Object.fromEntries(new FormData(el)) }), 'Сохранено'],
  ban:      async (p, el) => [await api('POST', '/api/admin/restriction', { username: p.name, ...Object.fromEntries(new FormData(el)) }), 'Запрет добавлен'],
  unban:    async (p, el) => [await api('DELETE', `/api/admin/restriction/${encodeURIComponent(el.dataset.id)}`), 'Запрет снят'],
  password: async (p, el) => [await api('POST', '/api/admin/player/password', { username: p.name, password: el.elements.password.value }), 'Пароль обновлён'],
  delete:   async p => {
    const text = p.bot ? `Удалить бота "${p.name}"?` : `Удалить аккаунт "${p.name}"?\nКошелёк и все кредиты будут удалены безвозвратно.`;
    return [confirm(text) ? await api('DELETE', `/api/admin/${p.bot ? 'bot' : 'player'}/${encodeURIComponent(p.name)}`) : null, ''];
  },
};

async function runPersonAction(el, button) {
  const p = currentPerson();
  if (!p) return;
  const error = document.getElementById('personError');
  error.textContent = '';
  document.getElementById('personDone').textContent = '';
  button.disabled = true;
  try {
    const [res, done] = await PERSON_ACTIONS[el.dataset.act](p, el);
    if (!res) return;
    if (res.error) { error.textContent = res.error; return; }
    await Promise.all([
      loadPeople(),
      el.dataset.act === 'currency' && loadCurrenciesData(),
      ['ban', 'unban'].includes(el.dataset.act) && loadRestrictionsData().then(renderPeople),
    ]);
    if (opened?.name === p.name && opened.bot === p.bot) renderPersonTab(done);
  } catch (_) {
    error.textContent = 'Нет связи с сервером';
  } finally {
    button.disabled = false;
  }
}

personDialog.addEventListener('click', e => {
  const tab = e.target.closest('[data-tab]');
  if (tab) { opened.tab = tab.dataset.tab; renderPersonTab(); return; }
  const button = e.target.closest('button[data-act]');
  if (button) runPersonAction(button, button);
});
personDialog.addEventListener('submit', e => {
  e.preventDefault();
  runPersonAction(e.target, e.submitter || e.target.querySelector('[type=submit]'));
});
personDialog.addEventListener('change', e => {
  if (!e.target.matches('[data-add-asset]') || !e.target.value) return;
  const select = e.target, coin = select.value;
  select.insertAdjacentHTML('beforebegin', assetInput(coin, 0, ''));
  select.selectedOptions[0].remove();
  select.value = '';
  select.previousElementSibling.querySelector('input').select();
});

// Строка списка открывает окно щелчком или клавишей Enter
for (const [id, bot] of [['adminPlayersBody', false], ['botsBody', true]]) {
  const body = document.getElementById(id);
  const open = e => {
    const row = e.target.closest('[data-key]');
    if (row) openPerson(row.dataset.key, bot);
  };
  body.addEventListener('click', open);
  body.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    e.preventDefault(); // иначе это же нажатие попало бы на крестик открытого окна
    open(e);
  });
}

// ── КОТИРОВКИ ────────────────────────────────────────────────────────────────
function renderPrices() {
  const tbody = document.getElementById('priceRows');
  if (!tbody) return;
  tbody.innerHTML = COINS.map(c => {
    const m        = coinMeta[c] || {};
    const dec      = priceDec(c);
    const driftPct = (m.drift || 0) * 100;
    const driftStr = driftPct === 0 ? '—'
      : `<span class="${driftPct > 0 ? 'up' : 'dn'}">${driftPct > 0 ? '+' : ''}${driftPct.toFixed(1)}%</span>`;
    return `<tr>
      <td><strong>${c}</strong></td>
      <td style="font-variant-numeric:tabular-nums">$${fmt(prices[c] || 0, dec)}</td>
      <td>${driftStr}</td>
    </tr>`;
  }).join('');
}

// ── ЛЕНТА ────────────────────────────────────────────────────────────────────
function renderFeed(events) {
  const feed = document.getElementById('adminFeed');
  if (!feed) return;
  if (!events || !events.length) {
    feed.innerHTML = `<div style="color:var(--mu);text-align:center;padding:20px">Нет событий</div>`;
    return;
  }
  feed.innerHTML = events.map(e => `
    <div class="feed-item">
      <span>${escapeAttr(e.text)}</span>
      <span class="feed-time">${fmtTime(e.ts)}</span>
    </div>
  `).join('');
}

// ── КОМПАНИИ ─────────────────────────────────────────────────────────────────
let allCompanies = [];
let allResources = [];

function fillCompanyOwnerSelect() {
  const sel = document.getElementById('newCompanyOwner');
  if (!sel) return;
  const prevValue = sel.value;
  const players = allWallets
    .filter(w => w.username !== 'WARDEN' && w.username !== 'EXCHANGE' && !w.username.startsWith('UNION_'))
    .sort((a, b) => a.username.localeCompare(b.username));
  sel.innerHTML = players.length
    ? players.map(w => `<option value="${w.username}">${w.username}</option>`).join('')
    : '<option disabled>Нет игроков</option>';
  if (prevValue && [...sel.options].some(o => o.value === prevValue)) sel.value = prevValue;
  updateCompanyCost();
}

function renderCompanies() {
  const tbody = document.getElementById('companiesBody');
  if (!tbody) return;
  if (hasUnsavedEdits(tbody)) return;
  tbody.dataset.dirty = '';
  if (!allCompanies.length) {
    tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;color:var(--mu);padding:16px">Компаний пока нет. Основай через форму ниже.</td></tr>`;
    return;
  }
  const unionOptions = allUnions.map(u => `<option value="${u.code}">${u.code}</option>`).join('');

  tbody.innerHTML = allCompanies.map(c => {
    const supply = (coinMeta[c.ticker] && coinMeta[c.ticker].supply) || 0;
    const mcap   = supply * (c.price || 0);
    const unionCodes = c.unionCodes || [];
    const isOpen = c.visibility === 'public';
    const accessBadge = `<span class="${isOpen ? 'tag-custom' : 'lbl-inline'}">${isOpen ? 'открытая' : 'закрытая'}</span>`
      + (unionCodes.length ? ` <span class="tag-custom">${unionCodes.join(', ')}</span>` : '');
    const removeBtns = unionCodes.map(code =>
      `<button class="btn btn-dan btn-sm" onclick="removeCompanyListing('${c.ticker}','${code}')" title="Снять с биржи союза ${code}">✕${code}</button>`
    ).join('');
    const iconImg = c.icon ? `<img src="${escapeAttr(c.icon)}" class="coin-icon" onerror="this.style.display='none'">` : '';
    return `<tr>
      <td><span style="display:flex;align-items:center;gap:8px">${iconImg}<strong>${c.ticker}</strong></span></td>
      <td>${c.name}</td>
      <td>${c.ownerNation}</td>
      <td>${accessBadge}</td>
      <td>$${fmt(c.price, priceDec(c.ticker))}</td>
      <td>$${fmt(mcap)}</td>
      <td>$${fmt(c.cash)}</td>
      <td>
        <input type="number" class="coin-input" id="company-rev-${c.ticker}" value="${c.revenuePerTick}" min="0" step="any" style="width:90px">
      </td>
      <td>
        <button class="btn btn-secondary btn-sm" onclick="saveCompanyParams('${c.ticker}')">Сохранить</button>
        <button class="btn btn-dan btn-sm" onclick="deleteCompany('${c.ticker}')" title="Ликвидировать компанию">🗑️</button>
      </td>
    </tr>
    <tr>
      <td colspan="9" style="padding-top:0">
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 0 10px">
          <span class="lbl-inline">Изменить кассу ($, минус — изъять):</span>
          <input type="number" class="coin-input" id="company-cash-${c.ticker}" step="any" placeholder="1000" style="width:110px">
          <button class="btn btn-secondary btn-sm" onclick="changeCompanyCash('${c.ticker}')">Применить</button>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 0 10px">
          <span class="lbl-inline">Производит:</span>
          <select id="company-resource-${c.ticker}" style="width:210px">
            <option value="">ничего</option>
            ${allResources.map(r => `<option value="${r.ticker}" ${c.plant?.resource === r.ticker ? 'selected' : ''}>${escapeAttr(r.name)} (${r.ticker})</option>`).join('')}
          </select>
          <button class="btn btn-secondary btn-sm" onclick="setCompanyResource('${c.ticker}')">Назначить</button>
          ${c.plant ? `<span class="lbl-inline">уровень ${c.plant.level}</span>` : ''}
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 0 10px">
          <span class="lbl-inline">Иконка (URL):</span>
          <input type="url" class="coin-input" id="company-icon-${c.ticker}" value="${escapeAttr(c.icon || '')}" maxlength="500" placeholder="https://.../logo.png" style="width:220px">
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 0 10px">
          <span class="lbl-inline">Доступ к акциям:</span>
          <button class="btn btn-secondary btn-sm" onclick="setCompanyAccess('${c.ticker}', '${isOpen ? 'private' : 'public'}')">${isOpen ? 'Закрыть' : 'Открыть для всех'}</button>
          <span class="lbl-inline">Листинг на союз:</span>
          <select id="company-union-${c.ticker}" style="width:140px">${unionOptions || '<option disabled>Нет союзов</option>'}</select>
          <button class="btn btn-secondary btn-sm" onclick="addCompanyListing('${c.ticker}')" ${allUnions.length ? '' : 'disabled'}>Вынести</button>
          ${removeBtns}
        </div>
      </td>
    </tr>`;
  }).join('');
}

async function setCompanyAccess(ticker, visibility) {
  if (visibility === 'private' && !confirm(`Закрыть акции ${ticker}?\nПокупать их смогут только владелец и союзы, на которые компания вынесена. Чужие заявки на покупку будут сняты, продать свои акции держатели смогут.`)) return;
  const res = await api('POST', '/api/admin/company/params', { ticker, visibility });
  if (res.error) { alert(res.error); return; }
  document.getElementById('companiesBody').dataset.dirty = '';
  await loadCompaniesData();
}

async function addCompanyListing(ticker) {
  const unionCode = document.getElementById(`company-union-${ticker}`).value;
  const res = await api('POST', '/api/admin/company/listing', { ticker, unionCode });
  if (res.error) { alert(res.error); return; }
  await loadCompaniesData();
}

async function removeCompanyListing(ticker, unionCode) {
  const res = await api('POST', '/api/admin/company/listing', { ticker, unionCode, remove: true });
  if (res.error) { alert(res.error); return; }
  await loadCompaniesData();
}

async function saveCompanyParams(ticker) {
  const input = document.getElementById(`company-rev-${ticker}`);
  const iconInput = document.getElementById(`company-icon-${ticker}`);
  const revenuePerTick = input ? input.value : undefined;
  const icon = iconInput ? iconInput.value.trim() : undefined;
  const res = await api('POST', '/api/admin/company/params', { ticker, revenuePerTick, icon });
  if (res.error) { alert(res.error); return; }
  await loadCompaniesData();
}

async function changeCompanyCash(ticker) {
  const delta = parseFloat(document.getElementById(`company-cash-${ticker}`).value);
  const res = await api('POST', '/api/admin/company/cash', { ticker, delta });
  if (res.error) { alert(res.error); return; }
  document.getElementById('companiesBody').dataset.dirty = '';
  await loadCompaniesData();
}

async function deleteCompany(ticker) {
  if (!confirm(`Ликвидировать компанию ${ticker}?\nКасса будет разделена между держателями, а акции исчезнут без выкупа.`)) return;
  const r   = await fetch(`/api/admin/company/${encodeURIComponent(ticker)}`, { method: 'DELETE' });
  const res = await r.json();
  if (res.error) { alert(res.error); return; }
  await loadAdminData();
}

// Сколько владелец заплатит при основании (та же формула, что в game/companies.js)
function updateCompanyCost() {
  const num    = id => Number(document.getElementById(id).value) || 0;
  const shares = Math.floor(Math.floor(num('newCompanyShares')) * num('newCompanyStatePct') / 100);
  const cost   = shares * num('newCompanyPrice') + num('newCompanyCapital');
  const owner  = allWallets.find(w => w.username === document.getElementById('newCompanyOwner').value);
  const hint   = document.getElementById('companyCostHint');
  hint.textContent = `Владелец заплатит $${fmt(cost)} и получит ${fmt(shares, 0)} акций.`
    + (owner ? ` У него сейчас $${fmt(owner.usd)}${owner.usd < cost ? ' — не хватает' : ''}.` : '');
  hint.style.color = owner && owner.usd < cost ? 'var(--dan)' : '';
}
document.getElementById('createCompanyForm').addEventListener('input', updateCompanyCost);

document.getElementById('createCompanyForm').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = document.getElementById('createCompanyBtn');
  btn.disabled = true; btn.textContent = '⏳...';
  const body = {
    ticker:         document.getElementById('newCompanyTicker').value.trim(),
    name:           document.getElementById('newCompanyName').value.trim(),
    ownerNation:    document.getElementById('newCompanyOwner').value,
    totalShares:    document.getElementById('newCompanyShares').value,
    startPrice:     document.getElementById('newCompanyPrice').value,
    statePct:       document.getElementById('newCompanyStatePct').value,
    visibility:     document.getElementById('newCompanyAccess').value,
    startCapital:   document.getElementById('newCompanyCapital').value,
    revenuePerTick: document.getElementById('newCompanyRevenue').value,
    vol:            parseFloat(document.getElementById('newCompanyVol').value) / 100,
    icon:           document.getElementById('newCompanyIcon').value.trim() || undefined,
  };
  const res = await api('POST', '/api/admin/company/create', body);
  if (res.error) {
    alert(res.error);
  } else {
    document.getElementById('createCompanyForm').reset();
    await loadAdminData();
    updateCompanyCost();
  }
  btn.disabled = false; btn.textContent = '🏢 Основать компанию';
});

async function loadCompaniesData() {
  const res = await api('GET', '/api/admin/companies');
  if (!res.error) {
    allCompanies = res;
    renderCompanies();
  }
}

// ── КОНТРАКТЫ (правила — в game/contracts.js) ─────────────────────────────────
const CONTRACT_STATUS = {
  open: 'Свободен', active: 'Выполняется', review: '⚠️ Ждёт вашего решения',
  done: '✅ Выполнен', failed: '❌ Сорван', cancelled: 'Снят',
};
const RESOLVE_TEXT = {
  done:      'Засчитать контракт? Исполнитель получит награду и залог назад.',
  failed:    'Признать контракт проваленным? Награда и залог достанутся заказчику.',
  cancelled: 'Снять контракт без последствий? Награда вернётся заказчику, залог — исполнителю.',
};

async function loadContracts() {
  const list = await api('GET', '/api/admin/contracts');
  if (!Array.isArray(list)) return;
  pending.contracts = list.filter(c => c.status === 'review').length;
  renderOverview();
  const button = (c, result, text, cls) => `<button class="btn ${cls} btn-sm" onclick="resolveContract('${c.id}','${result}')">${text}</button>`;
  document.getElementById('contractsBody').innerHTML = list.map(c => `<tr>
    <td style="max-width:280px;overflow-wrap:anywhere"><strong>${escapeAttr(c.title)}</strong>${c.description ? `<div class="lbl-inline">${escapeAttr(c.description)}</div>` : ''}</td>
    <td>${escapeAttr(c.customerLabel)}</td>
    <td>${c.executorLabel ? escapeAttr(c.executorLabel) : '—'}</td>
    <td>$${fmt(c.reward)}</td>
    <td>$${fmt(c.deposit)}</td>
    <td>${CONTRACT_STATUS[c.status]}
      ${c.type === 'supply' && c.executor ? `<div class="lbl-inline">сдано ${fmt(c.delivered)} из ${fmt(c.amount)} ${c.coin}</div>` : ''}
      ${c.status === 'active' ? `<div class="lbl-inline">до ${new Date(c.deadline).toLocaleString(LOCALE, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</div>` : ''}
    </td>
    <td style="white-space:nowrap">${['active', 'review'].includes(c.status) ? button(c, 'done', 'Засчитать', 'btn-ok') + ' ' + button(c, 'failed', 'Провал', 'btn-dan') : ''}
      ${['open', 'active', 'review'].includes(c.status) ? button(c, 'cancelled', 'Снять', 'btn-secondary') : ''}</td>
  </tr>`).join('') || `<tr><td colspan="7" style="text-align:center;color:var(--mu);padding:16px">Контрактов пока нет. Создайте через форму ниже.</td></tr>`;
}

async function resolveContract(id, result) {
  if (!confirm(RESOLVE_TEXT[result])) return;
  const res = await api('POST', '/api/admin/contract/resolve', { id, result });
  if (res.error) alert(res.error);
}

function fillContractCoins() {
  const select = document.getElementById('createContractForm').elements.coin;
  const old    = select.value;
  const shares = new Set(allCompanies.map(c => c.ticker));
  const coins  = COINS.filter(c => !shares.has(c));
  select.replaceChildren(...coins.map(c => new Option(c, c)));
  if (coins.includes(old)) select.value = old;
}

(function initContractForm() {
  const form   = document.getElementById('createContractForm');
  const field  = form.elements;
  const update = () => {
    form.querySelectorAll('[data-for]').forEach(el => { el.hidden = el.dataset.for !== field.type.value; });
    const cost = (parseFloat(field.amount.value) || 0) * (prices[field.coin.value] || 0);
    document.getElementById('contractHint').textContent = field.type.value === 'supply' && cost > 0
      ? `По текущей цене эти монеты стоят около $${fmt(cost)}. Награда должна быть выше, иначе контракт никому не выгоден.` : '';
  };
  form.addEventListener('input', update);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const res = await api('POST', '/api/admin/contract/create', Object.fromEntries(new FormData(form)));
    if (res.error) { alert(res.error); return; }
    form.reset();
    update();
  });
})();

socket.on('contractsUpdate', async () => { loadContracts(); loadFounding(); await loadResources(); loadCompaniesData(); });

// ── ЗАЯВКИ НА КОМПАНИИ (правила — в game/founding.js) ─────────────────────────
async function loadFounding() {
  const res = await api('GET', '/api/admin/founding');
  if (res.error) return;
  const { settings, applications } = res;
  pending.applications = applications.length;
  renderOverview();
  document.getElementById('applicationsBody').innerHTML = applications.map(a => {
    const poor = a.usd < a.amount + a.fee;
    const icon = a.icon ? `<img src="${escapeAttr(a.icon)}" class="coin-icon" onerror="this.style.display='none'">` : '';
    return `<tr>
      <td>${escapeAttr(a.username)}<div class="lbl-inline"${poor ? ' style="color:var(--dan)"' : ''}>на счету $${fmt(a.usd)}</div></td>
      <td><span style="display:flex;align-items:center;gap:8px">${icon}<span><strong>${escapeAttr(a.ticker)}</strong><div class="lbl-inline">${escapeAttr(a.name)}</div></span></span></td>
      <td>${escapeAttr(a.resource) || '—'}</td>
      <td>${a.visibility === 'public' ? 'открытая' : 'закрытая'}</td>
      <td>$${fmt(a.amount)}</td>
      <td>$${fmt(a.fee)}</td>
      <td><button class="btn btn-secondary btn-sm" onclick="approveApplication('${a.id}')">Одобрить</button>
        <button class="btn btn-dan btn-sm" onclick="rejectApplication('${a.id}')">Отклонить</button></td>
    </tr>`;
  }).join('') || '<tr><td colspan="7" style="text-align:center;color:var(--mu);padding:16px">Новых заявок нет</td></tr>';
  // Не стираем то, что админ сейчас вводит
  const form = document.getElementById('foundingSettings');
  if (form.dataset.dirty) return;
  form.elements.enabled.value = settings.enabled ? '1' : '';
  for (const key of ['fee', 'min', 'max']) form.elements[key].value = settings[key];
}

async function approveApplication(id) {
  const res = await api('POST', '/api/admin/founding/approve', { id });
  if (res.error) { alert(res.error); return; }
  await loadAdminData();
}

async function rejectApplication(id) {
  const reason = prompt('Причина отказа, её увидит игрок (можно оставить пустой)');
  if (reason === null) return;
  const res = await api('POST', '/api/admin/founding/reject', { id, reason });
  if (res.error) alert(res.error);
}

(function initFoundingSettings() {
  const form = document.getElementById('foundingSettings');
  form.addEventListener('input', () => { form.dataset.dirty = '1'; });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const res = await api('POST', '/api/admin/founding/settings', Object.fromEntries(new FormData(form)));
    if (res.error) { alert(res.error); return; }
    delete form.dataset.dirty;
    await loadFounding();
  });
})();

// ── РЕСУРСЫ (правила — в game/production.js) ──────────────────────────────────
async function loadResources() {
  const list = await api('GET', '/api/admin/resources');
  if (!Array.isArray(list)) return;
  allResources = list;
  document.getElementById('resourcesBody').innerHTML = list.map(r => `<tr>
    <td><strong>${r.ticker}</strong><div class="lbl-inline">${escapeAttr(r.name)}</div></td>
    <td>$${fmt(prices[r.ticker], priceDec(r.ticker))}</td>
    <td>${fmt(r.vault, 0)} ${escapeAttr(r.unit || '')}</td>
    <td>${fmt(r.perHour)} ${escapeAttr(r.unit || '')}</td>
    <td>$${fmt(r.unitCost)}</td>
    <td>${Object.entries(r.inputs).map(([coin, need]) => [fmt(need), escapeAttr(list.find(x => x.ticker === coin)?.unit || ''), coin].filter(Boolean).join(' ')).join(', ') || '—'}</td>
    <td>$${fmt(r.buildCost)}</td>
    <td>$${fmt(resourceProfit(r))}</td>
    <td><button class="btn btn-secondary btn-sm" onclick="editResource('${r.ticker}')">Изменить</button>
      <button class="btn btn-dan btn-sm" onclick="deleteResource('${r.ticker}')" title="Удалить ресурс">🗑️</button></td>
  </tr>`).join('') || `<tr><td colspan="9" style="text-align:center;color:var(--mu);padding:16px">Ресурсов пока нет. Создайте первый в форме ниже.</td></tr>`;
  fillExpandForm();
}

// Расширение хранилища (правила — в game/production.js#expandVault)
function fillExpandForm() {
  const select = document.getElementById('expandTicker');
  const old    = select.value;
  select.replaceChildren(...allResources.map(r => new Option(`${r.name} (${r.ticker})`, r.ticker)));
  if (allResources.some(r => r.ticker === old)) select.value = old;
  updateExpandHint();
}

function updateExpandHint() {
  const r   = allResources.find(x => x.ticker === document.getElementById('expandTicker').value);
  const add = Math.max(0, parseFloat(document.getElementById('expandAmount').value) || 0);
  let text  = '';
  if (r) {
    const perDay = 24 * r.perHour * allCompanies.reduce((sum, c) =>
      sum + (c.plant?.resource === r.ticker && c.plant.producing ? c.plant.level : 0), 0);
    text = `В хранилище будет ${fmt(r.vault + add, 0)}, тираж ${fmt(r.supply + add, 0)}. `
      + (perDay > 0 ? `Работающим заводам хватит на ${fmt((r.vault + add) / perDay, 0)} дн.` : 'Сейчас этот ресурс никто не производит.')
      + (add > 0 ? ` Сделки будут двигать цену слабее в ${fmt((r.supply + add) / r.supply, 1)} раза.` : '');
  }
  document.getElementById('expandHint').textContent = text;
}

(function initExpandForm() {
  const form = document.getElementById('expandForm');
  form.addEventListener('input', updateExpandHint);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const ticker = document.getElementById('expandTicker').value;
    const amount = parseFloat(document.getElementById('expandAmount').value);
    if (!confirm(`Добавить ${fmt(amount, 0)} в хранилище ${ticker}?\nУменьшить его обратно этой кнопкой нельзя.`)) return;
    const res = await api('POST', '/api/admin/resource/expand', { ticker, amount });
    if (res.error) { alert(res.error); return; }
    document.getElementById('expandAmount').value = '';
    await loadAdminData();
  });
})();

// Грубая оценка для первого уровня: без спреда, комиссии и движения цены
function resourceProfit(r, price = prices[r.ticker] || 0) {
  const inputs = Object.entries(r.inputs).reduce((sum, [coin, need]) => sum + need * (prices[coin] || 0), 0);
  return r.perHour * (price - r.unitCost - inputs);
}

function fillResourceForm(values) {
  const field = document.getElementById('resourceForm').elements;
  for (const [name, value] of Object.entries(values)) if (field[name]) field[name].value = value ?? '';
  updateResourceForm();
}

async function deleteResource(ticker) {
  const plants = allCompanies.filter(c => c.plant?.resource === ticker).map(c => c.ticker);
  const users  = allResources.filter(r => ticker in r.inputs).map(r => r.ticker);
  const lines  = [
    `Удалить ресурс ${ticker}?`,
    'Биржа выкупит его у всех по текущей цене.',
    plants.length && `Перестанут его производить и потеряют предприятия: ${plants.join(', ')}.`,
    users.length  && `Больше не будут требовать его как сырьё: ${users.join(', ')}.`,
  ];
  if (confirm(lines.filter(Boolean).join('\n'))) await removeCoin(ticker);
}

function editResource(ticker) {
  const r = allResources.find(x => x.ticker === ticker);
  document.getElementById('resourceInputs').replaceChildren();
  for (const [coin, amount] of Object.entries(r.inputs)) addResourceInput(coin, amount);
  fillResourceForm({ ticker, name: r.name, unit: r.unit || '', perHour: r.perHour, unitCost: r.unitCost, buildCost: r.buildCost });
  document.getElementById('resourceForm').scrollIntoView({ block: 'center' });
}

// Строки «сырьё — количество»; без строк производству сырьё не нужно
function addResourceInput(coin = '', amount = '') {
  const row    = document.createElement('div');
  const select = document.createElement('select');
  const input  = document.createElement('input');
  const remove = document.createElement('button');
  row.style.cssText = 'display:flex;gap:8px;align-items:center;max-width:420px';
  select.setAttribute('aria-label', 'Сырьё');
  Object.assign(input, { type: 'number', min: '0', step: 'any', placeholder: 'сколько', value: amount });
  Object.assign(remove, { type: 'button', className: 'btn btn-dan btn-sm', textContent: '✕', title: 'Убрать сырьё' });
  remove.addEventListener('click', () => { row.remove(); updateResourceForm(); });
  row.append(select, input, remove);
  document.getElementById('resourceInputs').append(row);
  fillResourceInputs();
  select.value = coin;
}

function readResourceInputs() {
  return [...document.getElementById('resourceInputs').children].map(row => ({
    coin: row.querySelector('select').value, amount: row.querySelector('input').value,
  }));
}

function fillResourceInputs() {
  const shares = new Set(allCompanies.map(c => c.ticker));
  const coins  = COINS.filter(c => !shares.has(c));
  for (const select of document.querySelectorAll('#resourceInputs select')) {
    const old = select.value;
    select.replaceChildren(new Option('выберите сырьё', ''), ...coins.map(c => {
      const name = allResources.find(r => r.ticker === c)?.name;
      return new Option(name ? `${name} (${c})` : c, c);
    }));
    select.value = coins.includes(old) ? old : '';
  }
}

function updateResourceForm() {
  const form   = document.getElementById('resourceForm');
  const field  = form.elements;
  const ticker = field.ticker.value.trim().toUpperCase();
  const exists = COINS.includes(ticker);
  // У существующей монеты цена и тираж правятся в «Контроле рынка»
  form.querySelectorAll('[data-new]').forEach(el => { el.hidden = exists; });
  // Название базовых монет (BTC и др.) не меняется
  field.name.closest('label').hidden = !!coinMeta[ticker]?.isBase;
  const num = name => parseFloat(field[name].value) || 0;
  const price  = exists ? prices[ticker] : num('price');
  const inputs = Object.fromEntries(readResourceInputs().map(({ coin, amount }) => [coin, parseFloat(amount) || 0]));
  const profit = resourceProfit({ perHour: num('perHour'), unitCost: num('unitCost'), inputs }, price);
  const emptyVault = exists && !(coinMeta[ticker]?.vaultRemaining > 0);
  document.getElementById('resourceHint').textContent = emptyVault
    ? `Хранилище ${ticker} пусто, производить будет не из чего. Сначала отзовите часть монет с биржи в «Контроле рынка».`
    : !(num('perHour') > 0 && price > 0) ? ''
    : profit > 0 ? `Прибыль первого уровня около $${fmt(profit)} в час, постройка окупится за ${fmt(num('buildCost') / profit, 0)} ч.`
    : `Производство убыточно: около $${fmt(profit)} в час.`;
}

(function initResourceForm() {
  const form = document.getElementById('resourceForm');
  document.getElementById('addResourceInput').addEventListener('click', () => { addResourceInput(); updateResourceForm(); });
  form.addEventListener('input', updateResourceForm);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const body = { ...Object.fromEntries(new FormData(form)), inputs: readResourceInputs() };
    body.vol = parseFloat(body.vol) / 100;
    const res = await api('POST', '/api/admin/resource/save', body);
    if (res.error) { alert(res.error); return; }
    form.reset();
    document.getElementById('resourceInputs').replaceChildren();
    updateResourceForm();
    await loadAdminData();
  });
})();

async function setCompanyResource(ticker) {
  const resource = document.getElementById(`company-resource-${ticker}`).value;
  const plant    = allCompanies.find(c => c.ticker === ticker)?.plant;
  if (plant?.level > 0 && plant.resource !== resource && !confirm(`Сменить производство ${ticker}?\nПостроенное предприятие уровня ${plant.level} пропадёт.`)) return;
  const res = await api('POST', '/api/admin/company/resource', { ticker, resource });
  if (res.error) { alert(res.error); return; }
  document.getElementById('companiesBody').dataset.dirty = '';
  await loadCompaniesData();
}

// ── AMM (альтернативный рынок) ────────────────────────────────────────────────
let ammPools = [];

function renderAmmStatus(enabled) {
  const statusEl = document.getElementById('ammStatus');
  const statusTxt = document.getElementById('ammStatusText');
  const disableBtn = document.getElementById('ammDisableBtn');
  const enableBtn  = document.getElementById('ammEnableBtn');
  if (!statusEl) return;
  statusEl.classList.toggle('is-paused', !enabled);
  statusTxt.textContent = enabled ? 'Включён' : 'Отключён';
  disableBtn.disabled = !enabled;
  enableBtn.disabled  = enabled;
}

function fillAmmNewPoolSelect() {
  const sel = document.getElementById('ammNewPoolTicker');
  if (!sel) return;
  const havePool = new Set(ammPools.map(p => p.ticker));
  const available = Object.keys(coinMeta).filter(t => !havePool.has(t)).sort();
  sel.innerHTML = available.length
    ? available.map(t => `<option value="${t}">${t}</option>`).join('')
    : '<option disabled>Для всех активов уже созданы пулы</option>';
}

function renderAmmPools() {
  const tbody = document.getElementById('ammPoolsBody');
  if (!tbody) return;
  if (!ammPools.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted" style="text-align:center">Пулов пока нет</td></tr>';
    return;
  }
  tbody.innerHTML = ammPools.map(p => `
    <tr>
      <td><strong>${p.ticker}</strong></td>
      <td>${fmt(p.reserveCoin, 4)}</td>
      <td>USC ${fmt(p.reserveUsd, 2)}</td>
      <td>${p.reserveCoin > 0 ? 'USC ' + fmt(p.price, 4) : '<span class="muted">—</span>'}</td>
      <td>${p.lpCount}</td>
      <td>
        <button class="btn btn-dan btn-sm" onclick="deleteAmmPool('${p.ticker}', ${p.totalShares > 0}, ${p.lpCount})">Удалить</button>
      </td>
    </tr>
  `).join('');
}

async function loadAmmData() {
  const [settingsRes, poolsRes] = await Promise.all([
    api('GET', '/api/admin/amm/settings'),
    api('GET', '/api/admin/amm/pools'),
  ]);
  if (!settingsRes.error) renderAmmStatus(settingsRes.enabled);
  if (!poolsRes.error) ammPools = poolsRes;
  renderAmmPools();
  fillAmmNewPoolSelect();
}

async function deleteAmmPool(ticker, hasLiquidity, lpCount) {
  const msg = hasLiquidity
    ? `В пуле ${ticker} есть ликвидность ${lpCount} держател${lpCount === 1 ? 'я' : 'ей'} — при удалении она будет возвращена им на баланс пропорционально их LP-долям, а сам пул исчезнет безвозвратно. Продолжить?`
    : `Удалить пул ${ticker}?`;
  if (!confirm(msg)) return;
  const res = await api('DELETE', `/api/admin/amm/pool/${ticker}`, { force: hasLiquidity });
  if (res.error) { alert(res.error); return; }
  await loadAmmData();
}

document.getElementById('ammDisableBtn')?.addEventListener('click', async () => {
  const res = await api('POST', '/api/admin/amm/settings', { enabled: false });
  if (res.error) { alert(res.error); return; }
  renderAmmStatus(false);
});

document.getElementById('ammEnableBtn')?.addEventListener('click', async () => {
  const res = await api('POST', '/api/admin/amm/settings', { enabled: true });
  if (res.error) { alert(res.error); return; }
  renderAmmStatus(true);
});

document.getElementById('ammCreatePoolForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const err = document.getElementById('ammCreatePoolError');
  err.textContent = '';
  const ticker = document.getElementById('ammNewPoolTicker').value;
  if (!ticker) return;
  const res = await api('POST', '/api/admin/amm/pool/create', { ticker });
  if (res.error) { err.textContent = res.error; return; }
  await loadAmmData();
});

// ── СОЮЗЫ ────────────────────────────────────────────────────────────────────
// Союз — просто группа доступа (участники + список), без своего токена/резерва.
let allUnions = [];

function fillUnionMembersSelect() {
  const sel = document.getElementById('newUnionMembers');
  if (!sel) return;
  const prevSelected = new Set([...sel.selectedOptions].map(o => o.value));
  const players = allWallets
    .filter(w => w.username !== 'WARDEN' && w.username !== 'EXCHANGE')
    .sort((a, b) => a.username.localeCompare(b.username));
  sel.innerHTML = players.length
    ? players.map(w => `<option value="${w.username}">${w.username}</option>`).join('')
    : '<option disabled>Нет игроков</option>';
  [...sel.options].forEach(o => { if (prevSelected.has(o.value)) o.selected = true; });
}

function fillUnionBotMembersSelect() {
  const sel = document.getElementById('newUnionBotMembers');
  if (!sel) return;
  const prevSelected = new Set([...sel.selectedOptions].map(o => o.value));
  sel.innerHTML = allBots.length
    ? allBots.map(b => `<option value="${b.username}">${b.username} [${b.botType}]</option>`).join('')
    : '<option disabled>Ботов пока нет</option>';
  [...sel.options].forEach(o => { if (prevSelected.has(o.value)) o.selected = true; });
}

function renderUnions() {
  const tbody = document.getElementById('unionsBody');
  if (!tbody) return;
  if (hasUnsavedEdits(tbody)) return;
  tbody.dataset.dirty = '';
  if (!allUnions.length) {
    tbody.innerHTML = `<tr><td colspan="4" style="text-align:center;color:var(--mu);padding:16px">Союзов пока нет. Создай через форму ниже.</td></tr>`;
    return;
  }
  const playerOptions = allWallets
    .filter(w => w.username !== 'WARDEN' && w.username !== 'EXCHANGE')
    .sort((a, b) => a.username.localeCompare(b.username));

  tbody.innerHTML = allUnions.map(u => {
    const botMembers = u.botMembers || [];
    const allTags = [
      ...u.members.map(m => `<span class="tag-custom">${m}</span>`),
      ...botMembers.map(m => `<span class="tag-custom">🤖${m}</span>`),
    ].join(' ') || '<span class="muted">нет участников</span>';

    return `
    <tr>
      <td><strong>${u.code}</strong></td>
      <td>${u.name}</td>
      <td>${allTags}</td>
      <td><button class="btn btn-dan btn-sm" onclick="deleteUnion('${u.code}')" title="Распустить союз">🗑️</button></td>
    </tr>
    <tr>
      <td colspan="4" style="padding-top:0">
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 0 10px">
          <span class="lbl-inline">Игроки:</span>
          <select id="union-member-${u.code}" style="width:160px">
            ${playerOptions.map(w => `<option value="${w.username}">${w.username}</option>`).join('')}
          </select>
          <button class="btn btn-secondary btn-sm" onclick="addUnionMember('${u.code}')">Добавить</button>
          ${u.members.map(m => `<button class="btn btn-dan btn-sm" onclick="removeUnionMember('${u.code}','${m}')" title="Исключить ${m}">✕${m}</button>`).join('')}
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 0 10px">
          <span class="lbl-inline">Боты:</span>
          <select id="union-bot-member-${u.code}" style="width:160px">
            ${allBots.length ? allBots.map(b => `<option value="${b.username}">${b.username} [${b.botType}]</option>`).join('') : '<option disabled>Ботов пока нет</option>'}
          </select>
          <button class="btn btn-secondary btn-sm" onclick="addUnionBotMember('${u.code}')" ${allBots.length ? '' : 'disabled'}>Добавить</button>
          ${botMembers.map(m => `<button class="btn btn-dan btn-sm" onclick="removeUnionBotMember('${u.code}','${m}')" title="Исключить бота ${m}">✕🤖${m}</button>`).join('')}
        </div>
      </td>
    </tr>
  `;
  }).join('');
}

async function addUnionMember(code) {
  const username = document.getElementById(`union-member-${code}`).value;
  const res = await api('POST', '/api/admin/union/member', { code, username, action: 'add' });
  if (res.error) { alert(res.error); return; }
  await loadUnionsData();
}

async function removeUnionMember(code, username) {
  const res = await api('POST', '/api/admin/union/member', { code, username, action: 'remove' });
  if (res.error) { alert(res.error); return; }
  await loadUnionsData();
}

async function addUnionBotMember(code) {
  const botName = document.getElementById(`union-bot-member-${code}`).value;
  const res = await api('POST', '/api/admin/union/bot-member', { code, botName, action: 'add' });
  if (res.error) { alert(res.error); return; }
  await loadUnionsData();
}

async function removeUnionBotMember(code, botName) {
  const res = await api('POST', '/api/admin/union/bot-member', { code, botName, action: 'remove' });
  if (res.error) { alert(res.error); return; }
  await loadUnionsData();
}

async function deleteUnion(code) {
  if (!confirm(`Распустить союз ${code}?\nКомпании, вынесенные на его биржу, потеряют этот листинг (снова станут доступны только владельцу).`)) return;
  const r   = await fetch(`/api/admin/union/${encodeURIComponent(code)}`, { method: 'DELETE' });
  const res = await r.json();
  if (res.error) { alert(res.error); return; }
  await loadAdminData();
}

document.getElementById('createUnionForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const btn = document.getElementById('createUnionBtn');
  btn.disabled = true; btn.textContent = '⏳...';
  const members    = [...document.getElementById('newUnionMembers').selectedOptions].map(o => o.value);
  const botMembers = [...(document.getElementById('newUnionBotMembers')?.selectedOptions || [])].map(o => o.value);
  const body = {
    code: document.getElementById('newUnionCode').value.trim(),
    name: document.getElementById('newUnionName').value.trim(),
    members,
    botMembers,
  };
  const res = await api('POST', '/api/admin/union/create', body);
  if (res.error) {
    alert(res.error);
  } else {
    document.getElementById('createUnionForm').reset();
    await loadAdminData();
  }
  btn.disabled = false; btn.textContent = '🤝 Создать союз';
});

async function loadUnionsData() {
  const res = await api('GET', '/api/admin/unions');
  if (!res.error) {
    allUnions = res;
    renderUnions();
    renderCompanies(); // список компаний зависит от списка союзов (select листинга)
  }
}

// ── ЗАГРУЗКА ВСЕХ ДАННЫХ ─────────────────────────────────────────────────────
// Сокет-события (walletUpdate/coinsUpdated) прилетают часто и пачками —
// особенно от торговли ботов. Без дебаунса каждое из них по отдельности
// дёргает полный набор GET-запросов ниже, что и забивает rate limiter,
// и постоянно перерисовывает таблицу игроков (схлопывая открытые панели).
let reloadDebounce = null;
function debouncedReload() {
  clearTimeout(reloadDebounce);
  reloadDebounce = setTimeout(loadAdminData, 800);
}

async function loadAdminData() {
  const [adminData, stateData, coinsData, currenciesData] = await Promise.all([
    api('GET', '/api/admin/players'),
    api('GET', '/api/state'),
    api('GET', '/api/admin/coins'),
    api('GET', '/api/admin/currencies'),
  ]);

  if (!currenciesData.error) allCurrencies = currenciesData;

  if (!coinsData.error) {
    coinMeta = coinsData;
  }

  if (!stateData.error) {
    prices = stateData.prices || {};
    if (stateData.coins) COINS = stateData.coins;
    if (stateData.paused !== undefined) applyPauseState(stateData.paused);
    if (stateData.marketStats) marketStatsData = stateData.marketStats;
    renderFeed(stateData.events || []);
  }

  applyPeople(adminData); // нужны цены и список монет
  renderPrices();
  renderCoinParams();
  fillCompanyOwnerSelect();
  fillUnionMembersSelect();
  await loadExchangeAssets();
  fillUnionBotMembersSelect();
  await loadRestrictionsData();
  await loadUnionsData();
  await loadResources();
  await loadCompaniesData();
  updateExpandHint(); // нужны и ресурсы, и компании
  fillContractCoins();
  fillResourceInputs();
  await loadContracts();
  await loadFounding();
  await loadAmmData();
  renderPeople();
  renderTreemap();
}

// ── КНОПКИ ───────────────────────────────────────────────────────────────────
document.getElementById('tickBtn').addEventListener('click', async () => {
  const btn = document.getElementById('tickBtn');
  btn.disabled = true; btn.textContent = 'Обновление…';
  await api('POST', '/api/admin/tick');
  await loadAdminData();
  btn.disabled = false; btn.textContent = 'Обновить цены сейчас';
});

document.getElementById('adminLogoutBtn').addEventListener('click', async () => {
  await api('POST', '/auth/logout');
  window.location.href = '/';
});

// ── SOCKET ───────────────────────────────────────────────────────────────────
socket.on('priceUpdate', p => {
  prices = p;
  renderPrices();
  renderPeople();
  loadExchangeAssets();
  COINS.forEach(coin => {
    const price = document.querySelector(`#coin-row-${coin} .coin-card-price`);
    if (price) price.textContent = '$' + fmt(prices[coin] || 0, priceDec(coin));
  });
});

socket.on('marketStats', s => {
  marketStatsData = s;
  renderTreemap();
});

socket.on('ammPoolUpdate', () => loadAmmData());
socket.on('ammSettingsUpdate', ({ enabled }) => renderAmmStatus(enabled));

// Казна обновляется динамически на каждый тик и после любой операции с кредитами/торговлей
socket.on('bankUpdate', () => loadExchangeAssets());

socket.on('coinsUpdated', ({ coins }) => {
  COINS = coins;
  debouncedReload();
});

socket.on('newEvent', ev => {
  if (ev.text.startsWith('👋')) { loadInvites(); debouncedReload(); } // кто-то зарегистрировался
  const feed = document.getElementById('adminFeed');
  if (feed) {
    feed.insertAdjacentHTML('afterbegin', `
      <div class="feed-item">
        <span>${escapeAttr(ev.text)}</span>
        <span class="feed-time">${fmtTime(ev.ts)}</span>
      </div>
    `);
    if (feed.children.length > 50) feed.lastElementChild.remove();
  }
  // Полную перезагрузку не дёргаем здесь — за реальные изменения баланса/цен
  // уже отвечают свои события (walletUpdate/priceUpdate); лента и так обновилась выше.
});

socket.on('walletUpdate', () => debouncedReload());

// Боты живут в отдельной коллекции (db.bots), а не в db.wallets — их сделки
// НЕ шлют walletUpdate, только общий playersUpdate раз в тик. Без этой
// подписки секция «Боты» обновлялась только когда что-то ещё (человеческая
// сделка и т.п.) случайно дёргало debouncedReload — баланс ботов выглядел
// замороженным, хотя сами боты продолжали торговать.
socket.on('playersUpdate', () => debouncedReload());

// ── ИНИЦИАЛИЗАЦИЯ ─────────────────────────────────────────────────────────────
api('GET', '/auth/me').then(res => {
  if (!res.username || res.role !== 'admin') {
    window.location.href = '/';
    return;
  }
  const el = document.getElementById('adminName');
  if (el) el.textContent = res.username;
  document.getElementById('adminLetter').textContent = res.username.slice(0, 1);
  loadAdminData();
  loadTickSpeed();
  loadInvites();
});
