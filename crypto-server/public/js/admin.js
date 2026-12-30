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
let allRestrictions = []; // точечные запреты на торговлю
let allCompanies = [];
let allResources = [];
let allContracts = [];
let allUnions    = [];
let ammPools     = [];
let ammEnabled   = false;
let playerTokens  = { blocked: [] };                 // условия выпуска токенов и кому он запрещён
let autoContracts = {};                              // заказы биржи: настройки и расход за сутки
let founding     = { settings: {}, applications: [] }; // заявки на компании и их условия
let gameEvents   = [];
let COINS      = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE'];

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

(function initUserMenu() {
  const button = document.getElementById('userMenuBtn');
  const menu   = document.getElementById('userMenu');
  const show   = open => { menu.classList.toggle('hidden', !open); button.setAttribute('aria-expanded', open); };
  button.addEventListener('click', () => show(menu.classList.contains('hidden')));
  document.addEventListener('click', e => { if (!e.target.closest('.user-menu-wrap')) show(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') show(false); });

  const theme  = document.getElementById('themeBtn');
  const isDark = () => pageTheme() === 'dark';
  const label  = () => { theme.textContent = isDark() ? 'Светлая тема' : 'Тёмная тема'; };
  theme.addEventListener('click', () => {
    const next = isDark() ? 'light' : 'dark';
    setPageTheme(next);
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
  DIALOG_PREPARE[id]?.(dialog.querySelector('form'));
  dialog.showModal();
});
// Что заполнить в форме перед открытием: списки игроков, монет и подсказки
const DIALOG_PREPARE = {};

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
      const values = Object.fromEntries(new FormData(form));
      form.reset();
      dialog.close();
      await after(values);
    } catch (_) {
      error.textContent = 'Нет связи с сервером';
    } finally {
      button.disabled = false;
    }
  });
}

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

// Без лишних нулей: 3, 4,5, 0,15
const fmtShort = n => Number(n || 0).toLocaleString(LOCALE, { maximumFractionDigits: 3 });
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

// Поле формы: подпись, под полем — что оно делает
const field = (label, name, value, { hint = '', type = 'number', attrs = 'min="0"' } = {}) =>
  `<label class="fld">${label}<input name="${name}" type="${type}" ${type === 'number' ? 'step="any"' : ''} value="${escapeAttr(value ?? '')}" ${attrs}>${hint && `<span class="hint">${hint}</span>`}</label>`;
const optionsHtml = (list, chosen = '') => list.map(([value, label]) =>
  `<option value="${escapeAttr(value)}"${value === chosen ? ' selected' : ''}>${escapeAttr(label)}</option>`).join('');
const formValues = form => Object.fromEntries(new FormData(form));
// Только правленые поля: пока окно открыто, остальные цифры могли устареть
const changedValues = form => Object.fromEntries([...form.elements].filter(el => el.name && el.value !== el.defaultValue).map(el => [el.name, el.value]));

function priceDec(c) {
  const p = prices[c] || 0;
  if (p >= 10000) return 2;
  if (p >= 100)   return 2;
  if (p >= 1)     return 3;
  if (p >= 0.01)  return 4;
  return 5;
}

// ── ОБЗОР: деньги биржи, кредиты, что сейчас в игре ──────────────────────────
function renderOverview() {
  const sum     = key => allLoans.reduce((s, l) => s + (l[key] || 0), 0);
  const wallet  = allWallets.find(w => w.username === 'EXCHANGE') || {};
  const assets  = COINS.map(ticker => ({ ticker, qty: wallet[ticker] || 0, value: (wallet[ticker] || 0) * (prices[ticker] || 0) }))
    .sort((a, b) => b.value - a.value);
  const usd     = wallet.usd || 0;
  const worth   = assets.reduce((s, a) => s + a.value, 0);
  const pending = { applications: founding.applications.length, contracts: allContracts.filter(c => c.status === 'review').length };
  setHtml('bankBalance', '$' + fmt(usd));
  setHtml('bankFacts', factsHtml([['Активы', '$' + fmtCompact(worth)], ['Всего', '$' + fmtCompact(usd + worth)]]));
  setRows('exchangeAssetsBody', assets.map(({ ticker, qty, value }) => ({ key: ticker, html: `
    <td class="k-name">${assetCell(ticker)}</td><td>${fmtCompact(qty)}</td>
    <td class="k-opt3">$${fmt(prices[ticker], priceDec(ticker))}</td><td>$${fmtCompact(value)}</td>` })), emptyRow(4, 'Нет монет'));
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
  loadAdminData);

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
  await loadAdminData();
});

dialogForm('playerDialog', values => api('POST', '/api/admin/player/create', values), loadAdminData);
dialogForm('botDialog',    values => api('POST', '/api/admin/bot/create', values),    loadAdminData);
(function initBotType() {
  const select = document.querySelector('#botDialog [name=type]');
  select.replaceChildren(...Object.entries(PRESET_INFO).map(([key, info]) => new Option(info.label, key, key === 'fox', key === 'fox')));
  const hint = () => { document.getElementById('botTypeHint').textContent = PRESET_INFO[select.value].desc; };
  select.addEventListener('change', hint);
  select.form.addEventListener('reset', () => setTimeout(hint));
  hint();
})();

// ── МОНЕТЫ, АКЦИИ И РЕСУРСЫ ──────────────────────────────────────────────────
const ASSET_TYPES = { token: 'Токены', company: 'Акции', player: 'Мемтокены', resource: 'Ресурсы' };
const companyOf   = ticker => allCompanies.find(c => c.ticker === ticker);
const resourceOf  = ticker => allResources.find(r => r.ticker === ticker);
const assetType   = ticker => (companyOf(ticker) ? 'company' : resourceOf(ticker) ? 'resource' : coinMeta[ticker]?.playerToken ? 'player' : 'token');
const assetName   = ticker => companyOf(ticker)?.name || coinMeta[ticker]?.name || ticker;
const pct         = value => +((value || 0) * 100).toFixed(3); // доля → проценты для поля
const pctHtml     = v => (v == null ? '—' : `<span class="${v > 0 ? 'up' : v < 0 ? 'dn' : ''}">${v > 0 ? '+' : ''}${fmt(v)}%</span>`);

const assetCell = (ticker, note = assetName(ticker)) =>
  `<div class="coin-cell">${iconHtml(ticker)}<span class="coin-text"><strong>${ticker}</strong><span class="coin-name">${escapeAttr(note)}</span></span></div>`;
const typeButtons = chosen => Object.entries(ASSET_TYPES).map(([type, label]) =>
  `<button type="button" class="seg-btn${type === chosen ? ' on' : ''}" data-type="${type}">${label}</button>`).join('');

let marketType = 'token';
function renderMarket() {
  setHtml('assetTypes', typeButtons(marketType));
  const tickers = COINS.filter(t => coinMeta[t] && assetType(t) === marketType)
    .sort((a, b) => coinMeta[b].supply * (prices[b] || 0) - coinMeta[a].supply * (prices[a] || 0));
  setRows('marketBody', tickers.map(ticker => {
    const m = coinMeta[ticker];
    return { key: ticker, html: `
      <td class="k-name">${m.playerToken ? assetCell(ticker, `${m.name} · ${m.creator || '—'}`) : assetCell(ticker)}</td>
      <td>$${fmt(prices[ticker], priceDec(ticker))}</td>
      <td class="k-opt3">${pctHtml(marketStatsData[ticker]?.change24h)}</td>
      <td class="k-opt2">${fmtShort(m.liquidity)}</td>
      <td class="k-opt2">${fmtShort(pct(m.vol))}%</td>
      <td class="k-opt">${fmtShort(pct(m.spread))}%</td>
      <td class="k-opt">${m.drift ? pctHtml(pct(m.drift)) : '—'}</td>
      <td class="k-opt">${fmtCompact(m.vaultRemaining)}</td>` };
  }), emptyRow(8, 'Здесь пока пусто'));
}
document.getElementById('assetTypes').addEventListener('click', e => {
  const type = e.target.closest('[data-type]')?.dataset.type;
  if (type) { marketType = type; renderMarket(); }
});

const BASE_COIN_DEFAULTS = {
  BTC:  { name: 'Bitcoin',  price: 45000, vol: 3,   supply: 21000000     },
  ETH:  { name: 'Ethereum', price: 2800,  vol: 4.5, supply: 120000000    },
  SOL:  { name: 'Solana',   price: 120,   vol: 7,   supply: 440000000    },
  XRP:  { name: 'XRP',      price: 0.52,  vol: 5,   supply: 45000000000  },
  DOGE: { name: 'Dogecoin', price: 0.08,  vol: 6,   supply: 140000000000 },
};
document.querySelector('#coinDialog [name=ticker]').addEventListener('input', e => {
  const known = BASE_COIN_DEFAULTS[e.target.value.toUpperCase()];
  if (known) for (const [name, value] of Object.entries({ ...known, drift: 0 })) e.target.form.elements[name].value = value;
});
DIALOG_PREPARE.tokensDialog = form => {
  form.elements.enabled.value = playerTokens.enabled ? '1' : '';
  for (const key of ['limit', 'minPay', 'maxPay', 'playerShare', 'botShare', 'dayCap']) form.elements[key].value = playerTokens[key];
};
dialogForm('tokensDialog', values => api('POST', '/api/admin/tokens/settings', values), loadAdminData);
dialogForm('coinDialog', v => api('POST', '/api/admin/coin/create', { ...v, vol: v.vol / 100, drift: v.drift / 100 }), loadAdminData);

