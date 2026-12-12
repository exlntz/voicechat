// ===================== Voice Lobby: standalone Node.js backend (без Cloudflare) =====================
// Запускается напрямую на VPS через PM2. Хранилище — встроенный node:sqlite (файл на диске).
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { serveStatic } from '@hono/node-server/serve-static'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { AccessToken, RoomServiceClient, TrackSource } from 'livekit-server-sdk'
import { DatabaseSync } from 'node:sqlite'
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve, sep } from 'node:path'
import { readFile, stat, appendFile, rename } from 'node:fs/promises'
import { totalmem, freemem, loadavg, cpus } from 'node:os'
import { initSocialSchema, USERNAME_RE as SOCIAL_USERNAME_RE, USERNAME_HINT, publicUser } from './social/db.js'
import { createHub } from './social/events.js'
import { registerFriendRoutes } from './social/friends.js'
import { registerChatRoutes } from './social/chats.js'
import { registerProfileRoutes } from './social/profile.js'
import { registerMediaRoutes } from './social/media.js'
import { registerContactRoutes } from './social/contacts.js'
import { createPush } from './social/push.js'

const scrypt = promisify(scryptCb)

const __dirname = dirname(fileURLToPath(import.meta.url))

// ---------- Конфигурация из окружения ----------
const PORT = Number(process.env.PORT || 3001)
const LIVEKIT_URL = process.env.LIVEKIT_URL // wss://livekit.185.199.199.114.nip.io
const LIVEKIT_HTTP_URL = process.env.LIVEKIT_HTTP_URL // https://livekit.185.199.199.114.nip.io
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET
const DB_PATH = process.env.DB_PATH || join(__dirname, '..', 'data', 'rooms.sqlite')
// Необязательный токен для эндпоинта метрик (GET /api/metrics?token=...). Нужен, чтобы можно
// было снимать потребление памяти curl'ом/мониторингом без cookie-сессии. Если переменная не
// задана - эндпоинт доступен только авторизованному пользователю, как и остальные /api/*.
const METRICS_TOKEN = process.env.METRICS_TOKEN || ''

if (!LIVEKIT_URL || !LIVEKIT_HTTP_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
  console.error('Missing required env vars: LIVEKIT_URL, LIVEKIT_HTTP_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET')
  process.exit(1)
}

// ---------- SQLite (встроенный в Node.js, без нативных зависимостей) ----------
const db = new DatabaseSync(DB_PATH)
db.exec('CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, last_active DATETIME DEFAULT CURRENT_TIMESTAMP)')
// Миграция: добавляем колонки создателя комнаты (может уже существовать в старой БД - игнорируем ошибку)
try { db.exec('ALTER TABLE rooms ADD COLUMN creator_identity TEXT') } catch {}
try { db.exec('ALTER TABLE rooms ADD COLUMN host_secret TEXT') } catch {}

// ---------- Система пользователей (регистрация/вход) ----------
// Простая собственная реализация без внешних зависимостей: пароли хешируются scrypt'ом (встроен в
// node:crypto) со случайной солью на каждого пользователя, сессии - случайный токен в httpOnly-cookie,
// сама сессия хранится в SQLite (а не JWT), чтобы можно было мгновенно "убить" сессию через logout.
db.exec(`CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`)
// Миграция: отображаемое имя (может быть на любом языке, включая кириллицу) отдельно от
// юзернейма (который используется для входа/будущего добавления в друзья и должен быть
// только латиница+цифры+_/-). У пользователей, зарегистрированных до этого поля, display_name
// будет NULL - в таком случае на бэкенде подставляем username как фолбэк (см. ниже).
try { db.exec('ALTER TABLE users ADD COLUMN display_name TEXT') } catch {}
db.exec(`CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL
)`)
// Друзья, лички, сообщения (см. src/social/db.js)
initSocialSchema(db)

const SESSION_COOKIE = 'zvonki_session'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 дней
// Юзернейм - технический идентификатор для входа (и в будущем - добавления в друзья), поэтому
// строго ASCII: латинские буквы, цифры, _ и -. Отображаемое имя (display_name) - отдельное поле,
// его пользователь видит везде в интерфейсе (тайлы участников, юзербар), и оно может быть на
// любом языке, включая кириллицу (та же логика разрешённых символов, что раньше была у логина).
// Юзернейм начинается с буквы (правило и миграция старых — в social/db.js)
const USERNAME_RE = SOCIAL_USERNAME_RE
const DISPLAY_NAME_RE = /^[\p{L}\p{N}_\- ]{1,40}$/u

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex')
  const hash = (await scrypt(password, salt, 64)).toString('hex')
  return { hash, salt }
}

