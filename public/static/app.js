// ===================== Voice Lobby: клиентское приложение =====================
// Работает как в браузере, так и внутри Electron (window.electronAPI, если доступен)
const LK = window.LivekitClient
const IS_ELECTRON = !!window.electronAPI
// iPadOS представляется «Mac», но с тач-экраном — поэтому проверка по maxTouchPoints
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
const IS_APPLE = IS_IOS || /Mac/.test(navigator.platform || navigator.userAgent)

const state = {
  currentUser: null, // { id, username, displayName } - авторизованный пользователь (см. renderAuthScreen/fetchMe)
  room: null,
  roomCode: null,
  displayName: '',
  cameraEnabled: false, // по умолчанию входим в звонок с выключенной камерой
  micEnabled: true,
  screenShares: new Map(), // trackSid -> { participantIdentity, participantName }
  maxScreenShares: 2,
  maxParticipants: 5,
  previewStream: null,
  selectedCamId: null,
  selectedMicId: null,
  selectedSpeakerId: null,
  isHost: false, // является ли текущий пользователь создателем комнаты
  hostSecret: null, // секрет для управления комнатой (выгон участников), известен только создателю
  // "Поделиться звуком стрима" - по умолчанию ВКЛЮЧЕНО (звук демонстрации должен быть слышен всегда,
  // если явно не выключен пользователем через кастомное контекстное меню на тайле демонстрации)
  screenShareAudioShared: localStorage.getItem('screenShareAudioShared') !== '0',
  // Выбранная частота кадров демонстрации экрана (меняется только в меню ПКМ на своём тайле,
  // запоминается между звонками)
  screenShareFps: Number(localStorage.getItem('screenShareFps')) || 60
}

// ---- Демонстрация экрана: параметры передачи ----
// Частота кадров выбирается ТОЛЬКО в контекстном меню своего тайла демонстрации
// (ПКМ -> "Качество передачи" -> 15/30/60 FPS). Отдельного селектора/кнопки рядом с кнопкой
// демонстрации намеренно нет - в панели управления должны оставаться только основные действия.
// Выбор запоминается в localStorage и применяется к уже идущей демонстрации "живьём"
// (applyScreenShareFps), без перезапуска стрима.
const SCREEN_SHARE_FPS_OPTIONS = [15, 30, 60]
// Оптимизация картинки фиксирована: подменю "Движение/чёткость" убрано - в звонке всегда
// нужна плавность (motion), а не резкость статичного текста.
const SCREEN_SHARE_CONTENT_HINT = 'motion'

const root = document.getElementById('app-root')

// ---- Мост к оболочке «друзья и чаты» (/static/social/main.js) ----
// Оболочка (слева лички и друзья, справа чат или звонок) — отдельный ES-модуль. app.js по-прежнему
// сам рисует вход, лобби и звонок, а оболочке отдаёт управляющие функции через window.VL и
// спрашивает её в ключевых точках (вход, выход, конец звонка). Хуки on* ставит оболочка;
// если её нет (Cloudflare-версия страницы), всё работает как раньше.
const VL = (window.VL = window.VL || {})
// Юзернейм на экране всегда с «@»: поле само подставляет его первым символом.
// Сервер «@» отрезает — в базе юзернейм хранится без него.
function atPrefixField(input) {
  input.addEventListener('input', () => {
    const v = input.value
    if (!v) return
    const clean = v.replace(/@/g, '').replace(/\s+/g, '')
    const next = clean ? '@' + clean : ''
    if (next === v) return
    const pos = input.selectionStart == null ? next.length : input.selectionStart + (next.length - v.length)
    input.value = next
    try { input.setSelectionRange(pos, pos) } catch {}
  })
}
VL.atPrefixField = atPrefixField

function vlNavigate(path) {
  if (location.pathname !== path) history.pushState({}, '', path)
  try { window.dispatchEvent(new CustomEvent('vl:navigate', { detail: { path } })) } catch {}
}

// SVG из разметки (el() создаёт элементы в HTML-пространстве имён, SVG так не собрать)
function svgIcon(markup) {
  const t = document.createElement('template')
  t.innerHTML = markup.trim()
  return t.content.firstElementChild
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v)
    else if (k === 'html') node.innerHTML = v
    else node.setAttribute(k, v)
  }
  for (const child of [].concat(children)) {
    if (child == null) continue
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child)
  }
  return node
}

// ---- Иконки из канваса «Голос» (тонкие линии). gIcon('mic', 22) ----
const G_ICONS = {
  logo: '<path stroke-width="2.4" d="M6 10v4M10 7v10M14 9v6M18 11v2"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  cam: '<rect x="3" y="6" width="13" height="12" rx="3"/><path d="M16 10l5-3v10l-5-3"/>',
  spk: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/>',
  chev: '<path stroke-width="2.4" d="M6 9l6 6 6-6"/>',
  check: '<path stroke-width="2.8" d="M5 12.5l4.5 4.5L19 7.5"/>',
  screen: '<rect x="3" y="4" width="18" height="13" rx="2.5"/><path d="M8 21h8M12 17v4"/>',
  pen: '<path d="M4 20h4L19 9a2.83 2.83 0 0 0-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  sliders: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle class="i-kr" cx="16" cy="7" r="2"/><circle class="i-kl" cx="10" cy="17" r="2"/>',
  hang: '<path d="M3 15.2v-2a2.2 2.2 0 0 1 1.2-2C6.6 10 9.2 9.4 12 9.4s5.4.6 7.8 1.8a2.2 2.2 0 0 1 1.2 2v2a1.2 1.2 0 0 1-1.5 1.2l-2.9-.8a1.2 1.2 0 0 1-.9-1.1l-.1-1.7c-1.1-.4-2.3-.6-3.6-.6s-2.5.2-3.6.6l-.1 1.7a1.2 1.2 0 0 1-.9 1.1l-2.9.8A1.2 1.2 0 0 1 3 15.2z"/>',
  link: '<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1"/>',
  people: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6.5 6.5 0 0 1 3.5 6"/>',
  x: '<path stroke-width="2.4" d="M6 6l12 12M18 6L6 18"/>',
  crown: '<path d="M4.6 18 3 9.3l5 3.7L12 6.5l4 6.5 5-3.7L19.4 18z"/>',
  micOff: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M4 4l16 16"/>',
  kick: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 11-4.6M16 15l5 5M21 15l-5 5"/>',
  expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  compress: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'
}
function gIcon(name, size = 20, extra = '') {
  const t = document.createElement('template')
  t.innerHTML = `<svg class="g-svg${extra ? ' ' + extra : ''}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${G_ICONS[name] || ''}</svg>`
  return t.content.firstElementChild
}
// Микрофон/камера с чертой: черта прочерчивается сверху вниз, под ней значок вырезан маской
let gMaskSeq = 0
function svgToggleIcon(kind, size = 22) {
  const id = 'gcut' + (++gMaskSeq)
  const d = kind === 'cam' ? 'M3 3.5 20.5 21' : 'M4 3.5 20.5 20'
  const t = document.createElement('template')
  t.innerHTML = `<svg class="g-svg g-tsvg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><defs><mask id="${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24"><rect width="24" height="24" fill="#fff"/><path class="g-cut" d="${d}" pathLength="1"/></mask></defs><g mask="url(#${id})">${G_ICONS[kind]}</g><path class="g-slash" stroke-width="2.2" d="${d}" pathLength="1"/></svg>`
  return t.content.firstElementChild
}
// Шапка экранов звонка: лого «Голос» и серый подзаголовок
function gCallHeader(subtitle, extra = []) {
  return el('header', { class: 'g-callhead' }, [gHomeLink(subtitle), el('span', { class: 'g-callhead__spacer' }), ...extra])
}
// «Voice Lobby · …» слева в шапке экранов звонка: по нажатию — к чатам (звонок, если идёт, продолжится)
function gHomeLink(subtitle) {
  const a = el('a', { href: '/friends', class: 'g-callhead__home', title: 'К чатам' }, [
    window.VLLogo ? window.VLLogo(40) : el('span', { class: 'g-callhead__logo' }, [gIcon('logo', 20)]),
    el('span', { class: 'g-callhead__name' }, 'Voice Lobby'),
    subtitle ? el('span', { class: 'g-callhead__sub' }, '· ' + subtitle) : null
  ].filter(Boolean))
  a.addEventListener('click', (e) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return
    e.preventDefault()
    if (a.closest('.in-pip')) return
    // Гость (без аккаунта): логотип ведёт на вход и регистрацию; во время звонка — никуда
    if (!state.currentUser) {
      if (state.room) return
      if (typeof VL.teardownLobby === 'function') VL.teardownLobby()
      const code = location.pathname.startsWith('/room/') ? location.pathname.split('/room/')[1] : ''
      renderAuthScreen(code)
      return
    }
    if (typeof VL.goChats === 'function') VL.goChats()
    else location.assign('/')
  })
  return a
}

// Типы уведомлений: info (синий), success (зелёный), warning (жёлтый), error (красный)
const TOAST_ICONS = {
  info: 'fas fa-circle-info',
  success: 'fas fa-circle-check',
  warning: 'fas fa-triangle-exclamation',
  error: 'fas fa-circle-exclamation'
}

function showToast(message, type = 'info') {
  if (!TOAST_ICONS[type]) type = 'info'
  let container = document.querySelector('.toast-container')
  if (!container) {
    container = el('div', { class: 'toast-container' })
    document.body.appendChild(container)
  }
  // Такое же уведомление уже на экране — второе не добавляем
  for (const t of container.querySelectorAll('.toast:not(.is-leaving) .toast__text')) if (t.textContent === String(message)) return
  const closeBtn = el('button', { class: 'toast__close', type: 'button', 'aria-label': 'Закрыть уведомление' }, [el('i', { class: 'fas fa-xmark' })])
  const toast = el('div', { class: `toast ${type}`, role: type === 'error' || type === 'warning' ? 'alert' : 'status' }, [
    el('i', { class: `${TOAST_ICONS[type]} toast__icon`, 'aria-hidden': 'true' }),
    el('div', { class: 'toast__text' }, message),
    closeBtn
  ])
  let timer = 0
  const dismiss = () => {
    clearTimeout(timer)
    if (toast.classList.contains('is-leaving')) return
    toast.classList.add('is-leaving')
    toast.addEventListener('animationend', () => toast.remove(), { once: true })
    setTimeout(() => toast.remove(), 400)
  }
  closeBtn.addEventListener('click', dismiss)
  // Пока курсор на уведомлении — не прячем, чтобы успеть дочитать
  const arm = () => { clearTimeout(timer); timer = setTimeout(dismiss, 4500) }
  toast.addEventListener('mouseenter', () => clearTimeout(timer))
  toast.addEventListener('mouseleave', arm)
  container.appendChild(toast)
  arm()
}

function initials(name) {
  // Одна буква, как в канвасе «Голос»
  return (Array.from(String(name || '?').trim())[0] || '?').toUpperCase()
}

// ---- Копирование в буфер обмена: сайт + .exe ----
// В Electron navigator.clipboard.writeText() молча отклоняется (разрешение
// clipboard-sanitized-write у окна не выдано), из-за чего клик по бейджу "Комната: xxx"
// в приложении ничего не копировал, хотя на сайте всё работало. Порядок попыток:
//   1) системный буфер Electron через preload/IPC (только в .exe);
//   2) стандартный Async Clipboard API (сайт в браузере);
//   3) скрытая textarea + document.execCommand('copy') - универсальный фолбэк.
// Выделение текста в интерфейсе отключено через CSS, но у input/textarea оно сохранено
// (user-select: text), поэтому execCommand('copy') здесь работает.
function copyTextFallback(text) {
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none'
    document.body.appendChild(ta)
    ta.select()
    ta.setSelectionRange(0, text.length)
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

async function copyToClipboard(text) {
  const value = String(text == null ? '' : text)
  if (!value) return false

  try {
    if (window.electronAPI && typeof window.electronAPI.writeClipboard === 'function') {
      if (await window.electronAPI.writeClipboard(value)) return true
    }
  } catch {}

  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {}

  return copyTextFallback(value)
}

// ---- Признак "пользователь сейчас в звонке" ----
// Нужен не только для CSS: в .exe этот класс читает site-boost.js, чтобы показывать кнопку
// "Рисовать" только при активном подключении (вне звонка рисовать поверх экрана незачем).
function setCallActive(active) {
  if (!document.body) return
  document.body.classList.toggle('in-call', !!active)
  try {
    window.dispatchEvent(new CustomEvent('vl-call-state', { detail: { active: !!active } }))
  } catch {}
}

// Плавное появление узла (плитка, приглашение, кнопка): класс .is-entering с задержкой,
// снимается после анимации — при перестановке узла в сетке анимация не повторяется
// Пока звонок собирается скрытым за экраном входа, появления копятся здесь и
// проигрываются в момент показа — иначе они заканчивались, пока экран был невидим
let deferredEnters = null
function playEnter(node, delay = 0) {
  if (!node) return
  if (deferredEnters) { deferredEnters.push([node, delay]); return }
  try { if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return } catch {}
  node.style.setProperty('--enter-delay', delay + 'ms')
  node.classList.add('is-entering')
  const done = () => { node.classList.remove('is-entering'); node.style.removeProperty('--enter-delay') }
  node.addEventListener('animationend', function onEnd(e) {
    if (e.target !== node || e.animationName !== 'vl-enter') return
    node.removeEventListener('animationend', onEnd)
    done()
  })
  setTimeout(done, 900 + delay) // страховка, если анимация не запустилась (скрытая вкладка)
}

// Сбросить прокрутку документа (и фокус поля ввода, чтобы закрыть экранную клавиатуру)
function resetPageScroll(blurInput = false) {
  if (blurInput) {
    const a = document.activeElement
    if (a && a !== document.body && typeof a.blur === 'function') { try { a.blur() } catch {} }
  }
  try { window.scrollTo(0, 0) } catch {}
  document.documentElement.scrollTop = 0
  document.body.scrollTop = 0
  if (root) root.scrollTop = 0
}

// ---- Пользовательские настройки (localStorage, у каждого браузера свои) ----
const PREFS = {
  // Подключаться к звонку с выключенным микрофоном. По умолчанию — нет.
  joinMicMuted: { key: 'pref:joinMicMuted', def: false },
  // Шумоподавление микрофона (WebRTC noiseSuppression). По умолчанию — ВЫКЛЮЧЕНО: браузерное
  // шумоподавление «съедает» тихую речь и делает голос глухим (особенно с гарнитурой). Ключ прежний,
  // поэтому у тех, кто сам включал его в настройках звонка, сохранённое «вкл» остаётся.
  noiseSuppression: { key: 'pref:noiseSuppression', def: false },
  // Имена на плитках звонка. Ключ общий с social/ui.js (applyPrefs).
  tileNames: { key: 'vl:tileNames', def: true }
}

function getPref(name) {
  const p = PREFS[name]
  try {
    const v = localStorage.getItem(p.key)
    return v === null ? p.def : v === '1'
  } catch { return p.def }
}

function setPref(name, on) {
  try { localStorage.setItem(PREFS[name].key, on ? '1' : '0') } catch {}
}

// «Имена на плитках» выключены — подписи участников прячутся (класс на <html>, см. style.css)
function applyTileNamesPref() {
  document.documentElement.classList.toggle('vl-hide-tile-names', !getPref('tileNames'))
}
applyTileNamesPref()

// Переключатель-«тумблер»: строка с подписью слева и switch справа
function makeSwitchRow(labelText, checked, onChange) {
  const input = el('input', { type: 'checkbox', role: 'switch' })
  input.checked = !!checked
  input.addEventListener('change', () => onChange(input.checked))
  return el('label', { class: 'settings-row' }, [
    el('span', { class: 'settings-row__text' }, labelText),
    el('span', { class: 'switch' }, [input, el('span', { class: 'switch__track', 'aria-hidden': 'true' })])
  ])
}

// Строка-переключатель как .urow в канвасе: заголовок, подпись и пружинящий тумблер
function gToggleRow(title, sub, checked, onChange) {
  const tgl = el('span', { class: 'g-tgl', 'data-on': checked ? '1' : '0' })
  const row = el('button', { type: 'button', class: 'g-urow', role: 'switch', 'aria-checked': checked ? 'true' : 'false' }, [
    el('span', { class: 'g-urow__t' }, [el('b', {}, title), sub ? el('span', {}, sub) : null]),
    tgl
  ])
  row.addEventListener('click', () => {
    const on = tgl.dataset.on !== '1'
    tgl.dataset.on = on ? '1' : '0'
    row.setAttribute('aria-checked', on ? 'true' : 'false')
    onChange(on)
  })
  return row
}
// Сегменты с едущей плашкой (.useg в канвасе)
function gSeg(options, value, onPick) {
  const knob = el('span', { class: 'g-seg__k' })
  const box = el('div', { class: 'g-seg', role: 'radiogroup' }, [knob])
  const btns = options.map(([id, label], i) => {
    const b = el('button', { type: 'button', role: 'radio' }, label)
    b.addEventListener('click', () => { set(i); onPick(id) })
    box.appendChild(b)
    return b
  })
  function set(i) {
    knob.style.setProperty('--i', String(i))
    btns.forEach((b, j) => { b.dataset.on = j === i ? '1' : '0'; b.setAttribute('aria-checked', j === i ? 'true' : 'false') })
  }
  set(Math.max(0, options.findIndex(([id]) => id === value)))
  return box
}

// ---- Выбор устройств: один компонент для лобби и для окна «Настройки» в звонке ----
// Раньше лобби и звонок рисовали одно и то же по-разному (строки vs карточки, полоска vs
// точки, «Тест» vs «Проверить»). Теперь оба экрана собирают карточки здесь, поэтому
// иконки, подписи и индикатор уровня микрофона везде одинаковые.
const DEVICE_META = {
  mic: { icon: 'fas fa-microphone', title: 'Микрофон', fallback: 'Микрофон', empty: 'Микрофоны не найдены' },
  spk: { icon: 'fas fa-volume-high', title: 'Динамики', fallback: 'Динамики', empty: 'Динамики не найдены' },
  cam: { icon: 'fas fa-video', title: 'Камера', fallback: 'Камера', empty: 'Камеры не найдены' }
}

function speakerSelectionSupported() {
  return typeof HTMLMediaElement !== 'undefined' && typeof HTMLMediaElement.prototype.setSinkId === 'function'
}

function buildDeviceCards() {
  const card = (kind, headExtra, body) => el('div', { class: 'settings-card' }, [
    el('div', { class: 'settings-card-head' }, [
      el('span', { class: 'settings-card-title' }, [el('i', { class: DEVICE_META[kind].icon }), DEVICE_META[kind].title]),
      headExtra
    ]),
    body
  ])
  const micSelect = el('select', { 'aria-label': 'Микрофон' })
  const spkSelect = el('select', { 'aria-label': 'Динамики' })
  const camSelect = el('select', { 'aria-label': 'Камера' })
  const micDots = el('div', { class: 'lvl-dots', 'aria-hidden': 'true' })
  for (let i = 0; i < 8; i++) micDots.appendChild(el('span', {}))
  const micCard = card('mic', micDots, makeDropdown(micSelect))
  const spkCard = card('spk', null, makeDropdown(spkSelect))
  const camCard = card('cam', null, makeDropdown(camSelect))
  if (!speakerSelectionSupported()) spkCard.style.display = 'none'
  return { micCard, spkCard, camCard, micSelect, spkSelect, camSelect, micDots }
}

// Chrome на Windows отдаёт, кроме реальных устройств, ещё два ярлыка — deviceId
// 'default' («Default - X») и 'communications' («Communications - X»), которые указывают
// на одно из реальных устройств. В списке это выглядело как три одинаковых микрофона.
// Прячем ярлык, только если нашли реальное устройство, на которое он указывает
// (по названию, иначе по groupId), и запоминаем, куда он ведёт: сохранённый раньше
// выбор 'default' переводится на то же физическое устройство, а не на первое в списке.
const DEVICE_ALIAS_IDS = ['default', 'communications']

function dedupeDevices(list) {
  const real = list.filter((d) => !DEVICE_ALIAS_IDS.includes(d.deviceId))
  const aliases = new Map()
  let devices = []
  list.forEach((d) => {
    if (!DEVICE_ALIAS_IDS.includes(d.deviceId)) { devices.push(d); return }
    const target =
      real.find((r) => r.label && d.label && d.label.endsWith(r.label)) ||
      real.find((r) => r.groupId && r.groupId === d.groupId)
    if (target) aliases.set(d.deviceId, target.deviceId)
    else devices.push(d) // не на что сослаться — оставляем как есть
  })
  // iPhone отдаёт каждую заднюю камеру отдельно («Задняя камера», «…сверхширокоугольная»,
  // «…двойная», «…телефото»…). Оставляем одну обычную: с названием ровно «Back Camera» /
  // «Задняя камера», иначе самую короткую. Остальные ведут на неё (сохранённый выбор не теряется).
  if (IS_IOS) {
    const backs = devices.filter((d) => d.kind === 'videoinput' && d.label && BACK_CAMERA_RE.test(d.label))
    if (backs.length > 1) {
      const keep = backs.find((d) => /^(back camera|задняя камера)$/i.test(d.label.trim())) ||
        backs.slice().sort((a, b) => a.label.length - b.label.length)[0]
      backs.forEach((d) => { if (d !== keep) aliases.set(d.deviceId, keep.deviceId) })
      devices = devices.filter((d) => !backs.includes(d) || d === keep)
    }
  }
  return { devices, aliases }
}

// ---- Зеркало своей камеры ----
// Селфи-камеру показываем зеркально (как в зеркале), заднюю — нет: у неё кадр и так
// совпадает с тем, что человек видит глазами, а зеркало переворачивает надписи.
// Зеркалится только превью у себя (CSS у <video>), исходящий трек не трогаем.
const BACK_CAMERA_RE = /(^|[^a-z])(back|rear|environment)([^a-z]|$)|задн|основная камера/i

function isBackCamera(track) {
  if (!track) return false
  try {
    const st = track.getSettings ? track.getSettings() : null
    if (st && st.facingMode) return st.facingMode === 'environment'
  } catch {}
  try {
    // Safari иногда не отдаёт facingMode в getSettings(), но отдаёт в getCapabilities()
    const caps = track.getCapabilities ? track.getCapabilities() : null
    if (caps && caps.facingMode && caps.facingMode.length === 1) return caps.facingMode[0] === 'environment'
  } catch {}
  return BACK_CAMERA_RE.test(track.label || '')
}

function applyLocalMirror(video) {
  if (!video) return
  let track = null
  try { track = video.srcObject && video.srcObject.getVideoTracks ? video.srcObject.getVideoTracks()[0] : null } catch {}
  video.style.transform = isBackCamera(track) ? 'none' : 'scaleX(-1)'
}

// Следить за своим <video>: трек меняется при переключении камеры, а facingMode
// у Safari иногда появляется только после первого кадра
function watchLocalMirror(video) {
  if (!video || video._mirrorWatched) return
  video._mirrorWatched = true
  const recheck = () => { applyLocalMirror(video); setTimeout(() => applyLocalMirror(video), 300) }
  ;['loadedmetadata', 'playing', 'resize', 'emptied'].forEach((ev) => video.addEventListener(ev, recheck))
  recheck()
}

// Реальный deviceId для сохранённого выбора (ярлык 'default' → устройство за ним)
function resolveDeviceId(list, id) {
  if (!id) return id
  return dedupeDevices(list).aliases.get(id) || id
}

// Заполняет select списком устройств и возвращает выбранный deviceId ('' — если устройств нет)
function fillDeviceSelect(select, kind, rawList, currentId) {
  const { devices: list, aliases } = dedupeDevices(rawList)
  select.innerHTML = ''
  if (list.length === 0) {
    select.appendChild(el('option', { value: '' }, DEVICE_META[kind].empty))
    if (select._ddSync) select._ddSync()
    return ''
  }
  list.forEach((d, i) => select.appendChild(el('option', { value: d.deviceId }, d.label || `${DEVICE_META[kind].fallback} ${i + 1}`)))
  const wanted = aliases.get(currentId) || currentId
  // Без сохранённого выбора — системное устройство по умолчанию, а не просто первое в списке
  const fallback = aliases.get('default') || list[0].deviceId
  select.value = wanted && list.some((d) => d.deviceId === wanted) ? wanted : fallback
  if (select._ddSync) select._ddSync()
  return select.value
}

// ---- Выпадающий список в стиле сайта вместо системного ----
// Системный список <select> браузер рисует сам (белая рамка, голубая подсветка), CSS его
// не меняет, а appearance: base-select в Electron 33 (Chromium 130) ещё нет. Поэтому
// родной <select> остаётся скрытым источником правды (value, событие change — весь код
// выбора устройств работает как раньше), а видимая часть — кнопка + меню как у ПКМ.
let openDropdown = null

function closeDropdown(returnFocus = false) {
  if (!openDropdown) return
  const { menu, btn, cleanup } = openDropdown
  openDropdown = null
  cleanup()
  menu.remove()
  btn.setAttribute('aria-expanded', 'false')
  btn.classList.remove('open')
  if (returnFocus) { try { btn.focus() } catch {} }
}

function makeDropdown(select, iconName = '') {
  // На iPhone и Mac системный список выбора аккуратный и привычный — оставляем его
  if (IS_APPLE) {
    select.classList.add('native-select')
    return select
  }
  select.hidden = true
  const label = el('span', { class: 'dd-label' })
  const btn = el('button', { type: 'button', class: 'dd-btn', 'aria-haspopup': 'listbox', 'aria-expanded': 'false' }, [
    iconName ? gIcon(iconName, 18, 'dd-ico') : null,
    label,
    gIcon('chev', 16, 'dd-chevron')
  ])
  if (select.getAttribute('aria-label')) btn.setAttribute('aria-label', select.getAttribute('aria-label'))
  const wrap = el('div', { class: 'dd' }, [select, btn])

  const sync = () => {
    const opt = select.options[select.selectedIndex]
    label.textContent = opt ? opt.textContent : ''
    btn.title = label.textContent
  }
  select._ddSync = sync
  select.addEventListener('change', sync)
  new MutationObserver(sync).observe(select, { childList: true })
  sync()

  function choose(value) {
    closeDropdown(true)
    if (value === select.value) return
    select.value = value
    sync()
    select.dispatchEvent(new Event('change', { bubbles: true }))
  }

  function open() {
    if (openDropdown && openDropdown.btn === btn) { closeDropdown(); return }
    closeDropdown()
    const items = Array.from(select.options).map((o) => {
      const item = el('div', {
        class: 'dd-item' + (o.value === select.value ? ' selected' : ''),
        role: 'option',
        tabindex: '-1',
        'aria-selected': String(o.value === select.value),
        title: o.textContent
      }, [el('span', { class: 'dd-item-text' }, o.textContent), gIcon('check', 16, 'dd-check')])
      item.addEventListener('click', (e) => { e.stopPropagation(); choose(o.value) })
      return item
    })
    const menu = el('div', { class: 'dd-menu', role: 'listbox' }, items)
    document.body.appendChild(menu)

    // Позиция: под кнопкой во всю её ширину, а если снизу не хватает места — над ней.
    // Пересчитывается каждый кадр, пока меню открыто: окно настроек появляется с
    // масштабом, и координаты кнопки в первые доли секунды ещё «плывут».
    let placeRAF = 0
    let last = ''
    let up = null
    const place = () => {
      const r = btn.getBoundingClientRect()
      const key = [r.left, r.top, r.width, window.innerWidth, window.innerHeight].map(Math.round).join()
      if (key !== last) {
        last = key
        const vw = window.innerWidth
        const vh = window.innerHeight
        const width = Math.min(Math.max(r.width, 220), vw - 16)
        menu.style.minWidth = width + 'px'
        menu.style.maxWidth = Math.max(width, Math.min(560, vw - 16)) + 'px'
        menu.style.left = Math.max(8, Math.min(r.left, vw - menu.offsetWidth - 8)) + 'px'
        const below = vh - r.bottom - 12
        const above = r.top - 12
        if (up === null) up = below < Math.min(menu.scrollHeight, 240) && above > below
        menu.classList.toggle('up', up)
        menu.style.maxHeight = (up ? above : below) + 'px'
        menu.style.top = up ? '' : (r.bottom + 6) + 'px'
        menu.style.bottom = up ? (vh - r.top + 6) + 'px' : ''
      }
      if (!document.body.contains(btn)) { closeDropdown(); return }
      placeRAF = requestAnimationFrame(place)
    }
    place()

    btn.setAttribute('aria-expanded', 'true')
    btn.classList.add('open')
    const focusItem = (i) => { const it = items[Math.max(0, Math.min(items.length - 1, i))]; if (it) { it.focus(); it.scrollIntoView({ block: 'nearest' }) } }
    focusItem(Math.max(0, select.selectedIndex))

    const onKey = (e) => {
      const i = items.indexOf(document.activeElement)
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closeDropdown(true) }
      else if (e.key === 'ArrowDown') { e.preventDefault(); focusItem(i + 1) }
      else if (e.key === 'ArrowUp') { e.preventDefault(); focusItem(i - 1) }
      else if (e.key === 'Home') { e.preventDefault(); focusItem(0) }
      else if (e.key === 'End') { e.preventDefault(); focusItem(items.length - 1) }
      else if ((e.key === 'Enter' || e.key === ' ') && i >= 0) { e.preventDefault(); choose(select.options[i].value) }
      else if (e.key === 'Tab') closeDropdown()
    }
    // Клик мимо меню закрывает его, но сам клик проходит дальше (как у системного списка)
    const onDown = (e) => { if (!menu.contains(e.target) && !btn.contains(e.target)) closeDropdown() }
    // Прокрутка страницы/панели под меню закрывает его (как у системного списка)
    const onScroll = (e) => { if (!menu.contains(e.target)) closeDropdown() }
    window.addEventListener('keydown', onKey, true)
    document.addEventListener('pointerdown', onDown, true)
    window.addEventListener('scroll', onScroll, true)
    openDropdown = {
      menu, btn,
      cleanup: () => {
        cancelAnimationFrame(placeRAF)
        window.removeEventListener('keydown', onKey, true)
        document.removeEventListener('pointerdown', onDown, true)
        window.removeEventListener('scroll', onScroll, true)
      }
    }
  }

  btn.addEventListener('click', (e) => { e.stopPropagation(); open() })
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!openDropdown) open() }
  })
  return wrap
}

