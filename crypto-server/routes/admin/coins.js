/* ===== Админка: монеты — настройки, выпуск, создание и удаление ===== */
const { db, COINS, COIN_META, getAllCoins, clearHoldings, EXCHANGE_USERNAME, EXCHANGE_CUSTOM_COIN_SUPPLY, DEFAULT_SPREAD, DEFAULT_LIQUIDITY, sanitizeIconUrl } = require('../../db');
const { cancelOrdersForCoin } = require('../../game/orders');
const contracts = require('../../game/contracts');
const { swingOf, levelOf, MAX_SWING } = require('../../game/levels');
const { postAdminEvent } = require('../../game/events');
const alerts = require('../../game/alerts');
const tokens = require('../../game/tokens');
const { getAllPrices } = require('../../game/live');
const { auth, adminOnly, moneyRouter, companyAction } = require('../middleware');

const router = moneyRouter();

// ── АДМИН: параметры монет ─────────────────────────────────────────────────────
router.get('/admin/coins', auth, adminOnly, async (req, res) => {
  try {
    const docs   = await db.prices.find({});
    const custom = await db.customCoins.find({});
    const customTickers = new Set(custom.map(c => c.ticker));
    const exchWallet = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
    const meta = {};
    docs.forEach(d => {
      const isBase = COINS.includes(d.coin);
      meta[d.coin] = {
        price:     d.price,
        basePrice: d.basePrice,
        vol:       d.vol,
        swing:     swingOf(d),
        level:     levelOf(d),
        drift:     d.drift,
        supply:    d.supply,
        spread:    d.spread > 0 ? d.spread : DEFAULT_SPREAD,
        liquidity: d.liquidity > 0 ? d.liquidity : DEFAULT_LIQUIDITY,
        icon:      d.icon || null,
        vaultRemaining:  d.vaultRemaining || 0,
        exchangeReserve: (exchWallet && exchWallet[d.coin]) || 0,
        isCustom:  customTickers.has(d.coin),
        isBase,
        playerToken: !!d.playerToken,
        creator:     d.creator || null,
        royalty:     d.royalty?.total || 0,
        name:  isBase ? (COIN_META[d.coin]?.name  || d.coin) : (custom.find(c => c.ticker === d.coin)?.name  || d.coin),
      };
    });
    res.json(meta);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/coin/params', auth, adminOnly, async (req, res) => {
  try {
    const { coin, vol, drift, supply, basePrice, spread, liquidity, swing, icon } = req.body;
    const allCoins = await getAllCoins();
    if (!allCoins.includes(coin)) return res.json({ error: 'Неизвестная монета' });
    const doc   = await db.prices.findOne({ coin });
    const patch = {};
    if (vol       != null) patch.vol       = Math.max(0.005, Math.min(0.30, parseFloat(vol)));
    if (drift     != null) patch.drift     = Math.max(-0.10, Math.min(0.10, parseFloat(drift)));
    if (basePrice != null) patch.basePrice = Math.max(0.0001, parseFloat(basePrice));
    if (spread    != null) patch.spread    = Math.max(0, Math.min(0.20, parseFloat(spread)));
    if (liquidity != null) patch.liquidity = Math.max(0.05, Math.min(20, parseFloat(liquidity)));
    if (swing     != null) patch.swing     = Math.max(0, Math.min(MAX_SWING, parseFloat(swing) || 0));
    if (icon      != null) patch.icon      = sanitizeIconUrl(icon);
    if (supply != null && parseFloat(supply) > 0) {
      const oldMcap   = doc.price * (doc.supply || 1);
      const newSupply = parseFloat(supply);
      patch.supply = newSupply;
      patch.price  = Math.max(0.0001, oldMcap / newSupply);
    }
    await db.prices.update({ coin }, { $set: patch });

    // Если supply (max supply) уменьшили — хранилище + резерв биржи не
    // должны остаться больше нового supply, иначе биржа сможет продать
    // монет сверх заявленного максимума. Сначала подрезаем хранилище (это
    // просто невыпущенный запас, ничей баланс не трогает), и только если
    // этого не хватило — подрезаем сам резерв биржи.
    if (patch.supply != null) {
      const curVault = doc.vaultRemaining || 0;
      let newVault = curVault;
      if (curVault > patch.supply) {
        newVault = patch.supply;
        await db.prices.update({ coin }, { $set: { vaultRemaining: newVault } });
      }
      const exch = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
      const curReserve = (exch && exch[coin]) || 0;
      const maxReserve = Math.max(0, patch.supply - newVault);
      if (curReserve > maxReserve) {
        await db.wallets.update({ username: EXCHANGE_USERNAME }, { $set: { [coin]: maxReserve } });
      }
    }
    const updatedPrices = await getAllPrices();
    const parts = [];
    if (patch.vol       != null) parts.push(`vol=${(patch.vol*100).toFixed(1)}%`);
    if (patch.drift     != null) parts.push(`drift=${patch.drift>=0?'+':''}${(patch.drift*100).toFixed(1)}%`);
    if (patch.supply    != null) parts.push(`supply=${patch.supply.toLocaleString('ru')}`);
    if (patch.spread    != null) parts.push(`спред=±${(patch.spread*100).toFixed(2)}%`);
    if (patch.liquidity != null) parts.push(`ликвидность=×${patch.liquidity}`);
    if (patch.swing     != null) parts.push(`размах уровня=${(patch.swing*100).toFixed(0)}%`);
    if (patch.basePrice != null) parts.push(`базовая цена=$${patch.basePrice}`);
    const io = req.app.get('io');
    await postAdminEvent(io, `Админ изменил параметры ${coin}${parts.length ? `: ${parts.join(', ')}` : ''}`);
    io.emit('priceUpdate', updatedPrices);
    res.json({ ok: true, prices: updatedPrices });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Выпуск монет из хранилища (vaultRemaining) на резерв биржи — чтобы ГМ мог
// разогреть застоявшуюся торговлю, не пересоздавая актив и не трогая
// чужие балансы вручную. Не имеет отношения к supply (max supply) — просто
// перекладывает уже учтённый в нём запас из "не выпущено" в "продаётся".
router.post('/admin/coin/release-vault', auth, adminOnly, async (req, res) => {
  try {
    const coin   = String(req.body.coin || '').toUpperCase();
    const amount = parseFloat(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0) return res.json({ error: 'Укажи количество больше нуля' });

    const doc = await db.prices.findOne({ coin });
    if (!doc) return res.json({ error: 'Неизвестная монета' });
    const vaultRemaining = doc.vaultRemaining || 0;
    if (amount > vaultRemaining) {
      return res.json({ error: `В хранилище только ${vaultRemaining.toLocaleString('ru')} ${coin}` });
    }

    await db.prices.update({ coin }, { $inc: { vaultRemaining: -amount } });
    await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { [coin]: amount } });

    const io = req.app.get('io');
    await postAdminEvent(io, `Админ выпустил из хранилища на биржу: ${amount.toLocaleString('ru')} ${coin}`);
    res.json({ ok: true, vaultRemaining: vaultRemaining - amount });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Обратная операция: снять монеты с резерва биржи обратно в хранилище —
// сузить доступный флоат, если ГМ решил, что торговля стала слишком лёгкой.
// Можно отозвать только то, что физически ещё лежит на бирже нераспроданным
// (exchangeReserve) — то, что уже купили игроки/боты, не трогаем.
router.post('/admin/coin/recall-vault', auth, adminOnly, async (req, res) => {
  try {
    const coin   = String(req.body.coin || '').toUpperCase();
    const amount = parseFloat(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0) return res.json({ error: 'Укажи количество больше нуля' });

    const doc = await db.prices.findOne({ coin });
    if (!doc) return res.json({ error: 'Неизвестная монета' });

    const exch = await db.wallets.findOne({ username: EXCHANGE_USERNAME });
    const exchangeReserve = (exch && exch[coin]) || 0;
    if (amount > exchangeReserve) {
      return res.json({ error: `На бирже нераспроданными сейчас только ${exchangeReserve.toLocaleString('ru')} ${coin}` });
    }

    await db.wallets.update({ username: EXCHANGE_USERNAME }, { $inc: { [coin]: -amount } });
    await db.prices.update({ coin }, { $inc: { vaultRemaining: amount } });

    const io = req.app.get('io');
    await postAdminEvent(io, `Админ отозвал с биржи в хранилище: ${amount.toLocaleString('ru')} ${coin}`);
    res.json({ ok: true, vaultRemaining: (doc.vaultRemaining || 0) + amount });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/coin/create', auth, adminOnly, async (req, res) => {
  try {
    let { ticker, name, price, vol, drift, supply, icon } = req.body;
    ticker = (ticker || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    if (!ticker || ticker.length < 1) return res.json({ error: 'Укажи тикер (1–8 букв/цифр)' });
    const allCoins = await getAllCoins();
    if (allCoins.includes(ticker)) return res.json({ error: `Монета ${ticker} уже существует` });
    const isBase = COINS.includes(ticker);
    const baseMeta = isBase ? COIN_META[ticker] : null;
    const startPrice  = Math.max(0.0001, parseFloat(price)  || (baseMeta?.basePrice ?? 1));
    const startVol    = Math.max(0.005, Math.min(0.30, parseFloat(vol) || (baseMeta?.vol ?? 0.05)));
    const startDrift  = Math.max(-0.10, Math.min(0.10, parseFloat(drift) || 0));
    const startSupply = Math.max(1, parseFloat(supply) || (baseMeta?.supply ?? 1000000));
    const coinName    = name  || (baseMeta?.name  ?? ticker);
    const startIcon   = sanitizeIconUrl(icon);

    // Выдаём бирже начальный запас новой монеты — не больше заявленного
    // supply (иначе биржа может продать игрокам больше монет, чем вообще
    // существует: баг, из-за которого при supply=50 удавалось скупить
    // сотни штук — резерв биржи раньше не зависел от supply вообще). Остаток
    // оседает в хранилище — ГМ сможет позже довыпустить его на биржу через
    // /admin/coin/release-vault, если торговля застоится.
    const exchangeReserve = Math.min(startSupply, EXCHANGE_CUSTOM_COIN_SUPPLY);
    const vaultRemaining  = startSupply - exchangeReserve;

    await db.prices.insert({
      coin: ticker, price: startPrice, basePrice: startPrice, vol: startVol, drift: startDrift,
      supply: startSupply, icon: startIcon, vaultRemaining,
    });
    await clearHoldings(ticker);
    if (!isBase) await db.customCoins.insert({ ticker, name: coinName, createdAt: Date.now() });
    await db.wallets.update({ username: EXCHANGE_USERNAME }, { $set: { [ticker]: exchangeReserve } });

    // Записываем первую точку в историю цен
    await db.priceHistory.insert({ coin: ticker, price: startPrice, ts: Date.now() });

    const allCoinsNew   = await getAllCoins();
    const updatedPrices = await getAllPrices();
    const io = req.app.get('io');
    await postAdminEvent(io, `Админ создал монету: ${ticker} (${coinName}), цена $${startPrice}`);
    io.emit('priceUpdate', updatedPrices);
    io.emit('coinsUpdated', { coins: allCoinsNew });
    res.json({ ok: true, ticker, coins: allCoinsNew, prices: updatedPrices });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Токены игроков (game/tokens.js) ──────────────────────────────────────────
router.get('/admin/tokens', auth, adminOnly, async (req, res) => {
  try { res.json(await tokens.describe()); }
  catch(e) { res.status(500).json({ error: e.message }); }
});
router.post('/admin/tokens/settings', auth, adminOnly, companyAction(async req => { await tokens.setSettings(req.body); }));
router.post('/admin/tokens/block', auth, adminOnly, companyAction(async req => {
  const { username, blocked } = req.body;
  await tokens.setBlocked(String(username), blocked);
  return `Админ ${blocked ? 'запретил' : 'разрешил'} игроку ${username} выпускать токены`;
}, '🪙', postAdminEvent));

// Снимает ордера, выкупает монету у всех держателей по рыночной цене и удаляет
// её из db.prices. Для компаний не годится: их держатели получают кассу
// (см. closeCompany в game/companies.js).
// fundingAccount — чей кошелёк финансирует выкуп (обычно EXCHANGE, но для
// союзного токена это резерв самого союза).
async function buybackAndRemoveAsset(ticker, io, fundingAccount = EXCHANGE_USERNAME) {
  const priceDoc = await db.prices.findOne({ coin: ticker });
  if (!priceDoc) return false;
  const curPrice = priceDoc.price || 0;
  // Снимаем лимитные ордера по монете — резервы возвращаются игрокам до выкупа
  await cancelOrdersForCoin(ticker, io);
  await tokens.releaseCoin(ticker, io);
  await contracts.releaseCoin(ticker, curPrice, io);
  await alerts.releaseCoin(ticker, io);
  const wallets = await db.wallets.find({ username: { $ne: fundingAccount } });
  for (const w of wallets) {
    const holding = w[ticker] || 0;
    if (holding > 0 && curPrice > 0) {
      // Выкупаем монеты у игроков за USD биржи/резерва
      await db.wallets.update({ _id: w._id }, { $inc: { usd: holding * curPrice }, $set: { [ticker]: 0 } });
      await db.wallets.update({ username: fundingAccount }, { $inc: { usd: -(holding * curPrice) }, $set: { [ticker]: 0 } });
    }
  }
  // У ботов — на тех же условиях
  for (const bot of await db.bots.find({ [`held.${ticker}`]: { $gt: 0 } })) {
    const payout = bot.held[ticker] * curPrice;
    await db.bots.update({ _id: bot._id }, { $inc: { usd: payout } });
    await db.wallets.update({ username: fundingAccount }, { $inc: { usd: -payout } });
  }
  await clearHoldings(ticker);
  await db.prices.remove({ coin: ticker }, {});
  await db.customCoins.remove({ ticker }, {});
  // История цен (db.priceHistory) сознательно НЕ трогается — она никогда не
  // удаляется, даже при удалении самого актива. Если тикер потом создадут
  // заново, его старый график никуда не денется.
  return true;
}

router.delete('/admin/coin/:ticker', auth, adminOnly, async (req, res) => {
  try {
    const ticker = (req.params.ticker || '').toUpperCase();
    const io = req.app.get('io');
    // Иначе касса компании пропала бы вместе с тикером
    if (await db.companies.findOne({ ticker }))
      return res.status(400).json({ error: `${ticker} — компания, ликвидируй её в разделе «Компании»` });
    const removed = await buybackAndRemoveAsset(ticker, io);
    if (!removed) return res.status(404).json({ error: 'Монета не найдена' });
    const allCoinsNew   = await getAllCoins();
    const updatedPrices = await getAllPrices();
    await postAdminEvent(io, `Админ удалил монету: ${ticker}`);
    io.emit('priceUpdate', updatedPrices);
    io.emit('coinsUpdated', { coins: allCoinsNew });
    res.json({ ok: true, coins: allCoinsNew });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// удалении самой монеты (см. buybackAndRemoveAsset выше), ни вручную из
// админки: соответствующие эндпоинты очистки истории убраны намеренно.

module.exports = router;