async function verifyPassword(password, hash, salt) {
  const hashBuf = Buffer.from(hash, 'hex')
  const testBuf = await scrypt(password, salt, 64)
  if (hashBuf.length !== testBuf.length) return false
  return timingSafeEqual(hashBuf, testBuf)
}

function createSession(userId) {
  const token = randomBytes(32).toString('hex')
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString()
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, userId, expiresAt)
  return token
}

function getUserByToken(token) {
  if (!token) return null
  const row = db.prepare(
    'SELECT u.id as id, u.username as username, u.display_name as display_name, u.avatar_file as avatar_file, u.banner_file as banner_file, u.banner_kind as banner_kind, u.banner_crop as banner_crop, s.expires_at as expiresAt FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?'
  ).get(token)
  if (!row) return null
  if (new Date(row.expiresAt).getTime() < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token)
    return null
  }
  // У пользователей, зарегистрированных до появления display_name, поле будет NULL - подставляем username
  return publicUser(row)
}

function setSessionCookie(c, token) {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000)
  })
}

// Требует авторизации - навешивается на все /api/* маршруты, кроме /api/auth/*
async function requireAuth(c, next) {
  const token = getCookie(c, SESSION_COOKIE)
  const user = getUserByToken(token)
  if (!user) return c.json({ error: 'unauthenticated', message: 'Требуется авторизация' }, 401)
  c.set('user', user)
  await next()
}

const app = new Hono()