// Те же настройки обработки, с которыми микрофон уходит в звонок (см. audioCaptureDefaults)
function micProcessingConstraints() {
  return { echoCancellation: true, autoGainControl: true, noiseSuppression: getPref('noiseSuppression') }
}

// Живой индикатор уровня микрофона (точки). Возвращает функцию остановки.
// liveTrack — уже идущий в звонок трек микрофона: тогда слушаем его, а не открываем микрофон
// второй раз. Второй захват того же микрофона с другой обработкой может мешать основному
// (у обоих своё автоусиление), а так индикатор показывает ровно то, что слышат собеседники.
async function startLevelDots(dots, deviceId, liveTrack) {
  let stream = null
  let ownStream = false
  let ctx = null
  let raf = 0
  const stop = () => {
    if (raf) cancelAnimationFrame(raf)
    raf = 0
    if (ctx) { try { ctx.close() } catch {} ctx = null }
    if (stream && ownStream) stream.getTracks().forEach((t) => t.stop())
    stream = null
    Array.from(dots.children).forEach((d) => d.classList.remove('on'))
  }
  try {
    if (liveTrack && liveTrack.readyState === 'live') {
      stream = new MediaStream([liveTrack])
    } else {
      ownStream = true
      stream = await navigator.mediaDevices.getUserMedia({ audio: { ...micProcessingConstraints(), ...(deviceId ? { deviceId: { exact: deviceId } } : {}) } })
    }
    ctx = new (window.AudioContext || window.webkitAudioContext)()
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 256
    ctx.createMediaStreamSource(stream).connect(analyser)
    const data = new Uint8Array(analyser.frequencyBinCount)
    const cells = Array.from(dots.children)
    const loop = () => {
      if (!document.body.contains(dots)) { stop(); return }
      analyser.getByteFrequencyData(data)
      const avg = data.reduce((a, b) => a + b, 0) / data.length
      const lit = Math.round(Math.min(1, avg / 90) * cells.length)
      cells.forEach((d, i) => d.classList.toggle('on', i < lit))
      raf = requestAnimationFrame(loop)
    }
    loop()
  } catch (e) { /* нет доступа к микрофону — точки просто не горят */ }
  return stop
}

// Поле пароля с кнопкой-глазиком, переключающей видимость введённого текста (type: password <-> text).
// Возвращает { wrapper, input } - wrapper вставляется в форму, input используется как обычное поле
// (value, addEventListener и т.д.), логика клика по глазику инкапсулирована здесь.
function makePasswordField(placeholder, maxlength, autocomplete) {
  const input = el('input', { type: 'password', placeholder, maxlength, autocomplete })
  const eyeIcon = el('i', { class: 'fas fa-eye' })
  const toggleBtn = el('button', { type: 'button', class: 'password-toggle-btn', tabindex: '-1', 'aria-label': 'Показать пароль' }, [eyeIcon])
  // Глазик не забирает фокус: нажатие не уводит курсор из поля, позиция курсора сохраняется
  toggleBtn.addEventListener('pointerdown', (e) => e.preventDefault())
  toggleBtn.addEventListener('mousedown', (e) => e.preventDefault())
  toggleBtn.addEventListener('click', () => {
    const shown = input.type === 'text'
    const focused = document.activeElement === input
    const a = input.selectionStart, b = input.selectionEnd
    input.type = shown ? 'password' : 'text'
    if (focused) { input.focus({ preventScroll: true }); try { input.setSelectionRange(a, b) } catch (e) {} }
    eyeIcon.className = shown ? 'fas fa-eye' : 'fas fa-eye-slash'
    toggleBtn.setAttribute('aria-label', shown ? 'Показать пароль' : 'Скрыть пароль')
  })
  const wrapper = el('div', { class: 'password-field' }, [input, toggleBtn])
  return { wrapper, input }
}

// ===================== АВТОРИЗАЦИЯ (регистрация / вход) =====================
// Требование: пользователь должен быть залогинен, чтобы попасть в приложение (звонок).
// Сессия хранится в httpOnly-cookie (см. server.js) - на фронтенде просто дёргаем /api/auth/me
// при загрузке и, если не авторизован, показываем экран логина/регистрации вместо лобби.

async function fetchMe() {
  try {
    const res = await fetch('/api/auth/me', { credentials: 'same-origin' })
    if (!res.ok) return null
    const data = await res.json()
    return data.user || null
  } catch {
    return null
  }
}

// Экран входа/регистрации в виде анимированной "раздвижной панели" (форма слева/справа,
// сплошная акцентная панель с призывом к действию сдвигается между ними). На десктопе -
// полноценная анимация сдвига (как в референсном видео, но сплошные цвета без градиентов).
// На узких экранах (телефон) 2-колоночная механика физически не влезает - там просто
// показываем текущую форму + текстовую подсказку-переключатель под ней (без анимации сдвига).
function renderAuthScreen(afterLoginRoomCode = '') {
  setCallActive(false)
  root.innerHTML = ''

  let mode = 'login' // 'login' | 'register'

  const screen = el('div', { class: 'auth-screen' })
  const container = el('div', { class: 'auth-container', 'data-mode': 'login' })

  // ---- Форма входа ----
  const loginErrorSlot = el('div', { class: 'auth-error', style: 'display:none' })
  const loginUsername = el('input', { type: 'text', placeholder: 'Юзернейм', maxlength: '25', autocomplete: 'username', autocapitalize: 'off', spellcheck: 'false' })
  const { wrapper: loginPasswordField, input: loginPassword } = makePasswordField('Пароль', '100', 'current-password')
  const loginSubmit = el('button', { type: 'button', class: 'auth-submit-btn' }, 'Войти')

  // Текстовая ссылка-переключатель под формой - видна только на узких экранах (телефон),
  // где двухпанельный слайдер физически не влезает (см. media query в style.css)
  const mobileToRegister = el('button', { type: 'button', class: 'auth-switch-link' }, ['Нет аккаунта? ', el('b', {}, 'Регистрация')])
  const mobileSwitchToRegister = el('div', { class: 'auth-mobile-switch' }, [mobileToRegister])

  const loginPanel = el('div', { class: 'auth-form-panel auth-signin' }, [
    el('h1', {}, 'Вход'),
    loginErrorSlot,
    loginUsername,
    loginPasswordField,
    loginSubmit,
    mobileSwitchToRegister
  ])

  // ---- Форма регистрации ----
  // "Отображаемое имя" (может быть на любом языке, включая кириллицу) - то, что видят другие
  // участники звонка. "Юзернейм" - технический идентификатор для входа в аккаунт (и в будущем -
  // для добавления в друзья), поэтому строго ограничен латиницей/цифрами/_/- .
  const registerErrorSlot = el('div', { class: 'auth-error', style: 'display:none' })
  const registerDisplayName = el('input', { type: 'text', placeholder: 'Имя', maxlength: '40', autocomplete: 'name' })
  const registerUsername = el('input', { type: 'text', placeholder: 'Юзернейм', maxlength: '24', autocomplete: 'username', autocapitalize: 'off', spellcheck: 'false' })
  const { wrapper: registerPasswordField, input: registerPassword } = makePasswordField('Пароль', '100', 'new-password')
  const registerSubmit = el('button', { type: 'button', class: 'auth-submit-btn' }, 'Создать аккаунт')

  const mobileToLogin = el('button', { type: 'button', class: 'auth-switch-link' }, ['Уже есть аккаунт? ', el('b', {}, 'Войти')])
  const mobileSwitchToLogin = el('div', { class: 'auth-mobile-switch' }, [mobileToLogin])

  const registerPanel = el('div', { class: 'auth-form-panel auth-signup' }, [
    el('h1', {}, 'Регистрация'),
    registerErrorSlot,
    registerDisplayName,
    registerUsername,
    registerPasswordField,
    registerSubmit,
    mobileSwitchToLogin
  ])

  // ---- Сдвигающаяся панель (вариант C «Свет» из канваса): плывущее «сияние», лого,
  // переливающееся название и одна строка-вопрос с кнопкой ----
  // Лого рисует anker.js (он подключается после app.js) — ждём, пока появится
  const authLogo = () => {
    const box = el('span', { class: 'auth-logo' })
    const fill = () => { if (window.VLLogo) box.appendChild(window.VLLogo(84, true)); else setTimeout(fill, 30) }
    fill()
    return box
  }
  const aurora = () => el('div', { class: 'auth-aurora', 'aria-hidden': 'true' }, [el('i'), el('i'), el('i'), el('i')])
  const toRegisterBtn = el('button', { type: 'button', class: 'auth-ghost-btn' }, 'Регистрация')
  const overlayRight = el('div', { class: 'auth-overlay-panel auth-overlay-right' }, [
    authLogo(),
    el('div', { class: 'auth-ttl' }, 'Voice Lobby'),
    el('p', { class: 'auth-q' }, 'Нет аккаунта?'),
    toRegisterBtn
  ])

  const toLoginBtn = el('button', { type: 'button', class: 'auth-ghost-btn' }, 'Войти')
  const overlayLeft = el('div', { class: 'auth-overlay-panel auth-overlay-left' }, [
    authLogo(),
    el('div', { class: 'auth-ttl' }, 'Voice Lobby'),
    el('p', { class: 'auth-q' }, 'Уже есть аккаунт?'),
    toLoginBtn
  ])

  const overlay = el('div', { class: 'auth-overlay' }, [aurora(), el('div', { class: 'auth-noise' }), overlayLeft, overlayRight])
  const overlayContainer = el('div', { class: 'auth-overlay-container' }, [overlay])

  container.appendChild(loginPanel)
  container.appendChild(registerPanel)
  container.appendChild(overlayContainer)
  // На телефоне сдвигающейся панели нет — то же «сияние» с лого шапкой над формой
  screen.appendChild(el('div', { class: 'auth-brand-mobile auth-hero' }, [aurora(), el('div', { class: 'auth-noise' }), el('div', { class: 'auth-hero__in' }, [authLogo(), el('div', { class: 'auth-ttl' }, 'Voice Lobby')])]))
  screen.appendChild(container)
  root.appendChild(screen)

  // Обе формы и обе половины синей панели всегда в разметке — видимую часть выбирает
  // CSS-сдвиг. Невидимое делаем inert: иначе Tab доходил до скрытой кнопки
  // «Зарегистрироваться», лежащей ровно под «Войти», и Enter/пробел запускал
  // регистрацию — на месте «Войти» появлялось «Регистрация…», кнопка блокировалась.
  function setMode(next) {
    if (next !== mode) container.classList.add('is-switched')
    mode = next
    container.dataset.mode = mode
    container.classList.toggle('right-panel-active', mode === 'register')
    const isLogin = mode === 'login'
    ;[[loginPanel, isLogin], [overlayRight, isLogin], [registerPanel, !isLogin], [overlayLeft, !isLogin]].forEach(([node, visible]) => {
      node.inert = !visible
      node.setAttribute('aria-hidden', visible ? 'false' : 'true')
    })
    // Фокус не должен остаться в спрятанной половине
    const active = document.activeElement
    if (active && active !== document.body && active.closest && active.closest('[inert]')) { try { active.blur() } catch {} }
    loginErrorSlot.style.display = 'none'
    loginErrorSlot.classList.remove('success')
    registerErrorSlot.style.display = 'none'
    registerErrorSlot.classList.remove('success')
  }

  setMode('login')

  toRegisterBtn.addEventListener('click', () => setMode('register'))
  toLoginBtn.addEventListener('click', () => setMode('login'))
  mobileToRegister.addEventListener('click', () => setMode('register'))
  mobileToLogin.addEventListener('click', () => setMode('login'))

  // type: 'error' (красный, по умолчанию) | 'success' (зелёный, для сообщения после регистрации)
  // Сообщения над формой: каждая ошибка — отдельной плашкой; inputs — какие поля подсветить
  function showMessage(slot, message, type = 'error', inputs = null) {
    const list = Array.isArray(message) ? message : [message]
    slot.__errInputs = inputs
    slot.classList.toggle('success', type === 'success')
    slot.replaceChildren(...list.map((m) => el('div', { class: 'auth-msg' }, m)))
    // Сообщение — тихой строкой прямо под полем, к которому относится (без поля — под паролем)
    const panel = slot.closest('.auth-form-panel')
    const target = (inputs && inputs[0]) || (panel && panel.querySelector('input[type="password"]'))
    const box = target && (target.closest('.password-field') || target.closest('.fld') || target)
    if (box && box.parentNode && box.nextSibling !== slot) box.after(slot)
    slot.style.display = 'block'
  }

  // Проверка до отправки — те же правила, что на сервере, но по пунктам: на каждое поле одна
  // ошибка (первая нарушенная), каждая — отдельной короткой строкой
  function validate(kind, usernameInput, passwordInput, displayNameInput) {
    const errs = []
    const bad = []
    const add = (msg, input) => { if (msg) { errs.push(msg); bad.push(input) } }
    const u = usernameInput.value.trim().replace(/^@+/, '')
    const pw = passwordInput.value
    if (displayNameInput) {
      const n = displayNameInput.value.trim()
      add(!n ? 'Введите имя' : !/^[\p{L}\p{N}_\- ]{1,40}$/u.test(n) ? 'Имя: только буквы, цифры, пробел, _ и -' : '', displayNameInput)
    }
    add(!u ? 'Введите юзернейм'
      : kind !== 'register' ? ''
      : !/^[A-Za-z]/.test(u) ? 'Начните юзернейм с английской буквы'
      : /[^A-Za-z0-9_-]/.test(u) ? 'Юзернейм: только a–z, цифры, _ и -'
      : u.length < 3 ? 'Юзернейм — минимум 3 символа' : '', usernameInput)
    add(!pw ? 'Введите пароль' : kind === 'register' && pw.length < 6 ? 'Пароль — минимум 6 символов' : '', passwordInput)
    return { errs, bad }
  }

  async function submit(kind, usernameInput, passwordInput, errorSlot, submitBtn, defaultLabel, loadingLabel, displayNameInput) {
    // Страховка для браузеров без inert: спрятанная форма не отправляется
    if (kind !== mode) return
    const username = usernameInput.value.trim()
    const password = passwordInput.value
    const displayName = displayNameInput ? displayNameInput.value.trim() : undefined

    const check = validate(kind, usernameInput, passwordInput, displayNameInput)
    // Показываем только первую ошибку — по одной за раз, без нагромождения
    if (check.errs.length) { showMessage(errorSlot, check.errs[0], 'error', [check.bad[0]]); return }

    errorSlot.style.display = 'none'
    errorSlot.classList.remove('success')
    submitBtn.disabled = true
    submitBtn.textContent = loadingLabel

    try {
      const endpoint = kind === 'login' ? '/api/auth/login' : '/api/auth/register'
      const payload = { username, password }
      if (displayNameInput) payload.displayName = displayName
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload)
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { const err = new Error(data.message || 'Ошибка авторизации'); err.code = data.error; throw err }

      submitBtn.disabled = false
      submitBtn.textContent = defaultLabel

      if (kind === 'register') {
        // По просьбе пользователя после регистрации не бросаем сразу в звонок - вместо этого
        // красиво (той же анимацией слайдера, что и обычное переключение форм) переводим на
        // форму входа и подставляем туда только что введённые юзернейм/пароль, чтобы пользователю
        // достаточно было просто нажать "Войти". Эндпоинт /api/auth/register сам создаёт сессию
        // (см. server.js) - разлогиниваем, чтобы вход происходил осознанно через форму логина.
        try { await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }) } catch {}
        registerDisplayName.value = ''
        registerUsername.value = ''
        registerPassword.value = ''
        setMode('login')
        loginUsername.value = username
        loginPassword.value = password
        showMessage(loginErrorSlot, 'Аккаунт создан — нажмите «Войти»', 'success')
        showToast('Регистрация завершена', 'success')
        loginSubmit.focus()
        return
      }

      state.currentUser = data.user
      if (typeof VL.onLogin === 'function') VL.onLogin(data.user, afterLoginRoomCode)
      else renderLobby(afterLoginRoomCode)
    } catch (e) {
      // Подсвечиваем только поле, к которому относится ошибка сервера
      const field = { username_taken: usernameInput, invalid_username: usernameInput, invalid_password: passwordInput, invalid_display_name: displayNameInput }[e.code]
      showMessage(errorSlot, e.message || 'Ошибка авторизации', 'error', field ? [field] : null)
      submitBtn.disabled = false
      submitBtn.textContent = defaultLabel
    }
  }

  loginSubmit.addEventListener('click', () => submit('login', loginUsername, loginPassword, loginErrorSlot, loginSubmit, 'Войти', 'Вход...'))
  registerSubmit.addEventListener('click', () => submit('register', registerUsername, registerPassword, registerErrorSlot, registerSubmit, 'Создать аккаунт', 'Создаём…', registerDisplayName))

  loginPassword.addEventListener('keydown', (e) => { if (e.key === 'Enter') loginSubmit.click() })
  loginUsername.addEventListener('keydown', (e) => { if (e.key === 'Enter') loginSubmit.click() })
  registerPassword.addEventListener('keydown', (e) => { if (e.key === 'Enter') registerSubmit.click() })
  registerUsername.addEventListener('keydown', (e) => { if (e.key === 'Enter') registerSubmit.click() })
  registerDisplayName.addEventListener('keydown', (e) => { if (e.key === 'Enter') registerSubmit.click() })
}

// ===================== ЛОББИ (экран входа) =====================

