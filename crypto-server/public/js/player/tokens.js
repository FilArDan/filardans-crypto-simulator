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

// Строка над списком на вкладке «Токены игроков»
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
  const { limits, nextFee, playerShare, botShare, dayCap } = tokenInfo;
  const field = document.getElementById('tokenForm').elements;
  const cap   = (parseFloat(field.price.value) || 0) * (parseFloat(field.supply.value) || 0);
  const wrong = cap < limits.minCap || cap > limits.maxCap;
  document.getElementById('tokenHint').textContent = cap > 0
    ? `Капитализация ${fmtRef(cap, 0)}${wrong ? `, а должна быть от ${fmtRef(limits.minCap, 0)} до ${fmtRef(limits.maxCap, 0)}` : ''}.`
    : `Цена, умноженная на тираж, должна быть от ${fmtRef(limits.minCap, 0)} до ${fmtRef(limits.maxCap, 0)}.`;
  document.getElementById('tokenHint').classList.toggle('dn', cap > 0 && wrong);
  document.getElementById('tokenTerms').textContent =
    `Вы получаете ${fmtAmount(playerShare)}% с чужих сделок игроков и ${fmtAmount(botShare)}% со сделок ботов, но не больше ${fmtRef(dayCap, 0)} в день. Деньги приходят раз в час.`;
  document.getElementById('tokenSubmit').textContent = `Выпустить за ${fmtRef(nextFee, 0)}`;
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
  btn.disabled = true; // двойное нажатие не должно списать сбор дважды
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