// ── КОМПАНИИ И ЗАЯВКИ (правила — в game/companies.js и game/founding.js) ──────
const accessText = visibility => (visibility === 'public' ? 'открытая' : 'закрытая');

function renderCompanies() {
  const { settings, applications } = founding;
  const status = document.getElementById('foundingStatus');
  status.textContent = settings.enabled ? 'Заявки принимаются' : 'Заявки не принимаются';
  status.className   = `chip ${settings.enabled ? 'good' : ''}`;
  document.getElementById('applicationsCard').hidden = !applications.length;
  setHtml('applicationsBody', applications.map(a => `<tr>
    <td class="k-name"><span class="coin-text"><strong>${escapeAttr(a.name)} (${escapeAttr(a.ticker)})</strong><span class="coin-name">${escapeAttr(a.username)}</span></span></td>
    <td class="k-text k-opt2">${a.resource ? escapeAttr(activityName(a.resource)) : '—'}</td>
    <td class="k-text k-opt">${accessText(a.visibility)}</td>
    <td><span class="coin-text"><span>$${fmt(a.amount)}</span><span class="coin-name${a.usd < a.amount + a.fee ? ' dn' : ''}">на счету $${fmt(a.usd, 0)}</span></span></td>
    <td class="k-opt3">$${fmt(a.fee)}</td>
    <td class="k-act"><button class="btn btn-secondary btn-sm" type="button" data-approve="${escapeAttr(a.id)}">Одобрить</button>
      <button class="btn btn-dan btn-sm" type="button" data-reject="${escapeAttr(a.id)}">Отклонить</button></td>
  </tr>`).join(''));

  setRows('companiesBody', [...allCompanies].sort((a, b) => b.cash - a.cash).map(c => ({ key: c.ticker, html: `
    <td class="k-name">${assetCell(c.ticker, `${c.name} · ${c.ownerNation}`)}</td>
    <td>$${fmt(c.price, priceDec(c.ticker))}</td>
    <td class="k-opt3">$${fmt(c.cash)}</td>
    <td class="k-opt2">$${fmtCompact(c.supply * c.price)}</td>
    <td class="k-text k-opt">${c.plant ? `<span class="coin-text"><span>${escapeAttr(activityName(plantActivity(c.plant)))}</span><span class="coin-name">уровень ${c.plant.level}</span></span>` : '—'}</td>
    <td class="k-text k-opt"><span class="chip">${accessText(c.visibility)}</span></td>` })), emptyRow(6, 'Компаний пока нет'));
}

document.getElementById('applicationsBody').addEventListener('click', async e => {
  const button = e.target.closest('button');
  if (!button) return;
  let res;
  if (button.dataset.approve) {
    button.disabled = true;
    res = await api('POST', '/api/admin/founding/approve', { id: button.dataset.approve });
    button.disabled = false;
  } else {
    const reason = prompt('Причина отказа, её увидит игрок (можно оставить пустой)');
    if (reason === null) return;
    res = await api('POST', '/api/admin/founding/reject', { id: button.dataset.reject, reason });
  }
  if (res.error) alert(res.error);
  await loadAdminData();
});

DIALOG_PREPARE.foundingDialog = form => {
  form.elements.enabled.value = founding.settings.enabled ? '1' : '';
  for (const key of ['fee', 'min', 'max']) form.elements[key].value = founding.settings[key];
};
dialogForm('foundingDialog', values => api('POST', '/api/admin/founding/settings', values), loadAdminData);

const playerOptions = () => allWallets.filter(isPlayerWallet).map(w => w.username).sort((a, b) => a.localeCompare(b)).map(name => [name, name]);

// Сколько владелец заплатит при основании (та же формула, что в game/companies.js)
function updateCompanyCost(form) {
  const num    = name => Number(form.elements[name].value) || 0;
  const shares = Math.floor(Math.floor(num('totalShares')) * num('statePct') / 100);
  const cost   = shares * num('startPrice') + num('startCapital');
  const owner  = allWallets.find(w => w.username === form.elements.ownerNation.value);
  const hint   = form.querySelector('.live-hint');
  hint.textContent = `Владелец заплатит $${fmt(cost)} и получит ${fmt(shares, 0)} акций.`
    + (owner ? ` У него сейчас $${fmt(owner.usd)}${owner.usd < cost ? ' — не хватает' : ''}.` : '');
  hint.classList.toggle('dn', !!owner && owner.usd < cost);
}
DIALOG_PREPARE.companyDialog = form => { form.elements.ownerNation.innerHTML = optionsHtml(playerOptions()); updateCompanyCost(form); };
document.querySelector('#companyDialog form').addEventListener('input', e => updateCompanyCost(e.currentTarget));
dialogForm('companyDialog', v => api('POST', '/api/admin/company/create', { ...v, vol: v.vol / 100 }), loadAdminData);

// ── РЕСУРСЫ (правила — в game/production.js) ──────────────────────────────────
// Грубая оценка для первого уровня: без спреда, комиссии и движения цены
function resourceProfit(r, price = prices[r.ticker] || 0) {
  const inputs = Object.entries(r.inputs).reduce((sum, [coin, need]) => sum + need * (prices[coin] || 0), 0);
  return r.perHour * (price - r.unitCost - inputs);
}
const inputsText = r => Object.entries(r.inputs).map(([coin, need]) =>
  [fmt(need), escapeAttr(resourceOf(coin)?.unit || ''), escapeAttr(assetName(coin))].filter(Boolean).join(' ')).join(', ');

function renderResources() {
  setRows('resourcesBody', [...allResources].sort((a, b) => resourceProfit(b) - resourceProfit(a)).map(r => {
    const profit = resourceProfit(r);
    return { key: r.ticker, html: `
      <td class="k-name">${assetCell(r.ticker, r.name)}</td>
      <td>$${fmt(prices[r.ticker], priceDec(r.ticker))}</td>
      <td class="k-opt3 ${profit < 0 ? 'dn' : ''}">$${fmt(profit)}</td>
      <td class="k-opt2">${fmt(r.perHour)} ${escapeAttr(r.unit || '')}</td>
      <td class="k-opt">$${fmt(r.buildCost)}</td>
      <td class="k-opt">${fmtCompact(r.vault)} ${escapeAttr(r.unit || '')}</td>` };
  }), emptyRow(6, 'Ресурсов пока нет'));
}

// Поля производства: в окне ресурса и в окне создания. Строк сырья может не быть
const inputRowHtml = (coin = '', amount = '') => `<div class="input-row">
  <select name="coin" aria-label="Сырьё"><option value="">Выберите сырьё</option>${optionsHtml(COINS.filter(t => !companyOf(t)).map(t => [t, assetName(t) === t ? t : `${assetName(t)} (${t})`]), coin)}</select>
  <input name="amount" type="number" min="0" step="any" value="${amount}" placeholder="сколько" aria-label="сколько">
  <button type="button" class="btn btn-secondary btn-sm" data-remove-input aria-label="Убрать сырьё">✕</button></div>`;
const productionFields = (r = { inputs: {} }, withName = true) => `
  <div class="g2">
    ${withName ? field('Название', 'name', r.name, { type: 'text', attrs: 'maxlength="40" placeholder="Нефть"' }) : ''}
    ${field('Единица измерения', 'unit', r.unit, { type: 'text', attrs: 'maxlength="12" list="unitOptions" placeholder="барр., кг, т"' })}
    ${field('Выпуск в час на уровень', 'perHour', r.perHour, { attrs: 'min="0.0001" required' })}
    ${field('Расходы на единицу ($)', 'unitCost', r.unitCost, { attrs: 'min="0" required' })}
    ${field('Постройка ($)', 'buildCost', r.buildCost, { attrs: 'min="0" required' })}
  </div>
  <h3>Сырьё на единицу продукции</h3>
  <div data-inputs>${Object.entries(r.inputs).map(([coin, amount]) => inputRowHtml(coin, amount)).join('')}</div>
  <div><button type="button" class="btn btn-secondary btn-sm" data-add-input>Добавить сырьё</button></div>`;
const readInputs = form => [...form.querySelectorAll('.input-row')].map(row => ({
  coin: row.querySelector('select').value, amount: row.querySelector('input').value,
}));

document.addEventListener('click', e => {
  const add = e.target.closest('[data-add-input]'), remove = e.target.closest('[data-remove-input]');
  if (!add && !remove) return;
  const form = e.target.closest('form');
  if (add) form.querySelector('[data-inputs]').insertAdjacentHTML('beforeend', inputRowHtml());
  else remove.closest('.input-row').remove();
  form.dispatchEvent(new Event('input', { bubbles: true })); // пересчитать подсказку
});

