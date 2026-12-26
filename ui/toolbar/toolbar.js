'use strict'
/*
 * Floating selection toolbar — text only.
 *
 * The pill is `width: max-content`, so its bounding box is always the true intrinsic
 * width regardless of how wide the window currently is. That removes the feedback loop
 * a fixed-width approach suffers from (a narrow window compresses the row, the compressed
 * width is reported, and the last action stays clipped).
 */
const { invoke } = window.__TAURI__.core
const { listen } = window.__TAURI__.event

// Only used to put the bar back on screen after a failure. Optional because the page must still
// work in the screenshot harness, which has no Tauri window object.
const tauriWindow = (() => {
  try {
    return window.__TAURI__.window.getCurrentWindow()
  } catch (_) {
    return null
  }
})()

const root = document.getElementById('root')

// Fixed ids from the backend (`store::LOCAL_COPY` / `store::LOCAL_SEARCH`). These are the two
// actions that never reach a model, and the two whose failures used to disappear with the window.
const LOCAL_COPY = 'copy'
const LOCAL_SEARCH = 'search'
/** How long a failure stays readable before the bar hides itself. */
const ERROR_HIDE_MS = 3000

let state = { actions: [], theme: 'light', hasProvider: false }
let payload = null
let busy = false
let sizeObserver = null
/** Message shown instead of the action row (e.g. a missing provider or a failed copy). */
let notice = null
/**
 * `toolbar_get_state` is asynchronous. Rendering before it resolves paints "无可用动作" for a
 * frame, and the backend's reveal fallback can show exactly that frame. Rendering is therefore
 * held back until the initial state (or its failure) is known.
 */
let ready = false
let hideTimer = 0

/**
 * Exact window size (CSS px) for the pill.
 *
 * The pill is width:100% of the window, so it cannot be measured directly. Instead sum the
 * row's real contents and add the pill's own horizontal padding. No slack is added, because
 * any slack would show as a strip of bare backdrop beside the pill.
 *
 * scrollWidth must NOT be used: the pill fills the window, so scrollWidth tracks the window
 * and every resize would report a 1px-larger value forever (a runaway +1px loop).
 */
function measure(pill) {
  const s = getComputedStyle(pill)
  const px = (v) => Number.parseFloat(v) || 0
  const pad = px(s.paddingLeft) + px(s.paddingRight)
  const width = Math.ceil(contentSum(pill) + pad)
  // The backend clamps the window into the monitor but never shrinks it to fit, so a row wider
  // than the screen would hang off the edge with its last chips unreachable. Cap the reported
  // width at the visible desktop and let `.pill` scroll horizontally inside that window.
  const screenW = (window.screen && window.screen.availWidth) || 1200
  const cap = Math.max(240, screenW - 24)
  return { width: Math.min(width, cap), height: 36 }
}

/// Sum of the row's intrinsic children (chips + gaps + separators).
///
/// Margins are deliberately not part of this sum: every child is sized so that its border box
/// covers its whole footprint (the divider is a 7px box with a 1px line drawn inside it), which
/// keeps the measurement honest without reading a style object per child.
function contentSum(pill) {
  const s = getComputedStyle(pill)
  const gap = px2(s.columnGap)
  const kids = [...pill.children]
  let total = kids.reduce((acc, el) => acc + el.getBoundingClientRect().width, 0)
  total += gap * Math.max(0, kids.length - 1)
  return total
}
const px2 = (v) => Number.parseFloat(v) || 0

function reportSize(pill) {
  const { width, height } = measure(pill)
  invoke('toolbar_report_size', {
    size: {
      width,
      height,
      // The webview's own scale. It can differ from the window's scale_factor, and the
      // window must be sized in physical pixels using THIS value.
      dpr: window.devicePixelRatio || 1,
      hasPayload: !!(payload && payload.text)
    }
  })
}

