/* ===== Админка: компании, заявки, ресурсы, услуги и контракты ===== */
const { db, getAllCoins } = require('../../db');
const { cancelOrdersForCoin } = require('../../game/orders');
const { createCompany, updateCompany, listCompanies, adjustCompanyCash, closeCompany } = require('../../game/companies');
const contracts = require('../../game/contracts');
const autoContracts = require('../../game/autoContracts');
const production = require('../../game/production');
const services = require('../../game/services');
const { addCompanyUnionListing, removeCompanyUnionListing } = require('../../game/unions');
const amm = require('../../game/amm');
const { postAdminEvent, notify } = require('../../game/events');
const alerts = require('../../game/alerts');
const founding = require('../../game/founding');
const { getAllPrices, emitPlayersUpdate } = require('../../game/live');
const { auth, adminOnly, moneyRouter, companyAction } = require('../middleware');

const router = moneyRouter();

// ── АДМИН: компании ───────────────────────────────────────────────────────────
router.get('/admin/companies', auth, adminOnly, async (req, res) => {
  try {
    const prices = await getAllPrices();
    res.json(await listCompanies(prices));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/company/create', auth, adminOnly, async (req, res) => {
  try {
    const company = await createCompany(req.body);
    const allCoinsNew   = await getAllCoins();
    const updatedPrices = await getAllPrices();
    const io = req.app.get('io');
    await postAdminEvent(io, `Админ основал компанию: ${company.name} (${company.ticker}), владелец — ${company.ownerNation}`);
    io.emit('priceUpdate', updatedPrices);
    io.emit('coinsUpdated', { coins: allCoinsNew });
    await emitPlayersUpdate(io);
    res.json({ ok: true, company, coins: allCoinsNew, prices: updatedPrices });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.post('/admin/company/params', auth, adminOnly, async (req, res) => {
  try {
    const { ticker, revenuePerTick, ownerNation, icon, visibility } = req.body;
    const company = await updateCompany(ticker, { revenuePerTick, ownerNation, icon, visibility });
    const io = req.app.get('io');
    // После закрытия заявки на покупку остаются только у тех, у кого есть доступ
    if (visibility === 'private') {
      const { canTrade } = require('../../game/unions');
      await cancelOrdersForCoin(company.ticker, io, async o => o.side === 'sell' || (await canTrade(o.username, company.ticker)).ok);
    }
    await postAdminEvent(io, visibility === 'public'  ? `Админ открыл акции ${company.ticker} для всех`
          : visibility === 'private' ? `Админ закрыл акции ${company.ticker} для новых покупателей`
          : `Админ изменил параметры компании ${company.ticker}`);
    if (visibility != null) io.emit('coinsUpdated', { coins: await getAllCoins() });
    res.json({ ok: true, company });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.post('/admin/company/cash', auth, adminOnly, async (req, res) => {
  try {
    const { ticker, delta } = req.body;
    const company = await adjustCompanyCash(ticker, delta);
    await postAdminEvent(req.app.get('io'), `Админ ${delta > 0 ? 'внёс в кассу' : 'изъял из кассы'} ${company.ticker} $${Math.abs(delta).toFixed(2)}`);
    res.json({ ok: true, cash: company.cash });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.delete('/admin/company/:ticker', auth, adminOnly, async (req, res) => {
  try {
    const ticker = (req.params.ticker || '').toUpperCase();
    const io = req.app.get('io');
    if (!(await db.companies.findOne({ ticker }))) return res.status(404).json({ error: 'Компания не найдена' });
    // Акции из ордеров и пула DEX тоже участвуют в разделе кассы
    await cancelOrdersForCoin(ticker, io);
    if (await amm.getPool(ticker)) await amm.deletePool(ticker, { force: true });
    await contracts.releaseCompany(ticker, io); // залоги, награды и склад — в кассу до её раздела
    const shared = await closeCompany(ticker, io);
    await alerts.releaseCoin(ticker, io);
    const allCoinsNew   = await getAllCoins();
    const updatedPrices = await getAllPrices();
    await postAdminEvent(io, `Админ ликвидировал компанию: ${ticker}${shared > 0 ? `, касса $${shared.toFixed(2)} разделена между держателями` : ''}`);
    io.emit('priceUpdate', updatedPrices);
    io.emit('coinsUpdated', { coins: allCoinsNew });
    await emitPlayersUpdate(io);
    res.json({ ok: true, coins: allCoinsNew });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/company/listing', auth, adminOnly, async (req, res) => {
  try {
    const { ticker, unionCode, remove } = req.body;
    const company = remove
      ? await removeCompanyUnionListing(ticker, unionCode)
      : await addCompanyUnionListing(ticker, unionCode);
    const io = req.app.get('io');
    await postAdminEvent(io, remove
        ? `Админ снял компанию ${ticker} с биржи союза ${unionCode}`
        : `Админ вынес компанию ${ticker} на биржу союза ${unionCode}`);
    await emitPlayersUpdate(io);
    res.json({ ok: true, company });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.get('/admin/founding', auth, adminOnly, async (req, res) => {
  try { res.json({ settings: await founding.getSettings(), applications: await founding.listPending() }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});
router.post('/admin/founding/settings', auth, adminOnly, companyAction(async req => { await founding.setSettings(req.body); }));
router.post('/admin/founding/reject',   auth, adminOnly, companyAction(async (req, io) => {
  const a = await founding.reject(req.body.id, req.body.reason);
  await notify(io, a.username, `🏢 Заявка на компанию «${a.name}» отклонена${a.reason ? `: ${a.reason}` : ''}`, '#/companies');
}));
router.post('/admin/founding/approve',  auth, adminOnly, companyAction(async (req, io) => {
  const a = await founding.approve(req.body.id);
  await notify(io, a.username, `🏢 Заявка на компанию «${a.name}» одобрена`, `#/company/${a.ticker}`);
  io.emit('priceUpdate', await getAllPrices());
  io.emit('coinsUpdated', { coins: await getAllCoins() });
  await emitPlayersUpdate(io);
  return `${a.username} основал компанию «${a.name}» (${a.ticker})`;
}, '🏢'));

// ── РЕСУРСЫ И ПРОИЗВОДСТВО (game/production.js) ───────────────────────────────
router.get('/admin/resources', auth, adminOnly, async (req, res) => {
  try {
    res.json(await production.listResources());
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/resource/save', auth, adminOnly, companyAction(async (req, io) => {
  const { ticker, name, created, renamed } = await production.saveResource(req.body);
  io.emit('coinsUpdated', { coins: await getAllCoins() });
  if (renamed) return `Админ переименовал ресурс ${ticker}: теперь это ${name}`;
  if (!created) return `Админ изменил производство ${ticker}`;
  io.emit('priceUpdate', await getAllPrices());
  return `На рынке новый ресурс: ${name} (${ticker})`;
}, '🏭', postAdminEvent));

router.post('/admin/resource/expand', auth, adminOnly, companyAction(async (req, io) => {
  const { ticker, amount } = await production.expandVault(req.body.ticker, req.body.amount);
  io.emit('coinsUpdated', { coins: await getAllCoins() }); // сделки теперь двигают цену слабее
  return `Админ расширил хранилище ${ticker} на ${Number(amount.toFixed(4))}`;
}, '🏭', postAdminEvent));

router.post('/admin/company/resource', auth, adminOnly, companyAction(async req => {
  const { company: c, name } = await production.assignActivity(req.body.ticker, req.body.resource);
  return name ? `Админ назначил дело компании ${c.name} (${c.ticker}): ${name}` : `${c.name} (${c.ticker}) больше ничего не производит`;
}, '🏭', postAdminEvent));

router.get('/admin/services', auth, adminOnly, async (req, res) => {
  try {
    res.json(await services.listServices());
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/service/save', auth, adminOnly, companyAction(async req => {
  const { name, created } = await services.saveService(req.body);
  return `Админ ${created ? 'создал' : 'изменил'} услугу «${name}»`;
}, '🏭', postAdminEvent));

router.post('/admin/service/delete', auth, adminOnly, companyAction(async req =>
  `Админ удалил услугу «${(await services.deleteService(req.body.id)).name}»`, '🏭', postAdminEvent));

// ── АДМИН: контракты ──────────────────────────────────────────────────────────

router.get('/admin/contracts', auth, adminOnly, async (req, res) => {
  try {
    res.json(await contracts.listContracts());
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/admin/contracts/auto', auth, adminOnly, async (req, res) => {
  try { res.json(await autoContracts.describe()); }
  catch(e) { res.status(500).json({ error: e.message }); }
});
router.post('/admin/contracts/auto', auth, adminOnly, companyAction(async req => { await autoContracts.setSettings(req.body); }));

router.post('/admin/contract/create', auth, adminOnly, companyAction(async req =>
  contracts.createdText(await contracts.createContract(req.body))));

router.post('/admin/contract/resolve', auth, adminOnly, companyAction(async (req, io) => {
  await contracts.announce(io, await contracts.resolveContract(req.body.id, req.body.result), 'решение администратора');
}));

module.exports = router;
