# Orbitra

Браузерная игра — симулятор криптобиржи: токены, акции компаний игроков,
ресурсы, услуги, кредиты, боты. Node.js, Express, Socket.IO, MongoDB.

## Запуск

```
cp .env.example .env     # указать MONGODB_URI и SECRET
npm ci
npm start                # http://localhost:3000, админка — /admin.html
bash scripts/set-password.sh WARDEN   # сменить пароль админа
```

## Где что лежит

Правила игры — в `game/`, запросы из браузера — в `routes/`, экраны — в `public/`.
Данные (кошельки, цены, компании, настройки монет) хранятся в MongoDB, не в файлах.

| Раздел | Правила `game/` | Запросы `routes/` | Экран `public/js/player/` |
|---|---|---|---|
| Тик рынка | `market` | `admin/control` | |
| Цена: влияние сделок и комиссия, уровни | `pricing`, `levels` | `admin/coins` | |
| История, объёмы, статистика | `marketHistory`, `volume`, `marketStats` | `market` | `market`, `asset` |
| Токены игроков | `tokens` | `tokens`, `admin/coins` | `tokens` |
| Сделки и лимитные ордера | `orders`, `pricing` | `trade` | `trade` |
| DEX | `amm` | `dex`, `admin/dex` | `dex` |
| Кредиты, переводы, валюта игрока | `bank` | `bank`, `admin/players` | `bank` |
| Компании и заявки | `companies`, `founding` | `companies`, `admin/companies` | `companies`, `company` |
| Заводы, услуги, рецепты | `production`, `services`, `recipes` | `companies`, `admin/companies` | `company` |
| Контракты, заказы биржи | `contracts`, `autoContracts` | `companies`, `admin/companies` | `contracts` |
| Союзы и запреты | `unions` | `companies`, `admin/unions` | |
| Боты | `bots` | `admin/bots` | |
| Лента, уведомления, оповещения о цене | `events`, `alerts` | `notifications` | `notifications`, `home` |
| Вход, регистрация, профиль | `registration` | `auth`, `profile` | `main`, `profile` |

Общее:

- `server.js` — запуск, защита, сокеты, таймер тика; `db.js` — база и стартовые монеты.
- `game/live.js` — сводки для экранов: цены, список игроков, деньги биржи.
- `game/lock.js` — очередь денежных операций.
- `routes/index.js` — список разделов, `routes/middleware.js` — проверка входа и прав.
- `public/js/player/core.js` — состояние, деньги и числа; `nav.js` — адреса и вкладки;
  `main.js` — запуск и события сервера, подключается последним.
- `public/js/admin.js` — админка; `chart.js`, `treemap.js` — график и карта рынка.
- `public/js/i18n.js`, `lang-en.js` — перевод: исходные тексты на русском.

## О чём помнить

- Запрос, который меняет деньги или активы, создаётся через `moneyRouter()`: он
  ставит операции в очередь. Внутри `game/` замок не берут — игра зависнет.
- Новый раздел запросов нужно добавить в `routes/index.js`, новый файл экрана —
  в конец `public/index.html`, перед `main.js`.
- Комиссия меняется в одном месте: `TRADE_FEE` в `game/pricing.js`.
- Формулы цены и числа клиентов повторены в браузере для подсказок
  (`core.js`, `company.js`): меняя их на сервере, поменяйте и там.
- Каждый новый текст нужно перевести в `lang-en.js`.
