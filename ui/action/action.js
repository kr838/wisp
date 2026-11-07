'use strict'
/*
 * Result window.
 *
 * Renders a conversation: the action's answer is the first turn, and 追问 appends further
 * turns. Answers arrive as Markdown and are rendered with the vendored `marked`.
 *
 * Rendering strategy: the Markdown is re-parsed DURING streaming, throttled to ~60ms with a
 * trailing render, so lists, headings and code blocks take shape immediately instead of
 * appearing as raw syntax until the turn ends. A CSS pseudo-element supplies the caret, so
 * re-rendering does not fight it.
 *
 * Scrolling: a turn is anchored at the TOP of the viewport and grows downward, so the answer
 * can be read from its first line. It is never pinned to the bottom.
 *
 * Every panel is its own window (`action-1`, `action-2`, …), so this script never has to
 * coordinate with another panel's state.
 */
const { invoke } = window.__TAURI__.core
const { listen } = window.__TAURI__.event
const { getCurrentWindow } = window.__TAURI__.window

/**
 * Handle to THIS window, used both to scope event listeners and to drive the window buttons.
 */
const thisWindow = getCurrentWindow()
const myLabel = thisWindow.label

/**
 * Listen for an event addressed to THIS window only.
 *
 * `listen(name, fn)` registers with target `{kind:"Any"}`, which the Tauri event router
 * matches unconditionally — so every result window received every other window's chunks.
 * With two panels open, the answer meant for `action-2` was also appended to `action-1`.
 * Targeting the current window label keeps each panel to its own stream.
 */
const onOwn = (name, handler) => listen(name, handler, { target: myLabel })

const $ = (id) => document.getElementById(id)
const els = {
  name: $('name'),
  model: $('model'),
  badge: $('think-badge'),
  thinkWrap: $('think-wrap'),
  think: $('think'),
  thinkState: $('think-state'),
  srcWrap: $('src-wrap'),
  src: $('src'),
  srcHint: $('src-hint'),
  thread: $('thread'),
  empty: $('empty'),
  stop: $('btn-stop'),
  retry: $('btn-retry'),
  askInput: $('ask-input'),
  askBtn: $('btn-ask')
}
const THINK_LABELS = { off: '不思考', low: '轻度思考', medium: '思考', high: '深度思考' }

let ctx = null
let reasoning = ''
let streaming = false
/** Markdown container currently being streamed into. */
let currentAnswer = null
/** Raw text of the current answer. */
let currentText = ''
/** Set when the first turn has been started, so a re-shown window does not double-run. */
let started = false

// ---- markdown ---------------------------------------------------------------

function renderMarkdown(el, text) {
  try {
    // `marked` is provided by the vendored UMD build (marked.umd.js).
    el.innerHTML = window.marked.parse(text, { breaks: true, gfm: true })
  } catch {
    // Never show a blank result: fall back to plain text if parsing fails.
    el.textContent = text
  }
  // Links must not navigate the webview; hand them to the OS browser.
  //
  // No listeners are attached here: this runs on every throttled streaming render, and
  // attaching per-anchor handlers would pile them up on the cell elements. The delegated
  // handler below covers anchors from every render.
}

// One delegated handler for every link, however many times the Markdown is re-rendered.
els.thread.addEventListener('click', (e) => {
  const a = e.target.closest('a[href]')
  if (!a || !els.thread.contains(a)) return
  e.preventDefault()
  const href = a.getAttribute('href')
  if (/^https?:/i.test(href)) invoke('open_external', { url: href })
})

// ---- ui helpers -------------------------------------------------------------

function setEmpty(text, isError) {
  if (!text) {
    els.empty.classList.add('hidden')
    els.empty.classList.remove('error')
    return
  }
  els.empty.textContent = text
  els.empty.classList.remove('hidden')
  els.empty.classList.toggle('error', !!isError)
}

