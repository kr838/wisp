'use strict'
/*
 * Static file server for the math harness.
 *
 * Serves the repository as-is, except `ui/action/index.html`, which is rewritten to load two
 * harness scripts (the Tauri IPC stub and the checker) immediately before `action.js`. Everything
 * else — the real markup, the real CSS, the real KaTeX build, the real `action.js` — is served
 * untouched, so the code under test is exactly what ships in the installer.
 *
 *   node scripts/math-harness/serve.js [port]
 */
const http = require('http')
const fs = require('fs')
const path = require('path')

const PORT = Number(process.argv[2] || 8798)
const ROOT = path.resolve(__dirname, '..', '..')
const HARNESS = path.join(__dirname)

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8'
}

/**
 * Inject the harness scripts around `action.js`, keeping every other line byte-identical.
 *
 * Order matters: the IPC stub has to exist before `action.js` runs, while the checker has to
 * come after it — it wraps `safeKatexStyle`, which does not exist until `action.js` has been
 * evaluated. Both are classic scripts, so the globals `action.js` declares (`renderMarkdown`,
 * `sanitizeNode`, `safeKatexStyle`) are visible to the checker.
 */
function rewriteIndex(html) {
  const anchor = '<script src="action.js"></script>'
  if (!html.includes(anchor)) throw new Error('anchor not found in ui/action/index.html')
  return html.replace(
    anchor,
    '<script src="/harness/stub-tauri.js"></script>\n' +
      anchor +
      '\n<script src="/harness/check.js"></script>'
  )
}

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0])
  let file

  if (url.startsWith('/harness/')) {
    file = path.join(HARNESS, path.basename(url))
  } else if (url === '/' || url === '/action' || url === '/action/') {
    file = path.join(ROOT, 'ui/action/index.html')
  } else if (url.startsWith('/action/')) {
    file = path.join(ROOT, 'ui/action', url.slice('/action/'.length))
  } else {
    file = path.join(ROOT, url)
  }

  // Never serve outside the repo or the harness directory.
  if (!file.startsWith(ROOT) && !file.startsWith(HARNESS)) {
    res.writeHead(403).end('forbidden')
    return
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found: ' + url)
      return
    }
    const ext = path.extname(file).toLowerCase()
    let body = data
    // Compare with `path.sep`-independent form: `path.join` yields backslashes on Windows, and a
    // hard-coded forward-slash suffix silently never matched, serving the un-injected page.
    if (path.basename(file) === 'index.html' && path.basename(path.dirname(file)) === 'action') {
      body = Buffer.from(rewriteIndex(data.toString('utf8')), 'utf8')
    }
    res.writeHead(200, {
      'Content-Type': TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    })
    res.end(body)
  })
})

server.listen(PORT, '127.0.0.1', () => console.log('HARNESS_LISTENING ' + PORT))
