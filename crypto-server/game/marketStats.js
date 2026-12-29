const { db, EXCHANGE_USERNAME, COIN_META } = require('../db');
const { priceHistory } = require('./bots');
const { getVolume } = require('./volume');
const { changeOver, volume24, range24, HOUR_MS, DAY_MS } = require('./marketHistory');

// Сводка для сортировки/отображения в списке активов: изменение цены за
// последний тик и за последние 10 тиков, Market Cap и Circulating supply
// (прямо из db.prices) и объём торгов за последние 10 тиков (game/volume.js).
//
// Вынесено из routes/game.js в отдельный модуль, чтобы им мог пользоваться
// и market.js#tick() — раньше Δ1/Δ10 обновлялись только при вызове /api/state
// (по клику игрока), а не каждый тик, поэтому на экране они «зависали» между
// действиями игрока, хотя сама цена (через сокет priceUpdate) обновлялась
// исправно.
//
// Δ1/Δ10 читаются из уже существующего in-memory кэша последних тиковых
// цен (game/bots.js#priceHistory — тот же, которым пользуются сами боты для
// своих скользящих средних, обновляется ровно раз за тик в market.js#tick()).
// РАНЬШЕ здесь был db.priceHistory.find({coin}).sort({ts:-1}).limit(11) —
// при разработке казалось безобидным, но на реальной базе (814k+ записей
// истории цен, накопленных за долгую игру) это полное сканирование+сортировка
// в JS на каждый /api/state, умноженное на число монет — легло сервером на
// ~3-4с каждые несколько секунд. Кэш в памяти убирает обращение к БД для
// этой метрики вовсе.
// Человекочитаемое имя актива (для подписи рядом с тикером в UI) — берём из
// того же источника, что и остальная часть проекта: COIN_META для базовых
// монет, db.customCoins/db.companies для всего остального. Раньше это имя
// клиенту вообще не приходило (только для компаний, отдельным полем) —
// у BTC/ETH/... на странице актива рядом с тикером не было подписи вовсе.
async function getAssetNames() {
  const [custom, companies] = await Promise.all([
    db.customCoins.find({}),
    db.companies.find({}),
  ]);
  const names = {};
  for (const [ticker, meta] of Object.entries(COIN_META)) names[ticker] = meta.name;
  custom.forEach(c => { names[c.ticker] = c.name; });
  companies.forEach(c => { names[c.ticker] = c.name; });
  return names;
}

async function getMarketStats() {
  const [docs, wallets, bots, names] = await Promise.all([
    db.prices.find({}),
    db.wallets.find({}),
    db.bots.find({}),
    getAssetNames(),
  ]);
  const exchWallet = wallets.find(w => w.username === EXCHANGE_USERNAME);
  const owners = [
    ...wallets.filter(w => w !== exchWallet && !w.username.startsWith('UNION_')),
    ...bots.map(b => b.held || {}),
  ];
  const stats = {};
  for (const d of docs) {
    const hist = priceHistory[d.coin] || []; // цены за последние тики, от старых к новым
    const n    = hist.length;
    const cur    = n > 0 ? hist[n - 1] : null;
    const prev1  = n > 1 ? hist[n - 2] : null;
    const prev10 = n > 1 ? hist[Math.max(0, n - 11)] : null;
    // circulating = max supply минус то, что ещё осело в хранилище и никогда
    // не попадало на биржу/к игрокам (см. /admin/coin/release-vault) —
    // честная цифра "в обращении", а не голый max supply. Market Cap теперь
    // считается от неё, как на реальных крипто-трекерах.
    const maxSupply   = d.supply || 0;
    const circulating = Math.max(0, maxSupply - (d.vaultRemaining || 0));
    const day = range24(d.coin, d.price);
    stats[d.coin] = {
      name:        names[d.coin] || null,
      supply:      maxSupply,
      circulating,
      // Сколько актива реально можно купить прямо сейчас — фактический
      // резерв биржи (не путать с circulating/max supply, см. запрос
      // игроков: "показать сколько валюты можно купить в принципе").
      exchangeReserve: (exchWallet && exchWallet[d.coin]) || 0,
      marketCap:   circulating * d.price,
      change1:     (cur != null && prev1  > 0) ? (cur - prev1)  / prev1  * 100 : null,
      change10:    (cur != null && prev10 > 0 && n >= 3) ? (cur - prev10) / prev10 * 100 : null,
      volume10:    getVolume(d.coin),
      change1h:    changeOver(d.coin, HOUR_MS, d.price),
      change24h:   changeOver(d.coin, DAY_MS, d.price),
      volume24:    volume24(d.coin),
      high24:      day.high,
      low24:       day.low,
      holders:     owners.filter(o => o[d.coin] > 0).length,
      icon:        d.icon || null,
    };
  }
  return stats;
}

module.exports = { getMarketStats };
