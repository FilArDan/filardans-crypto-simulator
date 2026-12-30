/* ===== Контракты (правила — в game/contracts.js) ===== */
let lastContracts = [];
const contractCards = new Map(); // id → { card, status }
const CONTRACT_STATUS = {
  open: 'Свободен', active: 'Выполняется', review: 'Ждёт решения администратора',
  done: 'Выполнен', failed: 'Сорван', cancelled: 'Снят',
};
const myCompanies = () => lastCompanies.filter(c => c.ownerNation === myUsername);

const stockFor = c => lastCompanies.find(o => o.ticker === c.executor)?.held?.[c.coin] || 0;
// Кто может взять контракт. Заказ биржи — только те, кто делает этот товар
const takersOf = c => myCompanies().filter(o => !c.auto || o.plant?.resource === c.coin);

// Сколько из amount придётся докупать: сначала расходуется склад
function supplyCost(contract, amount) {
  const stock = stockFor(contract);
  const toBuy = Math.max(0, amount - stock);
  return { toBuy, fromStock: amount - toBuy, cost: toBuy > 0 ? tradeUsdForQty(contract.coin, 'buy', toBuy) : 0 };
}

// Что игрок может сделать с контрактом прямо сейчас
function contractAction(c) {
  if (c.status === 'open' && c.isCustomer) return 'cancel';
  if (c.status === 'open') return takersOf(c).length ? 'take' : null;
  if (c.status === 'active' && c.isExecutor) return c.type === 'supply' ? 'supply' : 'submit';
  return null;
}
const CONTRACT_BUTTON = { cancel: 'Снять контракт', take: 'Взять контракт', supply: 'Закупить и сдать', submit: 'Сдать работу' };

const CONTRACT_FILTER = {
  all:  () => true,
  open: c => c.status === 'open',
  mine: c => c.isCustomer || c.isExecutor,
};
let contractFilter = 'all';
document.getElementById('contractFilter').addEventListener('click', e => {
  const btn = e.target.closest('[data-filter]');
  if (!btn) return;
  contractFilter = btn.dataset.filter;
  document.querySelectorAll('#contractFilter [data-filter]').forEach(b => b.classList.toggle('on', b === btn));
  renderContracts();
});
document.getElementById('contractOpen').addEventListener('click', () => document.getElementById('contractDialog').showModal());

function renderContracts() {
  const own = myCompanies();
  const shown = lastContracts.filter(CONTRACT_FILTER[contractFilter]);
  document.getElementById('contractsCount').textContent = lastContracts.filter(CONTRACT_FILTER.open).length || '';
  document.getElementById('contractsEmpty').classList.toggle('hidden', shown.length > 0);
  document.getElementById('contractOpen').classList.toggle('hidden', !own.length || !isShown('contractsPane'));
  const form = document.getElementById('newContractForm');
  fillOptions(form.elements.customer, own.map(c => [c.ticker, `${c.name} (${c.ticker}), в кассе ${fmtRef(c.cash)}`]));
  fillOptions(form.elements.coin, currentCoins.filter(t => !allCompanyTickers.includes(t)).map(t => [t, t]));

  const ids = new Set(shown.map(c => c.id));
  for (const [id, { card }] of contractCards) if (!ids.has(id)) { card.remove(); contractCards.delete(id); }

  const list = document.getElementById('contractsList');
  shown.forEach((c, i) => {
    let entry = contractCards.get(c.id);
    if (!entry) {
      const card = document.getElementById('contractTpl').content.firstElementChild.cloneNode(true);
      entry = { card };
      card.querySelector('form').addEventListener('submit', e => { e.preventDefault(); runContractAction(entry); });
      card.querySelector('[data-a=amount] input').addEventListener('input', () => renderSupplyHint(entry));
      contractCards.set(c.id, entry);
    }
    entry.contract = c;
    // Переставляем, только если порядок изменился: иначе поле ввода теряло бы фокус
    if (list.children[i] !== entry.card) list.insertBefore(entry.card, list.children[i] || null);
    renderContractCard(entry);
  });
}

