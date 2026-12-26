'use strict'
/*
 * Screenshot the settings window in a real browser, light and dark.
 *
 *   node scripts/math-harness/shot-settings.js
 *
 * The settings window is plain HTML/CSS/JS, and it stubs `window.__TAURI__` for reads only, so it
 * can be driven without the Rust process. Used to audit spacing, hierarchy and contrast.
 */
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ROOT = path.resolve(__dirname, '..', '..')
const OUT = path.join(ROOT, '.tmp-math')
const TAB = process.argv[2] || 'general'
const DARK = process.argv.includes('--dark')

const STUB = `
window.__TAURI__ = {
  core: { invoke: async (cmd, args) => {
    if (cmd === 'settings_get') return __SETTINGS__
    if (cmd === 'ui_prefs') return { theme: '__THEME__', material: 'mica', glassOpacity: 0.62 }
    if (cmd === 'settings_set') {
      const settings = Object.assign({}, __SETTINGS__, args && args.patch)
      return { settings, hookRunning: !!settings.enabled }
    }
    if (cmd === 'settings_reset') return __SETTINGS__
    if (cmd === 'autostart_get') return { enabled: true }
    if (cmd === 'autostart_set') return { ok: true, enabled: !!(args && args.enabled) }
    if (cmd === 'worker_health') return { busy: false, timed_out: false, recovered: 0 }
    if (cmd === 'app_info') return { version: '1.5.0', hookRunning: true, userDataPath: 'C:/x/config', logPath: 'C:/x/wisp.log' }
    if (cmd === 'test_provider') return { ok: true, message: 'ok' }
    if (cmd === 'repair_hooks') return { ok: true }
    if (cmd === 'debug_log') return true
    if (cmd === 'open_external') return true
    return true
  } },
  event: { listen: async () => () => {} },
  window: { getCurrentWindow: () => ({ label: 'settings', listen: async () => () => {}, close: async () => {} }) }
}
`

const SETTINGS = {
  enabled: true,
  triggerMode: 'selection',
  followToolbar: true,
  clipboardFallback: true,
  filterMode: 'blacklist',
  filterList: ['Code.exe', 'devenv.exe'],
  theme: 'light',
  material: 'mica',
  glassOpacity: 0.62,
  materialDark: 'acrylic',
  searchUrl: 'https://www.bing.com/search?q={query}',
  thinkingLevel: 'off',
  defaultProviderId: 'p1',
  actions: [
    { id: 'explain', name: '解释', emoji: '💡', color: '#3b6fe0', prompt: '解释这段内容', providerId: null },
    { id: 'translate', name: '翻译', emoji: '🌐', color: '#16a34a', prompt: '翻译成中文', providerId: null },
    { id: 'summarize', name: '财报', emoji: '📊', color: '#f59e0b', prompt: '总结财报要点', providerId: 'p1' },
    { id: 'copy', name: '复制', emoji: '📋', color: '#6b7280', prompt: '', providerId: null },
    { id: 'search', name: '搜索', emoji: '🔍', color: '#6b7280', prompt: '', providerId: null }
  ],
  providers: [
    // Fixture-only placeholder: never put a real key here (this file is in the public repo).
    { id: 'p1', name: '示例服务', apiBase: 'https://api.example.com/v1', apiKey: 'test-key-placeholder', model: 'example-model', temperature: 0.7, max_tokens: null, thinking: 'auto', headers: [] }
  ]
}

;(async () => {
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0])
    if (url === '/' || url.startsWith('/index')) {
      const html = fs
        .readFileSync(path.join(ROOT, 'ui/index.html'), 'utf8')
        .replace('</head>', '<script>' + STUB.replaceAll('__SETTINGS__', JSON.stringify(SETTINGS)).replace('__THEME__', DARK ? 'dark' : 'light') + '</script></head>')
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html)
    }
    const f = path.join(ROOT, 'ui', url.replace(/^\//, ''))
    fs.readFile(f, (e, d) => {
      if (e) return res.writeHead(404).end('nope')
      const ext = path.extname(f)
      const type = ext === '.css' ? 'text/css' : ext === '.js' ? 'text/javascript' : 'application/octet-stream'
      res.writeHead(200, { 'Content-Type': type }).end(d)
    })
  })
  await new Promise((r) => server.listen(8791, '127.0.0.1', r))

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wisp-set-'))
  const proc = spawn(
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    ['--headless=new', '--remote-debugging-port=9251', '--user-data-dir=' + profile,
      '--no-first-run', '--disable-gpu', '--window-size=900,760', '--force-device-scale-factor=2',
      'about:blank'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let wsUrl = null
  for (let i = 0; i < 80; i++) {
    await sleep(100)
    try {
      const r = await fetch('http://127.0.0.1:9251/json/version')
      if (r.ok) { wsUrl = (await r.json()).webSocketDebuggerUrl; break }
    } catch { /* not up */ }
  }
  const sock = new WebSocket(wsUrl)
  await new Promise((r) => sock.addEventListener('open', r, { once: true }))
  let id = 0
  const pend = new Map()
  sock.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pend.has(m.id)) {
      const p = pend.get(m.id); pend.delete(m.id)
      m.error ? p.rej(new Error(m.error.message)) : p.res(m.result)
    }
  })
  const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); sock.send(JSON.stringify({ id: i, method, params, sessionId })) })

  const { targetInfos } = await send('Target.getTargets')
  const t = targetInfos.find((x) => x.type === 'page')
  const { sessionId } = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true })
  await send('Runtime.enable', {}, sessionId)
  await send('Page.enable', {}, sessionId)
  await send('Emulation.setDeviceMetricsOverride',
    { width: 900, height: 760, deviceScaleFactor: 2, mobile: false }, sessionId)
  await send('Page.navigate', { url: 'http://127.0.0.1:8791/index.html' }, sessionId)
  await sleep(1200)

  // Click the requested tab.
  await send('Runtime.evaluate', {
    expression: `document.querySelector('[data-tab="${TAB}"]').click()`
  }, sessionId)
  await sleep(500)

  const info = await send('Runtime.evaluate', {
    expression: `JSON.stringify({
      theme: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
      bodyBg: getComputedStyle(document.body).backgroundColor,
      bodyColor: getComputedStyle(document.body).color,
      contentH: document.getElementById('content').scrollHeight,
      contentClientH: document.getElementById('content').clientHeight,
      cards: document.querySelectorAll('.section').length
    })`,
    returnByValue: true
  }, sessionId)
  console.log(TAB, info.result.value)

  const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId)
  fs.writeFileSync(path.join(OUT, `settings-${TAB}${DARK ? '-dark' : ''}.png`), Buffer.from(shot.data, 'base64'))
  console.log('wrote .tmp-math/settings-' + TAB + (DARK ? '-dark' : '') + '.png')
  proc.kill()
  server.close()
})()