function render() {
  document.documentElement.setAttribute('data-theme', state.theme === 'dark' ? 'dark' : 'light')
  root.innerHTML = ''

  const pill = document.createElement('div')
  pill.className = 'pill' + (busy ? ' busy' : '')

  const list = state.actions || []
  if (notice) {
    pill.appendChild(hintEl(notice.text, true))
    if (notice.action) pill.appendChild(actionBtn(notice.action.label, null, true, notice.action.run))
  } else if (!payload || !payload.text) {
    pill.appendChild(hintEl('未选中文本'))
  } else if (list.length === 0) {
    pill.appendChild(hintEl('无可用动作'))
  } else {
    // One hairline before the local (non-AI) group, so 复制/搜索 do not read as two more model
    // actions. Tracking `aiSeen` keeps the divider even if the user reorders the actions.
    let aiSeen = false
    let dividerSeen = false
    list.forEach((a) => {
      const local = a.id === LOCAL_COPY || a.id === LOCAL_SEARCH
      if (local && aiSeen && !dividerSeen) {
        const gap = document.createElement('div')
        gap.className = 'gap'
        gap.setAttribute('aria-hidden', 'true')
        pill.appendChild(gap)
        dividerSeen = true
      }
      if (!local) aiSeen = true
      pill.appendChild(actionBtn(a.name || '处理', a.color, false, () => onClick(a)))
    })
  }

  root.appendChild(pill)

  requestAnimationFrame(() => {
    reportSize(pill)
    if (sizeObserver) sizeObserver.disconnect()
    // Re-report if the layout settles later (font metrics).
    sizeObserver = new ResizeObserver(() => reportSize(pill))
    sizeObserver.observe(pill)
  })
}

/// A text action. `color` (hex) gives the chip its own accent; `muted` renders it neutral.
function actionBtn(label, color, muted, onClick) {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'act' + (muted ? ' muted' : '')
  if (color) b.style.setProperty('--c', color)
  b.textContent = label
  b.title = label
  b.addEventListener('click', onClick)
  return b
}

function hintEl(text, isError) {
  const s = document.createElement('span')
  s.className = 'hint' + (isError ? ' error' : '')
  s.textContent = text
  // The bar clamps long messages with an ellipsis; the tooltip keeps the whole reason available.
  s.title = text
  if (isError) {
    // Failures used to be silent; announce them when the webview exposes them to a screen reader.
    s.setAttribute('role', 'status')
    s.setAttribute('aria-live', 'polite')
  }
  return s
}

async function onClick(a) {
  if (busy) return
  busy = true
  notice = null
  clearHideTimer()
  render()

  let failure = null
  try {
    if (a.id === LOCAL_COPY) {
      failure = await copyOrFailure()
    } else if (a.id === LOCAL_SEARCH) {
      failure = await searchOrFailure()
    } else {
      const res = await invoke('run_action', { actionId: a.id })
      if (res && res.ok === false) failure = errorText(res.error, '动作执行失败')
    }
  } catch (err) {
    failure = errorText((err && err.message) || err, '动作执行失败')
  } finally {
    busy = false
    if (failure) showError(failure)
    render()
  }

  if (failure) {
    // run_action() hides the bar BEFORE it can fail, so the notice just rendered would be
    // invisible. Re-showing the existing window is enough; no backend command is needed (the
    // capability already grants core:window:allow-show). Copy/search failures that the backend
    // reports without hiding are unaffected: showing a visible window is a no-op.
    reshowAfterFailure()
    scheduleHide()
  }
}

/**
 * Copy through `toolbar_copy` instead of `run_action`.
 *
 * The clipboard write can genuinely fail (another process holds the clipboard open). The backend
 * reports that as `false` so the UI can stay visible and say so, instead of hiding and leaving
 * stale content on the clipboard with no explanation. Older builds return `null` and hide
 * themselves; explicit `true` may not hide, so hide here in that case.
 */
async function copyOrFailure() {
  if (!payload || !payload.text) return '复制失败：没有选中文本'
  const res = await invoke('toolbar_copy', { text: payload.text })
  if (res === false) return '复制失败：剪贴板被占用'
  if (res && typeof res === 'object' && res.ok === false) {
    return errorText(res.error, '复制失败：剪贴板被占用')
  }
  if (res === true || (res && typeof res === 'object' && res.ok === true)) invoke('toolbar_hide')
  return null
}

/**
 * Search through `run_action`, but only after checking the configured template.
 *
 * `run_action` opens the URL and hides the bar before returning, and `open_url("")` fails without
 * a trace. `settings_get` already exists, so the one failure the frontend can prevent — a missing
 * or placeholder-less search URL — is caught before anything is hidden.
 */
async function searchOrFailure() {
  try {
    const s = await invoke('settings_get')
    const url = s && typeof s.searchUrl === 'string' ? s.searchUrl.trim() : ''
    if (!url || !url.includes('{query}')) return '打开失败：搜索地址未配置'
  } catch (_) {
    // Could not read the setting: fall through and let run_action decide.
  }
  const res = await invoke('run_action', { actionId: LOCAL_SEARCH })
  if (res && res.ok === false) return errorText(res.error, '打开失败：搜索失败')
  return null
}