function fillOptions(select, options) {
  const key = JSON.stringify(options);
  if (select.dataset.key === key) return;
  const old = select.value;
  select.replaceChildren(...options.map(([value, text]) => new Option(text, value)));
  if (options.some(([value]) => value === old)) select.value = old;
  select.dataset.key = key;
}

// Премия за скорость: сколько ещё можно успеть заработать или сколько заработано
function premiumText(c) {
  if (!(c.premium > 0)) return '';
  if (c.status === 'done') return c.premiumPaid > 0 ? fmtRef(c.premiumPaid) : 'не заработана';
  if (c.status === 'open') return `до ${fmtRef(c.premium)}, если сдать за ${fmtDuration(c.durationMs / 2)}`;
  if (c.status !== 'active') return '';
  const left = c.deadline - c.durationMs / 2 - Date.now();
  return left > 0 ? `до ${fmtRef(c.premium)}, осталось ${fmtDuration(left)}` : 'время вышло';
}

function renderContractCard(entry) {
  const { card, contract: c } = entry;
  const set = (field, text) => {
    const el = card.querySelector(`[data-f=${field}]`);
    el.textContent = text || '';
    el.classList.toggle('hidden', !text);
  };
  const live = c.status === 'open' || c.status === 'active';
  const left = c.type === 'supply' ? c.amount - c.delivered : 0;
  set('title',       c.title);
  set('description', c.description);
  set('status',      CONTRACT_STATUS[c.status]);
  card.querySelector('[data-f=status]').classList.toggle('good', c.status === 'open' || c.status === 'done');
  card.querySelector('[data-f=status]').classList.toggle('bad', c.status === 'failed');
  set('reward',      fmtRef(c.reward));
  set('deposit',     c.deposit > 0 ? fmtRef(c.deposit) : 'не нужен');
  card.querySelector('[data-f=facts]').innerHTML = factsHtml([
    ['Заказчик', escapeAttr(c.customerLabel)],
    ['Исполнитель', c.executorLabel && escapeAttr(c.executorLabel)],
    ['Срок', c.status === 'open' ? fmtDuration(c.durationMs) : c.status === 'active' && `осталось ${fmtDuration(c.deadline - Date.now())}`],
    ['Премия за скорость', premiumText(c)],
    ['Сдано', c.type === 'supply' && c.executor && `${fmtAmount(c.delivered)} из ${fmtGoods(c.amount, c.coin)}`],
    ['Условие', c.auto && live && 'только товар своего производства'],
    ['Есть на складе', c.auto && c.status === 'active' && c.isExecutor && fmtGoods(stockFor(c), c.coin)],
    ['Закупка остатка сейчас', live && !c.auto && left > 0 && fmtRef(supplyCost(c, left).cost)],
  ]);

  const action = contractAction(c);
  const part   = name => card.querySelector(`[data-a=${name}]`);
  card.querySelector('form').classList.toggle('hidden', !action);
  part('company').classList.toggle('hidden', action !== 'take');
  part('amount').classList.toggle('hidden', action !== 'supply');
  part('submit').textContent = action === 'supply' && c.auto ? 'Сдать со склада' : CONTRACT_BUTTON[action] || '';
  if (action === 'take') fillOptions(part('company').querySelector('select'), takersOf(c).map(o => [o.ticker, `${o.name} (${o.ticker}), в кассе ${fmtRef(o.cash)}`]));
  if (action === 'supply') part('amount').querySelector('input').placeholder = c.auto && stockFor(c) < left ? `со склада: ${fmtAmount(stockFor(c))}` : `весь остаток: ${fmtAmount(left)}`;
  renderSupplyHint(entry);
}

