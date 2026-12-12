// ===================== Preload: мост между веб-страницей и Electron =====================
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  // Открывает нативное окно выбора экрана/окна для демонстрации, возвращает sourceId или null
  chooseScreenSource: () => ipcRenderer.invoke('choose-screen-source'),
  // Вкл/выкл режима рисования поверх любых программ.
  // Нужно для видимой кнопки в интерфейсе: полагаться только на горячую клавишу нельзя -
  // если комбинация занята другой программой, функция выглядит как отсутствующая.
  toggleDrawing: () => ipcRenderer.send('toggle-drawing'),
  // Какие горячие клавиши реально удалось зарегистрировать в этой системе
  getDrawingShortcuts: () => ipcRenderer.invoke('get-drawing-shortcuts'),
  // Копирование в системный буфер обмена через главный процесс.
  // В .exe navigator.clipboard.writeText() отклонялся, и код комнаты не копировался -
  // app.js сначала пробует этот мост и только потом стандартный Clipboard API.
  writeClipboard: (text) => ipcRenderer.invoke('clipboard-write', String(text == null ? '' : text)),
  // «Звонок в отдельном окне»: окно приложения ужимается в угол экрана и встаёт поверх
  // остальных программ (true) или возвращается к прежнему размеру и положению (false)
  setMiniMode: (on) => ipcRenderer.invoke('set-mini-mode', !!on),

  // ---- Друзья и чаты: интеграция с Windows ----
  // Всё ниже сайт проверяет перед вызовом: .exe старых версий этих функций не знает.
  // Уведомление Windows; по клику окно открывается на route (например, /dm/12)
  notify: (data) => ipcRenderer.send('social-notify', {
    title: String((data && data.title) || ''),
    body: String((data && data.body) || ''),
    route: String((data && data.route) || '')
  }),
  // Счётчик непрочитанных: значок на панели задач (overlay) и иконка в трее
  setBadge: (count, overlayDataUrl, trayDataUrl) => ipcRenderer.send('social-badge', {
    count: Number(count) || 0,
    overlay: typeof overlayDataUrl === 'string' ? overlayDataUrl : null,
    tray: typeof trayDataUrl === 'string' ? trayDataUrl : null
  }),
  onNavigate: (cb) => ipcRenderer.on('social-navigate', (_e, route) => cb(String(route || ''))),
  onDeepLink: (cb) => ipcRenderer.on('social-deep-link', (_e, url) => cb(String(url || ''))),
  // Входящий звонок — отдельное маленькое окно поверх всех окон
  showIncomingCall: (data) => ipcRenderer.send('incoming-call-show', data),
  hideIncomingCall: (callId) => ipcRenderer.send('incoming-call-hide', String(callId || '')),
  onIncomingCallAction: (cb) => ipcRenderer.on('incoming-call-action', (_e, data) => cb(data)),
  // Идёт ли звонок: пока идёт, работает глобальная клавиша микрофона
  setCallState: (active) => ipcRenderer.send('social-call-state', !!active),
  onToggleMute: (cb) => ipcRenderer.on('toggle-mute', () => cb()),
  // «Отошёл»: главный процесс следит за простоем всей системы
  onIdleChange: (cb) => ipcRenderer.on('idle-change', (_e, idle) => cb(!!idle))
})

// ===================== Своя шапка окна (окно без системной рамки) =====================
// Системные кнопки «свернуть / развернуть / закрыть» рисует Windows поверх правого верхнего угла
// (titleBarOverlay в main.js), а здесь — полоса для перетаскивания с логотипом слева. Страница
// сдвигается вниз на высоту полосы, поэтому ничего из сайта под шапку не уезжает. Цвет шапки
// и значков подстраивается под тему сайта (тёмная/светлая).
const TITLEBAR_H = 40

function injectTitlebar() {
  const doc = document.documentElement
  if (!doc || document.getElementById('vl-titlebar')) return
  doc.classList.add('vl-frameless')
  const style = document.createElement('style')
  style.id = 'vl-titlebar-style'
  style.textContent = `
    html.vl-frameless { --vl-titlebar: ${TITLEBAR_H}px; }
    html.vl-frameless body { box-sizing: border-box; padding-top: var(--vl-titlebar) !important; }
    #vl-titlebar {
      position: fixed; top: 0; left: 0; right: 0; height: var(--vl-titlebar); z-index: 2147483000;
      display: flex; align-items: center; gap: 9px; padding: 0 150px 0 16px; box-sizing: border-box;
      -webkit-app-region: drag; user-select: none;
      font: 600 13px/1 "Geist", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
      letter-spacing: -0.01em; color: var(--vl-tb-fg, #b5afa6); background: transparent;
    }
    #vl-titlebar svg { width: 18px; height: 18px; flex: none; }
    /* Слои поверх страницы начинаются под шапкой: кнопки окна не закрывают их верхний край,
       а шапкой по-прежнему можно двигать окно */
    html.vl-frameless :is(.g-overlay, .g-pf-overlay, .settings-overlay, .panel-overlay, .vl-modal-overlay,
      .vl-incoming-wrap, .vl-lightbox, .tile.in-app-fullscreen) { top: var(--vl-titlebar) !important; }
    html.vl-frameless .tile.in-app-fullscreen { height: calc(var(--app-vh, 100dvh) - var(--vl-titlebar)) !important; }
  `
  ;(document.head || doc).appendChild(style)
  const bar = document.createElement('div')
  bar.id = 'vl-titlebar'
  bar.setAttribute('aria-hidden', 'true')
  bar.innerHTML = '<svg viewBox="0 0 84 84"><path d="M20 12h44a14 14 0 0 1 14 14v22a14 14 0 0 1-14 14H36l-14 12V62h-2A14 14 0 0 1 6 48V26a14 14 0 0 1 14-14z" fill="currentColor" opacity=".45"/><circle cx="27" cy="37" r="4" fill="currentColor"/><circle cx="37" cy="37" r="4" fill="currentColor"/><circle cx="47" cy="37" r="4" fill="currentColor"/><circle cx="57" cy="37" r="4" fill="currentColor"/></svg><span>Voice Lobby</span>'
  doc.appendChild(bar)
  syncTitlebarTheme()
  // Тема меняется атрибутом/классом на <html> и <body> — следим и перекрашиваем шапку
  const mo = new MutationObserver(syncTitlebarTheme)
  mo.observe(doc, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] })
  if (document.body) mo.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] })
}

let lastTheme = ''
function syncTitlebarTheme() {
  // Цвет страницы под шапкой = фон body; из него решаем, светлые или тёмные значки
  let bg = ''
  try { bg = getComputedStyle(document.body || document.documentElement).backgroundColor } catch (e) {}
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(bg || '')
  if (!m || (m[4] !== undefined && Number(m[4]) === 0)) return
  const [r, g, b] = [m[1], m[2], m[3]].map(Number)
  const light = (0.2126 * r + 0.7152 * g + 0.0722 * b) > 140
  const hex = '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')
  const fg = light ? '#3a3a3c' : '#f2f0ec'
  const key = hex + fg
  if (key === lastTheme) return
  lastTheme = key
  document.documentElement.style.setProperty('--vl-tb-fg', light ? '#6b6b70' : '#b5afa6')
  ipcRenderer.send('titlebar-theme', { color: hex, symbolColor: fg })
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', injectTitlebar, { once: true })
else injectTitlebar()