function productionHint(form, ticker, price) {
  const num    = name => parseFloat(form.elements[name]?.value) || 0;
  const inputs = Object.fromEntries(readInputs(form).map(({ coin, amount }) => [coin, parseFloat(amount) || 0]));
  const profit = resourceProfit({ perHour: num('perHour'), unitCost: num('unitCost'), inputs }, price);
  if (coinMeta[ticker] && !(coinMeta[ticker].vaultRemaining > 0)) return `Хранилище ${ticker} пусто, производить будет не из чего. Сначала верните в него часть монет с биржи на вкладке «Тираж».`;
  if (!(num('perHour') > 0 && price > 0)) return '';
  return profit > 0 ? `Прибыль первого уровня около $${fmt(profit)} в час, постройка окупится за ${fmt(num('buildCost') / profit, 0)} ч.`
    : `Производство убыточно: около $${fmt(profit)} в час.`;
}

(function initResourceDialog() {
  const form  = document.querySelector('#resourceDialog form');
  const clear = () => { document.getElementById('newProduction').innerHTML = productionFields(); update(); };
  const update = () => {
    const ticker = form.elements.ticker.value.trim().toUpperCase();
    const exists = !!coinMeta[ticker]; // производить можно и готовую монету
    form.querySelectorAll('[data-new]').forEach(el => {
      el.hidden = exists;
      el.querySelector('input').required = !exists;
    });
    form.querySelector('.live-hint').textContent = productionHint(form, ticker, exists ? prices[ticker] : parseFloat(form.elements.price.value) || 0);
  };
  form.addEventListener('input', update);
  DIALOG_PREPARE.resourceDialog = clear;
  dialogForm('resourceDialog', v => api('POST', '/api/admin/resource/save', { ...v, vol: v.vol / 100, inputs: readInputs(form) }), loadAdminData);
})();

// ── УСЛУГИ (правила — в game/services.js) ─────────────────────────────────────
let allServices = [];
// Дело компании: тикер ресурса или «@код» услуги
const plantActivity = plant => (plant?.service ? '@' + plant.service.id : plant?.resource || '');
const activityName  = value => (value.startsWith('@') ? allServices.find(s => '@' + s.id === value)?.name || '—' : assetName(value));

// Первый уровень без соперников по обычной цене
function serviceProfit(s) {
  const inputs = Object.entries(s.inputs).reduce((sum, [coin, need]) => sum + need * (prices[coin] || 0), 0);
  return Math.min(s.perHour, s.demand) * (s.price - inputs) - s.upkeep;
}

function renderServices() {
  setRows('servicesBody', allServices.map(s => {
    const profit = serviceProfit(s);
    return { key: s.id, html: `
      <td class="k-name"><span class="coin-text"><strong>${escapeAttr(s.name)}</strong><span class="coin-name">${inputsText(s)}</span></span></td>
      <td>$${fmt(s.price)}</td>
      <td class="k-opt3 ${profit < 0 ? 'dn' : ''}">$${fmt(profit)}</td>
      <td class="k-opt2">${fmtCompact(s.demand)} ${escapeAttr(s.unit)}</td>
      <td class="k-opt">$${fmt(s.buildCost)}</td>
      <td class="k-text k-opt">${serviceCompanies(s.id).join(', ') || '—'}</td>` };
  }), emptyRow(6, 'Услуг пока нет'));
}
const serviceCompanies = id => allCompanies.filter(c => c.plant?.service?.id === id).map(c => c.ticker);

const SERVICE_TEMPLATES = [
  { name: 'Авиаперевозки',  unit: 'пассажиров', price: 100,  demand: 200, perHour: 40, upkeep: 1500, buildCost: 16000, inputs: { OIL: 0.5 } },
  { name: 'Электростанция', unit: 'МВт·ч',      price: 60,   demand: 300, perHour: 60, upkeep: 1500, buildCost: 14000, inputs: { COAL: 2 } },
  { name: 'Дата-центр',     unit: 'клиентов',   price: 900,  demand: 20,  perHour: 4,  upkeep: 900,  buildCost: 18000, inputs: { SEMI: 1 } },
  { name: 'Стройка',        unit: 'домов',      price: 2500, demand: 10,  perHour: 2,  upkeep: 1100, buildCost: 20000, inputs: { STEEL: 15, WOOD: 20 } },
];

(function initServiceDialog() {
  const dialog = document.getElementById('serviceDialog'), form = dialog.querySelector('form');
  const template = document.getElementById('serviceTemplate');
  let editedId = null;
  const fill = s => {
    document.getElementById('serviceFields').innerHTML = `
      <div class="g2">
        ${field('Название', 'name', s.name, { type: 'text', attrs: 'maxlength="40" required' })}
        ${field('Кого или что считаем', 'unit', s.unit, { type: 'text', attrs: 'maxlength="16" placeholder="пассажиров"' })}
        ${field('Обычная цена ($)', 'price', s.price, { attrs: 'min="0.01" required' })}
        ${field('Спрос в час на всех', 'demand', s.demand, { attrs: 'min="1" required' })}
        ${field('Мест в час на уровень', 'perHour', s.perHour, { attrs: 'min="1" required' })}
        ${field('Содержание уровня в час ($)', 'upkeep', s.upkeep, { attrs: 'min="0" required' })}
        ${field('Постройка ($)', 'buildCost', s.buildCost, { attrs: 'min="0" required' })}
      </div>
      <h3>Сырьё на одного клиента</h3>
      <div data-inputs>${Object.entries(s.inputs).map(([coin, amount]) => inputRowHtml(coin, amount)).join('')}</div>
      <div><button type="button" class="btn btn-secondary btn-sm" data-add-input>Добавить сырьё</button></div>`;
    update();
  };
  const update = () => {
    const num = name => parseFloat(form.elements[name].value) || 0;
    const s = Object.fromEntries(['price', 'demand', 'perHour', 'upkeep', 'buildCost'].map(name => [name, num(name)]));
    s.inputs = Object.fromEntries(readInputs(form).map(({ coin, amount }) => [coin, parseFloat(amount) || 0]));
    const profit = serviceProfit(s);
    form.querySelector('.live-hint').textContent = !(s.price > 0 && s.perHour > 0 && s.demand > 0) ? ''
      : (profit > 0 ? `Прибыль первого уровня около $${fmt(profit)} в час, постройка окупится за ${fmt(s.buildCost / profit, 0)} ч.` : `Услуга убыточна: около $${fmt(profit)} в час.`)
        + ` Биржа потратит на неё не больше $${fmt(s.demand * s.price, 0)} в час.`;
  };
  const open = service => {
    editedId = service?.id || null;
    document.getElementById('serviceTitle').textContent = service ? 'Услуга' : 'Новая услуга';
    document.getElementById('serviceTemplateRow').hidden = document.getElementById('serviceDelete').hidden = true;
    document.getElementById(service ? 'serviceDelete' : 'serviceTemplateRow').hidden = false;
    form.querySelector('.err-msg').textContent = '';
    template.innerHTML = optionsHtml([['', 'Пустая'], ...SERVICE_TEMPLATES.map((t, i) => [String(i), t.name])]);
    fill(service || { inputs: {} });
  };
  DIALOG_PREPARE.serviceDialog = () => open(null);
  // Сырья из заготовки может не быть на рынке: такие строки не подставляем
  template.addEventListener('change', () => {
    const t = SERVICE_TEMPLATES[template.value];
    fill(t ? { ...t, inputs: Object.fromEntries(Object.entries(t.inputs).filter(([coin]) => COINS.includes(coin))) } : { inputs: {} });
  });
  form.addEventListener('input', e => { if (e.target !== template) update(); });
  dialogForm('serviceDialog', v => api('POST', '/api/admin/service/save', { ...v, id: editedId, inputs: readInputs(form) }), loadAdminData);

  const body = document.getElementById('servicesBody');
  const openRow = e => {
    const service = allServices.find(s => s.id === e.target.closest('[data-key]')?.dataset.key);
    if (!service) return;
    e.preventDefault();
    open(service);
    dialog.showModal();
  };
  body.addEventListener('click', openRow);
  body.addEventListener('keydown', e => { if (e.key === 'Enter') openRow(e); });
  document.getElementById('serviceDelete').addEventListener('click', async () => {
    const service = allServices.find(s => s.id === editedId), users = serviceCompanies(editedId);
    if (!confirm([`Удалить услугу «${service.name}»?`, users.length && `Останутся без дела и потеряют всё построенное: ${users.join(', ')}.`].filter(Boolean).join('\n'))) return;
    const res = await api('POST', '/api/admin/service/delete', { id: editedId });
    if (res.error) { form.querySelector('.err-msg').textContent = res.error; return; }
    dialog.close();
    await loadAdminData();
  });
})();

// ── КОНТРАКТЫ (правила — в game/contracts.js) ─────────────────────────────────
const CONTRACT_STATUS = {
  open: ['Свободен', 'mine'], active: ['Выполняется', ''], review: ['Ждёт решения', 'warn'],
  done: ['Выполнен', 'good'], failed: ['Сорван', 'bad'], cancelled: ['Снят', ''],
};
const RESOLVE_TEXT = {
  done:      'Засчитать контракт? Исполнитель получит награду и залог назад.',
  failed:    'Признать контракт проваленным? Награда и залог достанутся заказчику.',
  cancelled: 'Снять контракт без последствий? Награда вернётся заказчику, залог — исполнителю.',
};
const contractChip = c => `<span class="chip ${CONTRACT_STATUS[c.status][1]}">${CONTRACT_STATUS[c.status][0]}</span>`;
const contractDue  = c => (['active', 'review'].includes(c.status) ? `до ${fmtDate(c.deadline)}` : c.status === 'open' ? `${fmtShort(c.durationMs / 36e5)} ч` : '—');
const delivered    = c => (c.type === 'supply' && c.executor ? `сдано ${fmt(c.delivered)} из ${fmt(c.amount)} ${c.coin}` : '');