async function renderLobby(prefillRoomCode = '') {
  setCallActive(false)
  // «Подключаться с выключенным микрофоном» — стартовое положение переключателя в лобби
  // (его по-прежнему можно включить перед входом)
  if (getPref('joinMicMuted')) state.micEnabled = false
  // Требуем авторизацию перед лобби - если нет активной сессии, показываем экран входа/регистрации.
  if (!state.currentUser) {
    state.currentUser = await fetchMe()
  }
  const params = new URLSearchParams(location.search)
  const urlRoom = (prefillRoomCode || (location.pathname.startsWith('/room/') ? location.pathname.split('/room/')[1] : '') || params.get('room') || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '')
  // По ссылке на звонок можно зайти без аккаунта — гостем, под своим именем.
  // Создать новый звонок без аккаунта нельзя: тогда — экран входа
  const guest = !state.currentUser
  if (guest && !urlRoom) {
    renderAuthScreen(prefillRoomCode)
    return
  }

  root.innerHTML = ''
  // Звонок по ссылке: кода вводить не нужно. Пришли по ссылке /room/<код> — входим в эту
  // комнату (старые ссылки вроде /room/111 тоже работают); без кода — создаём новую
  // комнату, сразу заходим в неё и копируем ссылку для собеседников
  const creating = !urlRoom
  const autoCreate = creating && !!VL.autoCreateCall
  VL.autoCreateCall = false
  VL.pendingInviteCopied = false
  const idleLabel = creating ? 'Создать звонок' : 'Войти в звонок'

  // ---- Разметка как в канвасе «Вход в звонок»: слева превью, справа карточка ----
  let savedGuestName = ''
  try { savedGuestName = localStorage.getItem('vl:guest-name') || '' } catch (e) {}
  const me = state.currentUser || { displayName: savedGuestName, username: '' }
  const myName = me.displayName || me.username || 'Гость'
  const screen = el('div', { class: 'lobby-screen g-join' })
  // Ошибки — тихой строкой под полем или кнопкой, к которой относятся (как на экране входа)
  const errorSlot = el('div', { class: 'auth-error g-join__msg', style: 'display:none' })
  const showJoinError = (text) => {
    errorSlot.replaceChildren(el('div', { class: 'auth-msg' }, text))
    errorSlot.style.display = 'block'
  }

  // Превью: камера или крупная буква; сверху — индикатор микрофона, снизу — имя и кнопки
  const preview = el('div', { class: 'device-preview g-join__prev' })
  const previewVideo = el('video', { autoplay: true, muted: true, playsinline: true, 'webkit-playsinline': 'true' })
  watchLocalMirror(previewVideo) // задняя камера — без зеркала
  const noCam = el('div', { class: 'no-cam g-join__noc' }, [el('span', { class: 'g-join__ava' }, (Array.from(String(myName).trim())[0] || '?').toUpperCase())])
  const micDots = el('span', { class: 'lvl-dots g-meter', 'aria-hidden': 'true' })
  for (let i = 0; i < 12; i++) micDots.appendChild(el('i', {}))
  const micState = el('span', {}, state.micEnabled ? 'Микрофон работает' : 'Микрофон выключен')
  const meterPill = el('div', { class: 'g-join__meter' }, [micDots, micState])
  const namePill = el('div', { class: 'g-join__name' }, [el('span', { class: 'g-join__nm' }, myName), el('span', { class: 'g-you' }, '(Вы)')])
  const micToggleBtn = el('button', { type: 'button', class: 'g-cb join-toggle-btn', 'aria-label': 'Микрофон', title: 'Микрофон' }, [svgToggleIcon('mic')])
  const camToggleBtn = el('button', { type: 'button', class: 'g-cb join-toggle-btn', 'aria-label': 'Камера', title: 'Камера' }, [svgToggleIcon('cam')])
  preview.appendChild(previewVideo)
  preview.appendChild(noCam)
  preview.appendChild(meterPill)
  preview.appendChild(namePill)
  preview.appendChild(el('div', { class: 'g-join__cbar' }, [micToggleBtn, camToggleBtn]))

  function setJoinToggle(btn, on) {
    btn.dataset.off = on ? '0' : '1'
    btn.classList.toggle('on', on)
    btn.classList.toggle('off', !on)
  }
  setJoinToggle(micToggleBtn, state.micEnabled)
  setJoinToggle(camToggleBtn, state.cameraEnabled)
  preview.dataset.cam = state.cameraEnabled ? '1' : '0'

  camToggleBtn.addEventListener('click', async () => {
    state.cameraEnabled = !state.cameraEnabled
    setJoinToggle(camToggleBtn, state.cameraEnabled)
    preview.dataset.cam = state.cameraEnabled ? '1' : '0'
    if (state.cameraEnabled) {
      await switchCamera(state.selectedCamId)
    } else {
      if (state.previewStream) {
        state.previewStream.getTracks().forEach((t) => t.stop())
        state.previewStream = null
      }
      previewVideo.srcObject = null
      noCam.style.display = 'flex'
    }
  })

  micToggleBtn.addEventListener('click', async () => {
    state.micEnabled = !state.micEnabled
    setJoinToggle(micToggleBtn, state.micEnabled)
    micState.textContent = state.micEnabled ? 'Микрофон работает' : 'Микрофон выключен'
    meterPill.classList.toggle('is-off', !state.micEnabled)
    if (state.micEnabled) {
      await startMicMonitor(state.selectedMicId)
    } else {
      stopMicMonitor()
    }
  })
  meterPill.classList.toggle('is-off', !state.micEnabled)

  // Карточка: устройства и «Войти в звонок» / «Создать звонок» (кода больше нет — входят по ссылке)
  const micSelect = el('select', { 'aria-label': 'Микрофон' })
  const spkSelect = el('select', { 'aria-label': 'Динамики' })
  const camSelect = el('select', { 'aria-label': 'Камера' })
  const devices = { micSelect, spkSelect, camSelect, micDots }
  const field = (label, control) => el('div', { class: 'g-join__f' }, [el('span', { class: 'g-join__label' }, label), control])
  const spkField = field('Динамики', makeDropdown(spkSelect, 'spk'))
  if (!speakerSelectionSupported()) spkField.style.display = 'none'
  // Кнопка входа — «шаги подключения»: слева загрузка, текст шага перелистывается
  // («Соединяемся…» → «Микрофон и камера…»), справа точки прогресса; в конце кнопка
  // заливается зелёным и рисуется галочка. Звонок в это время собирается скрытым за
  // экраном входа и показывается уже готовым.
  const joinOk = svgIcon('<svg class="g-jb__ok" viewBox="0 0 36 36" width="22" height="22" fill="none" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18.5l6 6 12-13"/></svg>')
  let joinTxt = el('span', { class: 'g-jb__txt' }, idleLabel)
  const joinDots = [el('i'), el('i'), el('i')]
  const joinBtn = el('button', { type: 'button', class: 'g-join__btn g-jbc', 'data-st': 'idle' }, [
    el('span', { class: 'g-jb__ico', 'aria-hidden': 'true' }, [el('span', { class: 'g-jb__spin' }), joinOk]),
    el('span', { class: 'g-jb__txtbox' }, [joinTxt]),
    el('span', { class: 'g-jb__dots', 'aria-hidden': 'true' }, joinDots)
  ])
  function setJoinState(st, text = '', step = 0) {
    joinBtn.dataset.st = st
    joinBtn.disabled = st !== 'idle'
    const label = st === 'idle' ? idleLabel : text
    joinBtn.setAttribute('aria-label', label)
    if (joinTxt.textContent !== label) {
      // Новый текст шага въезжает снизу
      const next = el('span', { class: 'g-jb__txt is-in' }, label)
      joinTxt.replaceWith(next)
      joinTxt = next
    }
    joinDots.forEach((d, i) => { d.dataset.on = i < step ? '1' : '0' })
  }
  // Гость: имя, под которым его увидят в звонке, и вход в аккаунт для тех, у кого он есть
  const guestInput = guest ? el('input', { type: 'text', class: 'g-join__inp', placeholder: 'Гость', value: savedGuestName, maxlength: '40', autocomplete: 'name', spellcheck: 'false' }) : null
  if (guest) {
    const ava = noCam.querySelector('.g-join__ava')
    const nm = namePill.querySelector('.g-join__nm')
    guestInput.addEventListener('input', () => {
      const v = guestInput.value.trim()
      if (ava) ava.textContent = (Array.from(v)[0] || 'Г').toUpperCase()
      if (nm) nm.textContent = v || 'Гость'
      errorSlot.style.display = 'none'
    })
    guestInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin() })
  }
  // Одна карточка, как в Телемосте: по центру аватар (или камера), под ним «Ваше имя на
  // встрече», снизу — микрофон и камера, «Подключиться» и шестерёнка с выбором устройств
  const nameBlock = el('div', { class: 'g-join__who' }, [
    el('span', { class: 'g-join__who-l' }, 'Ваше имя на встрече'),
    guest ? guestInput : el('span', { class: 'g-join__who-n' }, myName)
  ])
  if (guest) guestInput.classList.add('g-join__who-inp')
  const setBtn = el('button', { type: 'button', class: 'g-cb g-join__setbtn', 'aria-label': 'Микрофон, динамики и камера', title: 'Устройства', 'aria-expanded': 'false' }, [gIcon('gear', 22)])
  const setPanel = el('div', { class: 'g-join__set', hidden: true }, [
    field('Микрофон', makeDropdown(micSelect, 'mic')),
    spkField,
    field('Камера', makeDropdown(camSelect, 'cam'))
  ])
  // Окно устройств — поверх экрана, над шестерёнкой (превью обрезает всё, что выходит за рамку)
  const placeSet = () => {
    const r = setBtn.getBoundingClientRect()
    setPanel.style.right = Math.max(16, window.innerWidth - r.right) + 'px'
    setPanel.style.bottom = Math.max(16, window.innerHeight - r.top + 12) + 'px'
  }
  const toggleSet = (on) => {
    if (on) placeSet()
    setPanel.hidden = !on
    setBtn.classList.toggle('on', on)
    setBtn.setAttribute('aria-expanded', on ? 'true' : 'false')
  }
  setBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleSet(setPanel.hidden) })
  document.addEventListener('pointerdown', (e) => {
    if (!setPanel.hidden && !setPanel.contains(e.target) && !setBtn.contains(e.target) && !(e.target.closest && e.target.closest('.dd-menu, .dd-list, [role="listbox"]'))) toggleSet(false)
  }, true)
  // Превью-прямоугольник остаётся как был (камера, индикатор микрофона, имя, кнопки);
  // под ним — имя на встрече, «Войти в звонок» и шестерёнка с выбором устройств
  const bar = el('div', { class: 'g-join__bar' }, [joinBtn])
  // Шестерёнка — в правом нижнем углу превью, рядом с кнопками микрофона и камеры
  preview.appendChild(el('div', { class: 'g-join__setcorner' }, [setBtn]))
  window.addEventListener('resize', () => { if (!setPanel.hidden) placeSet() })
  const col = el('div', { class: 'g-join__col' }, [preview, nameBlock, bar, errorSlot])

  screen.appendChild(gCallHeader(''))
  // Гостю — тихое «Войти» справа сверху: аккаунт нужен, чтобы звонить друзьям и писать в чаты
  if (guest) {
    const login = el('button', { type: 'button', class: 'g-join__login' }, 'Войти в аккаунт')
    login.addEventListener('click', () => { stopPreview(); renderAuthScreen(urlRoom) })
    screen.appendChild(login)
  }
  screen.appendChild(el('div', { class: 'g-join__body' }, [col]))
  screen.appendChild(setPanel)
  // «Звонок по ссылке»: экран подключения не показываем — сразу собираем звонок,
  // на это время только тихий индикатор по центру
  if (autoCreate) {
    screen.classList.add('g-join--ghost')
    screen.appendChild(el('div', { class: 'g-join__auto', role: 'status' }, [el('span', { class: 'g-jb__spin' }), el('span', {}, 'Создаём звонок…')]))
  }
  root.appendChild(screen)

  // ---- Управление превью камеры ----
  async function switchCamera(deviceId) {
    if (state.previewStream) {
      state.previewStream.getTracks().forEach((t) => t.stop())
      state.previewStream = null
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: deviceId ? { deviceId: { exact: deviceId } } : true,
        audio: false
      })
      state.previewStream = stream
      previewVideo.srcObject = stream
      applyLocalMirror(previewVideo)
      noCam.style.display = 'none'
    } catch (e) {
      noCam.style.display = 'flex'
    }
  }

  // ---- Индикатор уровня микрофона ----
  let stopLevel = null

  function stopMicMonitor() {
    if (stopLevel) { stopLevel(); stopLevel = null }
  }

  async function startMicMonitor(deviceId) {
    stopMicMonitor()
    stopLevel = await startLevelDots(devices.micDots, deviceId)
  }

  // ---- Заполнение списков устройств ----
  const speakerSupported = speakerSelectionSupported()

  async function populateDeviceLists() {
    let list = []
    try {
      list = await navigator.mediaDevices.enumerateDevices()
    } catch (e) {
      return
    }
    let saved = {}
    try {
      saved = { cam: localStorage.getItem('camDeviceId'), mic: localStorage.getItem('micDeviceId'), spk: localStorage.getItem('speakerDeviceId') }
    } catch {}
    state.selectedCamId = fillDeviceSelect(camSelect, 'cam', list.filter((d) => d.kind === 'videoinput'), saved.cam) || null
    state.selectedMicId = fillDeviceSelect(micSelect, 'mic', list.filter((d) => d.kind === 'audioinput'), saved.mic) || null
    state.selectedSpeakerId = speakerSupported
      ? (fillDeviceSelect(spkSelect, 'spk', list.filter((d) => d.kind === 'audiooutput'), saved.spk) || null)
      : null
  }

  camSelect.addEventListener('change', async () => {
    state.selectedCamId = camSelect.value || null
    if (state.selectedCamId) localStorage.setItem('camDeviceId', state.selectedCamId)
    if (state.cameraEnabled) await switchCamera(state.selectedCamId)
  })

  micSelect.addEventListener('change', async () => {
    state.selectedMicId = micSelect.value || null
    if (state.selectedMicId) localStorage.setItem('micDeviceId', state.selectedMicId)
    if (state.micEnabled) await startMicMonitor(state.selectedMicId)
  })

  spkSelect.addEventListener('change', () => {
    state.selectedSpeakerId = spkSelect.value || null
    if (state.selectedSpeakerId) localStorage.setItem('speakerDeviceId', state.selectedSpeakerId)
  })


  const onDeviceChange = () => populateDeviceLists()
  navigator.mediaDevices.addEventListener('devicechange', onDeviceChange)

  // start local camera preview (best effort), затем получить лейблы устройств и запустить индикатор микрофона
  // (только если соответствующее устройство включено переключателем "с чем входить")
  if (state.cameraEnabled) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false })
      state.previewStream = stream
      previewVideo.srcObject = stream
      noCam.style.display = 'none'
    } catch (e) {
      noCam.style.display = 'flex'
    }
  } else {
    noCam.style.display = 'flex'
  }

  await populateDeviceLists()
  if (state.micEnabled) {
    await startMicMonitor(state.selectedMicId)
    await populateDeviceLists() // обновить лейблы аудиоустройств после получения разрешения на микрофон
  }

  function stopPreview() {
    if (state.previewStream) {
      state.previewStream.getTracks().forEach((t) => t.stop())
      state.previewStream = null
    }
    stopMicMonitor()
    navigator.mediaDevices.removeEventListener('devicechange', onDeviceChange)
    if (VL.teardownLobby === stopPreview) VL.teardownLobby = null
  }
  // Оболочка вызывает это, когда уходит из лобби в чат/друзей: камера превью и индикатор
  // микрофона не должны работать на скрытом экране
  VL.teardownLobby = stopPreview

  async function doJoin() {
    const roomCode = urlRoom
    const guestName = guest ? guestInput.value.trim() : ''
    // Имя необязательно: без него сервер назовёт «Гость», «Гость 1», «Гость 2»…
    if (guest) { try { if (guestName) localStorage.setItem('vl:guest-name', guestName); else localStorage.removeItem('vl:guest-name') } catch (e) {} }
    // Если ранее этот же браузер создал комнату с таким кодом - подтягиваем сохранённый секрет создателя,
    // чтобы при повторном входе (например, обновление страницы) права хоста восстановились
    const savedHostSecret = roomCode ? localStorage.getItem(`hostSecret:${roomCode}`) : null

    setJoinState('load', creating ? 'Создаём звонок…' : 'Соединяемся…', 1)
    errorSlot.style.display = 'none'
    const startedAt = Date.now()
    let mediaAt = 0
    const fail = (e) => {
      screen.classList.remove('g-join--ghost')
      showJoinError((e && e.message) || 'Ошибка подключения. Проверьте интернет-соединение.')
      setJoinState('idle')
    }

    try {
      // displayName больше не передаётся - сервер берёт имя из авторизованной сессии (куки-cookie)
      const res = await fetch('/api/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ roomCode, hostSecret: savedHostSecret, guestName: guest ? guestName : undefined })
      })
      const data = await res.json()

      if (res.status === 401 && !guest) {
        state.currentUser = null
        renderAuthScreen(roomCode)
        return
      }

      if (!res.ok) {
        throw new Error(data.message || 'Не удалось подключиться')
      }

      if (data.isHost && data.hostSecret) {
        localStorage.setItem(`hostSecret:${data.roomCode}`, data.hostSecret)
      }

      await enterRoom(data, {
        onStage: (stage) => { if (stage === 'media') { mediaAt = Date.now(); setJoinState('load', 'Микрофон и камера…', 2) } },
        // Всё подключено и отрисовано: загрузка превращается в галочку, затем открывается звонок
        onReady: async () => {
          // Каждый шаг успевает прочитаться: всего не меньше секунды, «Микрофон и камера» — 450 мс
          // (при «Звонке по ссылке» экран подключения скрыт — не ждём, сразу в звонок)
          if (!autoCreate) {
            const now = Date.now()
            const wait = Math.max(1000 - (now - startedAt), mediaAt ? 450 - (now - mediaAt) : 0)
            if (wait > 0) await new Promise((r) => setTimeout(r, wait))
            setJoinState('ok', 'Вы в звонке', 3)
            await new Promise((r) => setTimeout(r, 620))
          }
          stopPreview()
          vlNavigate(`/room/${data.roomCode}`)
          // Создали звонок — ссылка для собеседников сразу в буфере обмена
          if (creating) {
            const link = `${location.origin}/room/${data.roomCode}`
            const ok = await copyToClipboard(link)
            // Без уведомлений: «скопировано» показывает кнопка «Скопировать ссылку» в пустом звонке
            if (ok) {
              if (VL.soloInviteShown && VL.soloInviteShown()) setTimeout(() => VL.flashInviteCopied(), 650)
              else VL.pendingInviteCopied = true
            }
          }
        },
        onFail: fail
      })
    } catch (e) {
      fail(e)
    }
  }

  joinBtn.addEventListener('click', doJoin)
  // «Звонок по ссылке» из меню «Новый звонок»: не ждём нажатия — сразу создаём и входим
  if (autoCreate) doJoin()
}

// ===================== КОМНАТА (звонок) =====================

