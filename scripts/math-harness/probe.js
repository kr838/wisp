'use strict'
/*
 * Compare KaTeX output before and after the app's sanitizer, element by element.
 *
 *   node scripts/math-harness/probe.js "<latex>"
 *
 * Prints the first N element-level divergences: which element, which attribute. This is how a
 * dropped `style` declaration (and the resulting collapsed layout) becomes visible instead of
 * looking like a mysterious rendering bug.
 */
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const TEX = process.argv[2] || ''
const DISPLAY = process.argv[3] !== 'inline'

;(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wisp-probe-'))
  const proc = spawn(
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    [
      '--headless=new',
      '--remote-debugging-port=9227',
      '--user-data-dir=' + profile,
      '--no-first-run',
      '--disable-gpu',
      '--window-size=900,1200',
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let wsUrl = null
  for (let i = 0; i < 80; i++) {
    await sleep(100)
    try {
      const r = await fetch('http://127.0.0.1:9227/json/version')
      if (r.ok) {
        wsUrl = (await r.json()).webSocketDebuggerUrl
        break
      }
    } catch {
      /* not up */
    }
  }
  const sock = new WebSocket(wsUrl)
  await new Promise((r) => sock.addEventListener('open', r, { once: true }))
  let id = 0
  const pend = new Map()
  sock.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pend.has(m.id)) {
      const p = pend.get(m.id)
      pend.delete(m.id)
      m.error ? p.rej(new Error(m.error.message)) : p.res(m.result)
    }
  })
  const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
      const i = ++id
      pend.set(i, { res, rej })
      sock.send(JSON.stringify({ id: i, method, params, sessionId }))
    })

  const { targetInfos } = await send('Target.getTargets')
  const t = targetInfos.find((x) => x.type === 'page')
  const { sessionId } = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true })
  await send('Runtime.enable', {}, sessionId)
  await send('Page.enable', {}, sessionId)
  await send('Page.navigate', { url: 'http://127.0.0.1:8798/action/' }, sessionId)
  await sleep(1200)
  await send('Runtime.evaluate',
    { expression: 'document.fonts.ready', awaitPromise: true }, sessionId)

  const script = `
    (() => {
      const tex = ${JSON.stringify(TEX)}
      const display = ${DISPLAY}
      let raw
      try {
        raw = katex.renderToString(tex, { displayMode: display, throwOnError: true, strict: false })
      } catch (e) {
        return 'KATEX ERROR: ' + e.message
      }
      const doc = new DOMParser().parseFromString(raw, 'text/html')
      const clean = document.createElement('div')
      clean.appendChild(sanitizeNode(doc.body))
      const sanitized = clean.innerHTML

      const elements = (html) => {
        const box = document.createElement('div')
        box.innerHTML = html
        document.body.appendChild(box)
        const out = []
        for (const el of box.querySelectorAll('*')) {
          out.push({
            tag: el.tagName,
            cls: el.getAttribute('class') || '',
            style: el.getAttribute('style') || '',
            other: Array.from(el.attributes)
              .filter(a => !['class','style'].includes(a.name))
              .map(a => a.name + '=' + a.value).join(' ')
          })
        }
        const r = box.getBoundingClientRect()
        box.remove()
        return { list: out, w: Math.round(r.width), h: Math.round(r.height) }
      }
      const a = elements(raw)
      const b = elements(sanitized)
      const diffs = []
      for (let i = 0; i < Math.max(a.list.length, b.list.length); i++) {
        const x = a.list[i], y = b.list[i]
        if (JSON.stringify(x) !== JSON.stringify(y)) {
          diffs.push({ i, raw: x || null, san: y || null })
          if (diffs.length >= 10) break
        }
      }
      return JSON.stringify({
        rawCount: a.list.length,
        sanCount: b.list.length,
        rawSize: { w: a.w, h: a.h },
        sanSize: { w: b.w, h: b.h },
        diffs
      }, null, 1)
    })()
  `
  const r = await send('Runtime.evaluate', { expression: script, returnByValue: true }, sessionId)
  if (r.exceptionDetails) {
    console.log('EXC', r.exceptionDetails.exception?.description || r.exceptionDetails.text)
  } else {
    console.log(r.result.value)
  }
  proc.kill()
})()