function setBusy(busy) {
  streaming = busy
  // Only one of 发送 / 停止 is visible at a time, so the footer stays a single row.
  els.stop.hidden = !busy
  els.askBtn.hidden = busy
  els.askBtn.disabled = busy
  els.askInput.disabled = busy
  if (busy) els.retry.hidden = true
}

/**
 * Scroll so the current turn starts at the TOP of the viewport.
 *
 * The answer used to be pinned to the bottom on every chunk, which dragged the reader along
 * and made it impossible to start at line 1 — you had to wait for the whole reply and then
 * scroll back up. The turn now stays anchored at the top and content grows downward.
 *
 * For a follow-up the anchor is the question bubble, so the question and the answer below it
 * are read in order; for the first turn there is no bubble and the answer itself is the anchor.
 */
function scrollToTurnTop(wrap) {
  const prev = wrap.previousElementSibling
  const anchor = prev && prev.classList.contains('q') ? prev : wrap
  els.thread.scrollTop = Math.max(0, anchor.offsetTop - 4)
}

/** Append a question bubble for a follow-up turn. */
function addQuestion(text) {
  const q = document.createElement('div')
  q.className = 'q'
  q.textContent = text
  els.thread.appendChild(q)
  scrollToTurnTop(q)
}

/** Open a new, empty answer block and return its markdown container. */
function beginAnswer() {
  const wrap = document.createElement('div')
  wrap.className = 'a'
  const md = document.createElement('div')
  // `streaming` drives the blinking caret (a CSS ::after), so re-rendering the Markdown does
  // not have to preserve a caret element inside the parsed HTML.
  md.className = 'md streaming'
  wrap.appendChild(md)
  els.thread.appendChild(wrap)
  currentAnswer = md
  currentText = ''
  scrollToTurnTop(wrap)
  return md
}

// Live Markdown while streaming.
//
// Rendering only when the turn finished meant the user stared at raw text (or at a blank
// block) for the whole generation. Re-parsing on every chunk is wasteful, so renders are
// throttled: at most one per RENDER_INTERVAL_MS, with a trailing render guaranteed.
let renderTimer = null
let lastRenderAt = 0
const RENDER_INTERVAL_MS = 60

function scheduleMarkdownRender() {
  if (renderTimer) return
  const now = performance.now()
  const wait = Math.max(0, RENDER_INTERVAL_MS - (now - lastRenderAt))
  renderTimer = setTimeout(() => {
    renderTimer = null
    lastRenderAt = performance.now()
    if (currentAnswer) renderMarkdown(currentAnswer, currentText)
  }, wait)
}

/** Stream raw text into the current answer, rendered as Markdown as it arrives. */
function appendChunk(text) {
  if (!currentAnswer) beginAnswer()
  currentText += text
  scheduleMarkdownRender()
  // No scrolling here: the turn stays anchored at the top so it can be read from line 1.
}

/** Finish the current answer: final Markdown render and drop the caret. */
function finishAnswer(finalText) {
  if (typeof finalText === 'string' && finalText && !currentText) currentText = finalText
  if (!currentAnswer) beginAnswer()
  clearTimeout(renderTimer)
  renderTimer = null
  renderMarkdown(currentAnswer, currentText)
  currentAnswer.classList.remove('streaming')
}

function paintReasoning() {
  if (!reasoning) {
    els.thinkWrap.hidden = true
    return
  }
  els.thinkWrap.hidden = false
  els.think.textContent = reasoning
  els.thinkState.textContent = streaming ? '思考中…' : '已完成'
}

/**
 * Paint the window with an appearance payload: theme, material and tint opacity.
 *
 * Shared by the initial load (`ui_prefs`) and the live `ui-theme` event, so a theme switched
 * in the settings window repaints this window's text colours immediately instead of leaving
 * the old ones on a newly-coloured surface.
 */
