require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { MongoStore } = require('connect-mongo');
const { db, initDb, closeDb, MONGODB_URI, MONGODB_DB_NAME } = require('./db');
const { tick } = require('./game/market');
const { withMoneyLock } = require('./game/lock');

const app = express();
const httpServer = http.createServer(app);
const io = new Server(httpServer, {
  // Чужая страница не должна открыть соединение от имени вошедшего игрока
  allowRequest: (req, cb) => cb(null, isSameOrigin(req)),
});

// Игровые события (кошельки, кредиты, сделки) получают только вошедшие игроки:
// остальные подключения не попадают в комнату и ничего не видят.
const PLAYERS_ROOM = 'players';
const ADMINS_ROOM  = 'admins';
const userRoom = username => `user:${username}`;
const broadcast = {
  emit:     (event, ...args) => io.to(PLAYERS_ROOM).emit(event, ...args),
  toAdmins: (event, ...args) => io.to(ADMINS_ROOM).emit(event, ...args),
  toUser:   (username, event, ...args) => io.to(userRoom(username)).emit(event, ...args),
};
app.set('io', broadcast);
// Кто из игроков сейчас держит игру открытой (админ не считается)
app.set('onlinePlayers', () => [...new Set([...io.sockets.sockets.values()]
  .map(s => s.request.session).filter(s => s?.role === 'player').map(s => s.username))]);

// Origin ставит сам браузер. Если его нет, это не запрос с чужой страницы.
function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

const isProduction = process.env.NODE_ENV === 'production';

// Сколько прокси (nginx, Railway) стоит перед приложением. От этого зависят
// secure-куки за HTTPS и настоящий IP клиента в req.ip. Без прокси — 0, иначе
// клиент мог бы подделать свой адрес заголовком X-Forwarded-For.
const behindProxy = isProduction || !!process.env.RAILWAY_ENVIRONMENT || !!process.env.RAILWAY_ENVIRONMENT_NAME;
const proxyHops = Number.parseInt(process.env.TRUST_PROXY ?? (behindProxy ? '1' : '0'), 10) || 0;
app.set('trust proxy', proxyHops);

// Секрет из репозитория известен всем, поэтому он приравнен к незаданному.
let sessionSecret = process.env.SECRET;
if (!sessionSecret || sessionSecret === 'crypto-dev-secret-2025') {
  sessionSecret = crypto.randomBytes(32).toString('hex');
  console.warn('⚠️  SECRET не задан в .env: использую случайный, после перезапуска всем придётся войти заново.');
}

// ── Разрешаем встраивание в iframe (нужно для Foundry-модуля) ─────────────────
app.use((req, res, next) => {
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', "frame-ancestors *;");
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
});

// ── Rate Limiter (без внешних зависимостей) ───────────────────────────────────
const WINDOW_MS   = 10_000;
const LIMIT_WRITE = 20;
const LIMIT_READ  = 60;
const counters    = new Map();

