'use strict'
/*
 * Second corpus round: formulas that stress STRETCHY layout, which is where the class of bug we
 * just fixed lives (KaTeX draws anything taller than one glyph as inline SVG).
 *
 *   node scripts/math-harness/gen-corpus2.js [out.json]
 *
 * Each prompt asks for one family, so a failure points at a feature instead of "some formula".
 */
const fs = require('fs')
const path = require('path')

const OUT = process.argv[2] || path.join(__dirname, 'corpus2.json')
const settingsPath = path.join(process.env.APPDATA, 'wisp', 'settings.json')
const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
const provider = (settings.providers || []).find((p) => p.id === settings.defaultProviderId) ||
  (settings.providers || [])[0]
if (!provider) throw new Error('no provider configured')

const SYSTEM =
  '你是数学排版专家。只输出 Markdown 和 LaTeX 公式，行内用 $...$，独立成行用 $$...$$。不要解释你的输出过程。'

const ROUNDS = [
  {
    name: '05-stretchy',
    prompt:
      '请输出 8 个公式，每个用 $$...$$ 单独成行，全部必须依赖“自动伸缩”的排版：\n' +
      '1) 三行以上 pmatrix 矩阵 2) 三行以上 bmatrix 方括号矩阵 3) 三行以上 vmatrix 行列式\n' +
      '4) 用 \\left( \\right) 包住一个二阶分式 5) 用 \\left[ \\right] 包住一个矩阵\n' +
      '6) 一个嵌套三层的 \\left\\{ \\right. 分段函数 7) 一个 \\overbrace 表达式 8) 一个 \\sqrt 内含分式与上下标。'
  },
  {
    name: '06-radicals-nesting',
    prompt:
      '请输出 6 个公式，用 $$...$$ 包裹，重点测试根式与嵌套：\n' +
      '1) 平方根套平方根三层 2) n 次方根内含分式 3) \\sqrt 与 \\frac 交替嵌套三层\n' +
      '4) 根号内含求和与上标 5) \\left( \\frac{\\sqrt{a}}{\\sqrt[3]{b}} \\right)^2 这类混合\n' +
      '6) 一个很长的公式，含 5 个以上伸缩小括号。'
  },
  {
    name: '07-tables-cases',
    prompt:
      '请输出 6 个公式，用 $$...$$ 包裹：\n' +
      '1) 5 行的 cases 分段函数 2) 4x4 的 bmatrix 矩阵 3) array 环境带竖线的表格\n' +
      '4) 矩阵内含分式的 3x3 5) 两行对齐且含大括号的 aligned 6) 含 \\hline 的 4 行表格。'
  },
  {
    name: '08-inline-stress',
    prompt:
      '请写一段 150 字左右的中文，讲解“如何求一元二次方程的根”，在正文里自然地使用行内公式 $...$，\n' +
      '包含：判别式 $\\Delta$、求根公式（用 \\frac）、根号、$\\pm$、以及至少一处上下标嵌套。\n' +
      '不要单独成行的公式。'
  }
]

async function complete(prompt, maxTokens) {
  const url = provider.apiBase.replace(/\/$/, '') + '/chat/completions'
  const headers = {
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + provider.apiKey,
    'User-Agent': 'Wisp/math-harness'
  }
  if (provider.apiBase.includes('opencode.ai')) headers['x-opencode-session'] = settings.sessionId
  for (const h of provider.headers || []) headers[h.name] = h.value

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: provider.model,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: prompt }
      ],
      stream: true,
      max_tokens: maxTokens
    })
  })
  if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + (await res.text()).slice(0, 400))

  let buf = ''
  let text = ''
  let reasoning = ''
  for await (const chunk of res.body) {
    buf += Buffer.from(chunk).toString('utf8')
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') continue
      let j
      try {
        j = JSON.parse(data)
      } catch {
        continue
      }
      const d = j.choices && j.choices[0] && j.choices[0].delta
      if (!d) continue
      if (d.content) text += d.content
      if (d.reasoning_content) reasoning += d.reasoning_content
    }
  }
  return { text, reasoning }
}

async function main() {
  const corpus = []
  for (const round of ROUNDS) {
    process.stdout.write(`generating ${round.name} … `)
    const { text, reasoning } = await complete(round.prompt, 3000)
    if (!text.trim()) {
      console.log(`EMPTY (reasoning ${reasoning.length} chars)`)
      continue
    }
    const dollars = (text.match(/\$/g) || []).length
    const svgs = (() => {
      // Ask KaTeX itself how many stretchy pieces this reply will need.
      try {
        const katex = require(path.join(__dirname, '..', '..', 'ui/action/katex/katex.min.js'))
        let n = 0
        const re = /\$\$([\s\S]+?)\$\$/g
        let m
        while ((m = re.exec(text))) n += (katex.renderToString(m[1], { displayMode: true }).match(/<svg/g) || []).length
        return n
      } catch {
        return '?'
      }
    })()
    console.log(`${text.length} chars, ${dollars} dollars, ~${svgs} stretchy svgs`)
    corpus.push({ name: round.name, text })
  }
  fs.writeFileSync(OUT, JSON.stringify(corpus, null, 2))
  console.log(`wrote ${corpus.length} cases to ${OUT}`)
}

main().catch((e) => {
  console.error('GEN ERROR:', e.message)
  process.exit(1)
})