function paintAppearance(p) {
  const el = document.documentElement
  el.setAttribute('data-theme', p.theme === 'dark' ? 'dark' : 'light')
  el.setAttribute('data-material', p.material || 'mica')
  el.style.setProperty('--glass-a', String(p.glassOpacity ?? 0.62))
}

async function applyAppearance() {
  try {
    paintAppearance(await invoke('ui_prefs'))
  } catch {
    /* keep defaults */
  }
}

// ---- lifecycle --------------------------------------------------------------

async function begin() {
  if (started) return
  started = true
  await applyAppearance()
  ctx = await invoke('action_get_context')
  if (!ctx) {
    setEmpty('无法读取动作状态，请关闭后重试。', true)
    return
  }

  els.name.textContent = ctx.action.name || '处理'
  if (ctx.action.color) document.documentElement.style.setProperty('--c', ctx.action.color)

  // Header metadata reuses the otherwise empty space on the title line, so it costs no
  // extra height. The badge only appears when the model actually supports thinking.
  els.model.textContent = ctx.provider ? ctx.modelName || '' : ''
  const level = ctx.thinkingLevel
  els.badge.hidden = !(ctx.thinkingSupported && level && level !== 'auto')
  els.badge.textContent = els.badge.hidden ? '' : THINK_LABELS[level] || level

  // Source text: collapsed by default, with a length hint so it stays discoverable.
  const chars = (ctx.text || '').length
  els.src.textContent = ctx.text || ''
  els.srcHint.textContent = chars ? chars + ' 字' : ''
  els.srcWrap.open = false

  els.thinkWrap.hidden = true
  els.thinkWrap.open = false
  reasoning = ''
  els.thread.innerHTML = ''
  els.thread.appendChild(els.empty)
  currentAnswer = null

  if (!ctx.provider) {
    setEmpty('尚未配置 AI 模型。打开设置，在「模型」页添加一个提供商。', true)
    setBusy(false)
    els.stop.hidden = true
    els.askInput.disabled = true
    els.askBtn.disabled = true
    return
  }

  // A fresh panel starts here; 重试 re-enters through the same path with `started` cleared.
  setBusy(true)
  setEmpty('正在生成…')
  beginAnswer()
  await invoke('action_run')
}

// ---- follow-up --------------------------------------------------------------

async function sendFollowUp() {
  const text = els.askInput.value.trim()
  if (!text || streaming) return
  els.askInput.value = ''
  autoGrow()
  els.askInput.disabled = true
  els.askBtn.disabled = true
  const res = await invoke('action_ask', { text })
  if (res && res.ok === false) {
    // The question was not sent: restore it so the user does not lose their typing.
    els.askInput.disabled = false
    els.askBtn.disabled = false
    els.askInput.value = text
    autoGrow()
    setEmpty(res.error || '发送失败', true)
  }
}

function autoGrow() {
  const t = els.askInput
  t.style.height = 'auto'
  t.style.height = Math.min(t.scrollHeight, 96) + 'px'
}

// ---- events -----------------------------------------------------------------

els.stop.addEventListener('click', () => invoke('action_stop'))
els.retry.addEventListener('click', () => {
  // Replay the first turn from a clean slate. The backend resets its conversation to the
  // same initial messages, so retrying never duplicates the selected text in the history.
  started = false
  streaming = false
  currentText = ''
  reasoning = ''
  els.retry.hidden = true
  els.askInput.disabled = false
  els.askBtn.disabled = false
  els.thinkWrap.hidden = true
  els.thinkWrap.open = false
  els.thread.innerHTML = ''
  els.thread.appendChild(els.empty)
  currentAnswer = null
  begin()
})
// ---- window controls --------------------------------------------------------
// The window is undecorated, so minimise / maximise / close have to be wired by hand.
$('btn-min').addEventListener('click', () => thisWindow.minimize())
$('btn-max').addEventListener('click', async () => {
  // Toggle: the same button restores a maximised window, as on a native title bar.
  await thisWindow.toggleMaximize()
  syncMaxButton()
})
$('btn-close').addEventListener('click', () => invoke('action_close'))