function getIp(req) {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

// Пишущими считаем только не-GET запросы: GET /api/orders и /api/loan/info — чтение
function isWriteRoute(req) {
  return req.method !== 'GET' && /^\/api\/(trade|loan|repay|transfer|orders)/.test(req.path);
}

function rateLimiter(req, res, next) {
  // Админка (одна доверенная учётная запись ГМа за сессией) не подлежит
  // IP-лимиту, придуманному против злоупотреблений игровыми эндпоинтами —
  // её дашборд легитимно шлёт пачки GET-запросов при каждом обновлении.
  if (req.session && req.session.role === 'admin') return next();

  const ip    = getIp(req);
  const limit = isWriteRoute(req) ? LIMIT_WRITE : LIMIT_READ;
  const now   = Date.now();
  let   entry = counters.get(ip);

  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + WINDOW_MS };
    counters.set(ip, entry);
  }

  entry.count++;

  if (entry.count > limit) {
    const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
    res.set('Retry-After', retryAfter);
    return res.status(429).json({
      error: `Слишком много запросов. Подожди ${retryAfter}с.`
    });
  }

  next();
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of counters) {
    if (now > entry.resetAt) counters.delete(ip);
  }
}, 30_000).unref();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ── Защита от NoSQL-инъекций ───────────────────────────────────────────────
// В проекте нет SQL (хранилище — MongoDB), поэтому классической SQL-инъекции
// тут просто неоткуда взяться. Но у NoSQL то же самое семейство атак
// работает иначе: везде, где значение из тела запроса или query-параметра
// напрямую попадает в фильтр вида db.users.findOne({ username }) — то есть
// почти во всех роутах — вместо обычной строки можно прислать объект с
// оператором NeDB/MongoDB, например {"username":{"$gt":""}}, и запрос
// внезапно начнёт матчить произвольную запись, а не сравнивать точное
// значение. Рекурсивно вырезаем любые ключи, начинающиеся на "$" (операторы)
// или содержащие "." (пути), из тела запроса и query-параметров — для
// обычных строк/чисел/массивов это не меняет ровным счётом ничего.
function stripInjectionOperators(value) {
  if (Array.isArray(value)) {
    value.forEach(stripInjectionOperators);
    return value;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (key.startsWith('$') || key.includes('.')) {
        delete value[key];
        continue;
      }
      stripInjectionOperators(value[key]);
    }
  }
  return value;
}
app.use((req, res, next) => {
  if (req.body)  stripInjectionOperators(req.body);
  if (req.query) stripInjectionOperators(req.query);
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

// ── Сессия ────────────────────────────────────────────────────────────────────
// Хранилище сессий — та же MongoDB, отдельная коллекция 'sessions'. Сессии
// эфемерны (maxAge 8ч), поэтому при переходе с NeDB на Mongo старые сессии
// намеренно не переносятся — игрокам достаточно один раз перелогиниться.
// sameSite:'none' + secure:true обязательны чтобы кука работала
// когда сайт открыт в iframe (Foundry).
const sessionMiddleware = session({
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  store: MongoStore.create({
    mongoUrl: MONGODB_URI,
    dbName: MONGODB_DB_NAME,
    collectionName: 'sessions',
    ttl: 8 * 60 * 60, // секунды, синхронизировано с cookie.maxAge ниже
  }),
  cookie: {
    maxAge: 8 * 60 * 60 * 1000,
    sameSite: isProduction ? 'none' : 'lax',  // 'none' нужен для iframe на prod
    secure:   isProduction,                    // secure обязателен при sameSite:'none'
  }
});
app.use(sessionMiddleware);

// ── Защита от CSRF ────────────────────────────────────────────────────────────
// Куки с sameSite:'none' браузер прикладывает и к запросам с чужих сайтов.
// Поэтому изменяющие запросы принимаем только со страниц самого приложения:
// браузер сам ставит Origin, и чужая страница подделать его не может. Внутри
// iframe (Foundry) Origin остаётся адресом приложения, так что модуль работает.
function sameOriginOnly(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const foreign = ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']);
  if (foreign || !isSameOrigin(req)) return res.status(403).json({ error: 'Запрос с чужого сайта отклонён' });
  next();
}
app.use('/api',  sameOriginOnly);
app.use('/auth', sameOriginOnly);

app.use('/api',  rateLimiter);
app.use('/auth', rateLimiter);

app.use('/auth', require('./routes/auth'));
app.use('/api',  require('./routes/game'));
app.use('/api',  require('./routes/profile'));
app.use('/api',  require('./routes/notifications'));

// ── Пауза ─────────────────────────────────────────────────────────────────────
let paused = false;
app.set('isPaused',   () => paused);
app.set('setPaused',  (val) => {
  paused = !!val;
  broadcast.emit('pauseChanged', { paused });
});

// Тик меняет деньги, поэтому ждёт своей очереди вместе с запросами. Если
// предыдущий ещё не закончился, новый пропускаем, чтобы они не копились.
let tickQueued = false;
const marketTick = () => {
  if (paused || tickQueued) return;
  tickQueued = true;
  withMoneyLock(() => tick(broadcast))
    .catch(err => console.error('Ошибка рыночного тика:', err))
    .finally(() => { tickQueued = false; });
};
app.set('marketTick', marketTick);

// Скорость тика переживает рестарт сервера — хранится в db.settings
// (единственный документ с _id 'tickSpeedMs'), читается один раз при
// старте после подключения к MongoDB (см. initDb().then() ниже) и
// перезаписывается при каждом изменении через админку.
const DEFAULT_TICK_SPEED_MS = 25000;
let tickSpeedMs  = DEFAULT_TICK_SPEED_MS;
let marketTimer  = null;

function startMarketTimer() {
  if (marketTimer) clearInterval(marketTimer);
  marketTimer = setInterval(marketTick, tickSpeedMs);
}

app.set('setTickSpeed', (ms) => {
  tickSpeedMs = ms;
  startMarketTimer();
  broadcast.emit('tickSpeedChanged', { ms: tickSpeedMs });
  db.settings
    .update({ _id: 'tickSpeedMs' }, { _id: 'tickSpeedMs', value: ms }, { upsert: true })
    .catch(err => console.error('Не удалось сохранить скорость тика:', err.message));
});
app.set('getTickSpeed', () => tickSpeedMs);

io.engine.use(sessionMiddleware);
io.on('connection', socket => {
  const sess = socket.request.session;
  if (!sess || !sess.username) return;
  socket.join([PLAYERS_ROOM, userRoom(sess.username)]);
  if (sess.role === 'admin') socket.join(ADMINS_ROOM);
  console.log('[socket] подключился:', socket.id);
  socket.emit('tickSpeedChanged', { ms: tickSpeedMs });
  socket.emit('pauseChanged', { paused });
});

const PORT = process.env.PORT || 3000;
initDb().then(async () => {
  const savedSpeed = await db.settings.findOne({ _id: 'tickSpeedMs' });
  if (savedSpeed && Number.isFinite(savedSpeed.value) && savedSpeed.value > 0) {
    tickSpeedMs = savedSpeed.value;
  }
  await require('./game/marketHistory').loadMarketHistory();
  startMarketTimer();

  // HOST=127.0.0.1 — принимать подключения только от nginx на этом же сервере
  httpServer.listen(PORT, process.env.HOST || undefined, () => {
    console.log('\n✅ Сервер запущен: http://localhost:' + PORT);
    console.log('   Игроки: http://localhost:' + PORT + '/');
    console.log('   Админ:  http://localhost:' + PORT + '/admin.html\n');
    console.log('   Для остановки: Ctrl+C в этом окне (дождись "данные сохранены")\n');
  });
}).catch(err => {
  console.error('Ошибка запуска:', err);
  process.exit(1); // чтобы systemd перезапустил сервер
});

// ── Корректная остановка ────────────────────────────────────────────────────
// Останавливаем тик и закрываем соединение с MongoDB после того, как http-
// сервер перестал принимать новые запросы, а не мгновенно убиваем процесс.
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n⏹️  ${signal} получен — останавливаю тик и завершаю текущие операции...`);
  clearInterval(marketTimer);
  io.close();
  httpServer.close(async () => {
    await require('./game/marketHistory').saveVolumes().catch(() => {});
    await closeDb().catch(() => {});
    console.log('✅ Сервер остановлен, соединение с MongoDB закрыто.');
  });
  // Подстраховка на случай, если что-то держит процесс живым дольше нормы
  setTimeout(() => {
    console.log('⌛ Таймаут остановки истёк — завершаю принудительно.');
    process.exit(0);
  }, 5000).unref();
}
process.on('SIGINT',  () => shutdown('SIGINT (Ctrl+C)'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGHUP',  () => shutdown('SIGHUP (закрытие терминала)'));
