/* ===== Банк: кредит и переводы (правила — в game/bank.js) ===== */
// Правила — в game/bank.js: проценты растут каждый тик, при нагрузке
// marginThreshold (долг к капиталу) биржа продаёт все активы.
let bank = null;        // ответ /api/loan/info
let tickMs = 5000;      // длина тика приходит с сервера
socket.on('tickSpeedChanged', ({ ms }) => { tickMs = ms; renderBank(); });

function renderLoanInfo(info) {
  if (!info || info.error) return;
  bank = info;
  renderDebt();
}

function applyLoanUpdate(data) {
  if (data.username !== myUsername || !bank) return;
  const closed = data.due < 0.01;
  bank.loan = closed ? null : { ...bank.loan, due: data.due };
  if (!closed) bank.rate = data.rate;
  bank.marginRatio = data.marginRatio;
  renderDebt();
}

function renderDebt() {
  lastDebt = bank.loan ? bank.loan.due : 0;
  document.getElementById('sDebt').textContent = bank.loan ? fmtRef(lastDebt) : '—';
  renderBank();
}

// Каким станет долг через ms и когда нагрузка дойдёт до порога, если цены стоят
const debtAfter    = (due, ms) => due * (1 + bank.rate) ** (ms / tickMs);
const timeToMargin = ratio => (bank.rate > 0 && ratio > 0 ? Math.max(0, Math.log(bank.marginThreshold / ratio) / Math.log1p(bank.rate) * tickMs) : null);
const marginNote   = ratio => {
  const ms = timeToMargin(ratio);
  return ms === null ? '' : ms < 60_000 ? '<span class="dn">меньше минуты</span>' : `<span class="${ms < 3_600_000 ? 'dn' : ''}">≈ ${fmtDuration(ms)}</span>`;
};

function renderBank() {
  if (!bank || !isShown('bankView')) return;
  const { loan, maxLoan, portVal, marginRatio, marginThreshold } = bank;
  const rateText = `${fmt(debtAfter(100, 3_600_000) - 100)}%/час`;
  document.getElementById('transferAvail').textContent = fmtRef(lastWallet?.usd || 0);
  document.getElementById('repayForm').classList.toggle('hidden', !loan);
  document.getElementById('loanForm').classList.toggle('hidden', !!loan);
  if (loan) {
    const level = marginRatio >= 0.7 ? 'bad' : marginRatio >= 0.5 ? 'warn' : '';
    const fill  = document.getElementById('marginFill');
    fill.style.width = `${Math.min(100, marginRatio * 100)}%`;
    fill.className   = level;
    document.getElementById('loanDue').textContent = fmtRef(loan.due);
    setHtml('loanFacts', factsHtml([
      ['Взято', loan.principal > 0 && fmtRef(loan.principal)],
      ['Набежало процентов', loan.due > loan.principal && fmtRef(loan.due - loan.principal)],
      ['Ставка', loan.defaulted ? 'заморожена' : rateText],
      ['Долг через час', !loan.defaulted && `≈ ${fmtRef(debtAfter(loan.due, 3_600_000))}`],
      ['Долг к капиталу', `${fmt(marginRatio * 100, 0)}% из ${fmt(marginThreshold * 100, 0)}%`],
      ['До маржин-колла при тех же ценах', !loan.defaulted && marginNote(marginRatio)],
    ]));
    return;
  }
  document.getElementById('loanMax').textContent = fmtRef(maxLoan, 0);
  const amount = parseFloat(document.getElementById('loanAmount').value) || 0;
  const payout = amount * (1 - bank.fee);
  setHtml('loanPreview', factsHtml(amount > 0 ? [
    ['Получите на руки', fmtRef(payout)],
    ['Комиссия за выдачу', fmtRef(amount - payout)],
    ['Ставка', rateText],
    ['Долг через час', `≈ ${fmtRef(debtAfter(amount, 3_600_000))}`],
    ['До маржин-колла при тех же ценах', marginNote(amount / (portVal + payout))],
  ] : [['Капитал в залоге', fmtRef(portVal)], ['Ставка', rateText]]));
}

for (const [formId, inputId, limit] of [
  ['loanForm',  'loanAmount',  () => bank.maxLoan],
  ['repayForm', 'repayAmount', () => Math.min(bank.loan.due, lastWallet?.usd || 0)],
]) {
  const form = document.getElementById(formId), input = document.getElementById(inputId);
  form.addEventListener('click', e => {
    const btn = e.target.closest('[data-pct]');
    if (!btn || !bank) return;
    input.value = Math.floor(limit() * btn.dataset.pct) / 100;
    // «100%» — погасить всё: пока сумма вводится, долг успевает подрасти
    input.dataset.all = btn.dataset.pct === '100' ? '1' : '';
    renderBank();
  });
  input.addEventListener('input', () => { input.dataset.all = ''; renderBank(); });
}

function renderTransferSelect(players) {
  const sc = document.getElementById('transferTarget');
  if (!sc || !players) return;

  const prevValue = sc.value;

  const others = players.filter(p => p.username !== myUsername);
  sc.innerHTML = '';
  if (!others.length) {
    const o = document.createElement('option');
    o.disabled = true; o.textContent = 'Нет других игроков';
    sc.appendChild(o);
    return;
  }
  others
    .sort((a, b) => {
      if (a.isBot !== b.isBot) return a.isBot ? 1 : -1;
      return a.username.localeCompare(b.username);
    })
    .forEach(p => {
      const o = document.createElement('option');
      o.value = p.username;
      const shownName = p.displayName || p.username;
      o.textContent = p.isBot ? `${shownName} [бот]` : shownName;
      sc.appendChild(o);
    });

  if (prevValue && [...sc.options].some(o => o.value === prevValue)) {
    sc.value = prevValue;
  }
}

// ── ПЕРЕВОД И КРЕДИТ: отправка форм ─────────────────────────────────────────
function bankForm(formId, inputId, errorId, send) {
  document.getElementById(formId).addEventListener('submit', async e => {
    e.preventDefault();
    const input = document.getElementById(inputId), err = document.getElementById(errorId);
    const btn = e.submitter || e.target.querySelector('[type=submit]');
    const amount = parseFloat(input.value);
    err.textContent = '';
    if (!(amount > 0)) { err.textContent = 'Укажи сумму'; return; }
    btn.disabled = true; // двойное нажатие не должно отправить дважды
    try {
      const res = await send(amount, input);
      if (res.error) { err.textContent = res.error; return; }
      input.value = '';
      await loadState();
    } catch (_) { err.textContent = 'Нет связи с сервером'; } finally { btn.disabled = false; }
  });
}
bankForm('loanForm', 'loanAmount', 'loanError', amount => api('POST', '/api/loan', { amount }));
// Без суммы сервер гасит долг целиком
bankForm('repayForm', 'repayAmount', 'repayError', (amount, input) =>
  api('POST', '/api/repay', input.dataset.all && (lastWallet?.usd || 0) >= bank.loan.due ? {} : { amount }));
bankForm('transferForm', 'transferAmount', 'transferError', async amount => {
  const select = document.getElementById('transferTarget'), done = document.getElementById('transferDone');
  done.textContent = '';
  if (!select.value) return { error: 'Выберите получателя' };
  const name = select.selectedOptions[0].textContent;
  const res  = await api('POST', '/api/transfer', { to: select.value, amount });
  if (!res.error) done.textContent = `Отправлено: ${fmtRef(amount)} → ${name}`;
  return res;
});