app.use('/api/*', cors())
// Все /api/* маршруты требуют авторизации, КРОМЕ /api/auth/* (иначе войти было бы невозможно)
// Вход в звонок по ссылке — без регистрации: гостю открыт только сам звонок (вход в комнату
// и её служебные запросы во время звонка), всё остальное по-прежнему требует аккаунт
const GUEST_PATH = /^\/api\/(join|call-stats|rooms\/[a-z0-9]+(\/kick|\/screen-shares(\/reconcile)?)?)$/i
async function optionalAuth(c, next) {
  c.set('user', getUserByToken(getCookie(c, SESSION_COOKIE)) || null)
  await next()
}
app.use('/api/*', (c, next) => {
  if (c.req.path.startsWith('/api/auth/')) return next()
  if (GUEST_PATH.test(c.req.path)) return optionalAuth(c, next)
  // Метрики: либо обычная сессия, либо служебный токен (мониторинг/curl с самого VPS)
  if (c.req.path === '/api/metrics' && METRICS_TOKEN && c.req.query('token') === METRICS_TOKEN) return next()
  return requireAuth(c, next)
})
// Статика фронтенда (HTML отдаём вручную ниже, а /static/* — файлы напрямую)
// Скрипты и стили: браузер обязан сверяться с сервером (no-cache + ETag), иначе Safari на
// iPhone неделями держал старые файлы после выкладки. Не изменился файл — ответ 304 без тела.
const PUBLIC_ROOT = resolve(__dirname, '..', 'public')
app.use('/static/*', async (c, next) => {
  const path = c.req.path
  if (!/\.(js|css|svg|webmanifest)$/.test(path)) return next()
  const file = resolve(PUBLIC_ROOT, '.' + decodeURIComponent(path))
  if (!file.startsWith(PUBLIC_ROOT + sep)) return next()
  let st
  try { st = await stat(file) } catch { return next() }
  const tag = `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`
  if (c.req.header('if-none-match') === tag) return c.body(null, 304, { ETag: tag, 'Cache-Control': 'no-cache' })
  await next()
  if (c.res.status === 200) { c.header('ETag', tag); c.header('Cache-Control', 'no-cache') }
})
app.use('/static/*', serveStatic({ root: join(__dirname, '..', 'public') }))
// Иконки сайта: браузеры и iOS запрашивают их из корня, сами файлы лежат в public/static
app.get('/favicon.ico', serveStatic({ root: join(__dirname, '..', 'public', 'static') }))
// Сайт как приложение (экран «Домой» iPhone / установка на Android и ПК): описание и сервис-воркер
// для push. Воркер отдаётся с корня сайта, чтобы управлять всеми страницами, и без кэша —
// иначе браузер долго держал бы старую версию.
app.get('/manifest.webmanifest', async (c) => {
  const body = await readFile(join(__dirname, '..', 'public', 'static', 'manifest.webmanifest'), 'utf8')
  return c.body(body, 200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' })
})
app.get('/sw.js', async (c) => {
  const body = await readFile(join(__dirname, '..', 'public', 'static', 'sw.js'), 'utf8')
  return c.body(body, 200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' })
})
app.get('/apple-touch-icon.png', serveStatic({ root: join(__dirname, '..', 'public', 'static') }))

// ---------- Константы бизнес-правил ----------
const MAX_PARTICIPANTS = 5
const MAX_SCREEN_SHARES = 2

// ---------- Хелперы ----------
function randomId(len = 8) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = randomBytes(len)
  let out = ''
  for (let i = 0; i < len; i++) out += chars[bytes[i] % chars.length]
  return out
}

function sanitizeName(input, fallbackPrefix) {
  // ВАЖНО ("баг: русские ники не отображаются"): \w в JS regex матчит ТОЛЬКО ASCII-буквы [A-Za-z0-9_],
  // поэтому старый /[^\w\- ]/g вырезал вообще все кириллические символы из имени - "Иван" превращался
  // в пустую строку и заменялся на "Гость-XXXX". Явно разрешаем диапазон кириллицы (а также латиницу
  // с диакритикой \u00C0-\u017F на всякий случай) в дополнение к \w.
  const cleaned = (input || '').trim().slice(0, 40).replace(/[^\w\u0400-\u04FF\u00C0-\u017F\- ]/g, '')
  return cleaned || `${fallbackPrefix}-${randomId(4)}`
}

const svc = new RoomServiceClient(LIVEKIT_HTTP_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET)

// ---------- Друзья и чаты (src/social/*) ----------
// hub — реалтайм-события (SSE) и присутствие «в сети / в звонке»
const hub = createHub(db)
// Комната для звонка из чата: создаётся заранее, звонящий становится её создателем по hostSecret
function createCallRoom() {
  let roomCode = randomId(6)
  while (db.prepare('SELECT 1 FROM rooms WHERE code = ?').get(roomCode)) roomCode = randomId(6)
  const hostSecret = randomId(20)
  db.prepare('INSERT INTO rooms (code, host_secret) VALUES (?, ?)').run(roomCode, hostSecret)
  return { roomCode, hostSecret }
}
// Push-уведомления тем, кого нет на сайте (iPhone с экрана «Домой», Android, ПК)
const push = createPush({ db, hub })
push.mount(app)
const friends = registerFriendRoutes(app, { db, hub, push })
const profile = registerProfileRoutes(app, { db, hub })
// Файлы (вложения, аватарки, фоны) лежат рядом с базой: data/uploads/
const media = registerMediaRoutes(app, { db, dataDir: dirname(DB_PATH), profile })
const chats = registerChatRoutes(app, { db, hub, friends, media, push, createCallRoom })
registerContactRoutes(app, { db, hub })
hub.mount(app)

// ---------- API: регистрация ----------
app.post('/api/auth/register', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  // «@» перед юзернеймом только для глаз: в базе юзернейм хранится без него
  const username = (body.username || '').trim().replace(/^@+/, '')
  // displayName необязателен - если не передан (или пуст), используем username как отображаемое имя
  const displayName = (body.displayName || '').trim() || username
  const password = typeof body.password === 'string' ? body.password : ''

  if (!USERNAME_RE.test(username)) {
    return c.json({ error: 'invalid_username', message: 'Юзернейм: ' + USERNAME_HINT }, 400)
  }
  if (!DISPLAY_NAME_RE.test(displayName)) {
    return c.json({ error: 'invalid_display_name', message: 'Имя: 1-40 символов (буквы любого языка, цифры, пробел, _/-)' }, 400)
  }
  if (password.length < 6 || password.length > 100) {
    return c.json({ error: 'invalid_password', message: 'Пароль должен быть от 6 до 100 символов' }, 400)
  }

  const usernameLower = username.toLowerCase()
  const existing = db.prepare('SELECT id FROM users WHERE username_lower = ?').get(usernameLower)
  if (existing) {
    return c.json({ error: 'username_taken', message: 'Этот юзернейм уже занят' }, 409)
  }

  const { hash, salt } = await hashPassword(password)
  let userId
  try {
    const info = db.prepare(
      'INSERT INTO users (username, username_lower, display_name, password_hash, password_salt) VALUES (?, ?, ?, ?, ?)'
    ).run(username, usernameLower, displayName, hash, salt)
    userId = info.lastInsertRowid
  } catch {
    return c.json({ error: 'username_taken', message: 'Этот юзернейм уже занят' }, 409)
  }

  const token = createSession(userId)
  setSessionCookie(c, token)
  return c.json({ user: { id: userId, username, displayName } })
})

