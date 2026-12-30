/* ===== Компании: список и заявка на свою ===== */
function showCompaniesPane(pane) {
  const contracts = pane === 'contracts';
  document.getElementById('companiesPane').classList.toggle('hidden', contracts);
  document.getElementById('contractsPane').classList.toggle('hidden', !contracts);
  document.querySelectorAll('#companiesTabs [data-route]').forEach(b => b.classList.toggle('on', b.dataset.route.endsWith('/contracts') === contracts));
  showFoundingButton();
  renderCompanies();
  renderContracts();
}
document.getElementById('companiesTabs').addEventListener('click', e => {
  const btn = e.target.closest('[data-route]');
  if (btn) navigate(btn.dataset.route);
});

const companyPrice = c => prices[c.ticker] ?? c.price ?? 0;
const companyShare = c => (c.supply > 0 ? c.myShares / c.supply : 0);
const plantGoods   = p => p.service?.name || resources[p.resource]?.name || p.resource;

function renderCompanies() {
  if (currentCompany) renderCompanyPage();
  if (!isShown('companiesView')) return;
  // Сначала свои, потом те, где есть доля, дальше по капитализации
  const cap  = c => marketStats[c.ticker]?.marketCap || 0;
  const rank = c => (c.ownerNation === myUsername ? 2 : c.myShares > 0 ? 1 : 0);
  const list = [...lastCompanies].sort((a, b) => rank(b) - rank(a) || cap(b) - cap(a));
  setHtml('companiesBody', list.map(c => {
    const stats = marketStats[c.ticker] || {}, price = companyPrice(c), p = c.plant;
    return `<tr class="asset-row" data-company="${c.ticker}">
      <td class="k-name"><div class="coin-cell">${iconHtml(c.ticker)}<div class="coin-text"><a class="asset-link" href="${escapeAttr(companyRoute(c.ticker))}">${escapeAttr(c.name)}</a>
        <span class="coin-name"><span>${c.ticker}</span><span>${c.ownerNation === myUsername ? '<span class="chip mine">Ваша</span>' : escapeAttr(c.ownerNation)}</span></span></div></div></td>
      <td class="k-price"><b>${fmtRef(price, priceDecimals(price))}</b></td>
      <td class="k-h24">${pctHtml(stats.change24h)}</td>
      <td class="k-cap">${fmtCompactRef(stats.marketCap)}</td>
      <td class="k-cash">${fmtCompactRef(c.cash)}</td>
      <td class="k-plant">${p ? `<span class="dot${p.level && p.producing ? ' good' : ''}"></span>${escapeAttr(plantGoods(p))}<div class="cell-note">${p.level ? `уровень ${p.level}` : 'не построено'}</div>` : '<span class="muted">—</span>'}</td>
      <td class="k-mine">${c.myShares > 0 ? `<b>${fmt(companyShare(c) * 100, 2)}%</b><div class="cell-note">${fmtCompactRef(c.myShares * price)}</div>` : '<span class="muted">—</span>'}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="7" class="table-empty">Доступных вам компаний пока нет.</td></tr>');
}

document.getElementById('companiesBody').addEventListener('click', e => {
  const row = e.target.closest('[data-company]');
  if (row && !e.target.closest('a')) navigate(companyRoute(row.dataset.company));
});

async function refreshCompanies() {
  if (isShown('companiesView')) loadFounding().catch(() => {});
  const [companies, contracts] = await Promise.all([api('GET', '/api/companies'), api('GET', '/api/contracts')]);
  if (Array.isArray(contracts)) lastContracts = contracts;
  if (Array.isArray(companies)) lastCompanies = companies;
  renderCompanies();
  renderContracts();
}
// Касса растёт и без действий самого игрока — от комиссий и чужих взносов
const companiesOpen = () => isShown('companiesView') || isShown('companyView');
setInterval(() => { if (companiesOpen()) refreshCompanies().catch(() => {}); }, 30_000);

// ── СВОЯ КОМПАНИЯ: заявка (правила — в game/founding.js) ─────────────────────
let founding = null;

async function loadFounding() {
  const res = await api('GET', '/api/founding');
  if (res.error) return;
  founding = res;
  const a = res.application, pending = a?.status === 'pending';
  const show = (id, on) => document.getElementById(id).classList.toggle('hidden', !on);
  showFoundingButton();
  show('foundingBanner', pending || (a && !res.ownsCompany));
  show('foundingCancel', pending);
  document.getElementById('foundingStatus').textContent =
    pending ? `Заявка на компанию «${a.name}» (${a.ticker}) на рассмотрении. После одобрения спишется ${fmtRef(a.amount + a.fee)}.`
    : a ? `Заявка на компанию «${a.name}» (${a.ticker}) отклонена${a.reason ? `. Причина: ${a.reason}` : '.'}` : '';
  const field = document.getElementById('foundingForm').elements;
  fillOptions(field.resource, [
    ['', 'Выберите'],
    ...res.resources.map(r => [r.ticker, `${r.name} — завод ${fmtRef(r.buildCost)}`]),
    ...res.services.map(s => ['@' + s.id, `Услуга: ${s.name} — ${fmtRef(s.buildCost)}`]),
    ['-', 'Пока ничего'],
  ]);
  field.amount.min = res.min;
  field.amount.max = res.max;
  field.amount.placeholder = res.min;
  updateFoundingHint();
}

function showFoundingButton() {
  const can = founding?.enabled && !founding.ownsCompany && founding.application?.status !== 'pending' && isShown('companiesPane');
  document.getElementById('foundingOpen').classList.toggle('hidden', !can);
}

function updateFoundingHint() {
  if (!founding) return;
  const amount  = parseFloat(document.getElementById('foundingForm').elements.amount.value) || 0;
  const mine    = founding.totalShares * founding.founderPct / 100;
  document.getElementById('foundingHint').textContent = amount > 0
    ? `Спишется ${fmtRef(amount + founding.fee)}, из них ${fmtRef(founding.fee)} — сбор биржи. Вы получите ${fmt(mine, 0)} акций по ${fmtRef(amount / mine, 4)}.`
    : `Вложить можно от ${fmtRef(founding.min)} до ${fmtRef(founding.max)}, сбор биржи ${fmtRef(founding.fee)}.`;
}

document.getElementById('foundingForm').addEventListener('input', updateFoundingHint);
document.getElementById('foundingForm').addEventListener('submit', async e => {
  e.preventDefault();
  const form = e.target, err = document.getElementById('foundingError');
  err.textContent = '';
  const res = await api('POST', '/api/founding/apply', Object.fromEntries(new FormData(form)));
  if (res.error) { err.textContent = res.error; return; }
  form.reset();
  document.getElementById('foundingDialog').close();
  await loadFounding();
});
document.getElementById('foundingOpen').addEventListener('click', () => document.getElementById('foundingDialog').showModal());
document.getElementById('foundingCancel').addEventListener('click', async () => {
  if (!confirm('Отозвать заявку?')) return;
  await api('POST', '/api/founding/cancel');
  await loadFounding();
});