/// Reflect the maximised state on the button (icon + tooltip), so it matches Windows.
async function syncMaxButton() {
  const btn = $('btn-max')
  let maximized = false
  try {
    maximized = await thisWindow.isMaximized()
  } catch {
    return
  }
  const restore = maximized
  btn.title = restore ? '向下还原' : '最大化'
  btn.setAttribute('aria-label', btn.title)
  btn.innerHTML = restore
    ? '<svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">' +
      '<rect x="2" y="3" width="4.5" height="4.5" stroke="currentColor" stroke-width="1" fill="none"/>' +
      '<path d="M4 3V2h4v4H7" stroke="currentColor" stroke-width="1" fill="none"/></svg>'
    : '<svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">' +
      '<rect x="2.5" y="2.5" width="5" height="5" stroke="currentColor" stroke-width="1" fill="none"/></svg>'
}

// Keep the icon right when the state changes by any route (double-clicking the drag region,
// snap layout, Win+Up, …). `listen` here is the window-scoped one.
thisWindow.listen('tauri://resize', syncMaxButton)
thisWindow.listen('tauri://maximize', syncMaxButton)
thisWindow.listen('tauri://unmaximize', syncMaxButton)
syncMaxButton()

els.askBtn.addEventListener('click', sendFollowUp)
els.askInput.addEventListener('input', autoGrow)
els.askInput.addEventListener('keydown', (e) => {
  // Enter sends; Shift+Enter inserts a newline. Never fire while composing IME text.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    sendFollowUp()
  }
})
// Ctrl/Cmd+C on a text selection copies the app's own result, not the page source.
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') invoke('action_close')
})

onOwn('action-start', () => begin())
onOwn('action-turn', (e) => {
  // A follow-up turn: show the question, then open a fresh answer block.
  const user = e && e.payload ? e.payload.user : ''
  addQuestion(user || '')
  setEmpty('')
  beginAnswer()
})
onOwn('action-reasoning', (e) => {
  reasoning += e.payload
  paintReasoning()
})
onOwn('action-chunk', (e) => {
  setEmpty('')
  appendChunk(e.payload)
})
onOwn('action-done', (e) => {
  setBusy(false)
  paintReasoning()
  finishAnswer(e.payload)
  setEmpty('')
})
onOwn('action-error', (e) => {
  setBusy(false)
  paintReasoning()
  if (currentText) {
    finishAnswer()
    setEmpty('')
  } else {
    setEmpty(e.payload || '请求失败', true)
  }
  // Retry is only meaningful once a turn has failed.
  els.retry.hidden = false
})
onOwn('action-aborted', () => {
  setBusy(false)
  paintReasoning()
  if (currentText) finishAnswer()
  setEmpty(currentText ? '' : '已停止。')
})
// The theme or material changed while this window was open. Re-paint from the payload the
// backend resolved, rather than re-deriving it here — that keeps surface and text in sync.
onOwn('ui-theme', (e) => {
  if (e && e.payload && typeof e.payload === 'object') paintAppearance(e.payload)
})

begin()

/**
 * Diagnostic hook used by `--selftest-theme`: report the colours this window is painting with.
 *
 * The theme regression ("background changes, text does not") is invisible to a structural
 * test, so the app can ask each open window for its computed colours and log them.
 */
window.__reportAppearance = () => {
  const el = document.documentElement
  const cs = getComputedStyle(el)
  invoke('debug_log', {
    message:
      `PANEL ${myLabel} data-theme=${el.getAttribute('data-theme')} ` +
      `data-material=${el.getAttribute('data-material')} ` +
      `fg=${cs.getPropertyValue('--fg').trim()} ` +
      `body=${getComputedStyle(document.body).color} ` +
      `bg=${cs.getPropertyValue('--bg').trim()}`
  })
  return true
}