// ---------- API: вход ----------
app.post('/api/auth/login', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  // «@» перед юзернеймом только для глаз: в базе юзернейм хранится без него
  const username = (body.username || '').trim().replace(/^@+/, '')
  const password = typeof body.password === 'string' ? body.password : ''

  if (!username || !password) {
    return c.json({ error: 'invalid_credentials', message: 'Введите логин и пароль' }, 400)
  }

  const usernameLower = username.toLowerCase()
  const findUser = db.prepare('SELECT id, username, display_name, avatar_file, banner_file, banner_kind, banner_crop, password_hash, password_salt FROM users WHERE username_lower = ?')
  // Старые юзернеймы, начинавшиеся с цифры или «_», переименованы в user_… — пускаем и по старому
  const findLegacy = db.prepare('SELECT id, username, display_name, avatar_file, banner_file, banner_kind, banner_crop, password_hash, password_salt FROM users WHERE legacy_username_lower = ?')
  const row = findUser.get(usernameLower) || (/^[^a-z]/.test(usernameLower) ? findLegacy.get(usernameLower) : null)
  if (!row) {
    return c.json({ error: 'invalid_credentials', message: 'Неверный логин или пароль' }, 401)
  }

  const ok = await verifyPassword(password, row.password_hash, row.password_salt)
  if (!ok) {
    return c.json({ error: 'invalid_credentials', message: 'Неверный логин или пароль' }, 401)
  }

  const token = createSession(row.id)
  setSessionCookie(c, token)
  return c.json({ user: publicUser(row) })
})

// ---------- API: выход ----------
app.post('/api/auth/logout', (c) => {
  const token = getCookie(c, SESSION_COOKIE)
  if (token) {
    try { db.prepare('DELETE FROM sessions WHERE token = ?').run(token) } catch {}
  }
  deleteCookie(c, SESSION_COOKIE, { path: '/' })
  return c.json({ success: true })
})

// ---------- API: текущий пользователь (проверка авторизации на фронте) ----------
app.get('/api/auth/me', (c) => {
  const token = getCookie(c, SESSION_COOKIE)
  const user = getUserByToken(token)
  if (!user) return c.json({ error: 'unauthenticated' }, 401)
  return c.json({ user })
})

// ---------- API: создать новую комнату ----------
app.post('/api/rooms', (c) => {
  const code = randomId(6)
  db.prepare('INSERT INTO rooms (code) VALUES (?)').run(code)
  return c.json({ roomCode: code })
})

// ---------- API: войти в комнату (создаёт если не существует), возвращает LiveKit токен ----------
// Создатель комнаты (первый, кто вошёл с этим кодом) получает роль хоста и секрет hostSecret,
// которым может управлять участниками (выгонять). Секрет хранится в БД и возвращается только хосту;
// при повторном входе с тем же hostSecret (например, после обновления страницы) права хоста подтверждаются.
// Не больше 20 гостевых входов в минуту с одного адреса
const guestJoins = new Map()
const recentGuestNames = new Map() // комната → недавно выданные имена «Гость N»
function guestJoinAllowed(ip) {
  const now = Date.now()
  const list = (guestJoins.get(ip) || []).filter((t) => now - t < 60000)
  if (list.length >= 20) { guestJoins.set(ip, list); return false }
  list.push(now); guestJoins.set(ip, list)
  if (guestJoins.size > 5000) guestJoins.clear()
  return true
}

// Техническая статистика звонка (потери, задержки, нагрузка) — без имён и содержимого.
// Нужна, чтобы разбираться с жалобами на качество связи: пишется строками в data/call-stats.log,
// файл сам обрезается (одна прошлая копия), читается ручной диагностикой.
const CALL_STATS_LOG = join(dirname(DB_PATH), 'call-stats.log')
let callStatsBytes = -1
const callStatsRate = new Map()
app.post('/api/call-stats', async (c) => {
  const ip = c.req.header('x-real-ip') || c.req.header('x-forwarded-for') || 'x'
  const now = Date.now()
  const r = callStatsRate.get(ip)
  if (r && now - r.t < 60000 && r.n >= 30) return c.body(null, 204)
  if (!r || now - r.t >= 60000) callStatsRate.set(ip, { t: now, n: 1 }); else r.n++
  if (callStatsRate.size > 5000) callStatsRate.clear()
  let text = ''
  try { text = await c.req.text() } catch { return c.body(null, 204) }
  if (!text || text.length > 4000) return c.body(null, 204)
  let obj
  try { obj = JSON.parse(text) } catch { return c.body(null, 204) }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return c.body(null, 204)
  const line = JSON.stringify({ at: new Date(now).toISOString(), ...obj }) + '\n'
  try {
    if (callStatsBytes < 0) callStatsBytes = await stat(CALL_STATS_LOG).then((x) => x.size, () => 0)
    if (callStatsBytes > 4_000_000) { await rename(CALL_STATS_LOG, CALL_STATS_LOG + '.1').catch(() => {}); callStatsBytes = 0 }
    await appendFile(CALL_STATS_LOG, line)
    callStatsBytes += line.length
  } catch {}
  return c.body(null, 204)
})