function renderContracts() {
  const status = document.getElementById('autoContractsStatus');
  status.textContent = autoContracts.enabled ? `Заказы биржи за сутки: $${fmt(autoContracts.spent, 0)} из $${fmt(autoContracts.dailyLimit, 0)}` : 'Заказы биржи выключены';
  status.className   = `chip ${autoContracts.enabled ? 'good' : ''}`;
  const list = [...allContracts].sort((a, b) => (b.status === 'review') - (a.status === 'review'));
  setRows('contractsBody', list.map(c => ({ key: c.id, html: `
    <td class="k-name"><span class="coin-text"><strong>${escapeAttr(c.title)}</strong><span class="coin-name">${delivered(c) || escapeAttr(c.description || '')}</span></span></td>
    <td class="k-text k-opt">${escapeAttr(c.customerLabel)}</td>
    <td class="k-text k-opt">${c.executorLabel ? escapeAttr(c.executorLabel) : '—'}</td>
    <td class="k-opt3">$${fmt(c.reward)}</td>
    <td class="k-opt2">${contractDue(c)}</td>
    <td>${contractChip(c)}</td>` })), emptyRow(6, 'Контрактов пока нет'));
}

DIALOG_PREPARE.autoContractsDialog = form => {
  form.elements.enabled.value = autoContracts.enabled ? '1' : '';
  for (const key of ['everyHours', 'maxOpen', 'dailyLimit', 'markup', 'premium']) form.elements[key].value = autoContracts[key];
};
dialogForm('autoContractsDialog', values => api('POST', '/api/admin/contracts/auto', values), loadAdminData);

(function initContractDialog() {
  const form   = document.querySelector('#contractDialog form');
  const f      = form.elements;
  const update = () => {
    form.querySelectorAll('[data-for]').forEach(el => {
      el.hidden = el.dataset.for !== f.type.value;
      el.querySelector('input,select').required = !el.hidden;
    });
    const cost = (parseFloat(f.amount.value) || 0) * (prices[f.coin.value] || 0);
    form.querySelector('.live-hint').textContent = f.type.value === 'supply' && cost > 0
      ? `По текущей цене эти монеты стоят около $${fmt(cost)}. Награда должна быть выше, иначе контракт никому не выгоден.` : '';
  };
  form.addEventListener('input', update);
  DIALOG_PREPARE.contractDialog = () => {
    f.coin.innerHTML = optionsHtml(COINS.filter(t => !companyOf(t)).map(t => [t, assetName(t) === t ? t : `${assetName(t)} (${t})`]));
    update();
  };
  dialogForm('contractDialog', values => api('POST', '/api/admin/contract/create', values), loadAdminData);
})();

// ── СОЮЗЫ ────────────────────────────────────────────────────────────────────
// Союз — просто группа доступа (участники + список), без своего токена/резерва.
const unionCompanies = code => allCompanies.filter(c => c.unionCodes.includes(code));

function renderUnions() {
  setRows('unionsBody', allUnions.map(u => ({ key: u.code, html: `
    <td class="k-name"><span class="coin-text"><strong>${escapeAttr(u.name)}</strong><span class="coin-name">${escapeAttr(u.code)}</span></span></td>
    <td>${u.members.length}</td><td>${u.botMembers.length}</td><td class="k-opt3">${unionCompanies(u.code).length}</td>` })), emptyRow(4, 'Союзов пока нет'));
}
DIALOG_PREPARE.unionDialog = form => { form.elements.member.innerHTML = optionsHtml(playerOptions()); };
dialogForm('unionDialog', v => api('POST', '/api/admin/union/create', { code: v.code, name: v.name, members: [v.member] }),
  async v => { await loadAdminData(); openItem('union', v.code.trim().toUpperCase()); });

// ── DEX (правила — в game/amm.js) ─────────────────────────────────────────────
function renderDex() {
  const status = document.getElementById('ammStatus');
  status.textContent = ammEnabled ? 'DEX включён' : 'DEX выключен';
  status.className   = `chip ${ammEnabled ? 'good' : 'bad'}`;
  document.getElementById('ammToggle').textContent = ammEnabled ? 'Выключить' : 'Включить';
  setHtml('ammPoolsBody', ammPools.map(p => `<tr>
    <td class="k-name">${assetCell(p.ticker)}</td>
    <td>${p.reserveCoin > 0 ? '$' + fmt(p.price, priceDec(p.ticker)) : '—'}</td>
    <td class="k-opt2">${fmt(p.reserveCoin)}</td>
    <td class="k-opt3">$${fmt(p.reserveUsd)}</td>
    <td class="k-opt">${p.lpCount}</td>
    <td><button class="btn btn-dan btn-sm" type="button" data-delete-pool="${escapeAttr(p.ticker)}">Удалить</button></td>
  </tr>`).join('') || emptyRow(6, 'Пулов пока нет'));
}

document.getElementById('ammToggle').addEventListener('click', async () => {
  const res = await api('POST', '/api/admin/amm/settings', { enabled: !ammEnabled });
  if (res.error) alert(res.error);
  await loadAdminData();
});
document.getElementById('ammPoolsBody').addEventListener('click', async e => {
  const ticker = e.target.closest('[data-delete-pool]')?.dataset.deletePool;
  const pool   = ammPools.find(p => p.ticker === ticker);
  if (!pool) return;
  const filled = pool.totalShares > 0;
  if (!confirm(`Удалить пул ${ticker}?${filled ? '\nВнесённые монеты и деньги вернутся вкладчикам по их долям.' : ''}`)) return;
  const res = await api('DELETE', `/api/admin/amm/pool/${ticker}`, { force: filled });
  if (res.error) alert(res.error);
  await loadAdminData();
});
DIALOG_PREPARE.poolDialog = form => {
  form.elements.ticker.innerHTML = optionsHtml(COINS.filter(t => !ammPools.some(p => p.ticker === t)).map(t => [t, assetName(t) === t ? t : `${assetName(t)} (${t})`]));
};
dialogForm('poolDialog', values => api('POST', '/api/admin/amm/pool/create', values), loadAdminData);

// ── КАРТА РЫНКА (раскладка плиток — в treemap.js) ────────────────────────────
const map = { type: 'token', period: 'change24h' };
function renderTreemap() {
  const box = document.getElementById('treemapContainer');
  if (!box.clientWidth) return; // раздел скрыт, посчитаем при открытии
  setHtml('mapTypes', typeButtons(map.type));
  document.getElementById('mapMin').textContent = `−${MAP_LIMIT[map.period]}%`;
  document.getElementById('mapMax').textContent = `+${MAP_LIMIT[map.period]}%`;
  setHtml('treemapContainer', treemapHtml(box, COINS.filter(t => assetType(t) === map.type), marketStatsData, map.period, {
    attrs: t => `href="#/treemap" data-asset="${t}"`,
    money: v => '$' + fmt(v, 0),
    price: t => '$' + fmt(prices[t], priceDec(t)),
  }) || '<div class="empty-note">На этом рынке пока нет активов</div>');
}
document.getElementById('section-treemap').addEventListener('click', e => {
  const button = e.target.closest('button'), tile = e.target.closest('[data-asset]');
  if (tile) { e.preventDefault(); openItem('asset', tile.dataset.asset); return; }
  if (!button) return;
  if (button.dataset.type) map.type = button.dataset.type;
  if (button.dataset.period) {
    map.period = button.dataset.period;
    document.querySelectorAll('#mapPeriod button').forEach(b => b.classList.toggle('on', b === button));
  }
  renderTreemap();
});
let mapResizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(mapResizeTimer);
  mapResizeTimer = setTimeout(renderTreemap, 200);
});

// ── ОКНО НАСТРОЕК: содержимое вкладок ────────────────────────────────────────
const assetInput = (name, value) => `<label class="input-box"><span>${name === 'usd' ? 'Наличные' : name}</span><input name="${name}" type="number" min="0" step="any" value="${value}" required><span class="input-unit">${name === 'usd' ? '$' : ''}</span></label>`;
const saveButton = (text = 'Сохранить') => `<button type="submit" class="btn btn-primary trade-btn-main">${text}</button>`;
const dangerZone = (title, text, act, button = title) =>
  `<div class="danger-zone"><b>${title}</b><p>${text}</p><button type="button" class="btn btn-dan btn-sm" data-act="${act}">${button}</button></div>`;
// Строка списка внутри окна с кнопкой справа
const lineHtml = (title, note, act, id, button) =>
  `<div class="ban-row"><span class="coin-text"><strong>${escapeAttr(title)}</strong>${note ? `<span class="coin-name">${escapeAttr(note)}</span>` : ''}</span><button type="button" class="btn btn-secondary btn-sm" data-act="${act}" data-id="${escapeAttr(id)}">${button}</button></div>`;
