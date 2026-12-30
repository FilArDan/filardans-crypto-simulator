/* ===== Свои токены: выпуск и доход создателя (правила — в game/tokens.js) ===== */
let tokenInfo = null; // ответ /api/tokens

async function loadTokens() {
  const res = await api('GET', '/api/tokens');
  if (res.error) return;
  tokenInfo = res;
  renderTokenBar();
  renderMarketNav();
  updateTokenHint();
  if (currentAsset) renderAssetHeader();
}

// Строка над списком на вкладке «Мемтокены»
function renderTokenBar() {
  const shown = !!tokenInfo && currentMarket === PLAYER_MARKET;
  document.getElementById('tokenBar').classList.toggle('hidden', !shown);
  if (!shown) return;
  const { enabled, blocked, count, limit, mine } = tokenInfo;
  const free = enabled && !blocked && count < limit;
  document.getElementById('tokenOpen').classList.toggle('hidden', !free);
  setHtml('tokenSummary', [
    `<span>Ваши токены: ${count} из ${limit}</span>`,
    ...mine.map(t => `<span><a class="asset-link" href="${escapeAttr(assetRoute(t.ticker))}">${escapeAttr(t.ticker)}</a> <span class="muted">принёс ${fmtRef(t.total)}, сегодня ${fmtRef(t.today)}</span></span>`),
    !enabled ? '<span class="muted">Выпуск сейчас закрыт</span>' : blocked ? '<span class="muted">Администратор запретил вам выпускать токены</span>' : '',
  ].join(''));
}

function updateTokenHint() {
  if (!tokenInfo) return;
  const { limits, minPay, maxPay, playerShare, botShare, dayCap } = tokenInfo;
  const field  = document.getElementById('tokenForm').elements;
  const supply = parseFloat(field.supply.value) || 0, paid = parseFloat(field.amount.value) || 0;
  const price  = supply > 0 ? paid / supply : 0;
  const wrong  = price < limits.minPrice || price > limits.maxPrice;
  field.amount.min = minPay;
  field.amount.max = maxPay;
  field.amount.placeholder = minPay;
  document.getElementById('tokenHint').textContent = price > 0
    ? `Цена одного токена: ${fmtRef(price, priceDecimals(price))}${wrong ? `, а должна быть от ${fmtRef(limits.minPrice)} до ${fmtRef(limits.maxPrice, 0)}` : ''}.`
    : `Заплатить можно от ${fmtRef(minPay, 0)} до ${fmtRef(maxPay, 0)}.`;
  document.getElementById('tokenHint').classList.toggle('dn', price > 0 && wrong);
  document.getElementById('tokenTerms').textContent =
    `Ещё вы получаете ${fmtAmount(playerShare)}% с чужих сделок игроков и ${fmtAmount(botShare)}% со сделок ботов, но не больше ${fmtRef(dayCap, 0)} в день. Деньги приходят раз в час.`;
  document.getElementById('tokenSubmit').textContent = paid > 0 ? `Выпустить за ${fmtRef(paid)}` : 'Выпустить токен';
}

document.getElementById('tokenOpen').addEventListener('click', () => {
  document.getElementById('tokenError').textContent = '';
  updateTokenHint();
  document.getElementById('tokenDialog').showModal();
});
document.getElementById('tokenForm').addEventListener('input', updateTokenHint);
document.getElementById('tokenForm').addEventListener('submit', async e => {
  e.preventDefault();
  const form = e.target, err = document.getElementById('tokenError'), btn = document.getElementById('tokenSubmit');
  err.textContent = '';
  if (!confirm(`Выпустить токен за ${fmtRef(form.elements.amount.value)}? Если сразу продать весь тираж бирже, вернётся примерно половина.`)) return;
  btn.disabled = true; // двойное нажатие не должно выпустить токен дважды
  try {
    const res = await api('POST', '/api/tokens/launch', Object.fromEntries(new FormData(form)));
    if (res.error) { err.textContent = res.error; return; }
    form.reset();
    document.getElementById('tokenDialog').close();
    await Promise.all([loadState(), loadTokens()]);
    navigate(assetRoute(res.ticker));
  } catch (_) { err.textContent = 'Нет связи с сервером'; } finally { btn.disabled = false; }
});

setInterval(() => { if (tokenInfo && isShown('tokenBar') && isShown('homeView')) loadTokens().catch(() => {}); }, 60_000);