app.post('/api/join', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  let roomCode = (body.roomCode || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '')
  // Имя участника берём из аккаунта авторизованного пользователя (requireAuth уже отработал
  // для всех /api/* кроме /api/auth/*), а не из тела запроса - раньше можно было представиться
  // произвольным именем, теперь имя жёстко привязано к аккаунту. Показываем displayName
  // (может быть на любом языке), а не технический username.
  const authUser = c.get('user')
  // Гость (без аккаунта) заходит только по ссылке на уже названную комнату и под своим именем
  if (!authUser) {
    if (!roomCode) return c.json({ error: 'unauthenticated', message: 'Чтобы создать звонок, войдите в аккаунт' }, 401)
    const ip = c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || 'ip'
    if (!guestJoinAllowed(String(ip).split(',')[0].trim())) return c.json({ error: 'rate_limited', message: 'Слишком много попыток, попробуйте через минуту' }, 429)
  }
  let displayName = authUser ? sanitizeName(authUser.displayName || authUser.username || '', 'Гость') : ''
  const providedHostSecret = typeof body.hostSecret === 'string' && body.hostSecret ? body.hostSecret : null

  // Новая комната по ссылке: код подлиннее — его больше не вводят руками, только открывают ссылку
  if (!roomCode) roomCode = randomId(10)

  let currentCount = 0
  let participants = []
  try {
    participants = await svc.listParticipants(roomCode)
    currentCount = participants.length
  } catch {
    currentCount = 0
  }
  // Гость без имени: «Гость», следующий — «Гость 1», «Гость 2»… (не повторяясь в этой комнате)
  if (!authUser) {
    const asked = String(body.guestName || '').trim()
    displayName = asked ? sanitizeName(asked, 'Гость') : ''
    if (!displayName) {
      // Учитываем и тех, кому имя только что выдали, но они ещё подключаются
      const now = Date.now()
      const recent = (recentGuestNames.get(roomCode) || []).filter((g) => now - g.t < 60000)
      const taken = new Set([...participants.map((p) => p.name), ...recent.map((g) => g.name)])
      displayName = 'Гость'
      for (let n = 1; taken.has(displayName); n++) displayName = `Гость ${n}`
      recent.push({ name: displayName, t: now })
      recentGuestNames.set(roomCode, recent)
      if (recentGuestNames.size > 2000) recentGuestNames.clear()
    }
  }

  if (currentCount >= MAX_PARTICIPANTS) {
    return c.json({ error: 'room_full', message: `В комнате уже максимум участников (${MAX_PARTICIPANTS})` }, 403)
  }

  const identity = randomId(6)
  const existingRoom = db.prepare('SELECT creator_identity, host_secret FROM rooms WHERE code = ?').get(roomCode)

  let isHost = false
  let hostSecret = null

  if (!existingRoom) {
    // Комнаты с таким кодом ещё не было - создающий её становится хостом
    hostSecret = randomId(20)
    isHost = true
    db.prepare('INSERT INTO rooms (code, creator_identity, host_secret) VALUES (?, ?, ?)').run(roomCode, identity, hostSecret)
  } else {
    db.prepare('UPDATE rooms SET last_active = CURRENT_TIMESTAMP WHERE code = ?').run(roomCode)
    if (providedHostSecret && existingRoom.host_secret && providedHostSecret === existingRoom.host_secret) {
      // Создатель переподключается (например, обновил страницу/переподключение) - подтверждаем права хоста
      isHost = true
      hostSecret = existingRoom.host_secret
      db.prepare('UPDATE rooms SET creator_identity = ? WHERE code = ?').run(identity, roomCode)
    }
  }

  const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
    identity,
    name: displayName,
    ttl: '12h',
    // Аватарка — чтобы в звонке у участника был кружок с его фото, а не только буквы
    metadata: JSON.stringify({ isHost, guest: !authUser, avatar: (authUser && authUser.avatarUrl) || null })
  })

  at.addGrant({
    room: roomCode,
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
    canPublishSources: [
      TrackSource.CAMERA,
      TrackSource.MICROPHONE,
      TrackSource.SCREEN_SHARE,
      TrackSource.SCREEN_SHARE_AUDIO
    ]
  })

  const token = await at.toJwt()
  // Друзья видят «в звонке» (сам код комнаты им не раскрывается)
  if (authUser?.id) hub.setInCall(Number(authUser.id), roomCode)

  return c.json({
    token,
    url: LIVEKIT_URL,
    roomCode,
    identity,
    displayName,
    maxParticipants: MAX_PARTICIPANTS,
    maxScreenShares: MAX_SCREEN_SHARES,
    isHost,
    hostSecret: isHost ? hostSecret : null
  })
})