// Выбор из списка и кнопка «добавить»
const pickForm = (act, label, options, button) => `<form class="trade-form" data-act="${act}">
  <label class="fld">${label}<select name="pick" required><option value="">Выберите</option>${optionsHtml(options)}</select></label>
  <button type="submit" class="btn btn-secondary">${button}</button></form>`;

const personTabs = {
  preset: p => `<div class="preset-list">${Object.entries(PRESET_INFO).map(([key, info]) =>
    `<button type="button" class="preset-option ${p.raw.botType === key ? 'on' : ''}" data-act="preset" data-preset="${key}" aria-pressed="${p.raw.botType === key}"><b>${info.label}</b><span>${info.desc}</span></button>`).join('')}</div>`,

  assets: p => {
    const held = COINS.filter(c => p.coins[c] > 0);
    return `<form class="trade-form" data-act="assets">
      ${assetInput('usd', p.usd)}
      ${held.map(c => assetInput(c, p.coins[c])).join('')}
      <select data-add-asset aria-label="Добавить другой актив"><option value="">Добавить другой актив…</option>${COINS.filter(c => !held.includes(c)).map(c => `<option>${c}</option>`).join('')}</select>
      <p class="hint">Сохраняются только изменённые поля. Монеты и деньги при этом не берутся с биржи, а создаются или исчезают.</p>
      ${saveButton()}
    </form>`;
  },

  loan: p => (p.loan ? `
    <dl class="plain-facts">${factsHtml([['Взял', '$' + fmt(p.loan.principal)], ['Когда взял', fmtDate(p.loan.ts)], ['Долг сейчас', '$' + fmt(p.debt)]])}</dl>
    <div class="btn-row"><button type="button" class="btn btn-secondary btn-sm" data-act="repay">Погасить с баланса</button></div>
    ${dangerZone('Списать долг', 'Деньги бирже не вернутся, баланс не изменится.', 'forgive')}`
    : '<div class="empty-note">Кредита нет</div>'),

  currency: p => {
    const cur = allCurrencies.find(c => c.nation === p.name) || { code: 'USD', name: 'Доллар', symbol: '$', rate: 1 };
    return `<form class="trade-form" data-act="currency">
      <p class="hint">В этой валюте игрок видит свои деньги. На цены и расчёты она не влияет.</p>
      <div class="g2">
        ${field('Название', 'name', cur.name, { type: 'text', attrs: 'maxlength="32" required' })}
        ${field('Код', 'code', cur.code, { type: 'text', attrs: 'maxlength="8" style="text-transform:uppercase" required' })}
        ${field('Символ', 'symbol', cur.symbol, { type: 'text', attrs: 'maxlength="4" required' })}
        ${field('Курс (1 своя = X общих)', 'rate', cur.rate, { attrs: 'min="0.0001" required' })}
      </div>
      ${saveButton('Сохранить валюту')}
    </form>`;
  },

  bans: p => {
    const bans = allRestrictions.filter(r => r.username === p.name);
    return `${bans.map(r => lineHtml(r.ticker, r.reason, 'unban', r._id, 'Снять запрет')).join('') || '<div class="empty-note">Игрок может торговать всем, что ему доступно</div>'}
    <form class="trade-form" data-act="ban" style="margin-top:14px">
      <div class="g2">
        <label class="fld">Запретить торговлю<select name="ticker" required><option value="">Выберите</option>${COINS.filter(c => !bans.some(b => b.ticker === c)).map(c => `<option>${c}</option>`).join('')}</select></label>
        ${field('Причина', 'reason', '', { type: 'text', attrs: 'maxlength="60" placeholder="по просьбе игрока"' })}
      </div>
      <button type="submit" class="btn btn-secondary">Запретить</button>
    </form>
    <div style="margin-top:14px">${playerTokens.blocked.includes(p.name)
      ? lineHtml('Выпуск токенов запрещён', '', 'tokensAllow', p.name, 'Разрешить') : lineHtml('Выпуск токенов разрешён', '', 'tokensBlock', p.name, 'Запретить')}</div>`;
  },

  account: p => `${p.bot ? '' : `<form class="trade-form" data-act="password" autocomplete="off">
      ${field('Новый пароль', 'password', '', { type: 'text', attrs: 'minlength="8" maxlength="64" placeholder="Не короче 8 символов" autocomplete="off" required' })}
      <button type="submit" class="btn btn-secondary">Сменить пароль</button>
    </form>`}
    ${dangerZone(p.bot ? 'Удалить бота' : 'Удалить аккаунт', 'Активы вернутся на биржу, наличные исчезнут, долг спишется. Отменить нельзя.', 'deletePerson')}`,
};

const assetTabs = {
  params: a => `<form class="trade-form" data-act="params">
      <div class="g2">
        ${field('Базовая цена ($)', 'basePrice', a.meta.basePrice, { attrs: 'min="0.0001" required', hint: a.company ? 'К ней цена понемногу возвращается сама.' : 'Вокруг неё цена меняет уровень.' })}
        ${a.company ? '' : field('Размах уровня (%)', 'swing', pct(a.meta.swing), { attrs: 'min="0" max="300" required', hint: 'Как далеко уровень уходит от базовой цены, 0 — не меняется.' })}
        ${field('Ликвидность', 'liquidity', a.meta.liquidity, { attrs: 'min="0.05" max="20" required', hint: 'Чем больше, тем слабее сделки двигают цену.' })}
        ${field('Волатильность (%)', 'vol', pct(a.meta.vol), { attrs: 'min="0.5" max="30" required', hint: 'Чем больше, тем сильнее цена скачет сама по себе.' })}
        ${field('Спред (%)', 'spread', pct(a.meta.spread), { attrs: 'min="0.01" max="20" required', hint: 'На столько покупка дороже цены, а продажа дешевле.' })}
        ${field('Тренд (%)', 'drift', pct(a.meta.drift), { attrs: 'min="-10" max="10" required', hint: 'Постоянный рост или падение каждый тик, 0 — нет.' })}
        ${field('Иконка (ссылка)', 'icon', a.meta.icon, { type: 'url', attrs: 'maxlength="500" placeholder="https://.../icon.png"' })}
      </div>
      <p class="hint live-hint"></p>
      ${saveButton()}
    </form>`,

  supply: a => {
    const { supply, vaultRemaining: vault, exchangeReserve: onExchange } = a.meta;
    const unit = escapeAttr(a.resource?.unit || '');
    return `<dl class="plain-facts">${factsHtml([
      ['Тираж', `${fmt(supply, 0)} ${unit}`], ['В хранилище', `${fmt(vault, 0)} ${unit}`],
      ['Продаётся на бирже', `${fmt(onExchange, 0)} ${unit}`], ['На руках', `${fmt(Math.max(0, supply - vault - onExchange), 0)} ${unit}`],
    ])}</dl>
    <form class="trade-form" data-act="vault" style="margin-top:14px">
      ${field('Переложить между хранилищем и биржей', 'amount', '', { attrs: 'min="0" placeholder="0" required', hint: 'Хранилище — запас, который ещё не поступил в продажу.' })}
      <div class="g2"><button type="submit" class="btn btn-secondary" value="release-vault">Выпустить на биржу</button><button type="submit" class="btn btn-secondary" value="recall-vault">Вернуть в хранилище</button></div>
    </form>
    ${a.resource ? `<form class="trade-form" data-act="expand">
      ${field('Расширить хранилище на', 'amount', '', { attrs: 'min="0.0001" placeholder="0" required' })}
      <p class="hint live-hint"></p>
      <button type="submit" class="btn btn-secondary">Расширить</button>
    </form>` : ''}
    <form class="trade-form" data-act="params">
      ${field('Изменить тираж', 'supply', supply, { attrs: 'min="1" required', hint: 'Цена пересчитается так, чтобы капитализация осталась прежней.' })}
      <button type="submit" class="btn btn-secondary">Изменить тираж</button>
    </form>`;
  },

  production: a => `<form class="trade-form" data-act="production">
      ${productionFields(a.resource, !a.meta.isBase)}
      <p class="hint live-hint"></p>
      ${saveButton()}
    </form>`,

  cash: a => `<form class="trade-form" data-act="companyCash">
      ${field('Изменить кассу ($)', 'amount', '', { attrs: 'min="0.01" placeholder="1000" required', hint: 'Деньги не берутся с биржи, а создаются или исчезают.' })}
      <div class="g2"><button type="submit" class="btn btn-secondary" value="1">Добавить</button><button type="submit" class="btn btn-secondary" value="-1">Убавить</button></div>
    </form>
    <form class="trade-form" data-act="companyParams">
      ${field('Оплата от биржи за тик ($)', 'revenuePerTick', a.company.revenuePerTick, { attrs: 'min="0" required', hint: 'Не платится, пока у биржи меньше $500 000.' })}
      <button type="submit" class="btn btn-secondary">Сохранить</button>
    </form>`,

  plant: a => {
    const plant = a.company.plant;
    return `${plant ? `<dl class="plain-facts">${factsHtml([
      ['Занятие', escapeAttr(activityName(plantActivity(plant)))],
      ['Построено', `уровень ${plant.level} из ${plant.maxLevel}`],
      ['Состояние', plant.producing && plant.level > 0 ? 'работает' : 'стоит'],
      plant.service ? ['Мест в час', `${fmt(plant.perHour * plant.level, 0)} ${escapeAttr(plant.service.unit)}`]
        : ['Выпуск в час', `${fmt(plant.perHour * plant.level)} ${escapeAttr(resourceOf(plant.resource)?.unit || '')}`],
      plant.service && ['Цена', '$' + fmt(plant.service.myPrice)],
    ].filter(Boolean))}</dl>` : '<p class="hint">Компания пока ничем не занята. Выберите ресурс или услугу, и владелец сможет начать строить.</p>'}
    <form class="trade-form" data-act="companyResource" style="margin-top:14px">
      <label class="fld">Чем занимается<select name="resource"><option value="">Ничем</option>
        <optgroup label="Ресурсы">${optionsHtml(allResources.map(r => [r.ticker, `${r.name} (${r.ticker})`]), plantActivity(plant))}</optgroup>
        <optgroup label="Услуги">${optionsHtml(allServices.map(s => ['@' + s.id, s.name]), plantActivity(plant))}</optgroup></select></label>
      <button type="submit" class="btn btn-secondary">Назначить</button>
    </form>`;
  },

  access: a => {
    const { visibility, unionCodes } = a.company;
    const open = visibility === 'public';
    return `<div class="ban-row"><span class="coin-text"><strong>${open ? 'Открытая компания' : 'Закрытая компания'}</strong><span class="coin-name">${open ? 'Акции покупают все игроки и боты' : 'Акции покупают владелец и союзы из списка'}</span></span><button type="button" class="btn btn-secondary btn-sm" data-act="companyAccess" data-id="${open ? 'private' : 'public'}">${open ? 'Закрыть' : 'Открыть для всех'}</button></div>
    ${unionCodes.map(code => lineHtml(allUnions.find(u => u.code === code)?.name || code, 'союз', 'unlist', code, 'Убрать')).join('')}
    ${allUnions.length > unionCodes.length ? `<div style="margin-top:14px">${pickForm('list', 'Дать доступ союзу', allUnions.filter(u => !unionCodes.includes(u.code)).map(u => [u.code, u.name]), 'Добавить')}</div>` : ''}`;
  },

  remove: a => (a.type === 'company'
    ? dangerZone('Ликвидировать компанию', 'Касса будет разделена между держателями, а акции исчезнут без выкупа.', 'liquidate')
    : dangerZone(a.type === 'resource' ? 'Удалить ресурс' : 'Удалить монету', 'Биржа выкупит всё у игроков и ботов по текущей цене. График сохранится, если создать монету с тем же тикером снова.', 'deleteCoin')),
};