function supplyAmount({ card, contract }) {
  const raw = card.querySelector('[data-a=amount] input').value;
  if (raw !== '') return parseFloat(raw);
  const left = contract.amount - contract.delivered;
  return contract.auto ? Math.min(left, stockFor(contract)) : left;
}

function renderSupplyHint(entry) {
  const { card, contract } = entry;
  const hint = card.querySelector('[data-a=hint]');
  const amount = contractAction(contract) === 'supply' ? supplyAmount(entry) : 0;
  hint.classList.toggle('hidden', contract.auto || !(amount > 0));
  if (!(amount > 0)) return;
  const { toBuy, fromStock, cost } = supplyCost(contract, amount);
  hint.textContent = [
    fromStock > 0 && `Со склада ${fmtGoods(fromStock, contract.coin)}`,
    toBuy > 0 && `Из кассы уйдёт около ${fmtRef(cost)}${impactNote(contract.coin, 'buy', toBuy)}`,
  ].filter(Boolean).join('. ');
}

async function runContractAction(entry) {
  const { card, contract: c } = entry;
  const action = contractAction(c);
  const err    = card.querySelector('[data-f=error]');
  const button = card.querySelector('[data-a=submit]');
  const body   = { id: c.id };
  let question;
  err.textContent = '';
  if (action === 'take') {
    body.ticker = card.querySelector('[data-a=company] select').value;
    question = `Взять контракт «${c.title}» от имени ${body.ticker}?` + (c.deposit > 0 ? `\nИз кассы уйдёт залог ${fmtRef(c.deposit)}. Если не успеть, он достанется заказчику.` : '');
  } else if (action === 'supply') {
    body.amount = supplyAmount(entry);
    if (!(body.amount > 0)) { err.textContent = c.auto && !stockFor(c) ? 'На складе пока ничего нет' : 'Укажи количество'; return; }
    question = c.auto ? `Сдать со склада ${fmtGoods(body.amount, c.coin)}?` : `Сдать ${fmtGoods(body.amount, c.coin)}? Из кассы уйдёт около ${fmtRef(supplyCost(c, body.amount).cost)}.`;
  } else if (action === 'submit') question = `Сдать работу «${c.title}» на проверку администратору?`;
  else if (action === 'cancel')   question = `Снять контракт «${c.title}»? Награда вернётся в кассу.`;
  else return;
  if (!confirm(question)) return;

  button.disabled = true;
  try {
    const res = await api('POST', `/api/contract/${action}`, body);
    if (res.error) { err.textContent = res.error; return; }
    card.querySelector('[data-a=amount] input').value = '';
    await refreshCompanies();
  } catch (_) { err.textContent = 'Нет связи с сервером'; } finally { button.disabled = false; }
}

(function initNewContractForm() {
  const form  = document.getElementById('newContractForm');
  const field = form.elements;
  const update = () => {
    form.querySelectorAll('[data-for]').forEach(el => el.classList.toggle('hidden', el.dataset.for !== field.type.value));
    const amount = parseFloat(field.amount.value);
    form.querySelector('[data-f=hint]').textContent = field.type.value === 'supply' && amount > 0
      ? `Купить столько на бирже сейчас стоит около ${fmtRef(tradeUsdForQty(field.coin.value, 'buy', amount))}. Награда должна быть выше, иначе контракт никому не выгоден.`
      : '';
  };
  form.addEventListener('input', update);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const err = form.querySelector('[data-f=error]');
    err.textContent = '';
    const res = await api('POST', '/api/contract/create', Object.fromEntries(new FormData(form)));
    if (res.error) { err.textContent = res.error; return; }
    ['amount', 'title', 'description', 'reward'].forEach(name => { field[name].value = ''; });
    field.premiumPct.value = 0;
    update();
    document.getElementById('contractDialog').close();
    await refreshCompanies();
  });
})();

socket.on('contractsUpdate', () => { if (companiesOpen()) refreshCompanies().catch(() => {}); });