// ---------- API: выгнать участника из комнаты (только для хоста-создателя) ----------
app.post('/api/rooms/:code/kick', async (c) => {
  const code = c.req.param('code')
  const body = await c.req.json().catch(() => ({}))
  const targetIdentity = (body.targetIdentity || '').trim()
  const hostSecret = typeof body.hostSecret === 'string' ? body.hostSecret : ''

  if (!targetIdentity || !hostSecret) {
    return c.json({ error: 'bad_request', message: 'targetIdentity и hostSecret обязательны' }, 400)
  }

  const room = db.prepare('SELECT host_secret FROM rooms WHERE code = ?').get(code)
  if (!room || !room.host_secret || room.host_secret !== hostSecret) {
    return c.json({ error: 'forbidden', message: 'Недостаточно прав для удаления участника' }, 403)
  }

  try {
    await svc.removeParticipant(code, targetIdentity)
    return c.json({ success: true })
  } catch (e) {
    return c.json({ error: 'remove_failed', message: 'Не удалось удалить участника' }, 500)
  }
})

// ---------- API: текущее число демонстраций экрана в комнате ----------
// ВАЖНО ("баг: 4 демонстрации экрана копятся, некорректно завершаются"): раньше здесь считались
// ТРЕКИ (t.source === SCREEN_SHARE), а не УЧАСТНИКИ. При нестабильной сети LiveKit-клиент делает
// full-reconnect ("resuming RTC session", видно в логах livekit по частым channel congestion) -
// на протяжении небольшого окна на сервере может существовать одновременно СТАРЫЙ трек демки
// (ещё не отменённый публикацией) и НОВЫЙ (уже переопубликованный при восстановлении соединения)
// от одного и того же участника. Подсчёт по трекам в этот момент даёт двойной (а при нескольких
// реконнектах - кратный) счёт, из-за чего лимит MAX_SCREEN_SHARES быстро "забивается" фантомными
// демками, которые физически никто не показывает, и /api/rooms/:code/screen-shares начинает
// отдавать available: 0 всем, хотя реально идёт 0-1 демка. Считаем по УНИКАЛЬНЫМ УЧАСТНИКАМ
// (Set по identity) - у одного человека не может быть больше одной "живой" демонстрации экрана
// с точки зрения бизнес-логики приложения, даже если временно существует 2 трека при reconnect.
app.get('/api/rooms/:code/screen-shares', async (c) => {
  const code = c.req.param('code')
  try {
    const participants = await svc.listParticipants(code)
    const sharingIdentities = new Set()
    for (const p of participants) {
      for (const t of p.tracks) {
        if (t.source === 3 && !t.muted) { sharingIdentities.add(p.identity); break } // TrackSource.SCREEN_SHARE === 3
      }
    }
    const screenShareCount = sharingIdentities.size
    return c.json({
      current: screenShareCount,
      max: MAX_SCREEN_SHARES,
      available: Math.max(0, MAX_SCREEN_SHARES - screenShareCount)
    })
  } catch {
    return c.json({ current: 0, max: MAX_SCREEN_SHARES, available: MAX_SCREEN_SHARES })
  }
})

