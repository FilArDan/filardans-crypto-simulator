/* ===== Компании и союзы для игрока: касса, заявки, завод и услуги, контракты ===== */
const { listCompanies, depositToCompany } = require('../game/companies');
const contracts = require('../game/contracts');
const production = require('../game/production');
const { listUnions } = require('../game/unions');
const { postEvent, notifyOwners } = require('../game/events');
const founding = require('../game/founding');
const { getAllPrices, emitPlayersUpdate } = require('../game/live');
const { auth, moneyRouter, companyAction } = require('./middleware');

const router = moneyRouter();

router.get('/companies', auth, async (req, res) => {
  try {
    const prices = await getAllPrices();
    res.json(await listCompanies(prices, req.session.username));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/company/deposit', auth, async (req, res) => {
  try {
    const { username } = req.session;
    const amount  = Number(req.body.amount);
    const company = await depositToCompany(username, req.body.ticker, amount);
    const io = req.app.get('io');
    await postEvent(io, `${username} внёс $${amount.toFixed(2)} в кассу ${company.name} (${company.ticker})`);
    await emitPlayersUpdate(io);
    res.json({ ok: true, cash: company.cash });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

router.get('/unions', auth, async (req, res) => {
  try {
    res.json(await listUnions(req.session.username));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── ЗАЯВКИ НА СОЗДАНИЕ КОМПАНИИ (game/founding.js) ────────────────────────────
router.get('/founding', auth, async (req, res) => {
  try { res.json(await founding.playerInfo(req.session.username)); }
  catch(e) { res.status(500).json({ error: e.message }); }
});
router.post('/founding/apply',  auth, companyAction(async req => { await founding.apply(req.session.username, req.body); }));
router.post('/founding/cancel', auth, companyAction(async req => { await founding.cancel(req.session.username); }));

router.post('/company/build', auth, companyAction(async req => {
  const { company, level, what } = await production.buildLevel(req.session.username, req.body.ticker);
  return `${company.name} (${company.ticker}) построила уровень ${level}: ${what}`;
}, '🏭'));

router.post('/company/producing', auth, companyAction(async req => {
  await production.setProducing(req.session.username, req.body.ticker, req.body.on === true);
}, '🏭'));

router.post('/company/price', auth, companyAction(async req => {
  await production.setServicePrice(req.session.username, req.body.ticker, req.body.price);
}));

router.post('/company/buy', auth, companyAction(async (req, io) => {
  const { company, coin, amount, cost } = await production.buyInput(req.session.username, req.body.ticker, req.body.coin, req.body.amount);
  io.emit('priceUpdate', await getAllPrices());
  return `${company.name} (${company.ticker}) взяла сырьё: ${Number(amount.toFixed(4))} ${coin} за $${cost.toFixed(2)}`;
}, '🏭'));

router.post('/company/sell', auth, companyAction(async (req, io) => {
  const { ticker, coin, amount } = req.body;
  const sold = await contracts.sellStock(req.session.username, ticker, coin, amount);
  io.emit('priceUpdate', await getAllPrices());
  return `${String(ticker).toUpperCase()} сбыла со склада ${Number(sold.amount.toFixed(4))} ${String(coin).toUpperCase()} за $${sold.proceeds.toFixed(2)}`;
}));

// ── КОНТРАКТЫ (game/contracts.js) ─────────────────────────────────────────────

router.get('/contracts', auth, async (req, res) => {
  try {
    res.json(await contracts.listContracts(req.session.username));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/contract/create', auth, companyAction(async req =>
  contracts.createdText(await contracts.createContract(req.body, req.session.username))));

router.post('/contract/take', auth, companyAction(async (req, io) => {
  const c = await contracts.takeContract(req.session.username, req.body.id, req.body.ticker);
  const text = `${c.executor} взяла контракт «${c.title}»`;
  await notifyOwners(io, [c.customer], `📜 ${text}`, '#/companies/contracts');
  return text;
}));

router.post('/contract/supply', auth, companyAction(async (req, io) => {
  const { contract, amount, cost } = await contracts.supplyContract(req.session.username, req.body.id, req.body.amount);
  if (cost > 0) io.emit('priceUpdate', await getAllPrices());
  if (contract.status === 'done') { await contracts.announce(io, contract); return; }
  return `${contract.executor} поставила ${Number(amount.toFixed(4))} ${contract.coin} по контракту «${contract.title}»`;
}));

router.post('/contract/submit', auth, companyAction(async req => {
  const c = await contracts.submitContract(req.session.username, req.body.id);
  return `${c.executor} сдала работу «${c.title}», ждёт решения администратора`;
}));

router.post('/contract/cancel', auth, companyAction(async (req, io) => {
  await contracts.announce(io, await contracts.withdrawContract(req.session.username, req.body.id), 'заказчик передумал');
}));

module.exports = router;