const contractBody = c => `${c.description ? `<p style="font-size:13px;margin-bottom:10px">${escapeAttr(c.description)}</p>` : ''}
  <dl class="plain-facts">${factsHtml([
    ['Состояние', contractChip(c)], ['Заказчик', escapeAttr(c.customerLabel)], ['Исполнитель', c.executorLabel ? escapeAttr(c.executorLabel) : '—'],
    ...(delivered(c) ? [['Поставка', delivered(c)]] : []), ['Срок', contractDue(c)],
    ['Награда', `$${fmt(c.reward)}`], ...(c.premium > 0 ? [['Премия за скорость', c.status === 'done' ? `$${fmt(c.premiumPaid)}` : `до $${fmt(c.premium)}`]] : []),
  ])}</dl>
  ${['active', 'review'].includes(c.status) ? '<div class="btn-row"><button type="button" class="btn btn-ok btn-sm" data-act="resolve" data-id="done">Засчитать</button></div>' : ''}
  ${['open', 'active', 'review'].includes(c.status) ? `<div class="danger-zone"><b>Закрыть без выполнения</b><p>${c.status === 'open' ? 'Награда вернётся заказчику.' : 'Провал отдаёт награду и залог заказчику. Снятие возвращает каждому его деньги.'}</p>
    <div class="btn-row" style="margin:0">${c.status === 'open' ? '' : '<button type="button" class="btn btn-dan btn-sm" data-act="resolve" data-id="failed">Провал</button>'}<button type="button" class="btn btn-secondary btn-sm" data-act="resolve" data-id="cancelled">Снять контракт</button></div></div>` : ''}`;

const unionTabs = {
  members: u => `<h3>Игроки</h3>${u.members.map(m => lineHtml(m, '', 'dropMember', m, 'Исключить')).join('') || '<p class="hint">Никого нет</p>'}
    <div style="margin-top:14px">${pickForm('addMember', 'Добавить игрока', playerOptions().filter(([name]) => !u.members.includes(name)), 'Добавить')}</div>`,
  bots: u => `${u.botMembers.map(m => lineHtml(m, '', 'dropBot', m, 'Исключить')).join('') || '<p class="hint">Ботов в союзе нет</p>'}
    <div style="margin-top:14px">${pickForm('addBot', 'Добавить бота', allBots.map(b => [b.username, b.username]).filter(([name]) => !u.botMembers.includes(name)), 'Добавить')}</div>`,
  remove: () => dangerZone('Распустить союз', 'Компании, вынесенные на его биржу, потеряют этот доступ.', 'deleteUnion'),
};

// ── ОКНО НАСТРОЕК: виды записей ──────────────────────────────────────────────
// find — найти запись, head — шапка, facts — цифры, tabs — [вкладка, подпись, разметка]
const personKind = bot => ({
  find:  name => { const raw = (bot ? allBots : allWallets).find(w => w.username === name); return raw && personOf(raw, bot); },
  head:  p => ({ icon: bot ? p.raw.botEmoji : escapeAttr(p.name.slice(0, 1).toUpperCase()), name: p.name, note: personNote(p) }),
  facts: p => [
    ['Капитал', '$' + fmt(p.total)], ['Наличные', '$' + fmt(p.usd)], ['Активы', '$' + fmt(p.assets)],
    ...(p.orders > 0 ? [['В ордерах', '$' + fmt(p.orders)]] : []),
    ['Долг', p.debt > 0 ? `<span class="dn">$${fmt(p.debt)}</span>` : '—'],
  ],
  tabs: () => (bot
    ? [['preset', 'Поведение'], ['assets', 'Баланс и активы'], ['loan', 'Кредит'], ['account', 'Удаление']]
    : [['assets', 'Баланс и активы'], ['loan', 'Кредит'], ['currency', 'Валюта'], ['bans', 'Запреты'], ['account', 'Аккаунт']]
  ).map(([id, label]) => [id, label, personTabs[id]]),
});

const ITEM_KINDS = {
  player: personKind(false),
  bot:    personKind(true),

  asset: {
    find: ticker => COINS.includes(ticker) && coinMeta[ticker]
      ? { ticker, type: assetType(ticker), meta: coinMeta[ticker], price: prices[ticker] || 0, company: companyOf(ticker), resource: resourceOf(ticker) } : null,
    head: a => ({
      icon: `${escapeAttr(a.ticker.slice(0, 1))}${a.meta.icon ? `<img src="${escapeAttr(a.meta.icon)}" alt="" onerror="this.remove()">` : ''}`,
      name: assetName(a.ticker), note: a.company ? `${a.ticker} · владелец ${escapeAttr(a.company.ownerNation)}`
        : a.meta.playerToken ? `${a.ticker} · создатель ${a.meta.creator ? escapeAttr(a.meta.creator) : 'удалён'}` : a.ticker,
    }),
    facts: a => [
      ['Цена', '$' + fmt(a.price, priceDec(a.ticker))], ['24 ч', pctHtml(marketStatsData[a.ticker]?.change24h)],
      ['Капитализация', '$' + fmtCompact(a.meta.supply * a.price)],
      a.company ? ['Касса', '$' + fmt(a.company.cash)] : a.resource ? ['Прибыль в час', '$' + fmt(resourceProfit(a.resource))]
        : ['Оборот 24 ч', '$' + fmtCompact(marketStatsData[a.ticker]?.volume24 || 0)],
      ...(a.meta.playerToken ? [['Доход создателя', '$' + fmt(a.meta.royalty)]] : []),
    ],
    tabs: a => [
      ...(a.company ? [['cash', 'Касса'], ['plant', 'Занятие'], ['access', 'Доступ']] : a.resource ? [['production', 'Производство']] : []),
      ['params', 'Торговля'], ['supply', 'Тираж'], ['remove', a.company ? 'Ликвидация' : 'Удаление'],
    ].map(([id, label]) => [id, label, assetTabs[id]]),
  },

  contract: {
    find:  id => allContracts.find(c => c.id === id),
    head:  c => ({ icon: '', name: c.title, note: c.type === 'supply' ? 'Поставка монет' : 'Сюжетное задание' }),
    facts: c => [['Награда', '$' + fmt(c.reward)], ['Залог', '$' + fmt(c.deposit)]],
    tabs:  () => [['main', '', contractBody]],
  },

  union: {
    find:  code => allUnions.find(u => u.code === code),
    head:  u => ({ icon: escapeAttr(u.name.slice(0, 1).toUpperCase()), name: u.name, note: escapeAttr(u.code) }),
    facts: u => [['Игроков', u.members.length], ['Ботов', u.botMembers.length], ['Компаний', unionCompanies(u.code).length]],
    tabs:  () => [['members', 'Игроки', unionTabs.members], ['bots', 'Боты', unionTabs.bots], ['remove', 'Роспуск', unionTabs.remove]],
  },
};