// ---------- API: принудительно снять "зависшие" публикации демонстрации экрана участника ----------
// Вызывается клиентом (см. app.js) сразу после того, как ОН САМ успешно (пере)опубликовал свой
// screen-share трек - если у этого же участника (identity) на сервере остались от предыдущего
// (некорректно завершённого / оборванного по сети) сеанса демонстрации другие ScreenShare/
// ScreenShareAudio публикации с ДРУГИМ trackSid, они принудительно отписываются через
// RoomServiceClient.mutePublishedTrack + updateParticipant не поддерживают удаление чужого трека
// напрямую, поэтому используем самый надёжный API LiveKit для этого - removeParticipant есть,
// но выгонять самого себя не нужно; вместо этого мьютим неактуальные старые треки, чтобы серверный
// счётчик /screen-shares перестал их учитывать (t.muted проверяется в подсчёте выше).
app.post('/api/rooms/:code/screen-shares/reconcile', async (c) => {
  const code = c.req.param('code')
  const body = await c.req.json().catch(() => ({}))
  const identity = (body.identity || '').trim()
  // Оставляем все дорожки текущей демонстрации: и видео, и её звук (keepTrackSids).
  // Раньше приходил только sid видео, и звук только что начатой демки тут же глушился.
  const keep = new Set([body.keepTrackSid, ...(Array.isArray(body.keepTrackSids) ? body.keepTrackSids : [])]
    .map((s) => String(s || '').trim()).filter(Boolean))
  if (!identity) return c.json({ error: 'bad_request' }, 400)
  try {
    const participants = await svc.listParticipants(code)
    const me = participants.find((p) => p.identity === identity)
    if (!me) return c.json({ success: true, cleaned: 0 })
    let cleaned = 0
    for (const t of me.tracks) {
      // SCREEN_SHARE=3, SCREEN_SHARE_AUDIO=4. Звук демки трогаем, только если клиент прислал
      // полный список (старый клиент шлёт лишь sid видео — тогда звук не глушим вовсе)
      const isScreen = t.source === 3 || (t.source === 4 && Array.isArray(body.keepTrackSids))
      if (isScreen && !keep.has(t.sid) && !t.muted) {
        try { await svc.mutePublishedTrack(code, identity, t.sid, true); cleaned++ } catch {}
      }
    }
    return c.json({ success: true, cleaned })
  } catch (e) {
    return c.json({ error: 'reconcile_failed' }, 500)
  }
})

// ---------- API: информация о комнате ----------
app.get('/api/rooms/:code', async (c) => {
  const code = c.req.param('code')
  try {
    const participants = await svc.listParticipants(code)
    return c.json({
      exists: true,
      participantCount: participants.length,
      maxParticipants: MAX_PARTICIPANTS,
      participants: participants.map((p) => ({ identity: p.identity, name: p.name }))
    })
  } catch {
    return c.json({ exists: false, participantCount: 0, maxParticipants: MAX_PARTICIPANTS, participants: [] })
  }
})

// ---------- API: метрики потребления ресурсов ----------
// Зачем: нужно было понять, оправдан ли текущий тариф VPS (4 vCPU / 8 ГБ) - то есть
// используется ли вся ОЗУ. Эндпоинт максимально лёгкий: одна синхронная выборка из
// process.memoryUsage()/os + один вызов LiveKit listRooms(). listRooms() отдаёт сразу
// numParticipants/numPublishers по каждой комнате, поэтому дополнительных запросов
// на каждую комнату (N+1) здесь нет.
//
// Доступ: авторизованный пользователь ИЛИ ?token=$METRICS_TOKEN (см. middleware выше).
// Замер так: watch -n5 'curl -s "http://127.0.0.1:3001/api/metrics?token=..." | jq .memory'
const MB = (bytes) => Math.round((bytes / 1048576) * 10) / 10

