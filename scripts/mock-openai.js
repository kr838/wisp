'use strict'
/**
 * Mock OpenAI-compatible endpoint for local verification.
 *
 * Streams a canned reply (reasoning first, then content) and LOGS the message roles of
 * every request, so multi-turn behaviour can be checked:
 *
 *   node scripts/mock-openai.js 8799
 *
 * Turn 1 should log roles=system,user ; a follow-up should log roles=system,user,assistant,user.
 *
 * Additional modes (all exercised by `--selftest-chat`):
 *   /split/v1        — writes each SSE line in two TCP writes several ms apart, which is the
 *                      case that used to fail with 「无法解析的流数据」 when a half-line was
 *                      flushed as if it were complete.
 *   /details/v1      — sends reasoning as OpenRouter's `reasoning_details` array.
 *   /truncated/v1    — ends the last chunk with `finish_reason: "length"`.
 */
const http = require('http')

const port = Number(process.argv[2] || 8799)
let REQ_SEQ = 0 // lets a caller tell two concurrent replies apart

/// Decide which extra behaviour a request wants, from the path prefix.
function modeOf(url) {
  if (url.startsWith('/split')) return 'split'
  if (url.startsWith('/details')) return 'details'
  if (url.startsWith('/truncated')) return 'truncated'
  if (url.startsWith('/math')) return 'math'
  return 'plain'
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
    const mode = modeOf(req.url)
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      let roles = []
      try {
        const j = JSON.parse(body)
        roles = (j.messages || []).map((m) => m.role)
      } catch {
        roles = ['<unparsable>']
      }
      REQ_SEQ++
      const seq = REQ_SEQ
      console.log('REQUEST #' + seq + ' mode=' + mode + ' roles=' + roles.join(','))

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      })

      // Paced writes may be split in half to emulate a payload straddling TCP reads.
      let pending = ''
      let splitNext = mode === 'split'
      const write = (chunk) => {
        if (splitNext && chunk.length > 4) {
          const cut = Math.floor(chunk.length / 2)
          res.write(chunk.slice(0, cut))
          setTimeout(() => res.write(chunk.slice(cut)), 15)
        } else {
          res.write(chunk)
        }
        splitNext = mode === 'split' // split every line, not just the first
      }
      const flusher = setInterval(() => {
        if (!pending) return
        const chunk = pending
        pending = ''
        write(chunk)
      }, 20)

      let items
      if (mode === 'math') {
        // Real LaTeX, split so a formula straddles two chunks: this exercises the "pending
        // formula" path as well as the final render. Content is chunked the way a model streams.
        const text =
          '欧拉恒等式：\n\n$$e^{i\\pi} + 1 = 0$$\n\n' +
          '行内示例 $\\frac{a}{b}$，平方根 $\\sqrt{x^2 + y^2}$，希腊字母 $\\alpha + \\beta = \\gamma$。\n\n' +
          '矩阵：\n\n$$\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}$$\n\n' +
          '一个写错的公式：$\\frac{1}{$ 应当原样显示。'
        items = text.split(/(?<=\n)/).map((c) => ({ content: c }))
      } else if (mode === 'details') {
        // OpenRouter-style structured reasoning array.
        items = [
          { details: [ { type: 'reasoning.text', text: '结构' }, { type: 'reasoning.text', text: '化思考' } ] },
          { content: '答案' },
          { content: '完成' }
        ]
      } else {
        const reasoning = ['用户', '想要', '翻译', '……']
        const content = ['回复', '编号', String(seq), '：', '这是', '一个', '来自', '模拟', '模型的', '**流式**', '回复。']
        items = [
          ...reasoning.map((c) => ({ field: 'reasoning_content', content: c })),
          ...content.map((c) => ({ field: 'content', content: c }))
        ]
      }

      let i = 0
      const timer = setInterval(() => {
        if (i >= items.length) {
          clearInterval(timer)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        const item = items[i]
        const last = i === items.length - 1
        const delta = {}
        if (item.details) delta.reasoning_details = item.details
        else if (item.field) delta[item.field] = item.content
        else if (item.content) delta.content = item.content
        const finish = mode === 'truncated' && last ? 'length' : null
        write(
          'data: ' +
            JSON.stringify({
              id: 'mock',
              object: 'chat.completion.chunk',
              model: 'mock-model',
              choices: [{ index: 0, delta, finish_reason: finish }]
            }) +
            '\n\n'
        )
        i++
      }, 40)

      res.on('close', () => clearInterval(flusher))
    })
    return
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ ok: true }))
})

server.listen(port, '127.0.0.1', () => console.log('MOCK_LISTENING ' + port))