// Подсказки, которые пересчитываются по мере ввода: ключ — data-act формы
const LIVE_HINTS = {
  params: (a, form) => {
    const num = name => parseFloat(form.elements[name]?.value) || 0;
    if (!form.elements.liquidity) return '';
    const spend  = 10000;
    const growth = Math.expm1(1.5 / (num('liquidity') * a.meta.supply) * spend / a.price) * 100; // как в game/pricing.js
    const text   = growth < 0.01 ? 'Покупка на $10 000 почти не сдвинет цену.' : `Покупка на $10 000 поднимет цену примерно на ${fmt(Math.min(growth, 1e6))}%.`;
    const base   = num('basePrice'), swing = 1 + num('swing') / 100, drift = num('drift') / 100;
    // Тренд уравновешивается тягой к уровню или к базовой цене, см. game/market.js
    if (swing > 1) return `${text} Сейчас цена держится около $${fmt(a.meta.level * Math.exp(drift / 0.01), priceDec(a.ticker))}, уровень ходит от $${fmt(base / swing, priceDec(a.ticker))} до $${fmt(base * swing, priceDec(a.ticker))}.`;
    const target = base * (1 + drift / 0.002);
    return text + (drift === 0 ? '' : target > 0 ? ` С таким трендом цена со временем придёт к $${fmt(target)}.` : ' С таким трендом цена будет падать почти до нуля.');
  },
  production: (a, form) => productionHint(form, a.ticker, a.price),
  expand: (a, form) => {
    const add    = Math.max(0, parseFloat(form.elements.amount.value) || 0);
    const { vault, supply, perHour } = a.resource;
    const perDay = 24 * perHour * allCompanies.reduce((sum, c) => sum + (c.plant?.resource === a.ticker && c.plant.producing ? c.plant.level : 0), 0);
    return `В хранилище будет ${fmt(vault + add, 0)}, тираж ${fmt(supply + add, 0)}. `
      + (perDay > 0 ? `Работающим заводам хватит на ${fmt((vault + add) / perDay, 0)} дн.` : 'Сейчас этот ресурс никто не производит.')
      + (add > 0 ? ` Сделки будут двигать цену слабее в ${fmt((supply + add) / supply, 1)} раза.` : '');
  },
};

// ── ОКНО НАСТРОЕК: действия ──────────────────────────────────────────────────
const NO_CHANGES = [{}, 'Изменений нет'];

async function saveAssets(form, p) {
  const changed = changedValues(form);
  const { usd, ...held } = changed;
  if (!Object.keys(changed).length) return NO_CHANGES;
  if (!p.bot) return [await api('POST', '/api/admin/player/wallet', { username: p.name, patch: changed }), 'Сохранено'];
  let res = {};
  if (usd !== undefined) res = await api('POST', '/api/admin/bot/cash', { name: p.name, usd });
  if (!res.error && Object.keys(held).length) res = await api('POST', '/api/admin/bot/holdings', { name: p.name, held });
  return [res, 'Сохранено'];
}

async function saveParams(form, a) {
  const changed = changedValues(form);
  if (!Object.keys(changed).length) return NO_CHANGES;
  for (const key of ['vol', 'spread', 'drift', 'swing']) if (key in changed) changed[key] /= 100;
  return [await api('POST', '/api/admin/coin/params', { coin: a.ticker, ...changed }), 'Сохранено'];
}

function deleteCoinText({ ticker, type }) {
  const plants = allCompanies.filter(c => c.plant?.resource === ticker).map(c => c.ticker);
  const users  = [...allResources, ...allServices].filter(r => ticker in r.inputs).map(r => r.ticker || r.name);
  return [
    type === 'resource' ? `Удалить ресурс ${ticker}?` : `Удалить монету ${ticker}?`,
    'Биржа выкупит его у всех по текущей цене.',
    plants.length && `Перестанут его производить и потеряют предприятия: ${plants.join(', ')}.`,
    users.length  && `Больше не будут требовать его как сырьё: ${users.join(', ')}.`,
  ].filter(Boolean).join('\n');
}

const post = (path, body) => api('POST', `/api/admin/${path}`, body);
const del  = (path, key) => api('DELETE', `/api/admin/${path}/${encodeURIComponent(key)}`);
// Спросить и только потом выполнить; отказ — [null], ничего не произошло
const ask  = async (text, run, done = '') => (confirm(text) ? [await run(), done] : [null]);

// Каждое действие возвращает [ответ сервера, что показать при успехе].
// item — запись, el — форма или кнопка с data-act, button — нажатая кнопка
const ITEM_ACTIONS = {
  preset:   async (p, el) => [await post('bot/preset', { name: p.name, type: el.dataset.preset }), 'Поведение изменено'],
  assets:   (p, el) => saveAssets(el, p),
  repay:    async p => [await loanAction('repay', p.name), 'Долг погашен'],
  forgive:  async p => [await loanAction('forgive', p.name), 'Долг списан'],
  currency: async (p, el) => [await post('currency/params', { nation: p.name, ...formValues(el) }), 'Сохранено'],
  ban:      async (p, el) => [await post('restriction', { username: p.name, ...formValues(el) }), 'Запрет добавлен'],
  unban:    async (p, el) => [await del('restriction', el.dataset.id), 'Запрет снят'],
  tokensBlock: async p => [await post('tokens/block', { username: p.name, blocked: true }), 'Выпуск токенов запрещён'],
  tokensAllow: async p => [await post('tokens/block', { username: p.name, blocked: false }), 'Выпуск токенов разрешён'],
  password: async (p, el) => [await post('player/password', { username: p.name, ...formValues(el) }), 'Пароль обновлён'],
  deletePerson: p => (p.bot
    ? ask(`Удалить бота "${p.name}"?`, () => del('bot', p.name))
    : ask(`Удалить аккаунт "${p.name}"?\nКошелёк и все кредиты будут удалены безвозвратно.`, () => del('player', p.name))),

  params:     (a, el) => saveParams(el, a),
  vault:      async (a, el, button) => [await post(`coin/${button.value}`, { coin: a.ticker, ...formValues(el) }), 'Сохранено'],
  expand:     (a, el) => ask(`Добавить ${fmt(el.elements.amount.value, 0)} в хранилище ${a.ticker}?\nУменьшить его обратно этой кнопкой нельзя.`,
    () => post('resource/expand', { ticker: a.ticker, ...formValues(el) }), 'Хранилище расширено'),
  production: async (a, el) => [await post('resource/save', { ticker: a.ticker, ...formValues(el), inputs: readInputs(el) }), 'Сохранено'],
  deleteCoin: a => ask(deleteCoinText(a), () => del('coin', a.ticker)),

  companyCash:   async (a, el, button) => [await post('company/cash', { ticker: a.ticker, delta: button.value * el.elements.amount.value }), 'Касса изменена'],
  companyParams: async (a, el) => [await post('company/params', { ticker: a.ticker, ...formValues(el) }), 'Сохранено'],
  companyResource: async (a, el) => {
    const resource = el.elements.resource.value, plant = a.company.plant;
    if (plant?.level > 0 && plantActivity(plant) !== resource && !confirm(`Сменить занятие ${a.ticker}?\nПостроенное предприятие уровня ${plant.level} пропадёт.`)) return [null];
    return [await post('company/resource', { ticker: a.ticker, resource }), 'Сохранено'];
  },
  companyAccess: (a, el) => {
    const run = () => post('company/params', { ticker: a.ticker, visibility: el.dataset.id });
    return el.dataset.id === 'public' ? run().then(res => [res, 'Акции открыты для всех'])
      : ask(`Закрыть акции ${a.ticker}?\nПокупать их смогут только владелец и союзы, на которые компания вынесена. Чужие заявки на покупку будут сняты, продать свои акции держатели смогут.`, run, 'Акции закрыты');
  },
  list:      async (a, el) => [await post('company/listing', { ticker: a.ticker, unionCode: el.elements.pick.value }), 'Доступ добавлен'],
  unlist:    async (a, el) => [await post('company/listing', { ticker: a.ticker, unionCode: el.dataset.id, remove: true }), 'Доступ убран'],
  liquidate: a => ask(`Ликвидировать компанию ${a.ticker}?\nКасса будет разделена между держателями, а акции исчезнут без выкупа.`, () => del('company', a.ticker)),

  resolve: (c, el) => ask(RESOLVE_TEXT[el.dataset.id], () => post('contract/resolve', { id: c.id, result: el.dataset.id }), 'Контракт закрыт'),

  addMember:  async (u, el) => [await post('union/member', { code: u.code, username: el.elements.pick.value, action: 'add' }), 'Игрок добавлен'],
  dropMember: async (u, el) => [await post('union/member', { code: u.code, username: el.dataset.id, action: 'remove' }), 'Игрок исключён'],
  addBot:     async (u, el) => [await post('union/bot-member', { code: u.code, botName: el.elements.pick.value, action: 'add' }), 'Бот добавлен'],
  dropBot:    async (u, el) => [await post('union/bot-member', { code: u.code, botName: el.dataset.id, action: 'remove' }), 'Бот исключён'],
  deleteUnion: u => ask(`Распустить союз ${u.code}?\nКомпании, вынесенные на его биржу, потеряют этот листинг (снова станут доступны только владельцу).`, () => del('union', u.code)),
};