app.get('/api/metrics', async (c) => {
  const mem = process.memoryUsage()
  const total = totalmem()
  const free = freemem()

  let livekit = { reachable: false, rooms: 0, participants: 0, publishers: 0, byRoom: [] }
  try {
    // Таймаут обязателен: если LiveKit жив по DNS, но не отвечает (congestion/фаервол),
    // запрос без ограничения висел бы минутами, а эндпоинт метрик должен отвечать всегда.
    const rooms = await Promise.race([
      svc.listRooms(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('livekit_timeout')), 2500))
    ])
    livekit = {
      reachable: true,
      rooms: rooms.length,
      participants: rooms.reduce((sum, r) => sum + (r.numParticipants || 0), 0),
      publishers: rooms.reduce((sum, r) => sum + (r.numPublishers || 0), 0),
      byRoom: rooms.map((r) => ({
        name: r.name,
        participants: r.numParticipants || 0,
        publishers: r.numPublishers || 0
      }))
    }
  } catch {
    // LiveKit недоступен - метрики процесса всё равно отдаём, иначе эндпоинт бесполезен
    // именно тогда, когда он нужнее всего.
  }

  let storage = { rooms: 0, users: 0, sessions: 0 }
  try {
    storage = {
      rooms: db.prepare('SELECT COUNT(*) AS n FROM rooms').get().n,
      users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
      sessions: db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n,
      conversations: db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n,
      messages: db.prepare('SELECT COUNT(*) AS n FROM messages').get().n
    }
  } catch {}

  return c.json({
    // Память самого control-plane процесса (Node + Hono + SQLite)
    memory: {
      rssMb: MB(mem.rss),
      heapUsedMb: MB(mem.heapUsed),
      heapTotalMb: MB(mem.heapTotal),
      externalMb: MB(mem.external),
      arrayBuffersMb: MB(mem.arrayBuffers)
    },
    // Память всей машины: сюда входит и LiveKit SFU в Docker, и nginx, и система
    system: {
      totalMb: MB(total),
      freeMb: MB(free),
      usedMb: MB(total - free),
      usedPercent: Math.round(((total - free) / total) * 1000) / 10,
      cpuCount: cpus().length,
      loadAvg: loadavg().map((v) => Math.round(v * 100) / 100)
    },
    process: {
      uptimeSec: Math.round(process.uptime()),
      nodeVersion: process.version,
      pid: process.pid
    },
    livekit,
    storage,
    realtime: { ...hub.stats(), ...chats.stats() },
    limits: { maxParticipants: MAX_PARTICIPANTS, maxScreenShares: MAX_SCREEN_SHARES },
    takenAt: new Date().toISOString()
  })
})

// ---------- HTML страницы ----------
// Рисование поверх демонстрации живёт только в десктопном приложении (прозрачный оверлей
// поверх всех окон), поэтому на сайте скрипт annotate.js больше не подключается.
// data-vl-shell включает оболочку «как в Дискорде» (слева лички и друзья, справа чат/звонок):
// её собирает /static/social/main.js, а app.js в таком режиме не запускается сам.
function renderPage(title) {
  return `<!DOCTYPE html><html lang="ru" data-vl-shell="1"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=cover"/><meta name="mobile-web-app-capable" content="yes"/><meta name="apple-mobile-web-app-capable" content="yes"/><meta name="apple-mobile-web-app-title" content="Voice Lobby"/><meta name="apple-mobile-web-app-status-bar-style" content="black"/><link rel="manifest" href="/manifest.webmanifest"/><link rel="icon" type="image/svg+xml" sizes="any" href="/static/favicon.svg?v=4"/><link rel="icon" href="/favicon.ico?v=4" sizes="16x16 32x32 48x48"/><link rel="apple-touch-icon" href="/apple-touch-icon.png?v=4"/><meta name="color-scheme" content="light dark"/><script>(function(){var t='dark';try{t=localStorage.getItem('vl:theme')||'dark'}catch(e){}if(t==='system')t=window.matchMedia&&matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';if(t!=='light')t='dark';var d=document.documentElement;d.dataset.theme=t;d.style.colorScheme=t;document.write('<meta name="theme-color" content="'+(t==='light'?'#efeff2':'#171617')+'"/>')})()</script><title>${title}</title><link href="https://cdn.jsdelivr.net/npm/@fortawesome/fontawesome-free@6.4.0/css/all.min.css" rel="stylesheet"/><script src="https://cdn.jsdelivr.net/npm/livekit-client@2.22.1/dist/livekit-client.umd.min.js"></script><link href="/static/style.css" rel="stylesheet"/><link href="/static/social/social.css" rel="stylesheet"/><link href="/static/redesign.css" rel="stylesheet"/></head><body><div id="vl-shell"><aside id="vl-sidebar" aria-label="Друзья и личные сообщения"></aside><main id="vl-main"><div id="app-root"></div><div id="vl-view"></div></main></div><script src="/static/app.js"></script><script src="/static/anker.js"></script><script type="module" src="/static/social/main.js"></script></body></html>`
}

app.get('/', (c) => c.html(renderPage('Voice Lobby')))
app.get('/room/:code', (c) => c.html(renderPage('Voice Lobby — комната')))
app.get('/lobby', (c) => c.html(renderPage('Voice Lobby')))
app.get('/call', (c) => c.html(renderPage('Voice Lobby — звонок')))
app.get('/friends', (c) => c.html(renderPage('Voice Lobby — друзья')))
app.get('/chats', (c) => c.html(renderPage('Voice Lobby — чаты')))
app.get('/dm/:id', (c) => c.html(renderPage('Voice Lobby — сообщения')))

serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`Zvonki backend listening on http://127.0.0.1:${info.port}`)
})
