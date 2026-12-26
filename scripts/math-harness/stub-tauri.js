'use strict'
/*
 * Minimal stand-in for the Tauri IPC surface, loaded BEFORE the real action.js.
 *
 * The result window talks to the backend through `window.__TAURI__`; the math harness needs the
 * window to boot without a Rust process, and needs to be able to push streamed chunks into it.
 * Every `listen` handler is recorded here so the harness can replay a real turn.
 *
 * Nothing here re-implements rendering: chunks go through the same `action-chunk` /
 * `action-done` handlers the real backend emits, so the code under test is exactly what ships.
 */
;(() => {
  const handlers = new Map() // event name -> [fn]
  const invoked = [] // [command, args] in order, for assertions

  const invoke = async (cmd, args) => {
    invoked.push([cmd, args])
    switch (cmd) {
      case 'ui_prefs':
        return {
          theme: window.__HARNESS_THEME__ || 'light',
          material: 'mica',
          glassOpacity: 0.62,
          noMaterial: !!window.__HARNESS_NO_MATERIAL__
        }
      case 'action_get_context':
        return {
          action: { id: 'explain', name: '解释', color: '#6d5efc' },
          hasProvider: true,
          modelName: 'harness-model',
          thinkingLevel: 'off',
          thinkingSupported: true,
          text: '这是一段被选中的原文。'
        }
      case 'action_run':
      case 'action_ask':
      case 'action_stop':
      case 'action_close':
      case 'open_external':
      case 'debug_log':
        return true
      default:
        return null
    }
  }

  const listen = async (name, fn) => {
    if (!handlers.has(name)) handlers.set(name, [])
    handlers.get(name).push(fn)
    return () => {
      const list = handlers.get(name) || []
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    }
  }

  const windowStub = {
    label: 'action-1',
    listen: async () => () => {},
    minimize: async () => {},
    toggleMaximize: async () => {},
    isMaximized: async () => false
  }

  window.__TAURI__ = {
    core: { invoke },
    event: { listen },
    window: { getCurrentWindow: () => windowStub }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  // ---- harness control surface ------------------------------------------------
  window.__harness = {
    invoked,
    /** Deliver one backend event to every handler the page registered. */
    emit(name, payload) {
      const list = handlers.get(name) || []
      for (const fn of list) fn({ event: name, id: 0, payload })
      return list.length
    },
    /**
     * Replay a whole turn.
     *
     * Restart is driven through the window's own 重试 button, which is the app's supported path
     * back to a clean state (`started = false`, empty thread, fresh answer block). Doing it by
     * hand here would create a second, divergent notion of "reset".
     */
    async stream(text, chunkSize = 6) {
      document.getElementById('btn-retry').click()
      await sleep(80) // let begin()'s awaits settle before chunks arrive
      for (let i = 0; i < text.length; i += chunkSize) {
        window.__harness.emit('action-chunk', text.slice(i, i + chunkSize))
        await sleep(5) // yield so the 60 ms throttled renderer runs mid-turn
      }
      window.__harness.emit('action-done', { text, truncated: false })
      await sleep(150)
      return true
    },
    /** Render `text` once, synchronously, without the streaming path. */
    renderOnce(text) {
      const el = document.createElement('div')
      el.className = 'md'
      document.getElementById('thread').appendChild(el)
      renderMarkdown(el, text)
      return el
    },
    thread() {
      return document.getElementById('thread')
    }
  }
})()