/// A failed action must not look like a no-op. The bar stays visible with the reason and,
/// when the fix is configuration, a shortcut to the settings window.
function showError(message) {
  const text = errorText(message, '操作失败')
  const needsSetup = /模型|提供商|未配置/.test(text)
  notice = {
    text,
    action: needsSetup ? { label: '打开设置', run: () => invoke('open_settings') } : null
  }
  // When run_action fails the backend has already hidden the window; the console keeps the
  // reason even if re-showing is unavailable.
  console.error('[toolbar] ' + text)
}

function errorText(value, fallback) {
  const s = String(value == null ? '' : value).trim()
  return s || fallback
}

function reshowAfterFailure() {
  if (!notice || !tauriWindow || typeof tauriWindow.show !== 'function') return
  try {
    const p = tauriWindow.show()
    if (p && typeof p.catch === 'function') {
      p.catch((e) => console.error('[toolbar] show failed: ' + e))
    }
  } catch (e) {
    console.error('[toolbar] show failed: ' + e)
  }
}

function clearHideTimer() {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = 0
  }
}

/// A failure message is allowed to time out; a new selection replaces it anyway.
function scheduleHide() {
  clearHideTimer()
  hideTimer = window.setTimeout(() => {
    hideTimer = 0
    if (notice) invoke('toolbar_hide')
  }, ERROR_HIDE_MS)
}

/// Nothing may move by a pixel here: opacity only, so the first frame never changes layout.
function playEnter() {
  const el = document.documentElement
  el.removeAttribute('data-enter')
  // Flush the removed attribute so re-adding it restarts the CSS animation.
  void el.offsetWidth
  el.setAttribute('data-enter', '')
}

window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') {
    // Any keyboard interaction means the user is still looking at the bar.
    clearHideTimer()
    return
  }
  clearHideTimer()
  invoke('toolbar_hide')
})

// Hiding the window must not erase a failure: the user would get no explanation for the click.
// Only a new selection (`toolbar-payload`) clears the notice.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && notice) render()
})

// Reading the error takes longer than 3 seconds; hovering or pressing inside cancels the timer.
root.addEventListener('pointerenter', clearHideTimer)
root.addEventListener('pointerdown', clearHideTimer)

listen('toolbar-payload', (ev) => {
  payload = ev.payload
  busy = false
  notice = null
  clearHideTimer()
  if (!ready) return // the initial state promise renders this payload once it resolves
  render()
  playEnter()
})
listen('settings-changed', () => {
  invoke('toolbar_get_state')
    .then((s) => {
      state = Object.assign({}, state, s || {})
      if (ready) render()
    })
    .catch(() => {})
})
// The OS switched light/dark while the material follows the system.
//
// The backend emits the same appearance OBJECT here as `toolbar_get_state` returns (`theme`,
// `material`, `glassOpacity`). Treating the payload as a bare string meant
// `e.payload === 'dark'` was always false, so the toolbar snapped back to the light theme on
// every system theme change even though the result windows switched correctly.
listen('ui-theme', (e) => {
  const p = e && e.payload
  if (p && typeof p === 'object') {
    state.theme = p.theme === 'dark' ? 'dark' : 'light'
    applyAppearance(p)
  } else {
    state.theme = p === 'dark' ? 'dark' : 'light'
    document.documentElement.setAttribute('data-theme', state.theme)
  }
  if (ready) render()
})

/// Appearance (theme + tint) is applied natively; here only the tint opacity and theme are
/// set on the DOM.
function applyAppearance(p) {
  const el = document.documentElement
  el.setAttribute('data-theme', p.theme === 'dark' ? 'dark' : 'light')
  // Material drives both the native backdrop (set in Rust) and this CSS fallback: with
  // "none" there is no backdrop to reveal, so the surface must become opaque.
  el.setAttribute('data-material', p.material || 'mica')
  // Set only when the backend reports the native backdrop is gone (Windows drops it for
  // windows open across a lock/unlock cycle); the page then paints its own surface.
  if (p.noMaterial) el.setAttribute('data-no-material', '')
  else el.removeAttribute('data-no-material')
  el.style.setProperty('--glass-a', String(p.glassOpacity ?? 0.68))
}

// `allSettled`: either read may fail without leaving the bar blank. The backend's 400ms reveal
// fallback then shows whatever could be painted.
Promise.allSettled([invoke('toolbar_get_state'), invoke('ui_prefs')]).then(([s, p]) => {
  if (s.status === 'fulfilled' && s.value) state = Object.assign({}, state, s.value)
  if (p.status === 'fulfilled' && p.value) applyAppearance(p.value)
  else if (s.status === 'rejected') {
    console.error('[toolbar] state load failed: ' + ((s.reason && s.reason.message) || s.reason))
  }
  ready = true
  render()
  if (payload) playEnter()
})