async function enterRoom(joinData, opts = {}) {
  const { token, url, roomCode, displayName, maxParticipants, maxScreenShares, isHost, hostSecret } = joinData
  state.roomCode = roomCode
  state.displayName = displayName
  state.maxParticipants = maxParticipants || 5
  state.maxScreenShares = maxScreenShares || 2
  state.isHost = !!isHost
  state.hostSecret = hostSecret || null
  // Звонок уже завершён (выход/обрыв) — повторный вызов очистки ничего не делает
  let callCleanedUp = false
  // Объявлен здесь, а не рядом с setInterval ниже: если подключение не удалось, LiveKit шлёт
  // Disconnected раньше, чем код дошёл до интервала, и очистка падала с ReferenceError
  let screenTilesReconcileInterval = 0
  // Положить трубку можно и во время «Подключение…» (оболочка: отклонённый вызов, кнопка слева).
  // cleanupAndGoLobby — объявление функции ниже, доступно уже здесь.
  VL.leaveCall = cleanupAndGoLobby

  // На телефоне поле кода комнаты остаётся в фокусе: клавиатура закрывается уже после
  // перехода, и браузер оставляет страницу чуть прокрученной — экран звонка «ездил»
  // вверх-вниз. Снимаем фокус и возвращаем прокрутку в ноль до и после отрисовки.
  resetPageScroll(true)
  // behind: вход из экрана «Войти в звонок» — звонок собирается скрытым поверх него и
  // показывается, только когда подключение, камера/микрофон и участники уже готовы
  const behind = typeof opts.onReady === 'function'
  let preloadConnected = false
  deferredEnters = behind ? [] : null
  if (!behind) root.innerHTML = ''

  const screen = el('div', { class: behind ? 'room-screen is-preloading' : 'room-screen' })

  // ---- Верхняя панель ----
  const topbar = el('div', { class: 'room-topbar' })
  // Статус · код комнаты (кнопка копирования) · создатель — в одной рамке,
  // одним шрифтом: подписи приглушённые, код — основным цветом.
  const roomInfo = el('div', { class: 'room-info' })
  const statusDot = el('span', { class: 'status-dot connecting' })
  const statusText = el('span', { class: 'room-status-text' }, 'Подключение…')
  // Секундомер звонка: считает с момента, как вы подключились. Пока идёт подключение —
  // вместо него подпись статуса (CSS: .room-info.is-live).
  const callTimer = el('span', { class: 'room-timer', 'aria-label': 'Длительность звонка' }, '0:00')
  // Качество связи (после подключения — вместо точки): три полоски как у сигнала телефона,
  // по наведению/нажатию — карточка с пингом и параметрами вашего видео.
  // Полоски — SVG: у <i> по 3px на экранах с масштабом 125% браузер округлял ширину то до 3,
  // то до 4 пикселей, и одна полоска выглядела худой
  const connBars = svgIcon('<svg class="conn-bars g-bars" viewBox="0 0 18 16" width="18" height="16" aria-hidden="true"><rect x="0" y="11" width="3.2" height="5" rx="1.6"/><rect x="4.9" y="7.5" width="3.2" height="8.5" rx="1.6"/><rect x="9.8" y="4" width="3.2" height="12" rx="1.6"/><rect x="14.7" y="0" width="3.2" height="16" rx="1.6"/></svg>')
  // В капсуле шапки, как в канвасе: полоски связи · «24 мс» | секундомер
  const pingPill = el('span', { class: 'g-ping' }, '— мс')
  const pillSep = el('span', { class: 'g-pill-sep', 'aria-hidden': 'true' })
  const connTitle = el('span', { class: 'conn-card__title' }, 'Связь определяется…')
  const connPing = el('span', { class: 'conn-card__val' }, '—')
  const connVideo = el('span', { class: 'conn-card__val' }, '—')
  // Строка про видео есть только при включённой камере — иначе её просто нет
  const connVideoRow = el('div', { class: 'conn-card__row', hidden: '' }, [el('span', {}, 'Ваше видео'), connVideo])
  // Демонстрация экрана — только пока вы её ведёте
  const connScreen = el('span', { class: 'conn-card__val' }, '—')
  const connScreenRow = el('div', { class: 'conn-card__row', hidden: '' }, [el('span', {}, 'Демонстрация'), connScreen])
  // Браузер сам урезал качество — только когда это правда происходит, с причиной
  const connLimitRow = el('div', { class: 'conn-card__warn', hidden: '' })
  // Как идёт звук: UDP напрямую / TCP / через TURN — и сколько входящих пакетов звука теряется
  const connPath = el('span', { class: 'conn-card__val' }, '—')
  const connLoss = el('span', { class: 'conn-card__val' }, '—')
  const connCard = el('div', { class: 'conn-card', role: 'tooltip' }, [
    el('div', { class: 'conn-card__head' }, [el('span', { class: 'conn-card__dot' }), connTitle]),
    el('div', { class: 'conn-card__row' }, [el('span', {}, 'Пинг'), connPing]),
    el('div', { class: 'conn-card__row' }, [el('span', {}, 'Путь'), connPath]),
    el('div', { class: 'conn-card__row' }, [el('span', {}, 'Потери звука'), connLoss]),
    connVideoRow,
    connScreenRow,
    connLimitRow
  ])
  const roomStatus = el('span', { class: 'room-status', role: 'status', tabindex: '0' }, [statusDot, connBars, statusText, pingPill, pillSep, callTimer, connCard])
  roomInfo.appendChild(roomStatus)
  roomInfo.dataset.q = 'unknown'
  // Шапка как в макете «Голос — звонок»: слева логотип, по центру ничего; справа секундомер
  // и связь, «Скопировать ссылку» и «Участники». Код комнаты и корона в шапке больше не нужны.
  const topRight = el('div', { class: 'room-topbar__right' })
  topRight.appendChild(roomInfo)
  const copyLinkIcon = el('span', { class: 'g-copy-ico', 'aria-hidden': 'true' }, [gIcon('link', 18, 'g-copy-ico__link'), gIcon('check', 18, 'g-copy-ico__ok')])
  const copyLinkLabel = el('span', { class: 'room-copy-btn__label' }, 'Скопировать ссылку')
  const copyLinkBtn = el('button', { type: 'button', class: 'room-copy-btn', title: 'Скопировать ссылку на звонок', 'aria-label': 'Скопировать ссылку на звонок' }, [copyLinkIcon, copyLinkLabel])
  // Как у кнопки в карточке приглашения: зелёная «Ссылка скопирована» держится, пока курсор
  // на кнопке, и ещё 2,2 с после того, как он ушёл
  let copyLinkTimer = 0
  let copyLinkHovered = false
  const resetCopyLinkSoon = () => {
    clearTimeout(copyLinkTimer)
    copyLinkTimer = setTimeout(() => {
      copyLinkBtn.classList.remove('is-copied')
      copyLinkLabel.textContent = 'Скопировать ссылку'
    }, 2200)
  }
  copyLinkBtn.addEventListener('pointerenter', () => { copyLinkHovered = true; clearTimeout(copyLinkTimer) })
  copyLinkBtn.addEventListener('pointerleave', () => {
    copyLinkHovered = false
    if (copyLinkBtn.classList.contains('is-copied')) resetCopyLinkSoon()
  })
  // Кнопка сверху сама показывает «Ссылка на звонок скопирована» — без уведомления снизу,
  // которое закрывало кнопки звонка (так же — при автокопировании после «Звонка по ссылке»)
  const showLinkCopied = (text = 'Ссылка скопирована') => {
    copyLinkBtn.classList.add('is-copied')
    copyLinkLabel.textContent = text
    clearTimeout(copyLinkTimer)
    if (!copyLinkHovered) resetCopyLinkSoon()
  }
  VL.showLinkCopied = showLinkCopied
  copyLinkBtn.addEventListener('click', async () => {
    const ok = await copyToClipboard(location.href)
    if (!ok) { showToast('Не удалось скопировать ссылку', 'error'); return }
    showLinkCopied()
  })
  topRight.appendChild(copyLinkBtn)
  // «Звонок в отдельном окне»: в браузере — Document Picture-in-Picture (окно поверх всех
  // программ, как в Google Meet), в .exe — само окно приложения ужимается и встаёт поверх
  // остальных (electronAPI.setMiniMode). Где ни то ни другое недоступно, кнопки нет.
  const canMiniWindow = !!(window.electronAPI && typeof window.electronAPI.setMiniMode === 'function')
  // В Electron объект documentPictureInPicture есть, но окно не открывается («no window»),
  // поэтому в .exe — только мини-режим; старые сборки без него кнопку просто не показывают.
  const canPipWindow = !IS_ELECTRON && 'documentPictureInPicture' in window
  const popOutBtn = el('button', {
    class: 'ctrl-btn room-popout-btn',
    title: 'Звонок в отдельном окне поверх других программ',
    'aria-label': 'Звонок в отдельном окне'
  }, [el('i', { class: 'fas fa-up-right-from-square' })])
  // В шапке кнопки «в отдельном окне» больше нет (по просьбе); сама функция осталась в коде
  // Значок «Участники» — два человека (как в макете «Голос — звонок»): при наведении
  // передний коротко подпрыгивает, задний чуть позже сдвигается к нему
  const pplCount = el('span', { class: 'g-ppl-count' }, '1')
  const participantsBtn = el('button', { type: 'button', class: 'room-people-btn g-ppl-btn', title: 'Участники', 'aria-label': 'Участники', 'aria-pressed': 'false' }, [gIcon('people', 20, 'g-ico-pop'), pplCount])
  topRight.appendChild(participantsBtn)
  // Слева — «Voice Lobby · Звонок»; по нажатию возвращаемся к чатам, звонок продолжается
  const homeLink = gHomeLink('')
  topbar.appendChild(homeLink)
  topbar.appendChild(el('span', { class: 'g-callhead__spacer' }))
  topbar.appendChild(topRight)

  screen.appendChild(topbar)

  // ---- Основная область (сцена + сайдбар для демок) ----
  const roomMain = el('div', { class: 'room-main' })
  const stage = el('div', { class: 'stage' })
  const sidebar = el('div', { class: 'sidebar-participants' })
  roomMain.appendChild(stage)
  roomMain.appendChild(sidebar)
  screen.appendChild(roomMain)

  // ---- Панель управления ----
  const controls = el('div', { class: 'controls-bar' })

  // Микрофон и камера — свои SVG-иконки с чертой: при выключении (класс .off у кнопки)
  // черта «прочерчивается» поверх значка, при включении втягивается обратно (CSS).
  // Под чертой значок вырезан маской — черта не сливается с ним.
  const micBtn = el('button', { class: 'ctrl-btn active', title: 'Микрофон', 'aria-label': 'Микрофон' }, [svgToggleIcon('mic', 22)])
  const camBtn = el('button', { class: 'ctrl-btn active', title: 'Камера', 'aria-label': 'Камера' }, [svgToggleIcon('cam', 22)])
  const screenBtn = el('button', { class: 'ctrl-btn ctrl-btn--screen', title: 'Демонстрация экрана', 'aria-label': 'Демонстрация экрана' }, [gIcon('screen', 22, 'g-ico-hop')])
  const screenCountBadge = el('span', { class: 'badge-count', style: 'display:none' }, '0')
  screenBtn.appendChild(screenCountBadge)
  // Кнопка настроек устройств — сразу справа от демонстрации: микрофон, камера
  // и динамики переключаются прямо во время звонка через всплывающую панель ниже.
  const settingsBtn = el('button', { class: 'ctrl-btn ctrl-btn--settings', title: 'Настройки', 'aria-label': 'Настройки' }, [gIcon('sliders', 22)])
  // Видна только в отдельном окне: возвращает звонок в основное окно
  const popInBtn = el('button', {
    class: 'ctrl-btn ctrl-btn--pop-in',
    title: 'Вернуть звонок в основное окно',
    'aria-label': 'Вернуть звонок в основное окно'
  }, [el('i', { class: 'fas fa-down-left-and-up-right-to-center' })])

  // Демонстрация экрана через getDisplayMedia() не поддерживается в большинстве мобильных
  // браузеров (iOS Safari/Chrome, Android Chrome вне десктоп-режима) - без проверки пользователь
  // на телефоне видел бы активную кнопку, а по нажатию получал бы непонятную ошибку/тишину.
  // Скрываем кнопку целиком, если API физически отсутствует.
  const canScreenShare = !!(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function')

  // Панель парит поверх сцены: кнопки звонка — в «капсуле», «Выйти» — рядом
  const controlsPill = el('div', { class: 'controls-pill' })
  // «Выйти» — красная кнопка с трубкой внутри той же капсулы, после разделителя.
  // Трубка — Material Icons «call_end» (Apache 2.0); при наведении один раз качается.
  const leaveBtn = el('button', { type: 'button', class: 'leave-btn', title: 'Выйти из звонка', 'aria-label': 'Выйти из звонка' }, [gIcon('hang', 26, 'g-ico-rock')])

  // .exe: «Рисовать поверх экрана» — обычной кнопкой в панели звонка, а не плавающей синей
  // в углу (её прячет CSS, если старый .exe ещё добавляет её сам)
  const canDraw = IS_ELECTRON && typeof window.electronAPI.toggleDrawing === 'function'
  const drawBtn = canDraw
    ? el('button', { type: 'button', class: 'ctrl-btn ctrl-btn--draw', title: 'Рисовать поверх экрана (Ctrl+Shift+D)', 'aria-label': 'Рисовать поверх экрана' }, [gIcon('pen', 22)])
    : null
  if (drawBtn) drawBtn.addEventListener('click', () => { try { window.electronAPI.toggleDrawing() } catch {} })

  controlsPill.appendChild(micBtn)
  controlsPill.appendChild(camBtn)
  if (canScreenShare) controlsPill.appendChild(screenBtn)
  if (drawBtn) controlsPill.appendChild(drawBtn)
  controlsPill.appendChild(settingsBtn)
  controlsPill.appendChild(popInBtn)
  controlsPill.appendChild(el('span', { class: 'controls-sep', 'aria-hidden': 'true' }))
  controlsPill.appendChild(leaveBtn)
  controls.appendChild(controlsPill)
  screen.appendChild(controls)
  // Основной обработчик «Выйти» навешивается ниже, после подключения. Пока идёт «Подключение…»
  // (медленная сеть), кнопка тоже должна класть трубку, а не молчать.
  leaveBtn.addEventListener('click', () => {
    if (room.state !== LK.ConnectionState.Connected) cleanupAndGoLobby()
  })
  // Кнопки звонка проявляются по очереди слева направо
  Array.from(controlsPill.children).forEach((b, i) => playEnter(b, 80 + i * 50))

  root.appendChild(screen)

  // ---- Звонок в отдельном окне ----
  // pipWindow — окно Document Picture-in-Picture, куда целиком переезжает .room-screen
  // (узлы переносятся, а не копируются: обработчики, <video> и LiveKit продолжают работать).
  // miniWindow — режим .exe, где главное окно само становится маленьким и поверх всех.
  let pipWindow = null
  let pipPlaceholder = null
  let miniWindow = false
  // Пока звонок в PiP, основная вкладка обычно скрыта, а в скрытой вкладке браузер не крутит
  // requestAnimationFrame — пересчёт раскладки (новый участник, демка) не случился бы до
  // возвращения. Поэтому кадр просим у того окна, где сейчас звонок.
  const roomFrame = (cb) => (pipWindow || window).requestAnimationFrame(cb)
  // Панели настроек/участников объявлены ниже, после подключения к комнате: если нажать кнопку
  // ещё во время «Подключение…», обращение к ним бросило бы ReferenceError — глушим.
  function closeRoomPopups() {
    try { closeDevicePopup() } catch {}
    try { closeParticipantsPanel() } catch {}
  }

  // Стили в окно звонка. Свои таблицы (style.css и т.п.) копируем текстом — они применяются
  // сразу, без загрузки; иначе звонок первое мгновение виден без оформления (белый фон, огромный
  // логотип, полосы прокрутки). Чужие таблицы (иконки Font Awesome с CDN) текстом не читаются —
  // подключаем ссылкой и ждём загрузки (не дольше 1,5 с). Промис — когда всё готово.
  function copyStylesInto(doc) {
    const base = doc.createElement('style')
    base.textContent = 'html,body{margin:0;height:100%;overflow:hidden;background:#0f1115}'
    doc.head.appendChild(base)
    const pending = []
    for (const sheet of Array.from(document.styleSheets)) {
      let text = null
      try { text = Array.from(sheet.cssRules, (r) => r.cssText).join('\n') } catch {}
      if (text !== null) {
        const style = doc.createElement('style')
        style.textContent = text
        doc.head.appendChild(style)
      } else if (sheet.href) {
        const link = doc.createElement('link')
        link.rel = 'stylesheet'
        link.href = sheet.href
        pending.push(new Promise((resolve) => { link.onload = resolve; link.onerror = resolve }))
        doc.head.appendChild(link)
      }
    }
    const timeout = new Promise((resolve) => setTimeout(resolve, 1500))
    return Promise.race([Promise.all(pending), timeout])
  }

  async function openCallPip() {
    if (pipWindow) { try { pipWindow.focus() } catch {} return }
    let w
    try {
      w = await window.documentPictureInPicture.requestWindow({ width: 440, height: 340 })
    } catch (e) {
      console.error(e)
      showToast('Не удалось открыть отдельное окно', 'error')
      return
    }
    closeRoomPopups()
    pipWindow = w
    w.document.title = 'Voice Lobby — звонок'
    w.document.documentElement.classList.add('pip-doc')
    w.document.body.classList.add('pip-body')
    // Звонок переносим только когда окно уже оформлено
    await copyStylesInto(w.document)
    if (pipWindow !== w) return // окно успели закрыть, пока грузились стили

    pipPlaceholder = el('div', { class: 'pip-placeholder' }, [
      el('div', { class: 'pip-placeholder__card' }, [
        el('i', { class: 'fas fa-up-right-from-square pip-placeholder__icon', 'aria-hidden': 'true' }),
        el('h2', { class: 'pip-placeholder__title' }, 'Звонок открыт в отдельном окне'),
        el('p', { class: 'pip-placeholder__text' }, 'Окно звонка остаётся поверх других программ — можно спокойно переключаться.'),
        el('button', { type: 'button', class: 'pip-placeholder__btn', onclick: () => closeCallPip() }, 'Вернуть звонок сюда')
      ])
    ])
    screen.replaceWith(pipPlaceholder)
    screen.classList.add('is-compact', 'in-pip')
    w.document.body.appendChild(screen)

    w.addEventListener('resize', scheduleRelayout)
    w.addEventListener('pagehide', onCallPipClosed, { once: true })
    // Кадр, запрошенный у основной вкладки, может не прийти, пока она скрыта — не ждём его
    relayoutRAF = null
    relayout()
  }

  function closeCallPip() {
    if (pipWindow) { try { pipWindow.close() } catch {} }
  }

  // Окно закрыли (крестиком, кнопкой «вернуть» или при выходе из звонка) — звонок возвращается
  // на место заглушки. Если заглушки в документе уже нет (вышли в лобби), экран просто убираем.
  function onCallPipClosed() {
    pipWindow = null
    screen.classList.remove('is-compact', 'in-pip')
    if (pipPlaceholder && pipPlaceholder.isConnected) {
      pipPlaceholder.replaceWith(screen)
      relayoutRAF = null
      relayout()
    } else {
      screen.remove()
    }
    pipPlaceholder = null
  }

  async function setMiniWindow(on) {
    if (miniWindow === on) return
    miniWindow = on
    if (on) closeRoomPopups()
    screen.classList.toggle('is-compact', on)
    try { await window.electronAPI.setMiniMode(on) } catch (e) { console.error(e) }
    scheduleRelayout()
  }

  popOutBtn.addEventListener('click', () => {
    try { popOutBtn.blur() } catch {}
    if (canMiniWindow) setMiniWindow(true)
    else openCallPip()
  })
  popInBtn.addEventListener('click', () => {
    if (pipWindow) closeCallPip()
    else if (miniWindow) setMiniWindow(false)
  })

  resetPageScroll()
  // Клавиатура на мобильных закрывается с анимацией — добиваем сброс, когда она уехала
  setTimeout(resetPageScroll, 350)

  // ---- LiveKit Room ----
  const room = new LK.Room({
    adaptiveStream: true,
    dynacast: true,
    // Маршрутизация удалённого аудио через Web Audio API (GainNode), а не напрямую через
    // HTMLMediaElement.volume. Это нужно для корректной работы регулятора громкости >100%:
    // родная громкость <audio>/<video> ограничена диапазоном [0,1] и браузер бросает исключение
    // при попытке выставить больше 1 - из-за этого слайдер "залипал"/не реагировал на верхних значениях.
    // GainNode такого ограничения не имеет и позволяет усиливать сигнал выше 100% без ошибок.
    // Как было до 14.11 (#133): переход на обычные <audio> вместе с правками битрейта/приоритетов
    // испортил связь — звонок возвращён к этим, проверенным настройкам.
    webAudioMix: true,
    // Камера: просим до 1080p/30 (если вебка умеет меньше — браузер отдаст её максимум)
    videoCaptureDefaults: {
      resolution: LK.VideoPresets.h1080.resolution,
      ...(state.selectedCamId ? { deviceId: state.selectedCamId } : {})
    },
    audioCaptureDefaults: {
      ...micProcessingConstraints(),
      ...(state.selectedMicId ? { deviceId: state.selectedMicId } : {})
    },
    ...(state.selectedSpeakerId ? { audioOutput: { deviceId: state.selectedSpeakerId } } : {}),
    // Главный слой камеры — до 3.5 Мбит/с (было ~1.7 у пресета 720p), запасные слои 360p и 720p
    // вместо 180p/360p: на плохой сети картинка проседает не до «мыла», а до 720p. Демонстрацию
    // это не трогает — у неё свои параметры (screenShareEncoding, media-quality.js)
    // Звук — на стандартных настройках LiveKit (как до #133): без своих битрейта/RED/DTX/приоритетов
    publishDefaults: {
      simulcast: true,
      videoEncoding: { maxBitrate: 3500000, maxFramerate: 30, priority: 'high' },
      videoSimulcastLayers: [LK.VideoPresets.h360, LK.VideoPresets.h720],
      degradationPreference: 'balanced'
    }
  })
  state.room = room

  // Секундомер: 0:00 → 59:59 → 1:00:00. Запускается при первом «Подключено» и
  // не сбрасывается при переподключениях — это длительность всего вашего звонка.
  let callStartedAt = 0
  let callTimerId = 0
  function formatCallTime(ms) {
    const t = Math.max(0, Math.floor(ms / 1000))
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60
    const ss = String(s).padStart(2, '0')
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
  }
  // Тик выровнен по границе секунды от начала звонка (+25 мс запаса): у setInterval тики
  // уплывали, и если один приходился на 1,999 с, а следующий на 3,001 — счёт прыгал на 2 секунды
  function tickCallTimer() {
    const ms = Date.now() - callStartedAt
    callTimer.textContent = formatCallTime(ms)
    clearTimeout(callTimerId)
    callTimerId = setTimeout(tickCallTimer, 1000 - (ms % 1000) + 25)
  }

  function setStatus(text, cls) {
    statusDot.className = `status-dot ${cls}`
    statusText.textContent = text
    statusDot.title = text
    roomInfo.classList.toggle('is-live', cls === '')
    if (cls === '' && !callStartedAt) {
      callStartedAt = Date.now()
      state.callStartedAt = callStartedAt // для таймера на кнопке «В звонке» в шапке чата
      tickCallTimer()
    }
    // Знак в шапке: при подключении/переподключении анимирован всё время, в звонке — статичный
    const sigil = document.querySelector('.room-topbar .ank-pulse')
    if (sigil) sigil.classList.toggle('is-live', cls === 'connecting')
  }

  // ---- Качество связи: полоски + карточка «пинг / ваше видео» ----
  // Уровень присылает сам LiveKit (ConnectionQualityChanged: excellent/good/poor/lost).
  // Пинг и видео читаем из WebRTC-статистики — раз в секунду и только пока карточка открыта.
  const CONN_LABEL = { excellent: 'Связь отличная', good: 'Связь хорошая', poor: 'Связь слабая', lost: 'Связь потеряна', unknown: 'Связь определяется…' }
  function setConnQuality(q) {
    const key = CONN_LABEL[q] ? q : 'unknown'
    roomInfo.dataset.q = key
    connTitle.textContent = CONN_LABEL[key]
    roomStatus.setAttribute('aria-label', CONN_LABEL[key])
  }
  room.on(LK.RoomEvent.ConnectionQualityChanged, (quality, participant) => {
    if (participant === room.localParticipant) setConnQuality(quality)
  })

  function pairRtt(report) {
    let rtt = null
    report.forEach((r) => {
      if (rtt !== null) return
      if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected) && typeof r.currentRoundTripTime === 'number') rtt = r.currentRoundTripTime
    })
    if (rtt === null) report.forEach((r) => { if (rtt === null && r.type === 'remote-inbound-rtp' && typeof r.roundTripTime === 'number') rtt = r.roundTripTime })
    return rtt
  }
  // qualityLimitationReason из outbound-rtp: браузер сам снизил разрешение/частоту кадров
  const LIMIT_REASON = { bandwidth: 'слабый интернет', cpu: 'не хватает процессора' }
  const fmtVideo = (v) => v ? `${v.h}p` + (v.fps ? ` · ${Math.round(v.fps)} к/с` : '') : '—'
  // Выбранная пара ICE → чем на самом деле идут медиа
  function pairPath(report) {
    let pair = null
    report.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) pair = report.get(r.selectedCandidatePairId) || pair })
    if (!pair) report.forEach((r) => { if (!pair && r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) pair = r })
    const loc = pair && report.get(pair.localCandidateId)
    if (!loc) return null
    const proto = String(loc.protocol || '').toUpperCase()
    if (loc.candidateType === 'relay') return `TURN (${String(loc.relayProtocol || proto || '?').toUpperCase()})`
    return proto === 'TCP' ? 'TCP напрямую' : 'UDP напрямую'
  }
  let audioPrev = null // { lost, recv, conc, tot } — прошлый замер, чтобы считать потери за последние секунды
  async function readConnStats() {
    let rtt = null
    let path = null
    let aLost = 0, aRecv = 0, aConc = 0, aTot = 0
    let video = null
    let shareVid = null
    const limits = {} // camera / screen → причина снижения
    const lp = room.localParticipant
    for (const pub of lp.trackPublications.values()) {
      const sender = pub.track && pub.track.sender
      if (!sender) continue
      const rep = await sender.getStats()
      if (rtt === null) rtt = pairRtt(rep)
      if (!path) path = pairPath(rep)
      const kind = pub.source === LK.Track.Source.Camera ? 'camera' : pub.source === LK.Track.Source.ScreenShare ? 'screen' : ''
      if (!kind) continue
      rep.forEach((r) => {
        if (r.type !== 'outbound-rtp') return
        if (LIMIT_REASON[r.qualityLimitationReason] && !limits[kind]) limits[kind] = r.qualityLimitationReason
        if (!r.frameHeight) return
        const cur = kind === 'camera' ? video : shareVid
        if (!cur || r.frameHeight > cur.h) {
          const v = { h: r.frameHeight, fps: r.framesPerSecond }
          if (kind === 'camera') video = v; else shareVid = v
        }
      })
    }
    // Входящий звук собеседников: потерянные пакеты и «додуманные» браузером куски (хрип/рация)
    for (const p of room.remoteParticipants.values()) {
      for (const pub of p.trackPublications.values()) {
        if (pub.kind !== 'audio' || !pub.track || !pub.track.receiver) continue
        const rep = await pub.track.receiver.getStats()
        if (!path) path = pairPath(rep)
        rep.forEach((r) => {
          if (r.type !== 'inbound-rtp' || r.kind !== 'audio') return
          aLost += Math.max(0, r.packetsLost || 0); aRecv += r.packetsReceived || 0
          aConc += r.concealedSamples || 0; aTot += r.totalSamplesReceived || 0
        })
      }
    }
    // Своих треков нет (всё выключено) — пинг по входящему соединению
    if (rtt === null) {
      outer: for (const p of room.remoteParticipants.values()) {
        for (const pub of p.trackPublications.values()) {
          const receiver = pub.track && pub.track.receiver
          if (!receiver) continue
          rtt = pairRtt(await receiver.getStats())
          if (rtt !== null) break outer
        }
      }
    }
    // Треков нет вовсе (вошли без камеры и микрофона, одни) — пинг сигнального канала LiveKit
    if (rtt === null) {
      const sig = room.engine && room.engine.client && room.engine.client.rtt
      if (typeof sig === 'number' && sig > 0) rtt = sig / 1000
    }
    if (rtt !== null) {
      pingPill.dataset.ok = '1'
      // Оценки LiveKit ещё нет — полоски сразу по пингу (его оценка потом заменит эту)
      if (roomInfo.dataset.q === 'unknown') setConnQuality(rtt < 0.15 ? 'excellent' : rtt < 0.3 ? 'good' : 'poor')
    }
    connPing.textContent = rtt === null ? '—' : `${Math.round(rtt * 1000)} мс`
    pingPill.textContent = rtt === null ? '— мс' : `${Math.round(rtt * 1000)} мс`
    connPath.textContent = path || '—'
    if (aRecv + aLost > 0) {
      const pv = audioPrev && audioPrev.recv <= aRecv ? audioPrev : { lost: 0, recv: 0, conc: 0, tot: 0 }
      const dl = aLost - pv.lost, dr = aRecv - pv.recv, dc = aConc - pv.conc, dt = aTot - pv.tot
      if (dl + dr > 0) {
        const loss = Math.max(0, dl) / (Math.max(0, dl) + dr) * 100
        const conc = dt > 0 ? Math.max(0, dc) / dt * 100 : 0
        connLoss.textContent = `${loss < 10 ? loss.toFixed(1) : Math.round(loss)}%` + (conc >= 1 ? ` · заглушено ${Math.round(conc)}%` : '')
        connLoss.dataset.bad = loss >= 3 || conc >= 5 ? '1' : ''
      }
      audioPrev = { lost: aLost, recv: aRecv, conc: aConc, tot: aTot }
    } else connLoss.textContent = '—'
    connVideoRow.hidden = !lp.isCameraEnabled
    if (lp.isCameraEnabled) connVideo.textContent = fmtVideo(video)
    connScreenRow.hidden = !lp.isScreenShareEnabled
    if (lp.isScreenShareEnabled) connScreen.textContent = fmtVideo(shareVid)
    // «Видео снижено: слабый интернет» / «Демонстрация снижена: не хватает процессора»
    const camLimit = lp.isCameraEnabled && limits.camera
    const scrLimit = lp.isScreenShareEnabled && limits.screen
    let limitText = ''
    if (camLimit && scrLimit && camLimit === scrLimit) limitText = `Видео и демонстрация снижены: ${LIMIT_REASON[camLimit]}`
    else if (camLimit) limitText = `Видео снижено: ${LIMIT_REASON[camLimit]}`
    else if (scrLimit) limitText = `Демонстрация снижена: ${LIMIT_REASON[scrLimit]}`
    connLimitRow.hidden = !limitText
    connLimitRow.textContent = limitText
  }
  let connStatsTimer = 0
  function startConnStats() {
    if (connStatsTimer) return
    const run = () => readConnStats().catch(() => {})
    run()
    connStatsTimer = setInterval(run, 1000)
  }
  function stopConnStats() { clearInterval(connStatsTimer); connStatsTimer = 0 }
  // Пинг в шапке виден всегда: сразу после входа опрашиваем часто, пока не появится первое
  // значение, дальше — раз в 2 с (карточка по наведению обновляет его ещё и каждую секунду)
  function startPingLoop() {
    const tick = () => {
      if (callCleanedUp) return
      readConnStats().catch(() => {}).finally(() => {
        if (!callCleanedUp) setTimeout(tick, pingPill.dataset.ok ? 2000 : 300)
      })
    }
    tick()
  }
  // Раз в 15 с отправляем на сервер техническую сводку звонка (без имён и содержимого): путь медиа,
  // потери, провалы захвата микрофона, заглушённый звук, нагрузка от видео. По ней разбираемся
  // с жалобами на качество — что именно рвёт звук: сеть, устройство говорящего или слушающего.
  function startCallTelemetry() {
    const sid = Math.random().toString(36).slice(2, 8)
    let prev = null, prevAt = 0
    const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0)
    async function collect() {
      const c = { aSent: 0, aSrcDur: 0, aDrop: 0, aDropEv: 0, aRemLost: 0, inLost: 0, inRecv: 0, inConc: 0, inTot: 0, inJbDelay: 0, inJbCount: 0, vLimCpu: 0, vLimBw: 0, vDur: 0, vNack: 0, vSent: 0, vBytes: 0, vEncMs: 0, vEnc: 0, vinDec: 0, vinDrop: 0, vinFreeze: 0, vinLost: 0, vinRecv: 0 }
      const g = { path: null, rtt: null, pubs: 0, subs: 0, scr: '', cam: '', aRemFrac: null, enc: '' }
      const lp = room.localParticipant
      for (const pub of lp.trackPublications.values()) {
        const sender = pub.track && pub.track.sender
        if (!sender) continue
        g.pubs++
        const rep = await sender.getStats()
        if (!g.path) g.path = pairPath(rep)
        if (g.rtt === null) g.rtt = pairRtt(rep)
        rep.forEach((r) => {
          if (r.type === 'media-source' && r.kind === 'audio' && pub.source === LK.Track.Source.Microphone) {
            c.aSrcDur += num(r.totalSamplesDuration); c.aDrop += num(r.droppedSamplesDuration); c.aDropEv += num(r.droppedSamplesEvents)
          } else if (r.type === 'outbound-rtp' && r.kind === 'audio' && pub.source === LK.Track.Source.Microphone) {
            c.aSent += num(r.packetsSent)
          } else if (r.type === 'remote-inbound-rtp' && r.kind === 'audio' && pub.source === LK.Track.Source.Microphone) {
            c.aRemLost += Math.max(0, num(r.packetsLost)); if (typeof r.fractionLost === 'number') g.aRemFrac = r.fractionLost
          } else if (r.type === 'outbound-rtp' && r.kind === 'video') {
            const d = r.qualityLimitationDurations || {}
            c.vLimCpu += num(d.cpu); c.vLimBw += num(d.bandwidth); c.vDur += num(d.cpu) + num(d.bandwidth) + num(d.none) + num(d.other)
            c.vNack += num(r.nackCount); c.vSent += num(r.packetsSent); c.vBytes += num(r.bytesSent); c.vEncMs += num(r.totalEncodeTime) * 1000; c.vEnc += num(r.framesEncoded)
            if (r.frameHeight) {
              const t = `${r.frameWidth}x${r.frameHeight}@${Math.round(num(r.framesPerSecond))}`
              if (pub.source === LK.Track.Source.ScreenShare) { g.scr = t; g.enc = (r.encoderImplementation || '') + (r.powerEfficientEncoder ? '/hw' : '') } else if (!g.cam || r.frameHeight > parseInt(g.cam.split('x')[1], 10)) g.cam = t
            }
          }
        })
      }
      for (const p of room.remoteParticipants.values()) {
        for (const pub of p.trackPublications.values()) {
          const receiver = pub.track && pub.track.receiver
          if (!receiver) continue
          g.subs++
          const rep = await receiver.getStats()
          if (!g.path) g.path = pairPath(rep)
          if (g.rtt === null) g.rtt = pairRtt(rep)
          rep.forEach((r) => {
            if (r.type !== 'inbound-rtp') return
            if (r.kind === 'audio') {
              c.inLost += Math.max(0, num(r.packetsLost)); c.inRecv += num(r.packetsReceived); c.inConc += num(r.concealedSamples); c.inTot += num(r.totalSamplesReceived)
              c.inJbDelay += num(r.jitterBufferDelay) * 1000; c.inJbCount += num(r.jitterBufferEmittedCount)
            } else {
              c.vinDec += num(r.framesDecoded); c.vinDrop += num(r.framesDropped); c.vinFreeze += num(r.totalFreezesDuration) * 1000
              c.vinLost += Math.max(0, num(r.packetsLost)); c.vinRecv += num(r.packetsReceived)
            }
          })
        }
      }
      return { c, g }
    }
    const tick = async () => {
      if (callCleanedUp) return
      try {
        if (room.state === 'connected') {
          const now = performance.now()
          const { c, g } = await collect()
          if (prev && g.pubs + g.subs > 0) {
            const dt = (now - prevAt) / 1000
            const d = {}
            for (const k in c) d[k] = c[k] >= prev[k] ? c[k] - prev[k] : c[k]
            const pct = (a, b) => (b > 0 ? Math.round(a / b * 1000) / 10 : null)
            const lp = room.localParticipant
            const mic = lp.isMicrophoneEnabled
            const body = {
              room: state.roomCode, sid, app: IS_ELECTRON ? 'exe' : 'web', ua: (navigator.userAgent.match(/(Edg|OPR|YaBrowser|Firefox|Chrome|Version)\/[\d]+/g) || []).slice(-2).join(' ') + (/Mobile|Android|iPhone/.test(navigator.userAgent) ? ' mob' : ''),
              cores: navigator.hardwareConcurrency || 0, hidden: document.hidden ? 1 : 0, n: room.remoteParticipants.size + 1,
              path: g.path, rtt: g.rtt === null ? null : Math.round(g.rtt * 1000), dt: Math.round(dt),
              mic: mic ? 1 : 0,
              // доля реального времени, которую микрофон реально отдал (≈100 — норма; меньше — провалы захвата)
              micCap: mic ? pct(d.aSrcDur, dt) : null, micDropMs: Math.round(d.aDrop * 1000), micDropEv: d.aDropEv,
              micPps: mic ? Math.round(d.aSent / dt) : null, micUpLoss: pct(d.aRemLost, d.aSent + d.aRemLost),
              inLoss: pct(d.inLost, d.inLost + d.inRecv), inConc: pct(d.inConc, d.inTot), inJbMs: d.inJbCount > 0 ? Math.round(d.inJbDelay / d.inJbCount) : null,
              cam: lp.isCameraEnabled ? g.cam : '', scr: lp.isScreenShareEnabled ? g.scr : '', enc: lp.isScreenShareEnabled ? g.enc : '',
              vKbps: Math.round(d.vBytes * 8 / dt / 1000), vEncMs: d.vEnc > 0 ? Math.round(d.vEncMs / d.vEnc * 10) / 10 : null,
              vLimCpu: pct(d.vLimCpu, d.vDur), vLimBw: pct(d.vLimBw, d.vDur), vNack: d.vNack,
              vinFps: Math.round(d.vinDec / dt), vinDrop: d.vinDrop, vinFreezeMs: Math.round(d.vinFreeze), vinLoss: pct(d.vinLost, d.vinLost + d.vinRecv)
            }
            fetch('/api/call-stats', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true }).catch(() => {})
          }
          prev = c; prevAt = now
        }
      } catch {}
      if (!callCleanedUp) setTimeout(tick, 15000)
    }
    setTimeout(tick, 5000)
  }
  roomStatus.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') startConnStats() })
  roomStatus.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && !roomStatus.classList.contains('is-open')) stopConnStats() })
  roomStatus.addEventListener('focus', startConnStats)
  roomStatus.addEventListener('blur', () => { roomStatus.classList.remove('is-open'); stopConnStats() })
  // Телефон: наведения нет — карточка открывается и закрывается нажатием
  roomStatus.addEventListener('click', () => {
    if (!roomInfo.classList.contains('is-live')) return
    const open = roomStatus.classList.toggle('is-open')
    if (open) startConnStats(); else stopConnStats()
  })

  // ---- Приглашение, когда в звонке пока только ты ----
  // Отдельная раскладка "пустой комнаты": слева большая карточка себя (камера или аккуратные
  // инициалы), справа - призыв позвать других и крупная кнопка "Скопировать ссылку".
  // Как только подключается второй участник, карточка убирается и сетка становится обычной.
  let soloInviteCard = null
  let soloCopyTimer = null
  // Карточка-приглашение уже на экране (её кнопка «Скопировать ссылку» живая)
  VL.soloInviteShown = () => !!(soloInviteCard && soloInviteCard.isConnected && VL.flashInviteCopied)

  function getSoloInviteCard() {
    if (soloInviteCard) return soloInviteCard

    const btnIcon = el('span', { class: 'g-copy-ico', 'aria-hidden': 'true' }, [gIcon('link', 18, 'g-copy-ico__link'), gIcon('check', 18, 'g-copy-ico__ok')])
    const btnLabel = el('span', {}, 'Скопировать ссылку')
    const copyBtn = el('button', { type: 'button', class: 'solo-copy-btn' }, [btnIcon, btnLabel])

    copyBtn.addEventListener('click', async () => {
      // Реальный адрес комнаты - ровно то, что открыто в адресной строке
      const link = location.href
      const ok = await copyToClipboard(link)

      if (!ok) {
        showToast('Не удалось скопировать ссылку', 'error')
        return
      }
      // Короткое подтверждение прямо на кнопке + тост
      copyBtn.classList.add('is-copied')
      btnLabel.textContent = 'Ссылка скопирована'
      // Под курсором кнопка остаётся зелёной сколько угодно; назад в «Скопировать ссылку»
      // она возвращается только через 2,2 с после того, как курсор с неё ушёл
      // (раньше отсчёт шёл от клика, и к моменту ухода курсора зелёный уже заканчивался).
      clearTimeout(soloCopyTimer)
      if (!copyHovered) scheduleCopyReset()
    })

    let copyHovered = false
    function scheduleCopyReset() {
      clearTimeout(soloCopyTimer)
      soloCopyTimer = setTimeout(() => {
        copyBtn.classList.remove('is-copied')
        btnLabel.textContent = 'Скопировать ссылку'
      }, 2200)
    }
    copyBtn.addEventListener('pointerenter', () => { copyHovered = true; clearTimeout(soloCopyTimer) })
    copyBtn.addEventListener('pointerleave', () => {
      copyHovered = false
      if (copyBtn.classList.contains('is-copied')) scheduleCopyReset()
    })

    // Автокопирование при входе в созданный звонок: та же анимация «скопировано» на этой кнопке
    VL.flashInviteCopied = () => {
      copyBtn.classList.add('is-copied')
      btnLabel.textContent = 'Ссылка скопирована'
      if (!copyHovered) scheduleCopyReset()
    }
    if (VL.pendingInviteCopied) { VL.pendingInviteCopied = false; setTimeout(() => VL.flashInviteCopied(), 650) }

    soloInviteCard = el('div', { class: 'solo-invite' }, [
      el('h2', { class: 'solo-invite__title' }, 'Чтобы пригласить других участников, отправьте им ссылку на звонок'),
      copyBtn,
      el('p', { class: 'solo-invite__hint' }, 'Как только кто-то подключится, он появится рядом с вами.')
    ])
    playEnter(soloInviteCard, 120) // чуть позже своей плитки
    return soloInviteCard
  }

  // ---- Инкрементальная расстановка узлов в контейнере ----
  // Переставляет только то, что реально изменилось: узлы, которых быть не должно, убираются,
  // остальные двигаются в нужный порядок. Если изменений нет - DOM не трогается вообще.
  // Камера участника сейчас показывает видео (а не аватарку)
  function cameraShown(t) { return !!(t && t.video && t.video.srcObject && t.placeholder.style.display === 'none') }
  let relayoutRaf = 0
  function scheduleRelayout() { if (!relayoutRaf) relayoutRaf = requestAnimationFrame(() => { relayoutRaf = 0; relayout() }) }

  function placeTiles(container, nodes) {
    for (const child of Array.from(container.children)) {
      if (!nodes.includes(child)) child.remove()
    }
    nodes.forEach((node, i) => {
      const current = container.children[i]
      if (current !== node) container.insertBefore(node, current || null)
    })
  }

  // ---- «Главный на весь экран» (spotlight) ----
  // Когда в звонке двое и больше (и нет демонстраций), один участник — большая плитка
  // слева, остальные — колонка справа. Главный: последний говоривший собеседник, иначе
  // первый собеседник; своя плитка главной не становится.
  let spotlightSpeaker = null
  let spotlightSpeakerTimer = 0

  function pickSpotlight() {
    const localId = room.localParticipant.identity
    const ids = Array.from(cameraTilesMap.keys())
    if (spotlightSpeaker && cameraTilesMap.has(spotlightSpeaker)) return spotlightSpeaker
    return ids.find((id) => id !== localId) || ids[0]
  }

  function relayout() {
    // ВАЖНО ("баг: при уменьшении окна Chrome демонстрация исчезает и остаётся пустое место"):
    // раньше эта функция брала тайлы из document.querySelectorAll('.camera-tile'/'.screen-tile')
    // и начинала с stage.innerHTML = '' / sidebar.innerHTML = ''. Источником правды был DOM, а не
    // screenTilesMap/cameraTilesMap - поэтому любой тайл, который на момент вызова оказался вне
    // документа (его только что вынули из контейнера, видео ушло в PiP-окно, пришла гонка событий
    // LiveKit), в выборку не попадал, а затем терялся вместе с очищенным контейнером: демонстрация
    // продолжала идти (счётчик на кнопке показывал 1), но на сцене оставалась пустая область. Чаще
    // всего relayout() вызывает именно resize окна - отсюда "исчезает при уменьшении окна Chrome".
    // Плюс innerHTML='' физически вынимал <video> из документа и ставил его на паузу ("чёрный
    // экран" после выхода из fullscreen). Теперь источник правды - Map'ы тайлов, а DOM приводится
    // к нужному виду инкрементально (placeTiles): при обычном ресайзе узлы не переставляются
    // вовсе, трек не переподключается, демонстрация не мигает и не может пропасть.
    pplCount.textContent = String(Math.max(1, cameraTilesMap.size))
    // Панель участников объявлена ниже (после подключения) — до этого просто пропускаем
    try { refreshPeoplePanel() } catch {}
    // Демонстрация показывается прямо в плитке участника: сетка та же, что без неё, только на
    // месте его плитки — его экран (крупной отдельной сцены и колонки сбоку больше нет)
    const screensBy = new Map()
    screenTilesMap.forEach((t, sid) => {
      const info = state.screenShares.get(sid)
      const who = info ? info.identity : ''
      if (!screensBy.has(who)) screensBy.set(who, [])
      screensBy.get(who).push(t.tile)
    })
    const gridTiles = []
    // Если у участника одновременно демонстрация и камера — камера маленьким окошком в углу его
    // демонстрации (клик по окошку меняет их местами)
    const pipTiles = new Set()
    screenTilesMap.forEach((s) => s.tile.classList.remove('has-pip'))
    cameraTilesMap.forEach((t, identity) => {
      const own = screensBy.get(identity)
      if (own) {
        gridTiles.push(...own); screensBy.delete(identity)
        if (cameraShown(t)) {
          const host = own[0]
          host.classList.add('has-pip')
          t.tile.classList.add('tile--pip')
          if (t.tile.parentNode !== host) { host.appendChild(t.tile); t.video.play().catch(() => {}) }
          pipTiles.add(t.tile)
        }
      } else gridTiles.push(t.tile)
      if (!pipTiles.has(t.tile)) t.tile.classList.remove('tile--pip')
    })
    screenTilesMap.forEach((s) => { if (!s.tile.classList.contains('has-pip')) s.tile.classList.remove('is-swapped') })
    screensBy.forEach((tiles) => gridTiles.push(...tiles)) // демонстрация без плитки камеры (на всякий случай)
    const cameraTiles = gridTiles
    const hasScreenShares = false
    // "Я один в комнате" - особая раскладка с приглашением (см. getSoloInviteCard)
    const isSolo = cameraTiles.length === 1
    // Как в канвасе: камеры — равной сеткой плиток 16:9 (без «главного» участника)
    const isSpotlight = false
    // Две демонстрации рядом имеют смысл только на очень широкой сцене: паре кадров 16:9
    // нужна пропорция около 32:9, иначе друг под другом они получаются заметно крупнее
    // (на телефоне и в узком окне — тем более). Считаем по фактической сцене, а не по ширине окна.
    const stageH = stage.clientHeight
    const stageRatio = stageH > 0 ? stage.clientWidth / stageH : 1.6
    const sideBySideScreens = false

    stage.classList.toggle('g-grid', !hasScreenShares)
    stage.classList.toggle('stage-solo', isSolo)
    stage.classList.toggle('stage-centered', !isSolo && !isSpotlight)
    stage.classList.toggle('stage-spotlight', isSpotlight)
    roomMain.classList.toggle('is-spotlight', isSpotlight)
    stage.classList.toggle('screen-count-2', hasScreenShares && sideBySideScreens)

    // Сколько камер на сцене - от этого зависит размер плиток (CSS: .cam-count-N).
    // Без этого плитки всегда были одной ширины и на большом экране вдвоем выглядели потерянно.
    const camCount = hasScreenShares || isSpotlight ? 0 : Math.min(cameraTiles.length, 5)
    for (let n = 1; n <= 5; n++) stage.classList.toggle(`cam-count-${n}`, camCount === n)

    // Плитки камер, уступившие место демонстрации, — вне сцены (звук идёт отдельными <audio>)
    cameraTilesMap.forEach((t) => { if (!gridTiles.includes(t.tile) && !pipTiles.has(t.tile) && t.tile.parentNode) t.tile.remove() })
    if (isSpotlight) {
      const mainId = pickSpotlight()
      const localId = room.localParticipant.identity
      const others = Array.from(cameraTilesMap.keys()).filter((id) => id !== mainId)
      // Своя миниатюра — последней (внизу колонки)
      others.sort((a, b) => (a === localId) - (b === localId))
      cameraTilesMap.forEach((t, id) => t.tile.classList.toggle('is-main', id === mainId))
      placeTiles(stage, [cameraTilesMap.get(mainId).tile])
      placeTiles(sidebar, others.map((id) => cameraTilesMap.get(id).tile))
      sidebar.style.display = 'flex'
    } else {
      cameraTilesMap.forEach((t) => t.tile.classList.remove('is-main'))
      placeTiles(stage, isSolo ? cameraTiles.concat([getSoloInviteCard()]) : cameraTiles)
      const n = isSolo ? 2 : cameraTiles.length
      const wide = stageRatio >= 1.2
      // Вертикальная сцена (телефон, узкое окно): плитки не 16:9, а делят всю высоту —
      // до трёх участников одной колонкой, дальше в две; нечётная последняя — на всю ширину
      const portrait = !isSolo && stageRatio < 1
      // Горизонтальная сцена: число колонок, при котором плитки 16:9 получаются самыми крупными
      let cols = 1
      let tileW = 0
      // Отступы сцены (padding в redesign.css): 24px по бокам, 16px сверху и снизу; между плитками 16px
      const PAD_X = 48, PAD_Y = 32, GAP = 16
      if (portrait) { cols = n <= 3 ? 1 : 2; tileW = (stage.clientWidth - PAD_X) / cols }
      else {
        const W = Math.max(1, stage.clientWidth - PAD_X), H = Math.max(1, stageH - PAD_Y)
        const opts = []
        for (let c = 1; c <= n; c++) {
          const r = Math.ceil(n / c)
          if (c > 1 && Math.ceil(n / (c - 1)) === r) continue // лишняя колонка, рядов столько же
          opts.push({ c, r, w: Math.min((W - (c - 1) * GAP) / c, (H - (r - 1) * GAP) / r * 16 / 9) })
        }
        // Самые крупные плитки, но при почти равном размере (до 12%) — меньше рядов: двое
        // встают рядом, а не столбиком; трое — 2+1 или в ряд, а не три этажа узких полосок
        const max = Math.max(...opts.map((o) => o.w))
        const pick = opts.filter((o) => o.w >= max * 0.88).sort((a, b) => a.r - b.r || b.w - a.w)[0]
        cols = pick.c
        tileW = pick.w
      }
      // Узкие плитки: громкость сворачивается в кнопку, чтобы не закрывать имя
      stage.classList.toggle('is-tight', !isSolo && tileW > 0 && tileW < 300)
      stage.classList.toggle('is-portrait', portrait)
      stage.classList.toggle('is-odd', portrait && cols === 2 && n % 2 === 1)
      stage.style.setProperty('--cols', String(cols))
      stage.style.setProperty('--rows', String(Math.ceil(n / cols)))
      placeTiles(sidebar, [])
      sidebar.style.display = 'none'
    }
    stage.style.gridTemplateColumns = ''

    screenCountBadge.style.display = state.screenShares.size > 0 ? 'block' : 'none'
    screenCountBadge.textContent = String(state.screenShares.size)

    // Защитная сетка: если <video> всё же оказался на паузе (браузер ставит видео на паузу, когда
    // узел вынимали из документа - например, при первом монтировании тайла), продолжаем
    // воспроизведение. Если видео и так играет, ничего не делаем.
    stage.querySelectorAll('video').forEach((v) => { if ((v.srcObject || v.src) && v.paused) v.play().catch(() => {}) })
    sidebar.querySelectorAll('video').forEach((v) => { if ((v.srcObject || v.src) && v.paused) v.play().catch(() => {}) })
  }

  // Пересчёт раскладки собран в одну rAF-очередь: поворот телефона, ресайз окна Electron и
  // изменение размеров самого контейнера сводятся к одному вызову за кадр.
  let relayoutRAF = null
  function scheduleRelayout() {
    if (relayoutRAF) return
    relayoutRAF = roomFrame(() => {
      relayoutRAF = null
      // ВАЖНО ("баг: полный экран открывается на 1мс и закрывается"): по спецификации Fullscreen
      // API перемещение элемента в DOM принудительно завершает fullscreen, а requestFullscreen()
      // сам вызывает resize. relayout() теперь идемпотентен и при простом ресайзе DOM не трогает,
      // но если раскладка реально меняется, узлы переставятся - поэтому, пока тайл в нативном
      // fullscreen, откладываем пересчёт до его закрытия (см. fullscreenchange ниже).
      if (document.fullscreenElement) return
      relayout()
    })
  }
  window.addEventListener('resize', scheduleRelayout)
  window.addEventListener('orientationchange', scheduleRelayout)
  // Контейнер сцены может менять размер и без window resize (окно Electron, появление сайдбара,
  // виртуальная клавиатура). ResizeObserver ловит это напрямую; relayout() идемпотентен, поэтому
  // обратной связи "ресайз -> ресайз" не возникает.
  let stageResizeObserver = null
  if (typeof ResizeObserver === 'function') {
    stageResizeObserver = new ResizeObserver(() => scheduleRelayout())
    stageResizeObserver.observe(roomMain)
  }
  // Как только fullscreen закрывается (штатно или из-за гонки выше) - пересчитываем раскладку
  // разово, чтобы вернуть тайл на его место в сетке.
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) scheduleRelayout()
  })

  // ---- Высота вьюпорта на мобильных ----
  // На iOS Safari адресная строка и панель жестов меняют высоту видимой области без window
  // resize, а 100vh считается по "большому" вьюпорту - интерфейс уезжает под панели. CSS уже
  // использует 100svh/100dvh, а --app-vh даёт точное значение для внутреннего полного экрана.
  let viewportRAF = null
  function syncViewportHeight() {
    if (viewportRAF) return
    viewportRAF = requestAnimationFrame(() => {
      viewportRAF = null
      const vv = window.visualViewport
      const h = Math.round(vv ? vv.height : window.innerHeight)
      if (h > 0) document.documentElement.style.setProperty('--app-vh', h + 'px')
    })
  }
  syncViewportHeight()
  window.addEventListener('resize', syncViewportHeight)
  window.addEventListener('orientationchange', syncViewportHeight)
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncViewportHeight)
    window.visualViewport.addEventListener('scroll', syncViewportHeight)
  }

  // ---- Регулятор громкости (слайдер + иконка), общий для камеры и демонстрации ----
  // ---- Громкость участника — «резиновая капсула» из канваса: чёрная капсула, белая полоса
  // без ручки; тянешь за край — вся капсула упруго тянется. Значок динамика — выключить звук.
  // Шкала 0…150% (как раньше), полоса заполняется пропорционально.
  const VOL_MAX = 1.5
  function makeVolumeControl(onChange, initial = 1) {
    const t = document.createElement('template')
    t.innerHTML = '<svg class="g-vol__spk" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 9.5h3.5L11 5.5v13l-4.5-4H3z"/><g fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path class="w1" d="M14 10a3 3 0 0 1 0 4"/><path class="w2" d="M16.5 8a6 6 0 0 1 0 8"/><path class="w3" d="M19 6a9 9 0 0 1 0 12"/><path class="vx" d="M15 9.5l5 5M20 9.5l-5 5"/></g></svg>'
    const spk = t.content.firstElementChild
    const fill = el('div', { class: 'g-vol__fl' })
    const track = el('div', { class: 'g-vol__tr' }, [fill])
    const spkBtn = el('button', { type: 'button', class: 'g-vol__btn', 'aria-label': 'Выключить звук участника' }, [spk])
    const wrap = el('div', { class: 'volume-control g-vol', role: 'slider', 'aria-label': 'Громкость', 'aria-valuemin': '0', 'aria-valuemax': '150', tabindex: '0' }, [spkBtn, track])
    let value = initial
    let beforeMute = initial > 0 ? initial : 1
    function paint(v) {
      value = Math.max(0, Math.min(VOL_MAX, v))
      fill.style.width = (value / VOL_MAX * 100) + '%'
      fill.dataset.zero = value === 0 ? '1' : '0'
      spk.dataset.lvl = value === 0 ? '0' : value < 0.4 ? '1' : value < 0.9 ? '2' : '3'
      wrap.setAttribute('aria-valuenow', String(Math.round(value * 100)))
    }
    wrap._set = paint
    paint(initial)
    // Резина за краем как в Пункте управления: капсула тянется к курсору от противоположного края
    // и чуть сплющивается; упёрлись в край — динамик коротко подпрыгивает
    let atEdge = false
    function setFromX(x) {
      const r = track.getBoundingClientRect()
      const k = (x - r.left) / r.width
      const over = k < 0 ? k * r.width : k > 1 ? (k - 1) * r.width : 0
      if (over) {
        // Точка опоры — правый край (как и у набухания); при растяжке вправо капсула
        // сдвигается так, что левый край стоит на месте
        const w = wrap.offsetWidth || 1
        const d = Math.min(22, Math.sqrt(Math.abs(over)) * 2.4)
        const sx = 1 + d / w * 1.6
        const tx = over > 0 ? w * (sx - 1) + d * 0.35 : -d * 0.35
        wrap.style.transform = `translateX(${tx.toFixed(2)}px) scale(${sx.toFixed(4)}, ${(1 - Math.min(0.16, d / 140)).toFixed(4)})`
      } else wrap.style.transform = ''
      const edge = k <= 0 || k >= 1
      if (edge && !atEdge && dragging) { spk.classList.remove('is-bump'); void spk.getBoundingClientRect(); spk.classList.add('is-bump'); setTimeout(() => spk.classList.remove('is-bump'), 130) }
      atEdge = edge
      paint(Math.max(0, Math.min(1, k)) * VOL_MAX)
      if (value > 0) beforeMute = value
      onChange(value)
    }
    let dragging = false
    let downX = 0
    wrap.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.g-vol__btn')) return
      e.stopPropagation()
      dragging = true
      downX = e.clientX
      wrap.dataset.drag = '1'
      // Нажатие сразу переносит громкость под курсор — шкала доезжает с пружиной, дальше идёт за курсором
      wrap.dataset.jump = '1'
      try { wrap.setPointerCapture(e.pointerId) } catch {}
      atEdge = true
      setFromX(e.clientX)
    })
    wrap.addEventListener('pointermove', (e) => {
      if (!dragging) return
      if (wrap.dataset.jump === '1' && Math.abs(e.clientX - downX) > 3) wrap.dataset.jump = '0'
      setFromX(e.clientX)
    })
    const end = () => { if (!dragging) return; dragging = false; wrap.dataset.drag = '0'; wrap.dataset.jump = '0'; wrap.style.transform = '' }
    wrap.addEventListener('pointerup', end)
    wrap.addEventListener('pointercancel', end)
    wrap.addEventListener('wheel', (e) => { e.preventDefault(); paint(value - Math.sign(e.deltaY) * 0.1); if (value > 0) beforeMute = value; onChange(value) }, { passive: false })
    wrap.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); paint(value + 0.1); onChange(value) }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); paint(value - 0.1); onChange(value) }
    })
    spkBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      if (value > 0) { beforeMute = value; paint(0) } else paint(beforeMute || 1)
      onChange(value)
    })
    wrap.addEventListener('click', (e) => e.stopPropagation())
    wrap.addEventListener('dblclick', (e) => e.stopPropagation())
    return wrap
  }

  // Синхронизировать капсулу громкости на тайле с меню демонстрации (оба управляют одним значением)
  function syncVolumeControlUI(wrap, v) {
    if (wrap && wrap._set) wrap._set(v)
  }

  // Аватарка участника: своя — из аккаунта, чужая — из metadata токена LiveKit (её кладёт сервер)
  function myAvatarUrl() {
    const me = (window.VL && VL.store && VL.store.me) || state.currentUser
    return safeAvatar(me && me.avatarUrl)
  }
  function participantAvatarUrl(identity) {
    try {
      const p = room.getParticipantByIdentity(identity)
      return safeAvatar(p && p.metadata && JSON.parse(p.metadata).avatar)
    } catch { return null }
  }
  function safeAvatar(url) { return typeof url === 'string' && /^\/api\/files\/[0-9a-f]+$/i.test(url) ? url : null }
  // Кружок: фото, если есть, иначе инициалы; фото не загрузилось — тоже инициалы
  function avatarCircle(name, url, extra = '') {
    const circle = el('div', { class: `avatar-circle${extra ? ' ' + extra : ''}` }, initials(name))
    if (url) {
      const img = el('img', { src: url, alt: '', draggable: 'false', decoding: 'async' })
      img.addEventListener('load', () => { circle.textContent = ''; circle.appendChild(img); circle.classList.add('has-img') }, { once: true })
    }
    return circle
  }

  function makeCameraTile(identity, name, isLocal, hostBadge) {
    const tile = el('div', { class: `tile camera-tile${isLocal ? ' is-local' : ''}`, id: `tile-cam-${identity}` })
    const video = el('video', { autoplay: true, playsinline: true, 'webkit-playsinline': 'true', ...(isLocal ? { muted: true } : {}) })
    if (isLocal) watchLocalMirror(video) // передняя — зеркально, задняя — как есть
    // Своё превью браузер не выносит в окно «картинка в картинке»: там оно было бы без зеркала
    if (isLocal) video.disablePictureInPicture = true
    const placeholder = el('div', { class: 'no-video-placeholder' }, [avatarCircle(name, isLocal ? myAvatarUrl() : participantAvatarUrl(identity))])
    const micIcon = el('span', { class: 'g-tile-muted', style: 'display:none' }, [gIcon('micOff', 16)])
    // По умолчанию считаем камеру выключенной (большинство участников входят с выключенной камерой),
    // индикатор скрывается явно как только подтверждается активная камера-трек
    const camIcon = el('span', { class: 'g-tile-camoff', style: isLocal ? 'display:none' : 'display:inline' })
    // Имя на плитке как в канвасе: у своей — «Имя (Вы)», «(Вы)» приглушённое; пока говорит — полоски
    const eq = el('span', { class: 'g-eq', 'aria-hidden': 'true' }, [el('i'), el('i'), el('i')])
    const labelChildren = [camIcon, micIcon, eq, el('span', { class: 'g-tile-name' }, name), isLocal ? el('span', { class: 'g-you' }, '(Вы)') : null]
    if (hostBadge) labelChildren.push(el('span', { class: 'host-crown g-tile-crown', title: 'Создатель комнаты' }, [gIcon('crown', 15)]))
    const label = el('div', { class: 'tile-label' }, labelChildren)
    tile.appendChild(video)
    tile.appendChild(placeholder)
    tile.appendChild(label)

    // Полноэкранный режим для тайла камеры (выбрать конкретного участника "на весь экран")
    const fsBtn = el('button', { class: 'tile-fullscreen-btn g-tt g-tt--fs', title: 'На весь экран', 'aria-label': 'На весь экран' }, [gIcon('expand', 17, 'g-fs-in'), gIcon('compress', 17, 'g-fs-out')])
    fsBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      toggleTileFullscreen(tile)
    })
    // «На весь экран» — в правом нижнем углу плитки, остальные кнопки — справа сверху
    tile.appendChild(fsBtn)
    const tools = el('div', { class: 'g-ttools' })
    tile.appendChild(tools)
    tile.addEventListener('dblclick', (e) => { if (tile.classList.contains('tile--pip')) e.stopPropagation(); else toggleTileFullscreen(tile) })
    // Окошко камеры в углу демонстрации: клик — поменять местами с экраном
    tile.addEventListener('click', (e) => {
      // Меняемся только кликом по окошку: когда камера большая, окошко — это экран (обработчик в makeScreenTile)
      const host = tile.parentElement
      if (!tile.classList.contains('tile--pip') || !host || host.classList.contains('is-swapped')) return
      e.stopPropagation()
      host.classList.add('is-swapped')
    })
    // Камеру включили/выключили во время демонстрации — пересобрать раскладку (окошко появится/уйдёт)
    new MutationObserver(() => { if (state.screenShares.size) scheduleRelayout() }).observe(placeholder, { attributes: true, attributeFilter: ['style'] })

    let volumeCtl = null
    let kickBtn = null
    if (!isLocal) {
      // Громкость голоса конкретного собеседника (не влияет на других)
      volumeCtl = makeVolumeControl((v) => {
        const p = room.getParticipantByIdentity(identity)
        if (p) setPeerVolume(p, v, LK.Track.Source.Microphone)
      })
      // Громкость — капсулой в правом нижнем углу плитки (как в канвасе)
      tile.appendChild(volumeCtl)
      // Кнопка "выгнать участника" - видна только создателю комнаты (слева, чтобы не конфликтовать с fullscreen справа)
      if (state.isHost) {
        kickBtn = el('button', { class: 'tile-kick-btn g-tt g-tt--kick', title: 'Выгнать из звонка', 'aria-label': 'Выгнать из звонка' }, [gIcon('kick', 17)])
        kickBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          kickParticipant(identity, name)
        })
        tools.appendChild(kickBtn)
      }
    }
    playEnter(tile)
    return { tile, video, placeholder, label, micIcon, camIcon, volumeCtl, kickBtn, fsBtn }
  }

  // Обновить видимость иконки "микрофон выключен" на тайле участника по его identity
  function updateMicIndicator(identity, muted) {
    const t = cameraTilesMap.get(identity)
    if (t && t.micIcon) t.micIcon.style.display = muted ? 'inline' : 'none'
  }

  // Обновить видимость иконки "камера выключена" на тайле участника по его identity
  function updateCamIndicator(identity, off) {
    const t = cameraTilesMap.get(identity)
    if (t && t.camIcon) t.camIcon.style.display = off ? 'inline' : 'none'
  }

  // ---- Выгнать участника из комнаты (доступно только создателю) ----
  async function kickParticipant(identity, name) {
    if (!state.isHost || !state.hostSecret) return
    if (!confirm(`Выгнать «${name}» из звонка?`)) return
    try {
      const res = await fetch(`/api/rooms/${state.roomCode}/kick`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetIdentity: identity, hostSecret: state.hostSecret })
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.message || 'Не удалось удалить участника')
      showToast(`${name} выгнан из звонка`)
    } catch (e) {
      showToast(e.message || 'Не удалось выгнать участника', 'error')
    }
  }

  // ---- Полноэкранный режим тайла: нативный + фолбэк для iPhone ----
  // На iOS Safari Fullscreen API у обычных элементов отсутствует (document.fullscreenEnabled
  // false, Element.requestFullscreen нет вовсе) - раньше кнопка "на весь экран" там просто
  // показывала ошибку. Теперь порядок такой:
  //   1) нативный requestFullscreen (десктоп, Android, Electron);
  //   2) webkitEnterFullscreen у самого <video> (системный плеер iPhone) — только для демонстрации;
  //   3) "внутренний" полный экран - тайл раскрывается на весь вьюпорт через CSS
  //      (position: fixed + высота 100dvh/--app-vh + safe-area), без Fullscreen API.
  // Во всех трёх случаях повторное нажатие/Escape возвращает обычную раскладку.
  const NATIVE_FS_SUPPORTED = !!(
    typeof document !== 'undefined' &&
    document.fullscreenEnabled &&
    typeof Element !== 'undefined' &&
    typeof Element.prototype.requestFullscreen === 'function'
  )

  // ---- Плавность перехода в полный экран и обратно ----
  // Раньше и вход, и выход были мгновенными "прыжками" раскладки. Теперь у обоих режимов
  // (нативный Fullscreen API и внутренний .in-app-fullscreen) есть короткая анимация: вход
  // анимируется целиком в CSS, а на выход нужен класс-маркер, потому что от position: fixed
  // к обычной сетке CSS-переход сделать нельзя - узел убирают из потока мгновенно.
  // Анимируем только transform/opacity (без layout), при prefers-reduced-motion - без анимации.
  const FS_ANIM_MS = 200
  const prefersReducedMotion = () => {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) } catch { return false }
  }

  // Тайл, который был в нативном fullscreen: при выходе (кнопкой, Esc или системно) даём ему
  // ту же анимацию "сворачивания" обратно в раскладку, что и у внутреннего режима.
  let lastNativeFsTile = null
  function animateFullscreenLeave(tile) {
    if (!tile || prefersReducedMotion()) return
    tile.classList.add('is-fs-leaving')
    setTimeout(() => tile.classList.remove('is-fs-leaving'), FS_ANIM_MS + 60)
  }

  function syncFullscreenButtons() {
    document.querySelectorAll('.screen-tile, .camera-tile').forEach((t) => {
      const on = document.fullscreenElement === t ||
        (t.classList.contains('in-app-fullscreen') && !t.classList.contains('is-fs-closing'))
      t.classList.toggle('is-fullscreen', on)
      const icon = t.querySelector('.tile-fullscreen-btn i')
      if (icon) icon.className = on ? 'fas fa-compress' : 'fas fa-expand'
    })
  }

  // immediate: убрать режим без анимации (нужно, когда мы тут же открываем другой тайл)
  function exitInAppFullscreen(immediate = false) {
    const tile = document.querySelector('.tile.in-app-fullscreen')
    if (!tile) return false

    const finish = () => {
      tile.classList.remove('in-app-fullscreen', 'is-fs-closing')
      document.body.classList.remove('inapp-fullscreen')
      syncFullscreenButtons()
      // Тайл остаётся тем же DOM-узлом (его никто не вынимал из документа), поэтому видео
      // продолжает играть; play() - только страховка.
      const video = tile.querySelector('video')
      if (video && (video.srcObject || video.src) && video.paused) video.play().catch(() => {})
    }

    if (immediate || prefersReducedMotion()) {
      finish()
      return true
    }
    // Кнопки переключаются сразу, а сам тайл уезжает за FS_ANIM_MS - иначе иконка "свернуть"
    // висела бы уже во время анимации закрытия.
    tile.classList.add('is-fs-closing')
    syncFullscreenButtons()
    setTimeout(finish, FS_ANIM_MS)
    return true
  }

  function enterInAppFullscreen(tile) {
    exitInAppFullscreen(true)
    syncViewportHeight()
    tile.classList.add('in-app-fullscreen')
    document.body.classList.add('inapp-fullscreen')
    syncFullscreenButtons()
    const video = tile.querySelector('video')
    if (video && (video.srcObject || video.src) && video.paused) video.play().catch(() => {})
  }

  function toggleTileFullscreen(tile) {
    // Клик, пока играет анимация закрытия - игнорируем, иначе состояние разъедется
    if (tile.classList.contains('is-fs-closing')) return
    if (document.fullscreenElement === tile) {
      document.exitFullscreen().catch(() => {})
      return
    }
    if (tile.classList.contains('in-app-fullscreen')) {
      exitInAppFullscreen()
      return
    }
    if (NATIVE_FS_SUPPORTED && typeof tile.requestFullscreen === 'function') {
      let p = null
      try { p = tile.requestFullscreen() } catch { p = null }
      if (p && typeof p.catch === 'function') {
        p.catch(() => enterInAppFullscreen(tile)) // запрет из-за жеста/политики - открываем внутренний
        return
      }
      if (p) return
    }
    const video = tile.querySelector('video')
    // Камеры в системный плеер iPhone не отправляем: он теряет зеркало передней камеры,
    // а после выхода ставит видео на паузу (картинка «застывала»). Для камеры — внутренний
    // полный экран; системный плеер только для демонстрации экрана.
    if (video && !tile.classList.contains('camera-tile') && typeof video.webkitEnterFullscreen === 'function' && video.readyState > 0) {
      if (!video._resumeOnExit) {
        video._resumeOnExit = true
        video.addEventListener('webkitendfullscreen', () => { if (video.paused) video.play().catch(() => {}) })
      }
      try {
        video.webkitEnterFullscreen()
        return
      } catch {}
    }
    enterInAppFullscreen(tile)
  }

  // Esc закрывает внутренний полный экран так же, как нативный
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') exitInAppFullscreen() })

  function makeScreenTile(identity, name, sid, isLocal) {
    const tile = el('div', { class: 'tile screen-tile', id: `tile-screen-${sid}` })
    const video = el('video', { autoplay: true, playsinline: true, 'webkit-playsinline': 'true', muted: true })
    const label = el('div', { class: 'tile-label' }, [el('span', { class: 'g-tile-name' }, name), isLocal ? el('span', { class: 'g-you' }, '(Вы)') : null])
    // Плашка «Демонстрация» в левом верхнем углу (как в канвасе)
    const liveBadge = el('div', { class: 'live-badge-group g-share-badge' }, [gIcon('screen', 15), 'Демонстрация'])
    const fsBtn = el('button', { class: 'tile-fullscreen-btn g-tt g-tt--fs', title: 'На весь экран', 'aria-label': 'На весь экран' }, [gIcon('expand', 17, 'g-fs-in'), gIcon('compress', 17, 'g-fs-out')])
    fsBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      toggleTileFullscreen(tile)
    })
    tile.appendChild(video)
    tile.appendChild(liveBadge)
    tile.appendChild(label)
    tile.appendChild(fsBtn)
    let volumeCtl = null
    if (!isLocal) {
      // Громкость звука демонстрации (звук с устройства демонстрирующего)
      volumeCtl = makeVolumeControl((v) => {
        const p = room.getParticipantByIdentity(identity)
        if (p) setPeerVolume(p, v, LK.Track.Source.ScreenShareAudio)
      })
      tile.appendChild(volumeCtl)
    }
    tile.addEventListener('dblclick', () => toggleTileFullscreen(tile))
    // Камера развёрнута, экран в окошке — клик по окошку возвращает экран на место
    video.addEventListener('click', (e) => {
      if (!tile.classList.contains('is-swapped')) return
      e.stopPropagation()
      tile.classList.remove('is-swapped')
    })
    video.addEventListener('dblclick', (e) => { if (tile.classList.contains('is-swapped')) e.stopPropagation() })
    // Кастомное контекстное меню (ПКМ) вместо стандартного браузерного.
    // Для своей демонстрации - действия над стримом (стоп/смена источника/звук/отдельное окно).
    // Для чужой демонстрации - просмотровые опции (отдельное окно + громкости).
    tile.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      openScreenContextMenu(e.clientX, e.clientY, { tile, video, identity, sid, isLocal })
    })
    playEnter(tile)
    return { tile, video, label, fsBtn, volumeCtl }
  }

  // ===================== Кастомное контекстное меню тайла демонстрации (Discord-style) =====================
  let activeCtxMenu = null
  let activeCtxSubmenu = null

  function closeScreenContextSubmenu() {
    if (activeCtxSubmenu) { activeCtxSubmenu.remove(); activeCtxSubmenu = null }
  }
  function closeScreenContextMenu() {
    closeScreenContextSubmenu()
    if (activeCtxMenu) { activeCtxMenu.remove(); activeCtxMenu = null }
  }
  document.addEventListener('click', closeScreenContextMenu)
  document.addEventListener('contextmenu', (e) => {
    // Клик правой кнопкой где-то ещё (не на тайле демонстрации) - закрыть меню, если открыто
    if (activeCtxMenu && !e.target.closest('.screen-tile')) closeScreenContextMenu()
  })
  window.addEventListener('resize', closeScreenContextMenu)
  window.addEventListener('blur', closeScreenContextMenu)
  // При входе/выходе из fullscreen (в т.ч. если пользователь нажал Esc прямо с открытым меню)
  // закрываем меню - его хост (body/fullscreenElement) меняется, проще переоткрыть заново по ПКМ
  document.addEventListener('fullscreenchange', closeScreenContextMenu)

  function ctxItem({ icon, label, checked, chevron, destructive, onClick, selected }) {
    const classes = ['screen-ctx-item']
    if (checked) classes.push('checked')
    if (destructive) classes.push('destructive')
    if (selected) classes.push('selected')
    const effectiveIcon = selected ? 'fas fa-check' : icon
    const item = el('div', { class: classes.join(' ') }, [
      checked !== undefined
        ? el('span', { class: 'ctx-checkbox' })
        : el('span', { class: 'ctx-icon' }, effectiveIcon ? [el('i', { class: effectiveIcon })] : []),
      el('span', { class: 'ctx-label' }, label),
      chevron ? el('i', { class: 'fas fa-chevron-right ctx-chevron' }) : null
    ])
    if (onClick) {
      item.addEventListener('click', (e) => {
        e.stopPropagation()
        onClick(e)
      })
    }
    return item
  }

  // Пункт-слайдер внутри контекстного меню (регулятор громкости). В отличие от ctxItem() не
  // закрывает меню при взаимодействии - клики/движения по самому слайдеру не должны всплывать
  // до document-обработчика closeScreenContextMenu().
  function ctxSlider({ icon, label, initial = 1, onChange }) {
    const slider = el('input', { type: 'range', min: '0', max: '150', value: String(Math.round(initial * 100)) })
    const valueLabel = el('span', { class: 'ctx-slider-value' }, `${Math.round(initial * 100)}%`)
    const item = el('div', { class: 'screen-ctx-item screen-ctx-slider' }, [
      el('span', { class: 'ctx-icon' }, [el('i', { class: icon })]),
      el('div', { class: 'ctx-slider-body' }, [
        el('div', { class: 'ctx-slider-top' }, [el('span', { class: 'ctx-label' }, label), valueLabel]),
        slider
      ])
    ])
    slider.addEventListener('input', (e) => {
      e.stopPropagation()
      const v = Number(slider.value) / 100
      valueLabel.textContent = `${Math.round(v * 100)}%`
      onChange(v)
    })
    item.addEventListener('click', (e) => e.stopPropagation())
    item.addEventListener('mousedown', (e) => e.stopPropagation())
    return item
  }

  // ВАЖНО ("баг: ПКМ не работает в fullscreen"): пока какой-то тайл в фактическом fullscreen
  // (document.fullscreenElement), браузер рендерит ТОЛЬКО поддерево этого элемента - всё остальное,
  // включая document.body, физически не отображается (уходит "за" fullscreen-элемент), хотя и
  // остаётся в DOM. Раньше меню всегда добавлялось в document.body - оно создавалось (contextmenu
  // срабатывал), но было невидимым, если открывалось поверх тайла в fullscreen. Поэтому меню нужно
  // класть внутрь текущего fullscreen-элемента (если он есть), а не всегда в body.
  function getFloatingHost() {
    return document.fullscreenElement || document.body
  }

  function positionFloating(node, x, y) {
    getFloatingHost().appendChild(node)
    const vw = window.innerWidth, vh = window.innerHeight
    const rect = node.getBoundingClientRect()
    let left = x, top = y
    if (left + rect.width > vw - 8) left = Math.max(8, vw - rect.width - 8)
    if (top + rect.height > vh - 8) top = Math.max(8, vh - rect.height - 8)
    node.style.left = left + 'px'
    node.style.top = top + 'px'
  }

  function openSubmenu(anchorEl, buildItems) {
    closeScreenContextSubmenu()
    const submenu = el('div', { class: 'screen-ctx-submenu' }, buildItems())
    const rect = anchorEl.getBoundingClientRect()
    positionFloating(submenu, rect.right + 4, rect.top)
    submenu.addEventListener('click', (e) => e.stopPropagation())
    submenu.addEventListener('contextmenu', (e) => e.preventDefault())
    activeCtxSubmenu = submenu
  }

  function openScreenContextMenu(x, y, ctx) {
    closeScreenContextMenu()
    const { identity, sid, isLocal } = ctx
    const items = []

    if (isLocal) {
      items.push(ctxItem({
        icon: 'fas fa-circle-stop', label: 'Прекратить стрим', destructive: true,
        onClick: () => { closeScreenContextMenu(); stopScreenShare() }
      }))
      items.push(el('div', { class: 'screen-ctx-divider' }))
      items.push(ctxItem({
        icon: 'fas fa-arrows-rotate', label: 'Изменить источник',
        onClick: () => { closeScreenContextMenu(); changeScreenSource() }
      }))
      // Выбор частоты кадров живёт только здесь - в меню ПКМ на своём тайле демонстрации.
      // Подменю открывается по наведению (как в нативных меню) и по клику - на тач-экранах
      // mouseenter не приходит, и без клика пункт был бы недоступен.
      const qualityItem = ctxItem({
        icon: 'fas fa-gauge-high', label: 'Качество передачи', chevron: true
      })
      const openFpsSubmenu = () => openSubmenu(qualityItem, () => SCREEN_SHARE_FPS_OPTIONS.map((fps) => ctxItem({
        label: `${fps} FPS`,
        selected: fps === state.screenShareFps,
        onClick: () => { setScreenShareFps(fps); closeScreenContextMenu() }
      })))
      qualityItem.addEventListener('mouseenter', openFpsSubmenu)
      qualityItem.addEventListener('click', openFpsSubmenu)
      items.push(qualityItem)
      items.push(el('div', { class: 'screen-ctx-divider' }))
      items.push(ctxItem({
        label: 'Поделиться звуком стрима',
        checked: state.screenShareAudioShared,
        onClick: () => { toggleScreenShareAudio(); openScreenContextMenu(x, y, ctx) }
      }))
      items.push(ctxItem({
        icon: 'fas fa-up-right-from-square', label: 'Стрим в отдельном окне',
        onClick: () => { closeScreenContextMenu(); openScreenSharePiP(ctx.video) }
      }))
      // Подменю "Другие настройки" -> "Оптимизировать: движение/чёткость" убрано: выбор был
      // непонятным, а для звонка всегда нужен один и тот же режим (motion - плавность).
      // Значение зафиксировано в SCREEN_SHARE_CONTENT_HINT и применяется при старте демонстрации.
    } else {
      // Чужая демонстрация - просмотровые действия + два регулятора громкости.
      // "Качество приёма" (какой simulcast-слой видео подписываться) специально не выведено в меню -
      // это техническая настройка, которую обычный пользователь практически никогда не станет
      // трогать руками, поэтому вместо селектора мы просто всегда принудительно запрашиваем
      // максимальное качество (см. forceHighRemoteScreenQuality(), вызывается при подписке на трек).
      items.push(ctxItem({
        icon: 'fas fa-up-right-from-square', label: 'Стрим в отдельном окне',
        onClick: () => { closeScreenContextMenu(); openScreenSharePiP(ctx.video) }
      }))
      items.push(el('div', { class: 'screen-ctx-divider' }))

      // Громкость звука самой демонстрации (то, что играет с устройства демонстрирующего - музыка,
      // видео и т.п.) и громкость голоса самого участника (его микрофон) - это две независимые
      // аудио-дорожки LiveKit (ScreenShareAudio и Microphone), поэтому у них отдельные слайдеры.
      // Начальное значение берём из уже существующих регуляторов на тайлах (если такие тайлы сейчас
      // на экране), чтобы слайдер в меню и слайдер на тайле всегда показывали одно и то же значение.
      const screenTileRef = screenTilesMap.get(sid)
      const camTileRef = cameraTilesMap.get(identity)
      const screenVolInput = screenTileRef && screenTileRef.volumeCtl ? screenTileRef.volumeCtl.querySelector('input[type="range"]') : null
      const micVolInput = camTileRef && camTileRef.volumeCtl ? camTileRef.volumeCtl.querySelector('input[type="range"]') : null
      const screenVolInitial = screenVolInput ? Number(screenVolInput.value) / 100 : 1
      const micVolInitial = micVolInput ? Number(micVolInput.value) / 100 : 1

      items.push(ctxSlider({
        icon: 'fas fa-desktop', label: 'Громкость стрима', initial: screenVolInitial,
        onChange: (v) => {
          const p = room.getParticipantByIdentity(identity)
          if (p) setPeerVolume(p, v, LK.Track.Source.ScreenShareAudio)
          if (screenTileRef && screenTileRef.volumeCtl) syncVolumeControlUI(screenTileRef.volumeCtl, v)
        }
      }))
      items.push(ctxSlider({
        icon: 'fas fa-microphone', label: 'Громкость пользователя', initial: micVolInitial,
        onChange: (v) => {
          const p = room.getParticipantByIdentity(identity)
          if (p) setPeerVolume(p, v, LK.Track.Source.Microphone)
          if (camTileRef && camTileRef.volumeCtl) syncVolumeControlUI(camTileRef.volumeCtl, v)
        }
      }))
    }

    // Наведение на любой другой пункт закрывает открытое подменю - иначе оно бы висело
    // поверх меню до самого закрытия и перекрывало соседние пункты.
    items.forEach((it) => {
      if (!it || !it.classList || !it.classList.contains('screen-ctx-item')) return
      if (it.querySelector('.ctx-chevron')) return
      it.addEventListener('mouseenter', closeScreenContextSubmenu)
    })

    const menu = el('div', { class: 'screen-ctx-menu' }, items)
    menu.addEventListener('click', (e) => e.stopPropagation())
    menu.addEventListener('contextmenu', (e) => e.preventDefault())
    positionFloating(menu, x, y)
    activeCtxMenu = menu
  }

  // ---- "Качество приёма" демонстрации чужого экрана ----
  // LiveKit при подписке на видео-трек умеет запрашивать один из нескольких simulcast-слоёв
  // (HIGH/MEDIUM/LOW - грубо говоря, полное разрешение/среднее/сильно сжатое видео, которое шлёт
  // сам браузер демонстрирующего). Раньше это было отдельным подменю в контекстном меню ("Высокое/
  // Среднее/Низкое"), но угадать, когда обычному пользователю понадобится вручную занижать себе
  // качество показа экрана собеседника, довольно сложно - на практике почти никто это не трогает,
  // а adaptiveStream (см. настройки Room выше) уже сам адаптирует качество под размер тайла на
  // экране. Поэтому убрали селектор из меню и просто всегда принудительно запрашиваем максимальное
  // качество (HIGH) как только подписываемся на чужую демонстрацию - чтобы никто не унаследовал
  // низкое качество от предыдущей версии кода без возможности вернуть его обратно через UI.
  function forceHighRemoteScreenQuality(identity) {
    const p = room.getParticipantByIdentity(identity)
    if (!p) return
    const pub = p.getTrackPublication(LK.Track.Source.ScreenShare)
    if (pub && typeof pub.setVideoQuality === 'function') pub.setVideoQuality(LK.VideoQuality.HIGH)
  }

  // Выход из нативного fullscreen мог произойти не только по нашей кнопке (Esc, системный жест,
  // F11) - поэтому анимацию "сворачивания" вешаем именно на событие, а не на обработчик клика.
  function onFullscreenChange() {
    const current = document.fullscreenElement
    if (current) lastNativeFsTile = current
    else if (lastNativeFsTile) {
      animateFullscreenLeave(lastNativeFsTile)
      lastNativeFsTile = null
    }
    syncFullscreenButtons()
  }

  document.addEventListener('fullscreenchange', onFullscreenChange)
  // webkit-префикс: старые версии iOS/Safari шлют только это событие
  document.addEventListener('webkitfullscreenchange', onFullscreenChange)

  const cameraTilesMap = new Map() // identity -> {tile, video, placeholder, label}
  const screenTilesMap = new Map() // trackSid -> {tile, video, label, fsBtn, volumeCtl}

  // Определить, является ли участник создателем комнаты, по его metadata ({"isHost":true}, задаётся в JWT на сервере)
  function isParticipantHost(participant) {
    try {
      return !!(participant.metadata && JSON.parse(participant.metadata).isHost)
    } catch {
      return false
    }
  }

  function ensureCameraTile(identity, name, isLocal, hostBadge = false) {
    if (cameraTilesMap.has(identity)) return cameraTilesMap.get(identity)
    const t = makeCameraTile(identity, name, isLocal, hostBadge)
    cameraTilesMap.set(identity, t)
    document.body.appendChild(t.tile) // temp, relayout moves it
    relayout()
    return t
  }

  function removeCameraTile(identity) {
    if (spotlightSpeaker === identity) spotlightSpeaker = null
    const t = cameraTilesMap.get(identity)
    if (t) { t.tile.remove(); cameraTilesMap.delete(identity) }
    relayout()
  }

  // ---- Тайл демонстрации экрана: идемпотентное создание по trackSid ----
  // Раньше makeScreenTile() вызывался напрямую из нескольких мест (TrackSubscribed, рендер уже
  // подключённых участников при входе, старт своей демки) без проверки на существование тайла с
  // таким же trackSid. Из-за гонки событий (например, TrackSubscribed срабатывал одновременно с
  // ручным рендером существующих публикаций участника при подключении) один и тот же поток экрана
  // мог получить два DOM-тайла одновременно - "демка раздваивалась". ensureScreenTile() гарантирует
  // единственный тайл на trackSid и переиспользует существующий, если он уже есть.
  function ensureScreenTile(identity, name, sid, isLocal = false) {
    const existing = screenTilesMap.get(sid)
    if (existing) return existing
    const t = makeScreenTile(identity, name, sid, isLocal)
    screenTilesMap.set(sid, t)
    document.body.appendChild(t.tile) // temp, relayout moves it
    state.screenShares.set(sid, { identity, name })
    relayout()
    return t
  }

  function removeScreenTile(sid) {
    const t = screenTilesMap.get(sid)
    if (t) { t.tile.remove(); screenTilesMap.delete(sid) }
    state.screenShares.delete(sid)
    relayout()
  }

  // ---- Убрать ЧУЖИЕ тайлы демонстрации того же участника, если у него появился НОВЫЙ trackSid ----
  // ВАЖНО ("баг: демки копятся, некорректно завершаются"): у одного участника может быть только
  // ОДНА активная демонстрация экрана одновременно (бизнес-правило приложения). Если на клиента
  // приходит TrackSubscribed с новым trackSid для identity, у которого уже есть тайл со старым
  // trackSid (например, после нестабильной сети участник разорвал соединение и переопубликовал
  // демку без того, чтобы этот клиент успел получить TrackUnsubscribed на старый трек), старый
  // тайл-призрак остаётся висеть навечно, пока explicit ParticipantDisconnected не прилетит (а он
  // может не прилететь вовсе при resume-реконнекте без полного разрыва). Явно убираем все чужие
  // тайлы того же participant.identity, кроме keepSid, при каждой (пере)подписке на его демку.
  function removeStaleScreenTilesOf(identity, keepSid) {
    for (const [sid, info] of Array.from(state.screenShares.entries())) {
      if (info.identity === identity && sid !== keepSid) removeScreenTile(sid)
    }
  }

  // ---- Полная сверка тайлов демонстрации экрана с фактическим состоянием LiveKit-комнаты ----
  // Вызывается после (пере)подключения (RoomEvent.Reconnected) и периодически как защитная сетка -
  // при потере части событий TrackSubscribed/Unsubscribed во время нестабильного соединения (см.
  // логи LiveKit: множественные "channel congestion" + "resuming RTC session" на этом проекте)
  // тайлы могут накопиться (устаревшие остаются) или пропасть (актуальные не отрисовались).
  // Строим множество "актуальных" trackSid из реального состояния room и удаляем всё остальное.
  function reconcileScreenTiles() {
    const liveSids = new Set()
    if (isScreenSharing && currentScreenTrackSid) liveSids.add(currentScreenTrackSid)
    room.remoteParticipants.forEach((participant) => {
      const pub = participant.getTrackPublication(LK.Track.Source.ScreenShare)
      if (pub && pub.track && !pub.isMuted) {
        liveSids.add(pub.trackSid)
        // Если у этого участника уже отрисован тайл со старым sid - убираем его (см. removeStaleScreenTilesOf)
        removeStaleScreenTilesOf(participant.identity, pub.trackSid)
        if (!screenTilesMap.has(pub.trackSid)) {
          const t = ensureScreenTile(participant.identity, participant.name || participant.identity, pub.trackSid)
          pub.track.attach(t.video)
          forceHighRemoteScreenQuality(participant.identity)
        }
      }
    })
    // Убираем тайлы, для которых больше нет актуального живого трека (участник вышел, демка
    // остановлена, или это был "призрак" от разорванного соединения)
    for (const sid of Array.from(screenTilesMap.keys())) {
      if (!liveSids.has(sid)) removeScreenTile(sid)
    }
  }

  // ---- Track handling ----
  // Громкость собеседника (в т.ч. выше 100% — весь звук и так идёт через Web Audio, webAudioMix)
  function setPeerVolume(p, v, source) {
    try { p.setVolume(v, source) } catch (e) { console.warn('setVolume', e) }
  }

  room.on(LK.RoomEvent.TrackSubscribed, (track, publication, participant) => {
    const name = participant.name || participant.identity
    if (track.source === LK.Track.Source.Camera) {
      const t = ensureCameraTile(participant.identity, name, false, isParticipantHost(participant))
      track.attach(t.video)
      t.placeholder.style.display = 'none'
      updateCamIndicator(participant.identity, false)
    } else if (track.source === LK.Track.Source.Microphone) {
      const audioEl = document.body.appendChild(el('audio', { autoplay: true, style: 'display:none' }))
      track.attach(audioEl)
      if (state.selectedSpeakerId && typeof audioEl.setSinkId === 'function') {
        audioEl.setSinkId(state.selectedSpeakerId).catch(() => {})
      }
      ensureCameraTile(participant.identity, name, false, isParticipantHost(participant))
      updateMicIndicator(participant.identity, publication.isMuted)
    } else if (track.source === LK.Track.Source.ScreenShare) {
      const alreadyExisted = screenTilesMap.has(publication.trackSid)
      // См. removeStaleScreenTilesOf(): у participant.identity могла остаться демка-призрак
      // со старым trackSid (после разрыва/переподключения по нестабильной сети) - убираем её,
      // прежде чем показать новую, чтобы тайлы не копились.
      removeStaleScreenTilesOf(participant.identity, publication.trackSid)
      const t = ensureScreenTile(participant.identity, name, publication.trackSid)
      track.attach(t.video)
      forceHighRemoteScreenQuality(participant.identity)
      if (!alreadyExisted) showToast(`${name} начал демонстрацию экрана`)
    } else if (track.source === LK.Track.Source.ScreenShareAudio) {
      const audioEl = document.body.appendChild(el('audio', { autoplay: true, style: 'display:none' }))
      track.attach(audioEl)
      if (state.selectedSpeakerId && typeof audioEl.setSinkId === 'function') {
        audioEl.setSinkId(state.selectedSpeakerId).catch(() => {})
      }
    }
  })

  room.on(LK.RoomEvent.TrackUnsubscribed, (track, publication, participant) => {
    if (track.source === LK.Track.Source.Camera) {
      const t = cameraTilesMap.get(participant.identity)
      if (t) t.placeholder.style.display = 'flex'
      updateCamIndicator(participant.identity, true)
    } else if (track.source === LK.Track.Source.ScreenShare) {
      removeScreenTile(publication.trackSid)
    }
    track.detach()
  })

  room.on(LK.RoomEvent.TrackMuted, (publication, participant) => {
    if (publication.source === LK.Track.Source.Camera) {
      const t = cameraTilesMap.get(participant.identity)
      if (t) t.placeholder.style.display = 'flex'
      updateCamIndicator(participant.identity, true)
    } else if (publication.source === LK.Track.Source.Microphone) {
      updateMicIndicator(participant.identity, true)
    }
  })
  room.on(LK.RoomEvent.TrackUnmuted, (publication, participant) => {
    if (publication.source === LK.Track.Source.Camera) {
      const t = cameraTilesMap.get(participant.identity)
      if (t) t.placeholder.style.display = 'none'
      updateCamIndicator(participant.identity, false)
    } else if (publication.source === LK.Track.Source.Microphone) {
      updateMicIndicator(participant.identity, false)
    }
  })

  // Уведомления «присоединился / покинул» — только о тех, кто реально пришёл или ушёл уже
  // при нас. При входе (и после переподключения) LiveKit заново объявляет всех, кто уже был
  // в комнате, — раньше это сыпало пачкой старых «присоединился». Известных участников
  // помним, а первые секунды после (пере)подключения молчим.
  const knownPeers = new Set()
  let peerToastsMutedUntil = Date.now() + 1e9 // до конца room.connect
  const mutePeerToasts = (ms) => { peerToastsMutedUntil = Date.now() + ms }
  const peerToastsMuted = () => Date.now() < peerToastsMutedUntil || room.state !== LK.ConnectionState.Connected
  const rememberPeers = () => { room.remoteParticipants.forEach((p) => knownPeers.add(p.identity)) }

  room.on(LK.RoomEvent.ParticipantConnected, (participant) => {
    const isNew = !knownPeers.has(participant.identity)
    knownPeers.add(participant.identity)
    if (isNew && !peerToastsMuted()) showToast(`${participant.name || participant.identity} присоединился`)
    ensureCameraTile(participant.identity, participant.name || participant.identity, false, isParticipantHost(participant))
  })

  room.on(LK.RoomEvent.ParticipantDisconnected, (participant) => {
    const wasKnown = knownPeers.delete(participant.identity)
    if (wasKnown && !peerToastsMuted()) showToast(`${participant.name || participant.identity} покинул звонок`)
    removeCameraTile(participant.identity)
    // Clean up any of their screen shares
    for (const [sid, info] of Array.from(state.screenShares.entries())) {
      if (info.identity === participant.identity) removeScreenTile(sid)
    }
  })

  room.on(LK.RoomEvent.ActiveSpeakersChanged, (speakers) => {
    const speakingIds = new Set(speakers.map((p) => p.identity))
    for (const [identity, t] of cameraTilesMap.entries()) {
      t.tile.classList.toggle('speaking', speakingIds.has(identity))
    }
    // Демонстрация стоит на месте плитки участника — рамка «говорит» и на ней
    for (const [sid, t] of screenTilesMap.entries()) {
      const info = state.screenShares.get(sid)
      t.tile.classList.toggle('speaking', !!info && speakingIds.has(info.identity))
    }
    // Самый громкий собеседник (не я) через ~0,9 с становится главным, если всё ещё говорит —
    // короткие звуки и перебивания не перекидывают сцену туда-сюда
    const loudest = speakers.find((p) => p.identity !== room.localParticipant.identity)
    if (!loudest || loudest.identity === spotlightSpeaker) return
    clearTimeout(spotlightSpeakerTimer)
    spotlightSpeakerTimer = setTimeout(() => {
      if (!loudest.isSpeaking || !cameraTilesMap.has(loudest.identity)) return
      spotlightSpeaker = loudest.identity
      scheduleRelayout()
    }, 900)
  })

  room.on(LK.RoomEvent.Disconnected, (reason) => {
    // Звонок ещё собирается за экраном входа: ошибку покажет сам экран входа (catch ниже)
    if (behind && screen.classList.contains('is-preloading')) {
      if (!preloadConnected || callCleanedUp) return
      callCleanedUp = true
      setCallActive(false)
      state.room = null
      state.roomCode = null
      screen.remove()
      deferredEnters = null
      opts.onFail(new Error('Соединение прервалось, попробуйте ещё раз'))
      return
    }
    setStatus('Отключено', 'disconnected')
    setCallActive(false)
    if (reason === LK.DisconnectReason.PARTICIPANT_REMOVED) {
      showToast('Вас выгнал из звонка создатель комнаты', 'error')
    } else {
      showToast('Вы отключены от звонка', reason ? 'error' : 'info')
    }
    cleanupAndGoLobby()
  })

  room.on(LK.RoomEvent.Reconnecting, () => { mutePeerToasts(1e9); setStatus('Переподключение...', 'connecting') })
  // ВАЖНО ("баг: демки копятся, некорректно завершаются"): после успешного восстановления
  // соединения (частое явление на этом проекте - см. логи LiveKit с "channel congestion" при
  // нестабильной сети) часть событий TrackSubscribed/TrackUnsubscribed, произошедших ВО ВРЕМЯ
  // разрыва, может не долететь до этого клиента. reconcileScreenTiles() сверяет тайлы демонстрации
  // с фактическим состоянием room сразу после Reconnected, убирая тайлы-призраки и добавляя
  // пропущенные - это защитная сетка сверх точечных фиксов в TrackSubscribed/ParticipantDisconnected.
  room.on(LK.RoomEvent.Reconnected, () => { rememberPeers(); mutePeerToasts(3000); setStatus('Подключено', ''); reconcileScreenTiles() })

  // ---- Connect ----
  try {
    await room.connect(url, token)
    rememberPeers(); mutePeerToasts(3000)
    setStatus('Подключено', '')
    setCallActive(true)
    startPingLoop()
    startCallTelemetry()
    if (opts.onStage) opts.onStage('media')

    // Публикуем камеру/микрофон согласно выбору пользователя в лобби (можно войти с выключенными)
    await room.localParticipant.setCameraEnabled(state.cameraEnabled)
    await room.localParticipant.setMicrophoneEnabled(state.micEnabled)

    const localTile = ensureCameraTile(room.localParticipant.identity, state.displayName, true, state.isHost)
    const camPub = room.localParticipant.getTrackPublication(LK.Track.Source.Camera)
    if (camPub && camPub.track) camPub.track.attach(localTile.video)
    localTile.placeholder.style.display = state.cameraEnabled ? 'none' : 'flex'
    localTile.camIcon.style.display = state.cameraEnabled ? 'none' : 'inline'

    // Синхронизируем кнопки управления с фактическим стартовым состоянием
    micBtn.classList.toggle('active', state.micEnabled)
    micBtn.classList.toggle('off', !state.micEnabled)
    camBtn.classList.toggle('active', state.cameraEnabled)
    camBtn.classList.toggle('off', !state.cameraEnabled)

    // Render existing remote participants
    room.remoteParticipants.forEach((participant) => {
      ensureCameraTile(participant.identity, participant.name || participant.identity, false, isParticipantHost(participant))
      participant.trackPublications.forEach((pub) => {
        if (pub.source === LK.Track.Source.Microphone) {
          updateMicIndicator(participant.identity, pub.isMuted)
        }
        if (pub.source === LK.Track.Source.Camera) {
          updateCamIndicator(participant.identity, !pub.track || pub.isMuted)
        }
        if (pub.track) {
          if (pub.source === LK.Track.Source.Camera) {
            const t = cameraTilesMap.get(participant.identity)
            pub.track.attach(t.video)
            t.placeholder.style.display = 'none'
          } else if (pub.source === LK.Track.Source.ScreenShare) {
            const t = ensureScreenTile(participant.identity, participant.name || participant.identity, pub.trackSid)
            pub.track.attach(t.video)
            forceHighRemoteScreenQuality(participant.identity)
          }
        }
      })
    })
    if (behind) {
      preloadConnected = true
      opts.onReady().then(() => {
        if (callCleanedUp) { deferredEnters = null; return }
        for (const n of Array.from(root.children)) if (n !== screen) n.remove()
        screen.classList.remove('is-preloading')
        scheduleRelayout()
        // Та же анимация появления, что и без предзагрузки: плитки, карточка, кнопки по очереди
        const q = deferredEnters || []
        deferredEnters = null
        q.forEach(([n, d]) => playEnter(n, d))
      })
    }
  } catch (e) {
    // Трубку положили, пока шло подключение, — это не ошибка
    if (callCleanedUp) return
    console.error(e)
    if (behind) {
      // Экран входа на месте: возвращаем кнопку и показываем ошибку в карточке, без тоста
      callCleanedUp = true
      setCallActive(false)
      try { room.disconnect() } catch {}
      state.room = null
      state.roomCode = null
      screen.remove()
      deferredEnters = null
      opts.onFail(new Error('Не удалось подключиться к звонку: ' + e.message))
      return
    }
    showToast('Не удалось подключиться к звонку: ' + e.message, 'error')
    // cleanupAndGoLobby() здесь звать нельзя: интервалы и таймер, которые он чистит, объявлены
    // ниже и ещё не созданы (обращение к ним — ReferenceError)
    setTimeout(() => {
      if (callCleanedUp) return
      callCleanedUp = true
      setCallActive(false)
      try { room.disconnect() } catch {}
      state.room = null
      state.roomCode = null
      if (typeof VL.onCallEnded === 'function') VL.onCallEnded()
      else renderLobby()
    }, 1500)
    return
  }

  // ---- Controls wiring ----
  micBtn.addEventListener('click', async () => {
    state.micEnabled = !state.micEnabled
    await room.localParticipant.setMicrophoneEnabled(state.micEnabled)
    micBtn.classList.toggle('active', state.micEnabled)
    micBtn.classList.toggle('off', !state.micEnabled)
    try { window.dispatchEvent(new CustomEvent('vl-mic-state', { detail: { enabled: state.micEnabled } })) } catch {}
  })
  // Для оболочки: кнопка микрофона в панели звонка слева и глобальная горячая клавиша .exe
  VL.toggleMic = () => micBtn.click()

  camBtn.addEventListener('click', async () => {
    state.cameraEnabled = !state.cameraEnabled
    const pub = await room.localParticipant.setCameraEnabled(state.cameraEnabled)
    camBtn.classList.toggle('active', state.cameraEnabled)
    camBtn.classList.toggle('off', !state.cameraEnabled)
    const t = cameraTilesMap.get(room.localParticipant.identity)
    if (t) {
      // Если камера включается впервые за это подключение (входили с выключенной), трек создаётся только сейчас -
      // его нужно прикрепить к <video>; при повторном вкл/выкл трек уже прикреплён и просто мьютится/анмьютится
      if (state.cameraEnabled && pub && pub.track && !t.video.srcObject) {
        pub.track.attach(t.video)
      }
      t.placeholder.style.display = state.cameraEnabled ? 'none' : 'flex'
      t.camIcon.style.display = state.cameraEnabled ? 'none' : 'inline'
    }
  })

  let isScreenSharing = false
  let screenShareBusy = false // защита от повторного/двойного клика во время async старта - вторая причина "раздвоения" демки
  let currentScreenTrackSid = null

  // Битрейт подбираем под выбранную частоту кадров: чем больше кадров в секунду, тем
  // больше данных нужно, чтобы картинка не рассыпалась; на 15 кадрах 8 Мбит/с - излишество.
  // ---- Максимальное качество демонстрации: до 4K и 60 FPS ----
  // Размер захвата — родное разрешение экрана (с учётом масштабирования Windows/macOS),
  // но не больше 4K (3840×2160) с сохранением пропорций.
  const SCREEN_MAX_W = 3840
  const SCREEN_MAX_H = 2160
  function screenCaptureSize() {
    const dpr = window.devicePixelRatio || 1
    let w = Math.round((window.screen && window.screen.width || 1920) * dpr)
    let h = Math.round((window.screen && window.screen.height || 1080) * dpr)
    const k = Math.min(1, SCREEN_MAX_W / Math.max(w, h), SCREEN_MAX_H / Math.min(w, h))
    w = Math.round(w * k / 2) * 2
    h = Math.round(h * k / 2) * 2
    return { width: Math.max(w, 1280), height: Math.max(h, 720) }
  }
  // Битрейт от реального числа пикселей и кадров: 1080p60 ≈ 9 Мбит/с, 1440p60 ≈ 16,
  // 4K60 — 25 (потолок: больше не вытянет интернет у большинства зрителей).
  function screenBitrate(width, height, fps) {
    const bps = (width || 1920) * (height || 1080) * (fps || 60) * 0.075
    return Math.round(Math.min(25_000_000, Math.max(4_000_000, bps)))
  }
  // Совместимость: меню FPS и старый код зовут bitrateForFps — считаем от текущего захвата
  function bitrateForFps(fps) {
    const pub = room.localParticipant.getTrackPublication(LK.Track.Source.ScreenShare)
    const st = pub && pub.track && pub.track.mediaStreamTrack && pub.track.mediaStreamTrack.getSettings
      ? pub.track.mediaStreamTrack.getSettings() : null
    const size = st && st.width ? st : screenCaptureSize()
    return screenBitrate(size.width, size.height, fps)
  }
  // Выставить параметры отправителя демонстрации: без уменьшения картинки, нужные FPS и
  // битрейт, высокий приоритет. Делаем это и после публикации — старый .exe (site-boost.js)
  // при публикации срезает битрейт до 8 Мбит/с, а здесь мы возвращаем полный.
  function tuneScreenSender(track, fps) {
    const sender = track && track.sender
    if (IS_ELECTRON) {
      // .exe: как было — меняем только частоту кадров и битрейт 4/6/8 Мбит/с
      if (!sender || typeof sender.getParameters !== 'function') return
      try {
        const params = sender.getParameters()
        if (params.encodings && params.encodings.length) {
          const br = fps <= 15 ? 4_000_000 : fps <= 30 ? 6_000_000 : 8_000_000
          params.encodings.forEach((enc) => { enc.maxFramerate = fps; enc.maxBitrate = br })
          Promise.resolve(sender.setParameters(params)).catch(() => {})
        }
      } catch {}
      return
    }
    if (!sender || typeof sender.getParameters !== 'function') return
    try {
      const params = sender.getParameters()
      if (!params.encodings || !params.encodings.length) return
      params.degradationPreference = 'maintain-framerate'
      params.encodings.forEach((enc) => {
        enc.maxFramerate = fps
        enc.maxBitrate = bitrateForFps(fps)
        enc.scaleResolutionDownBy = 1
        // Демонстрации — высокий приоритет (как до #133)
        enc.priority = 'high'
        enc.networkPriority = 'high'
      })
      Promise.resolve(sender.setParameters(params)).catch(() => {})
    } catch {}
  }

  // ---- Применить выбранный FPS к уже идущей демонстрации "живьём" ----
  // Меняем и реальные constraints захвата (applyConstraints), и предел кодировщика
  // (RTCRtpSender encodings[].maxFramerate) - иначе повышение FPS не даст эффекта, если сендер
  // уже был ограничен более низким значением на старте публикации.
  function applyScreenShareFps(fps) {
    if (!isScreenSharing) return
    const pub = room.localParticipant.getTrackPublication(LK.Track.Source.ScreenShare)
    const track = pub && pub.track
    if (!track) return
    const msTrack = track.mediaStreamTrack
    if (msTrack && typeof msTrack.applyConstraints === 'function') {
      msTrack.applyConstraints({ frameRate: { ideal: fps, min: Math.min(fps, 30) } }).catch(() => {})
    }
    tuneScreenSender(track, fps)
  }

  // Вызывается из подменю "Качество передачи" (ПКМ на своём тайле демонстрации):
  // запоминаем выбор и сразу применяем его к текущему стриму.
  function setScreenShareFps(fps) {
    if (state.screenShareFps === fps) return
    state.screenShareFps = fps
    try { localStorage.setItem('screenShareFps', String(fps)) } catch {}
    applyScreenShareFps(fps)
    showToast(`Качество передачи: ${fps} FPS`)
  }

  // ===================== Демонстрация экрана: start/stop/change-source отдельными функциями =====================
  // Вынесено из единого screenBtn-обработчика, чтобы этими же действиями можно было управлять
  // и из кастомного контекстного меню (ПКМ на тайле демонстрации): "Прекратить стрим", "Изменить источник".

  // ---- Запустить демонстрацию экрана ----
  // Единый путь для веба и Electron: LiveKit вызывает navigator.mediaDevices.getDisplayMedia().
  // В браузере это открывает системный диалог "Поделиться экраном" с чекбоксом "Поделиться аудио".
  // В Electron этот вызов перехватывается session.setDisplayMediaRequestHandler (main.js) - там
  // открывается наш пикер (picker.html) со своим чекбоксом "Поделиться звуком стрима" (по умолчанию
  // включён), и звук захватывается через audio: 'loopback' (поддерживается на Windows).
  // ВАЖНО про звук: запрашиваем audio:true ВСЕГДА, независимо от текущего state.screenShareAudioShared -
  // так гарантируется, что аудио-трек демонстрации ВСЕГДА захватывается и публикуется (по явному
  // требованию "всегда должно быть слышно звук демки"); если пользователь выключил чекбокс "Поделиться
  // звуком стрима" в контекстном меню, мы просто мьютим уже существующий трек (toggleScreenShareAudio),
  // а не отказываемся от его захвата - так его можно включить обратно "живьём", без пересоздания демки.
  async function startScreenShare() {
    if (screenShareBusy || isScreenSharing) return
    // Check global limit before starting
    try {
      const res = await fetch(`/api/rooms/${state.roomCode}/screen-shares`)
      const data = await res.json()
      if (data.available <= 0) {
        showToast(`Достигнут лимит демонстраций экрана (максимум ${state.maxScreenShares} одновременно)`, 'warning')
        return
      }
    } catch {
      // если проверка не удалась - разрешаем попытку, сервер/LiveKit не блокирует физически,
      // но по договоренности лимит соблюдается на уровне приложения
    }

    screenShareBusy = true
    try {
      // ВАЖНО про кадры: пресеты LiveKit (например LK.ScreenSharePresets.h1080fps30) жёстко
      // ограничивают frameRate 30 кадрами ещё на уровне getDisplayMedia(), независимо от
      // videoEncoding.maxFramerate ниже. Поэтому resolution задаём вручную с выбранной частотой кадров.
      // Значение берём из выбора в меню ПКМ (state.screenShareFps, по умолчанию 60).
      const fps = state.screenShareFps
      const hint = SCREEN_SHARE_CONTENT_HINT
      // .exe: ровно прежняя, проверенная схема — 1080p, 60 FPS, 8 Мбит/с; кодирование на
      // видеокарте и параметры публикации задаёт сам .exe (флаги Chromium + site-boost.js).
      // Сайт: родное разрешение до 4K и параметры в screenShareEncoding (иначе LiveKit
      // подставлял свой пресет 1080p / 15 FPS / ~2,5 Мбит/с).
      const capSize = IS_ELECTRON ? { width: 1920, height: 1080 } : screenCaptureSize()
      const capBitrate = IS_ELECTRON ? 8_000_000 : screenBitrate(capSize.width, capSize.height, fps)
      const pub = await room.localParticipant.setScreenShareEnabled(true, {
        video: { displaySurface: 'monitor' },
        // ВАЖНО ("баг: сам себя слышно, если включен звук на демке"): при захвате системного звука
        // всего экрана (не отдельной вкладки) браузер по умолчанию захватывает В ТОМ ЧИСЛЕ звук,
        // который выводит сама эта вкладка/приложение - то есть голос собеседников, воспроизводимый
        // через колонки локально, попадает обратно в исходящий поток демонстрации и мы слышим эхо
        // самого себя. restrictOwnAudio: true (стандартный W3C-констрейнт Screen Capture API) просит
        // браузер вычесть из системного аудио звук, произведённый самим этим документом/вкладкой -
        // именно то, что нужно для звонков (Chrome/Chromium поддерживает; на неподдерживающих
        // браузерах констрейнт просто игнорируется, без ошибки).
        audio: { restrictOwnAudio: true }, // всегда запрашиваем звук - живое вкл/выкл делается позже мьютом трека, не пересозданием
        systemAudio: 'include',
        resolution: { ...capSize, frameRate: fps },
        contentHint: hint
      }, {
        // ВАЖНО: для демонстрации LiveKit берёт параметры ТОЛЬКО из screenShareEncoding,
        // videoEncoding для неё игнорируется. В .exe оба поля потом перезаписывает site-boost.js.
        screenShareEncoding: { maxBitrate: capBitrate, maxFramerate: fps, priority: 'high' },
        videoEncoding: { maxBitrate: capBitrate, maxFramerate: fps, priority: 'high' },
        // Плавность важнее: при нехватке ресурсов энкодер снижает разрешение, а не FPS
        // (в .exe то же самое выставляет site-boost.js)
        degradationPreference: 'maintain-framerate',
        simulcast: false,
        // H264 имеет аппаратное ускорение кодирования на Windows (наша целевая платформа для Electron) -
        // при наличии GPU это даёт заметно более плавную и лёгкую по CPU демонстрацию, ближе к тому,
        // как это работает в Discord. В браузере (не Electron) большинство десктопов также поддерживают
        // аппаратный H264-энкодер в Chromium, поэтому применяем это ко всем платформам.
        videoCodec: 'h264'
      })

      if (!pub) return // пользователь отменил выбор источника

      // Дополнительная защита: явно применяем те же настройки к реальному видео-треку/сендеру
      // (contentHint + попытка выставить frameRate через applyConstraints), т.к. некоторые браузеры
      // игнорируют frameRate в getDisplayMedia() constraints и отдают дефолтные ~30 FPS потока.
      try {
        const msTrack = pub.track && pub.track.mediaStreamTrack
        if (msTrack) {
          msTrack.contentHint = hint
          if (typeof msTrack.applyConstraints === 'function') {
            await msTrack.applyConstraints({ frameRate: { ideal: fps, min: Math.min(fps, 30) } }).catch(() => {})
          }
        }
        if (!IS_ELECTRON) tuneScreenSender(pub.track, fps)
      } catch {}

      isScreenSharing = true
      currentScreenTrackSid = pub.trackSid
      screenBtn.classList.add('active')

      const t = ensureScreenTile(room.localParticipant.identity, state.displayName, pub.trackSid, true)
      pub.track.attach(t.video)

      // Применяем текущее состояние "Поделиться звуком стрима" к только что созданному аудио-треку
      // (если пользователь ранее выключил звук через контекстное меню - он остаётся выключенным и
      // для новой демонстрации, пока не включит явно обратно)
      applyScreenShareAudioState()

      // ВАЖНО ("баг: демки копятся, некорректно завершаются"): если ПРЕДЫДУЩАЯ демонстрация ЭТОГО
      // ЖЕ участника завершилась некорректно (разрыв сети/крэш/force-quit, без штатного unpublish),
      // на сервере LiveKit могла остаться "висящая" публикация со старым trackSid - сервер её
      // физически видит и учитывает в лимите /api/rooms/:code/screen-shares, хотя показывать её
      // больше некому. Явно просим backend замьютить любые чужие (по trackSid) ScreenShare/
      // ScreenShareAudio публикации ЭТОГО identity сразу после того, как новая демка успешно
      // стартовала - надёжная точка, потому что мы точно знаем актуальный keepTrackSid именно тут.
      fetch(`/api/rooms/${state.roomCode}/screen-shares/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Обе дорожки новой демки — видео и звук, иначе сервер глушил звук как «старый»
        body: JSON.stringify({
          identity: room.localParticipant.identity,
          keepTrackSid: pub.trackSid,
          keepTrackSids: [pub.trackSid, room.localParticipant.getTrackPublication(LK.Track.Source.ScreenShareAudio)?.trackSid].filter(Boolean)
        })
      }).catch(() => {})

      // Если пользователь остановил демку через системный UI браузера/ОС
      pub.track.mediaStreamTrack.addEventListener('ended', () => {
        if (currentScreenTrackSid === pub.trackSid) {
          isScreenSharing = false
          currentScreenTrackSid = null
          screenBtn.classList.remove('active')
          removeScreenTile(pub.trackSid)
        }
      })
    } catch (e) {
      if (e.name !== 'NotAllowedError') {
        showToast('Не удалось начать демонстрацию экрана', 'error')
        console.error(e)
      }
    } finally {
      screenShareBusy = false
    }
  }

  // ---- Остановить свою демонстрацию экрана ----
  async function stopScreenShare() {
    if (screenShareBusy || !isScreenSharing) return
    screenShareBusy = true
    try {
      await room.localParticipant.setScreenShareEnabled(false)
    } finally {
      screenShareBusy = false
    }
    isScreenSharing = false
    screenBtn.classList.remove('active')
    if (currentScreenTrackSid) {
      removeScreenTile(currentScreenTrackSid)
      currentScreenTrackSid = null
    }
  }

  // ---- Сменить источник демонстрации (другой экран/окно), без выхода из режима демонстрации ----
  // Останавливаем текущий трек и сразу запускаем новый - для веба откроется системный диалог выбора
  // экрана повторно, для Electron - наш picker.html повторно (через setDisplayMediaRequestHandler).
  async function changeScreenSource() {
    if (screenShareBusy) return
    if (isScreenSharing) await stopScreenShare()
    await startScreenShare()
  }

  // ---- Живое вкл/выкл звука демонстрации (чекбокс "Поделиться звуком стрима" в контекстном меню) ----
  // Мьютим/анмьютим уже опубликованный аудио-трек ScreenShareAudio, НЕ пересоздавая демонстрацию -
  // так переключение мгновенное и не прерывает видео.
  function applyScreenShareAudioState() {
    const pub = room.localParticipant.getTrackPublication(LK.Track.Source.ScreenShareAudio)
    if (!pub) return
    if (state.screenShareAudioShared) pub.unmute()
    else pub.mute()
  }

  function toggleScreenShareAudio() {
    state.screenShareAudioShared = !state.screenShareAudioShared
    localStorage.setItem('screenShareAudioShared', state.screenShareAudioShared ? '1' : '0')
    applyScreenShareAudioState()
    showToast(state.screenShareAudioShared ? 'Звук стрима включён' : 'Звук стрима выключен')
  }

  // ---- "Стрим в отдельном окне" - Document Picture-in-Picture API ----
  // Поддерживается в Chromium (обычный браузер на его основе, а также сам Electron - тоже Chromium),
  // позволяет вынести произвольный <video> в отдельное всегда-поверх-окно, которое можно двигать
  // независимо от основного окна приложения/вкладки.
  async function openScreenSharePiP(video) {
    if (!('documentPictureInPicture' in window)) {
      showToast('Режим "отдельное окно" не поддерживается этим браузером', 'warning')
      return
    }
    try {
      const pipWindow = await window.documentPictureInPicture.requestWindow({
        width: video.videoWidth || 960,
        height: video.videoHeight || 540
      })
      // Копируем базовые стили, чтобы видео заполняло PiP-окно целиком
      const style = pipWindow.document.createElement('style')
      style.textContent = 'html,body{margin:0;background:#000;height:100%;} video{width:100%;height:100%;object-fit:contain;display:block;}'
      pipWindow.document.head.appendChild(style)

      const originalParent = video.parentElement
      const placeholder = document.createComment('pip-placeholder')
      originalParent.insertBefore(placeholder, video)
      pipWindow.document.body.appendChild(video)

      pipWindow.addEventListener('pagehide', () => {
        // Возвращаем видео обратно в основной документ, когда PiP-окно закрыто
        placeholder.replaceWith(video)
      }, { once: true })
    } catch (e) {
      showToast('Не удалось открыть отдельное окно', 'error')
      console.error(e)
    }
  }

  screenBtn.addEventListener('click', async () => {
    if (screenShareBusy) return // клик во время уже идущего старта/остановки - игнорируем, чтобы не запустить процесс дважды
    if (isScreenSharing) await stopScreenShare()
    else await startScreenShare()
  })

  // ---- Настройки устройств прямо в звонке (шестерёнка справа от демонстрации) ----
  // Окно «Настройки» по центру на 80% экрана с блюром фона. Закрытие — та же механика,
  // что у боковой панели участников (.panel-overlay/.panel): класс .is-closing + animationend.
  // Внутри: микрофон, камера, динамики. Выбор применяется мгновенно без переподключения:
  // входы — через room.switchActiveDevice() LiveKit (с фолбэком на выкл/вкл с deviceId),
  // выход — через setSinkId() на всех уже играющих <audio> (новые подписки подхватывают
  // state.selectedSpeakerId сами в TrackSubscribed). Всё запоминается в localStorage
  // и переживает перезаход в звонок.
  // В .exe-приложении работает без изменений кода: media/audioCapture/videoCapture
  // авторазрешены в main.js, enumerateDevices/setSinkId/backdrop-filter — обычные
  // Chromium API рендерера.
  let devicePopup = null
  let inCallMicSelect = null
  let inCallCamSelect = null
  let inCallSpkSelect = null

  // Закрытие — той же анимацией в обратную сторону (см. closeParticipantsPanel):
  // вешаем .is-closing и убираем узел только после окончания анимации.
  function closeDevicePopup() {
    closeDropdown()
    stopInCallMeter()
    const existing = document.querySelector('.settings-overlay')
    if (!existing) return
    if (existing.classList.contains('is-closing')) return // уже уезжает
    existing.classList.add('is-closing')
    const sheet = existing.querySelector('.settings-sheet')
    let fallback = 0
    const drop = () => { clearTimeout(fallback); existing.remove(); if (devicePopup === existing) devicePopup = null }
    if (sheet) {
      sheet.addEventListener('animationend', drop, { once: true })
      fallback = setTimeout(drop, 600)
    } else {
      drop()
    }
  }

  // Шумоподавление: запоминаем и перезапускаем текущий трек микрофона с новым ограничением
  async function applyNoiseSuppression(on) {
    setPref('noiseSuppression', on)
    try { room.options.audioCaptureDefaults = { ...(room.options.audioCaptureDefaults || {}), noiseSuppression: on } } catch {}
    const pub = room.localParticipant.getTrackPublication(LK.Track.Source.Microphone)
    if (pub && pub.track && typeof pub.track.restartTrack === 'function') {
      try { await pub.track.restartTrack({ ...room.options.audioCaptureDefaults }) } catch (e) { console.warn('noiseSuppression', e) }
      if (inCallDevices) startInCallMeter() // старый трек остановлен — индикатор на новый
    }
    showToast(on ? 'Шумоподавление включено' : 'Шумоподавление выключено', 'success')
  }

  // «Проверить» динамики: короткий двойной сигнал в выбранное устройство вывода
  async function playSpeakerTest(btn) {
    if (btn.disabled) return
    btn.disabled = true
    let ctx = null
    let audio = null
    const done = () => {
      try { if (audio) audio.pause() } catch {}
      if (ctx) ctx.close().catch(() => {})
      btn.disabled = false
    }
    try {
      ctx = new (window.AudioContext || window.webkitAudioContext)()
      const dest = ctx.createMediaStreamDestination()
      audio = new Audio()
      audio.srcObject = dest.stream
      if (state.selectedSpeakerId && typeof audio.setSinkId === 'function') {
        try { await audio.setSinkId(state.selectedSpeakerId) } catch {}
      }
      await audio.play()
      const t = ctx.currentTime + 0.05
      ;[[660, 0], [880, 0.24]].forEach(([freq, at]) => {
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.frequency.value = freq
        osc.connect(gain)
        gain.connect(dest)
        gain.gain.setValueAtTime(0.0001, t + at)
        gain.gain.exponentialRampToValueAtTime(0.3, t + at + 0.02)
        gain.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.22)
        osc.start(t + at)
        osc.stop(t + at + 0.24)
      })
      setTimeout(done, 800)
    } catch (e) { done() }
  }

  // silent: переключение не по клику пользователя (устройство выдернули, список обновился) —
  // без тоста, иначе «Микрофон переключён» всплывал при каждом открытии настроек.
  async function applyMicDevice(deviceId, silent = false) {
    state.selectedMicId = deviceId || null
    try { if (deviceId) localStorage.setItem('micDeviceId', deviceId) } catch {}
    // Выбор должен действовать и при повторном включении выключенного микрофона:
    // setMicrophoneEnabled(true) берёт устройство из audioCaptureDefaults.
    try { room.options.audioCaptureDefaults = { ...(room.options.audioCaptureDefaults || {}), ...(deviceId ? { deviceId } : {}) } } catch {}
    if (!state.micEnabled) return
    try {
      if (typeof room.switchActiveDevice === 'function') {
        await room.switchActiveDevice('audioinput', deviceId)
      } else {
        await room.localParticipant.setMicrophoneEnabled(false)
        await room.localParticipant.setMicrophoneEnabled(true, deviceId ? { deviceId } : undefined)
      }
      if (!silent) showToast('Микрофон переключён', 'success')
    } catch (e) {
      showToast('Не удалось переключить микрофон', 'error')
    }
  }

  async function applyCamDevice(deviceId, silent = false) {
    state.selectedCamId = deviceId || null
    try { if (deviceId) localStorage.setItem('camDeviceId', deviceId) } catch {}
    try { room.options.videoCaptureDefaults = { ...(room.options.videoCaptureDefaults || {}), ...(deviceId ? { deviceId } : {}) } } catch {}
    if (!state.cameraEnabled) return
    try {
      if (typeof room.switchActiveDevice === 'function') {
        await room.switchActiveDevice('videoinput', deviceId)
      } else {
        await room.localParticipant.setCameraEnabled(false)
        await room.localParticipant.setCameraEnabled(true, deviceId ? { deviceId } : undefined)
      }
      // Страховка: локальное превью должно показывать новый трек
      const camPub = room.localParticipant.getTrackPublication(LK.Track.Source.Camera)
      const t = cameraTilesMap.get(room.localParticipant.identity)
      if (camPub && camPub.track && t) { camPub.track.attach(t.video); applyLocalMirror(t.video) }
      if (!silent) showToast('Камера переключена', 'success')
    } catch (e) {
      showToast('Не удалось переключить камеру', 'error')
    }
  }

  function applySpeakerDevice(deviceId, silent = false) {
    state.selectedSpeakerId = deviceId || null
    try { if (deviceId) localStorage.setItem('speakerDeviceId', deviceId) } catch {}
    try { room.options.audioOutput = deviceId ? { deviceId } : undefined } catch {}
    if (!deviceId) return
    document.querySelectorAll('audio').forEach((a) => {
      if (typeof a.setSinkId === 'function') a.setSinkId(deviceId).catch(() => {})
    })
    if (!silent) showToast('Динамики переключены', 'success')
  }

  // Живой индикатор уровня микрофона — строго пока открыто окно настроек
  let inCallDevices = null
  let stopInCallLevel = null

  function stopInCallMeter() {
    if (stopInCallLevel) { stopInCallLevel(); stopInCallLevel = null }
  }

  async function startInCallMeter() {
    stopInCallMeter()
    if (!inCallDevices) return
    const micPub = room.localParticipant.getTrackPublication(LK.Track.Source.Microphone)
    // Микрофон выключен (трек заглушён) — слушаем отдельный захват, чтобы можно было проверить уровень
    const liveMic = micPub && micPub.track && !micPub.isMuted ? micPub.track.mediaStreamTrack : null
    stopInCallLevel = await startLevelDots(inCallDevices.micDots, state.selectedMicId, liveMic)
  }

  async function refreshInCallDeviceLists() {
    if (!devicePopup || !inCallDevices) return
    let list = []
    try {
      list = await navigator.mediaDevices.enumerateDevices()
    } catch (e) {
      return
    }
    const mics = list.filter((d) => d.kind === 'audioinput')
    const cams = list.filter((d) => d.kind === 'videoinput')
    const spks = list.filter((d) => d.kind === 'audiooutput')
    // Был выбран ярлык 'default' — это то же физическое устройство, что и в списке:
    // просто запоминаем реальный id, трек не перезапускаем (иначе щелчок в звуке)
    if (state.selectedMicId) state.selectedMicId = resolveDeviceId(mics, state.selectedMicId)
    if (state.selectedCamId) state.selectedCamId = resolveDeviceId(cams, state.selectedCamId)
    if (state.selectedSpeakerId) state.selectedSpeakerId = resolveDeviceId(spks, state.selectedSpeakerId)
    const currentMic = fillDeviceSelect(inCallMicSelect, 'mic', mics, state.selectedMicId)
    const currentCam = fillDeviceSelect(inCallCamSelect, 'cam', cams, state.selectedCamId)
    const currentSpk = fillDeviceSelect(inCallSpkSelect, 'spk', spks, state.selectedSpeakerId)
    // Выбора ещё не было — LiveKit и так пишет с системного устройства по умолчанию,
    // а список показывает именно его: запоминаем без перезапуска трека.
    if (!state.selectedMicId && currentMic) state.selectedMicId = currentMic
    if (!state.selectedCamId && currentCam) state.selectedCamId = currentCam
    // Устройство могли выдернуть прямо во время звонка: если текущего уже нет
    // в списке — бесшумно переезжаем на первое доступное, чтобы не было тишины.
    if ((currentMic || null) !== state.selectedMicId) await applyMicDevice(currentMic, true)
    if ((currentCam || null) !== state.selectedCamId) await applyCamDevice(currentCam, true)
    if (currentSpk && currentSpk !== state.selectedSpeakerId) applySpeakerDevice(currentSpk, true)
  }

  function openDevicePopup() {
    const existing = document.querySelector('.settings-overlay')
    if (existing) {
      // Повторный клик по шестерёнке закрывает окно (как у панели участников)
      if (!existing.classList.contains('is-closing')) { closeDevicePopup(); return }
      existing.remove()
      devicePopup = null
    }
    closeScreenContextMenu()

    const sheet = el('div', { class: 'settings-sheet g-scard', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Настройки' })
    const closeBtn = el('button', { class: 'g-close', type: 'button', 'aria-label': 'Закрыть настройки' }, [gIcon('x', 16)])
    closeBtn.addEventListener('click', closeDevicePopup)

    // Устройства — те же списки, что при входе в звонок
    const micDots = el('span', { class: 'lvl-dots g-meter g-meter--card', 'aria-hidden': 'true' })
    for (let i = 0; i < 12; i++) micDots.appendChild(el('i', {}))
    inCallDevices = { micSelect: el('select', { 'aria-label': 'Микрофон' }), camSelect: el('select', { 'aria-label': 'Камера' }), spkSelect: el('select', { 'aria-label': 'Динамики' }), micDots }
    inCallMicSelect = inCallDevices.micSelect
    inCallCamSelect = inCallDevices.camSelect
    inCallSpkSelect = inCallDevices.spkSelect
    // Индикатор слушает сам трек звонка — перезапускаем его, когда трек уже сменился
    inCallMicSelect.addEventListener('change', async () => { await applyMicDevice(inCallMicSelect.value || null); startInCallMeter() })
    inCallCamSelect.addEventListener('change', () => applyCamDevice(inCallCamSelect.value || null))
    inCallSpkSelect.addEventListener('change', () => applySpeakerDevice(inCallSpkSelect.value || null))
    const micDD = makeDropdown(inCallMicSelect, 'mic')
    const camDD = makeDropdown(inCallCamSelect, 'cam')
    const spkDD = makeDropdown(inCallSpkSelect, 'spk')
    const spkTestBtn = el('button', { type: 'button', class: 'g-ubtn2 g-test-btn' }, 'Проверить')
    spkTestBtn.addEventListener('click', () => playSpeakerTest(spkTestBtn))
    const group = (label, ...nodes) => el('div', { class: 'g-sgroup' }, [el('span', { class: 'g-label2' }, label), ...nodes])

    const SECTIONS = [
      {
        id: 'sound', icon: 'spk', title: 'Звук и видео',
        build: () => [
          group('Микрофон', micDD,
            el('div', { class: 'g-mic-hint' }, [el('span', {}, state.micEnabled ? 'Говорите — полоски загорятся' : 'Микрофон выключен'), micDots]),
            gToggleRow('Подключаться с выключенным микрофоном', '', getPref('joinMicMuted'), (on) => setPref('joinMicMuted', on))),
          speakerSelectionSupported() ? group('Динамики', el('div', { class: 'g-spk-row' }, [el('div', { class: 'g-spk-row__sel' }, [spkDD]), spkTestBtn])) : null,
          group('Камера', camDD),
          gToggleRow('Шумоподавление', 'Убирает стук клавиатуры и шум фона', getPref('noiseSuppression'), (on) => applyNoiseSuppression(on))
        ].filter(Boolean)
      },
      {
        id: 'look', icon: 'sun', title: 'Оформление',
        build: () => {
          const getChoice = () => (VL.getThemeChoice ? VL.getThemeChoice() : (localStorage.getItem('vl:theme') || 'dark'))
          const setChoice = (id) => {
            if (VL.setThemeChoice) VL.setThemeChoice(id)
            else {
              try { localStorage.setItem('vl:theme', id) } catch {}
              const t = id === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : id
              document.documentElement.dataset.theme = t
              document.documentElement.style.colorScheme = t
            }
          }
          return [
            group('Тема', gSeg([['light', 'Светлая'], ['dark', 'Тёмная'], ['system', 'Как в системе']], getChoice(), setChoice), el('span', { class: 'g-hint' }, 'Только на этом устройстве.')),
            gToggleRow('Имена на плитках', 'Подписи участников внизу слева', getPref('tileNames'), (on) => { setPref('tileNames', on); applyTileNamesPref() })
          ]
        }
      }
    ]
    const title = el('span', { class: 'g-scard__title' })
    const content = el('div', { class: 'g-scard__pane' })
    const navButtons = new Map()
    const show = (id) => {
      const sec = SECTIONS.find((x) => x.id === id) || SECTIONS[0]
      navButtons.forEach((b, key) => b.classList.toggle('is-on', key === sec.id))
      title.textContent = sec.title
      content.replaceChildren(el('div', { class: 'g-scard__sec' }, sec.build()))
    }
    const nav = el('div', { class: 'g-scard__side' }, [el('div', { class: 'g-scard__h' }, 'Настройки')])
    SECTIONS.forEach((sec) => {
      const b = el('button', { type: 'button', class: 'g-pf__nav' }, [gIcon(sec.icon, 19), sec.title])
      b.addEventListener('click', () => show(sec.id))
      navButtons.set(sec.id, b)
      nav.appendChild(b)
    })
    sheet.appendChild(nav)
    sheet.appendChild(el('div', { class: 'g-scard__main' }, [el('div', { class: 'g-scard__head' }, [title, closeBtn]), content]))
    show('sound')

    const overlay = el('div', { class: 'settings-overlay g-sov' }, [sheet])
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeDevicePopup() })
    document.body.appendChild(overlay)
    devicePopup = overlay
    refreshInCallDeviceLists()
    startInCallMeter()
  }

  // «Оформление» → «Плитки»: показывать ли имена участников на плитках
  function buildTilesCard() {
    return el('div', { class: 'settings-card' }, [
      el('div', { class: 'settings-card-head' }, [el('span', { class: 'settings-card-title' }, [el('i', { class: 'fas fa-table-cells-large' }), 'Плитки'])]),
      makeSwitchRow('Имена на плитках', getPref('tileNames'), (on) => { setPref('tileNames', on); applyTileNamesPref() })
    ])
  }

  // «Оформление» в настройках звонка: та же тема, что в профиле (хранится на устройстве)
  function buildThemeCard() {
    const THEMES = [['light', 'fas fa-sun', 'Светлая'], ['dark', 'fas fa-moon', 'Тёмная'], ['system', 'fas fa-desktop', 'Как в системе']]
    const getChoice = () => (VL.getThemeChoice ? VL.getThemeChoice() : (localStorage.getItem('vl:theme') || 'dark'))
    const row = el('div', { class: 'vl-theme-pick', role: 'radiogroup', 'aria-label': 'Тема' })
    const paint = () => {
      const cur = getChoice()
      row.replaceChildren(...THEMES.map(([id, ico, label]) => {
        const b = el('button', { type: 'button', role: 'radio', 'aria-checked': cur === id ? 'true' : 'false', class: `vl-chip${cur === id ? ' is-active' : ''}` }, [el('i', { class: ico, 'aria-hidden': 'true' }), label])
        b.addEventListener('click', () => {
          if (VL.setThemeChoice) VL.setThemeChoice(id)
          else {
            try { localStorage.setItem('vl:theme', id) } catch {}
            const t = id === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : id
            document.documentElement.dataset.theme = t
            document.documentElement.style.colorScheme = t
          }
          paint()
        })
        return b
      }))
    }
    paint()
    return el('div', { class: 'settings-card' }, [
      el('div', { class: 'settings-card-head' }, [el('span', { class: 'settings-card-title' }, [el('i', { class: 'fas fa-palette' }), 'Тема'])]),
      el('p', { class: 'settings-card-note' }, 'Только на этом устройстве.'),
      row
    ])
  }

  settingsBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    // Сразу снимаем фокус: иначе на кнопке остаётся синий outline
    // (:focus-visible) и шестерёнка выглядит «выделенной» после клика.
    try { settingsBtn.blur() } catch {}
    openDevicePopup()
  })
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDevicePopup() })
  // Гарнитуру могут воткнуть/выдернуть прямо во время звонка — обновляем списки
  const onInCallDeviceChange = () => refreshInCallDeviceLists()
  navigator.mediaDevices.addEventListener('devicechange', onInCallDeviceChange)

  leaveBtn.addEventListener('click', () => {
    closeDevicePopup()
    try { navigator.mediaDevices.removeEventListener('devicechange', onInCallDeviceChange) } catch {}
    cleanupAndGoLobby()
  })

  // ---- Панель участников (кнопка в правом верхнем углу) ----
  // Раньше кнопка была декоративной и ничего не делала. Теперь она открывает боковую панель
  // со списком тех, кто сейчас в звонке: имя, инициалы, отметка создателя и состояние микрофона.
  // Закрываем с той же анимацией, что и при открытии, только в обратную сторону: вешаем
  // класс .is-closing (вся анимация в CSS) и убираем узел из DOM только после её окончания.
  // Страховочный таймер нужен на случай, если animationend не придёт вообще (например,
  // когда панель скрыта вкладкой в фоне и анимации не играются) - иначе оверлей
  // остался бы висеть над звонком.
  // Панель участников — справа внутри звонка, как в канвасе: выезжает и сжимает плитки,
  // при закрытии плитки возвращаются. Список обновляется вместе с раскладкой (relayout).
  const peopleList = el('div', { class: 'g-people__list' })
  const peopleTitle = el('span', { class: 'g-people__title' }, 'Участники')
  const peopleClose = el('button', { type: 'button', class: 'g-people__x', 'aria-label': 'Скрыть участников' }, [gIcon('x', 16, 'g-ico-pop')])
  const peopleAside = el('aside', { class: 'g-people', 'aria-label': 'Участники' }, [el('div', { class: 'g-people__head' }, [peopleTitle, peopleClose]), peopleList])
  const peopleSide = el('div', { class: 'g-people-side' }, [peopleAside])
  roomMain.appendChild(peopleSide)
  let peopleOpen = false
  function participantRow(name, isLocal, isHost, micMuted, avatarUrl, identity) {
    const kick = !isLocal && state.isHost ? el('button', { type: 'button', class: 'g-prow__kick', title: 'Выгнать из звонка', 'aria-label': 'Выгнать из звонка' }, [gIcon('kick', 17)]) : null
    if (kick) kick.addEventListener('click', () => kickParticipant(identity, name))
    return el('div', { class: `g-prow${isHost ? ' is-host' : ''}` }, [
      avatarCircle(name, avatarUrl, 'g-prow__ava'),
      el('span', { class: 'g-prow__name' }, [
        el('span', { class: 'g-prow__text' }, name),
        isLocal ? el('span', { class: 'g-you' }, '(Вы)') : null,
        isHost ? el('span', { class: 'g-prow__crown', title: 'Создатель комнаты', 'aria-label': 'Создатель комнаты' }, [gIcon('crown', 17)]) : null
      ]),
      micMuted ? el('span', { class: 'g-prow__muted', title: 'Микрофон выключен' }, [gIcon('micOff', 18)]) : null,
      // У создателя в своей строке — пустое место под «Выгнать», чтобы значки микрофона
      // стояли на одной линии во всех строках
      kick || (state.isHost ? el('span', { class: 'g-prow__slot', 'aria-hidden': 'true' }) : null)
    ])
  }
  function refreshPeoplePanel() {
    if (!peopleOpen) return
    const rows = [participantRow(state.displayName, true, state.isHost, !state.micEnabled, myAvatarUrl(), '')]
    try {
      room.remoteParticipants.forEach((p) => {
        const micPub = p.getTrackPublication(LK.Track.Source.Microphone)
        rows.push(participantRow(p.name || p.identity, false, isParticipantHost(p), !micPub || micPub.isMuted, participantAvatarUrl(p.identity), p.identity))
      })
    } catch {}
    peopleTitle.textContent = `Участники · ${rows.length}`
    peopleList.replaceChildren(...rows)
  }
  // Пока панель едет, плитки пересчитываются каждый кадр — они плавно сжимаются вслед за ней
  function followPanel() {
    const until = performance.now() + 700
    const tick = () => { relayout(); if (performance.now() < until) roomFrame(tick) }
    roomFrame(tick)
  }
  function setPeopleOpen(open) {
    peopleOpen = !!open
    screen.classList.toggle('people-open', peopleOpen)
    participantsBtn.setAttribute('aria-pressed', peopleOpen ? 'true' : 'false')
    participantsBtn.classList.toggle('is-on', peopleOpen)
    if (peopleOpen) refreshPeoplePanel()
    followPanel()
  }
  function closeParticipantsPanel() {
    if (!peopleOpen) return false
    setPeopleOpen(false)
    return true
  }
  function openParticipantsPanel() { setPeopleOpen(!peopleOpen) }
  peopleClose.addEventListener('click', () => setPeopleOpen(false))

  participantsBtn.addEventListener('click', openParticipantsPanel)
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeParticipantsPanel() })

  // ---- Периодическая защитная сверка тайлов демонстрации экрана (safety net) ----
  // ВАЖНО ("баг: демки копятся, некорректно завершаются"): reconcileScreenTiles() уже вызывается
  // точечно на RoomEvent.Reconnected, но иногда соединение "зависает" в промежуточном состоянии
  // без полноценного Reconnecting/Reconnected цикла (например, при кратковременной потере пакетов
  // сигнального WS без разрыва) - события TrackSubscribed/Unsubscribed могут быть потеряны молча.
  // Раз в 15 секунд дополнительно сверяем тайлы с фактическим состоянием room - дешёвая операция
  // (просто перебор уже загруженных в память participants/publications, без сетевых запросов),
  // страхует от накопления тайлов-призраков в длительных звонках.
  screenTilesReconcileInterval = setInterval(() => { try { reconcileScreenTiles() } catch {} }, 15000)

  // Автоматическое «картинка в картинке» при уходе со вкладки: Chrome сам выносил видео своей
  // камеры в окошко — без нашего зеркала, и оно было отражено наоборот. Теперь вместо голого видео
  // открывается наше окно звонка (там зеркало и весь интерфейс как на сайте)
  if (canPipWindow) {
    try { navigator.mediaSession.setActionHandler('enterpictureinpicture', () => { openCallPip() }) } catch {}
  }

  function cleanupAndGoLobby() {
    // room.disconnect() ниже сам вызывает RoomEvent.Disconnected, который снова ведёт сюда
    if (callCleanedUp) return
    callCleanedUp = true
    if (VL.leaveCall === cleanupAndGoLobby) VL.leaveCall = null
    VL.toggleMic = null
    clearInterval(screenTilesReconcileInterval)
    clearTimeout(callTimerId)
    stopConnStats()
    try { navigator.mediaSession.setActionHandler('enterpictureinpicture', null) } catch {}
    closeCallPip()
    if (miniWindow) setMiniWindow(false)
    setCallActive(false)
    try { room.disconnect() } catch {}
    document.querySelectorAll('audio').forEach((a) => a.remove())
    const leftCode = state.roomCode
    state.room = null
    state.roomCode = null
    // Гость (без аккаунта) после выхода — снова на экран входа в этот же звонок:
    // чатов и остального сайта у него нет (раньше оставался чёрный экран)
    if (!state.currentUser && leftCode) {
      history.replaceState({}, '', '/room/' + leftCode)
      renderLobby(leftCode)
      return
    }
    if (typeof VL.onCallEnded === 'function') { VL.onCallEnded(); return }
    history.pushState({}, '', '/')
    renderLobby()
  }

  window.addEventListener('beforeunload', () => {
    clearInterval(screenTilesReconcileInterval)
    try { room.disconnect() } catch {}
  })
}

// ===================== Инициализация =====================
Object.assign(VL, { state, root, el, svgIcon, showToast, initials, copyToClipboard, fetchMe, renderAuthScreen, renderLobby, enterRoom, getPref, setPref, vlNavigate })

function bootClassic() {
  if (location.pathname.startsWith('/room/')) {
    const code = location.pathname.split('/room/')[1]
    renderLobby(code)
  } else {
    renderLobby()
  }
}
// В режиме оболочки запуск делает social/main.js (модули выполняются после обычных скриптов).
// Если модуль не загрузился (сеть, очень старый браузер) — через 4 с запускаемся по-старому.
if (document.documentElement.dataset.vlShell) {
  setTimeout(() => { if (!VL.shellReady) { document.documentElement.removeAttribute('data-vl-shell'); bootClassic() } }, 4000)
} else {
  bootClassic()
}
