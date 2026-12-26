'use strict'
/*
 * Generate a formula corpus from the user's configured provider.
 *
 * The point is to test the pipeline against what a real model actually writes, not against
 * formulas we invented: models emit their own quirks (delimiters inside prose, `\begin{aligned}`
 * blocks, escaped dollars, units in text, `\text{}` with Chinese). Those quirks are what breaks
 * rendering, and no hand-written corpus finds them.
 *
 *   node scripts/math-harness/gen-corpus.js [out.json]
 *
 * Reads the provider and session id from %APPDATA%\wisp\settings.json, the same file the app uses.
 */
const fs = require('fs')
const path = require('path')

const OUT = process.argv[2] || path.join(__dirname, 'corpus.json')
const settingsPath = path.join(process.env.APPDATA, 'wisp', 'settings.json')
const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
const provider = (settings.providers || []).find((p) => p.id === settings.defaultProviderId) ||
  (settings.providers || [])[0]
if (!provider) throw new Error('no provider configured')

/** The system prompt the app actually sends, so replies have the same shape. */
const SYSTEM =
  '你是划词助手。请直接回答用户的问题，使用 Markdown 输出。公式请使用 LaTeX：行内用 $...$，独立成行用 $$...$$。'

const ROUNDS = [
  {
    name: '01-breadth',
    prompt:
      '请列出 12 个不同的数学公式，每个单独一行用 $$...$$ 包裹，覆盖：分式、根式、求和、积分、\n' +
      '极限、矩阵、行列式、分段函数、二项式系数、连乘、偏导数、向量。每个公式后跟一句中文说明。'
  },
  {
    name: '02-inline-prose',
    prompt:
      '用中文写一段约 200 字的科普，解释什么是正态分布。要求正文里大量使用行内公式 $...$，\n' +
      '至少包含：概率密度函数、均值 $\\mu$、标准差 $\\sigma$、标准化变换、以及 68-95-99.7 法则。\n' +
      '不要把公式单独成行。'
  },
  {
    name: '03-advanced',
    prompt:
      '请给出 6 个进阶排版示例，每个用 $$...$$，分别演示：\n' +
      '1) 对齐的多行推导（aligned 环境）2) 大括号分段函数（cases）3) 矩阵与行列式 4) 带上下限的积分\n' +
      '5) 大型运算符与上下标嵌套 6) 带 \\text{} 中文说明的公式。每个后面一句话解释做了什么。'
  },
  {
    name: '04-tricky',
    prompt:
      '请写出下面每一项的 LaTeX（用 $$...$$ 包裹），并在每一项前面加一行中文小标题：\n' +
      '向量范数、傅里叶变换、贝叶斯公式、泰勒展开、欧拉-拉格朗日方程、\n' +
      '以及一个包含 \\left( \\right) 自动缩放的表达式、一个包含 \\underbrace 的表达式、\n' +
      '一个包含 \\overrightarrow 的公式。'
  }
]

/** Stream one completion and return the concatenated answer text. */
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
    const { text, reasoning } = await complete(round.prompt, 2400)
    if (!text.trim()) {
      console.log(`EMPTY (reasoning ${reasoning.length} chars) — model spent the budget thinking`)
      continue
    }
    console.log(`${text.length} chars, ${(text.match(/\$/g) || []).length} dollars`)
    corpus.push({ name: round.name, text })
  }
  fs.writeFileSync(OUT, JSON.stringify(corpus, null, 2))
  console.log(`wrote ${corpus.length} cases to ${OUT}`)
}

main().catch((e) => {
  console.error('GEN ERROR:', e.message)
  process.exit(1)
})