// ── ОКНО НАСТРОЕК: показ ─────────────────────────────────────────────────────
// Цифры сверху обновляются каждый тик, а вкладка — только когда её открыли или
// сохранили: иначе фоновое обновление стирало бы то, что админ сейчас вводит.
const itemDialog = document.getElementById('itemDialog');
let opened = null; // { kind, key, tab }

const openedItem = () => opened && ITEM_KINDS[opened.kind].find(opened.key);

function openItem(kind, key, tab) {
  opened = { kind, key, tab };
  if (!openedItem()) { opened = null; return; }
  updateItem();
  renderItemTab();
  itemDialog.showModal();
}
itemDialog.addEventListener('close', () => { opened = null; });

function updateItem() {
  if (!opened) return;
  const item = openedItem();
  if (!item) { itemDialog.close(); return; } // удалили
  const { icon, name, note } = ITEM_KINDS[opened.kind].head(item);
  document.getElementById('itemIcon').hidden = !icon;
  setHtml('itemIcon', icon);
  setHtml('itemName', escapeAttr(name));
  setHtml('itemNote', note);
  setHtml('itemFacts', factsHtml(ITEM_KINDS[opened.kind].facts(item)));
}

function renderItemTab(done = '') {
  const item = openedItem();
  if (!item) return;
  const tabs = ITEM_KINDS[opened.kind].tabs(item);
  const tab  = tabs.find(([id]) => id === opened.tab) || tabs[0];
  opened.tab = tab[0];
  document.getElementById('itemTabs').hidden = tabs.length < 2;
  setHtml('itemTabs', tabs.map(([id, label]) => `<button type="button" data-tab="${id}" class="${id === tab[0] ? 'on' : ''}">${label}</button>`).join(''));
  document.getElementById('itemBody').innerHTML = tab[2](item);
  document.getElementById('itemError').textContent = '';
  document.getElementById('itemDone').textContent  = done;
  itemDialog.querySelectorAll('form').forEach(updateLiveHint);
}

function updateLiveHint(form) {
  const hint = form.querySelector('.live-hint'), item = openedItem();
  if (hint && item) hint.textContent = LIVE_HINTS[form.dataset.act](item, form);
}

async function runItemAction(el, button) {
  const item = openedItem(), { kind, key } = opened;
  if (!item) return;
  const error = document.getElementById('itemError');
  error.textContent = '';
  document.getElementById('itemDone').textContent = '';
  button.disabled = true;
  try {
    const [res, done] = await ITEM_ACTIONS[el.dataset.act](item, el, button);
    if (!res) return;
    if (res.error) { error.textContent = res.error; return; }
    await loadAdminData();
    if (opened?.kind === kind && opened.key === key) renderItemTab(done);
  } catch (_) {
    error.textContent = 'Нет связи с сервером';
  } finally {
    button.disabled = false;
  }
}

itemDialog.addEventListener('click', e => {
  const tab = e.target.closest('[data-tab]');
  if (tab) { opened.tab = tab.dataset.tab; renderItemTab(); return; }
  const button = e.target.closest('button[data-act]');
  if (button) runItemAction(button, button);
});
itemDialog.addEventListener('submit', e => {
  e.preventDefault();
  runItemAction(e.target, e.submitter || e.target.querySelector('[type=submit]'));
});
itemDialog.addEventListener('input', e => { if (e.target.closest('form')) updateLiveHint(e.target.closest('form')); });
itemDialog.addEventListener('change', e => {
  if (!e.target.matches('[data-add-asset]') || !e.target.value) return;
  const select = e.target, coin = select.value;
  select.insertAdjacentHTML('beforebegin', assetInput(coin, 0));
  select.selectedOptions[0].remove();
  select.value = '';
  select.previousElementSibling.querySelector('input').select();
});

// Строка списка открывает окно щелчком или клавишей Enter: [список, вид, вкладка]
for (const [id, kind, tab] of [
  ['adminPlayersBody', 'player'], ['botsBody', 'bot'], ['contractsBody', 'contract'], ['unionsBody', 'union'],
  ['companiesBody', 'asset'], ['resourcesBody', 'asset'], ['marketBody', 'asset', 'params'], ['exchangeAssetsBody', 'asset', 'supply'],
]) {
  const body = document.getElementById(id);
  const open = e => {
    const row = e.target.closest('[data-key]');
    if (row) openItem(kind, row.dataset.key, tab);
  };
  body.addEventListener('click', open);
  body.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    e.preventDefault(); // иначе это же нажатие попало бы на крестик открытого окна
    open(e);
  });
}

// ── ЛЕНТА ────────────────────────────────────────────────────────────────────
function renderFeed() {
  setHtml('adminFeed', gameEvents.map(e => `
    <div class="feed-item">
      <span>${escapeAttr(e.text)}</span>
      <span class="feed-time">${fmtTime(e.ts)}</span>
    </div>`).join('') || '<div class="empty-note">Нет событий</div>');
}

// ── ЗАГРУЗКА ДАННЫХ ──────────────────────────────────────────────────────────
function renderAll() {
  renderOverview();
  renderPeople();
  renderMarket();
  renderCompanies();
  renderResources();
  renderServices();
  renderContracts();
  renderUnions();
  renderDex();
  renderTreemap();
  updateItem();
}

// Куда положить ответ каждого адреса
const DATA_SOURCES = {
  '/api/admin/players': d => {
    ({ wallets: allWallets, loans: allLoans, bots: allBots, displayNames: allDisplayNames, locked: lockedByUser, online: onlineNames } = d);
  },
  '/api/state': d => {
    prices          = d.prices;
    COINS           = d.coins;
    marketStatsData = d.marketStats;
    gameEvents      = d.events;
    applyPauseState(d.paused);
    renderFeed();
  },
  '/api/admin/coins':        d => { coinMeta = d; },
  '/api/admin/currencies':   d => { allCurrencies = d; },
  '/api/admin/restrictions': d => { allRestrictions = d; },
  '/api/admin/companies':    d => { allCompanies = d; },
  '/api/admin/resources':    d => { allResources = d; },
  '/api/admin/services':     d => { allServices = d; },
  '/api/admin/contracts':    d => { allContracts = d; },
  '/api/admin/tokens':       d => { playerTokens = d; },
  '/api/admin/contracts/auto': d => { autoContracts = d; },
  '/api/admin/founding':     d => { founding = d; },
  '/api/admin/unions':       d => { allUnions = d; },
  '/api/admin/amm/settings': d => { ammEnabled = d.enabled; },
  '/api/admin/amm/pools':    d => { ammPools = d; },
};

// Если за время запросов начали новую загрузку, ждём её: ответы старой могли
// уже устареть, например не содержать только что сохранённого
let lastLoad = null;
function loadAdminData() {
  const load = (async () => {
    const answers = await Promise.all(Object.keys(DATA_SOURCES).map(path => api('GET', path)));
    if (load !== lastLoad) return lastLoad;
    Object.values(DATA_SOURCES).forEach((apply, i) => { if (!answers[i].error) apply(answers[i]); });
    renderAll();
  })();
  lastLoad = load;
  return load;
}

// События сервера прилетают часто и пачками, особенно от торговли ботов:
// перечитываем всё один раз, когда пачка закончилась
let reloadDebounce = null;
function debouncedReload() {
  clearTimeout(reloadDebounce);
  reloadDebounce = setTimeout(() => loadAdminData().catch(() => {}), 800);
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
socket.on('priceUpdate', p => { prices = p; renderAll(); });
socket.on('marketStats', s => { marketStatsData = s; renderTreemap(); });
// Боты живут в отдельной коллекции, их сделки шлют не walletUpdate, а общий playersUpdate раз в тик
for (const name of ['walletUpdate', 'playersUpdate', 'bankUpdate', 'coinsUpdated', 'contractsUpdate', 'ammPoolUpdate', 'ammSettingsUpdate']) {
  socket.on(name, debouncedReload);
}
socket.on('newEvent', ev => {
  if (ev.text.startsWith('👋')) { loadInvites(); debouncedReload(); } // кто-то зарегистрировался
  gameEvents = [ev, ...gameEvents].slice(0, 50);
  renderFeed();
});

// ── ИНИЦИАЛИЗАЦИЯ ─────────────────────────────────────────────────────────────
openSection();
api('GET', '/auth/me').then(res => {
  if (!res.username || res.role !== 'admin') {
    window.location.href = '/';
    return;
  }
  document.getElementById('adminName').textContent = res.username;
  document.getElementById('adminLetter').textContent = res.username.slice(0, 1);
  loadAdminData();
  loadTickSpeed();
  loadInvites();
});
