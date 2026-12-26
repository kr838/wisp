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

/**
 * Elements a model answer is allowed to produce.
 *
 * `marked` v15 no longer sanitizes — it parses Markdown and returns HTML verbatim. The result
 * was assigned with `innerHTML`, so a reply containing `<img src=x onerror="...">` ran code in
 * a window that has `window.__TAURI__.core.invoke`, i.e. a prompt-injected model reply could
 * call the app's IPC surface. Everything outside this list is unwrapped (its text kept) or
 * removed.
 */
const ALLOWED_TAGS = new Set([
  'A', 'P', 'BR', 'HR', 'EM', 'STRONG', 'DEL', 'INS', 'MARK', 'SMALL', 'SUP', 'SUB',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'UL', 'OL', 'LI', 'BLOCKQUOTE',
  'PRE', 'CODE', 'SPAN', 'DIV',
  'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD',
  'IMG', 'INPUT',
  // KaTeX output. It emits a MathML tree (for accessibility and for browsers without the CSS)
  // wrapped in an HTML layer (`.katex-html`) that does the actual typesetting. Both have to be
  // kept or the formula renders as a broken pile of glyphs.
  'MATH', 'SEMANTICS', 'ANNOTATION', 'MROW', 'MFRAC', 'MSUP', 'MSUB', 'MSUBSUP', 'MROOT',
  'MSQRT', 'MSTYLE', 'MTEXT', 'MSPACE', 'MOPERATOR', 'MUNDEROVER', 'MUNDER', 'MOVER',
  'MTABLE', 'MTR', 'MTD', 'MPADDED', 'MPHANTOM', 'MGLYPH', 'MENCLOSE', 'MMULTISCRIPTS',
  'MN', 'MI', 'MO', 'MS', 'MACTION', 'MPRESCRIPTS',
  // Stretchy pieces. KaTeX does NOT draw a tall delimiter (a `pmatrix` bracket, a big
  // `\left(`), a radical or an over/underbrace with a font glyph — it emits an inline `<svg>`
  // with a `<path>`. Dropping SVG therefore did not fail loudly: the matrix kept its grid and
  // its reserved width while the brackets simply vanished. Only these two tags are allowed, and
  // only inside a `.katex` subtree (see `sanitizeForeign`), so `<svg><script>` stays impossible.
  'SVG', 'PATH'
])
/** Attributes kept per tag. Everything else (on*, style, srcset, formaction, …) is dropped. */
const ALLOWED_ATTRS = {
  A: ['href', 'title'],
  IMG: ['src', 'alt', 'title'],
  CODE: ['class'],
  PRE: ['class'],
  SPAN: ['class'],
  DIV: ['class'],
  TH: ['align'],
  TD: ['align'],
  INPUT: ['type', 'checked', 'disabled'],
  LI: ['class'],
  // KaTeX/MathML layout attributes. `class` carries every visual decision (spacing, size,
  // accents, italic correction), so dropping it would leave the formula legible but wrong.
  MATH: ['class', 'display', 'xmlns'],
  ANNOTATION: ['encoding'],
  SEMANTICS: [],
  MROW: ['class'], MFRAC: [], MSUP: [], MSUB: [], MSUBSUP: [], MROOT: [], MSQRT: [],
  MSTYLE: [], MTEXT: [], MSPACE: [], MOPERATOR: [], MUNDEROVER: [], MUNDER: [], MOVER: [],
  MTABLE: [], MTR: [], MTD: [], MPADDED: [], MPHANTOM: [], MGLYPH: [], MENCLOSE: [],
  MMULTISCRIPTS: [], MN: [], MI: [], MO: [], MS: [], MACTION: [], MPRESCRIPTS: [],
  // KaTeX's stretchy pieces. `d` is the path geometry, `viewBox`/`width`/`height` size the box;
  // KaTeX also writes `style` (`height:inherit`) which is filtered by `safeKatexStyle` like any
  // other formula style. No `href`/`xlink:href`, so an SVG here cannot reference anything.
  //
  // Attribute names are compared lower-cased, so they are stored lower-cased — `viewBox` and
  // `preserveAspectRatio` are camelCase in the DOM and would otherwise never match, which
  // silently dropped exactly the attribute that gives the path its coordinate system.
  SVG: ['class', 'width', 'height', 'viewbox', 'preserveaspectratio', 'style', 'aria-hidden'],
  PATH: ['d']
}
/** Elements removed with their content: they are never part of a text answer. */
const DROP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'BASE',
  // MATH is deliberately absent: KaTeX emits MathML and it is allow-listed above.
  // SVG is also absent, but it is NOT generally allowed: `sanitizeForeign` only imports an
  // `<svg>`/`<path>` when it sits inside a `.katex` subtree, so a model reply still cannot ship
  // `<svg onload=…>` or `<svg><script>` into the window.
  'FORM', 'BUTTON', 'SELECT', 'TEXTAREA', 'AUDIO', 'VIDEO', 'SOURCE', 'TRACK'
])

/** True for URLs that may safely be loaded or followed from a model answer. */
function safeUrl(value) {
  // `trim()` also neutralises `java\tscript:` style obfuscation after the browser decodes it.
  const v = String(value).replace(/[\u0000-\u0020]/g, '').toLowerCase()
  return v.startsWith('http:') || v.startsWith('https:') || v.startsWith('mailto:') ||
    v.startsWith('#') || v.startsWith('/') || v.startsWith('data:image/')
}

/**
 * Sanitize one inline style inside a rendered formula, or return '' to drop it.
 *
 * KaTeX's layout is CSS-driven and cannot work without these properties, so unlike every other
 * element in an answer a formula keeps its `style`. Only the properties KaTeX actually emits are
 * allowed, each value restricted to a number with an optional unit (or one of a handful of
 * keywords for borders) — no `url()`, no `expression()`, no `var()`, and no custom properties,
 * which is what keeps this single exception from becoming a hole.
 *
 * The list is derived from real KaTeX output, not from memory: `scripts/math-harness/probe-props.js`
 * renders ~50 constructs and prints every property they emit. Anything missing here renders
 * subtly wrong rather than failing loudly — `\begin{array}{|c|c|}` lost its vertical rules for a
 * whole release because `border-right-style` was not on the list.
 */
const KATEX_STYLE_PROPS = new Set([
  'top', 'bottom', 'left', 'height', 'width', 'min-width',
  'margin', 'margin-left', 'margin-right', 'padding-left',
  'vertical-align', 'font-size', 'line-height', 'position',
  'border-bottom-width', 'border-top-width', 'border-right-width', 'border-width',
  'border-style', 'border-right-style'
])
/** Values that are a bare length/number, e.g. `0.4em`, `-2px`, `0`. */
const LENGTH_VALUE = /^-?\d*\.?\d+(?:em|ex|px|pt|%)?$/
/** Keywords KaTeX uses for the border properties (`\boxed`, `\fbox`, `\begin{array}{|c|}`). */
const BORDER_VALUE = /^(?:solid|dashed|dotted|none|hidden)$/
/** `position` only ever carries these two inside a formula. */
const POSITION_VALUE = /^(?:relative|absolute)$/
function safeKatexStyle(value) {
  const out = []
  for (const decl of String(value).split(';')) {
    const i = decl.indexOf(':')
    if (i < 0) continue
    const prop = decl.slice(0, i).trim().toLowerCase()
    const val = decl.slice(i + 1).trim()
    if (!KATEX_STYLE_PROPS.has(prop)) continue
    const ok =
      prop === 'position' ? POSITION_VALUE.test(val)
        : prop.endsWith('style') ? BORDER_VALUE.test(val)
          // `margin: 0 -0.02em` (array rules) has two lengths; every other value is one.
          : prop === 'margin' ? /^-?\d*\.?\d+(?:em|ex|px|pt|%)?(?:\s+-?\d*\.?\d+(?:em|ex|px|pt|%)?)?$/.test(val)
            : LENGTH_VALUE.test(val)
    if (!ok) continue
    out.push(`${prop}:${val}`)
  }
  return out.join(';')
}

/**
 * Filter a MathML subtree in place.
 *
 * MathML cannot be rebuilt with `createElement` (that would drop the namespace), so it is
 * filtered where it stands: any element outside the allow-list, or inside DROP_TAGS, is removed
 * with its content. Attribute filtering happens in `sanitizeNode` before the subtree is imported.
 */
function sanitizeMathInPlace(node) {
  for (const child of Array.from(node.children)) {
    const tag = child.tagName.toUpperCase()
    if (DROP_TAGS.has(tag) || !ALLOWED_TAGS.has(tag)) {
      child.remove()
      continue
    }
    sanitizeMathInPlace(child)
  }
}

/**
 * Filter an SVG subtree in place, for the same reason MathML is filtered in place: the namespace
 * has to survive, so the nodes cannot be rebuilt with `createElement`.
 *
 * `node` itself is filtered too (the caller passes the `<svg>` root), then every descendant is
 * checked against the same allow-list. Anything outside it is removed with its content, which is
 * what keeps `<svg><script>`, `<svg><foreignObject>` and `<svg onload=…>` from reaching the page
 * even if one were nested inside a `.katex` subtree. Only `<path>` carries geometry; `style` goes
 * through the same formula-only allow-list as KaTeX's HTML layer.
 */
function sanitizeForeignInPlace(node) {
  const keep = ALLOWED_ATTRS[node.tagName.toUpperCase()] || []
  for (const attr of Array.from(node.attributes)) {
    const name = attr.name.toLowerCase()
    if (name === 'style') {
      const css = safeKatexStyle(attr.value)
      if (css) node.setAttribute('style', css)
      else node.removeAttribute('style')
      continue
    }
    if (!keep.includes(name)) node.removeAttribute(attr.name)
  }
  for (const child of Array.from(node.children)) {
    const tag = child.tagName.toUpperCase()
    if (!ALLOWED_TAGS.has(tag)) {
      child.remove()
      continue
    }
    sanitizeForeignInPlace(child)
  }
}

/**
 * Rebuild the parsed HTML from a whitelist.
 *
 * Sanitizing by rebuilding (rather than by deleting nodes from the live tree) means a node that
 * was moved into an allowed container by the parser cannot survive with its handler intact.
 *
 * MathML is the exception: those elements must keep their namespace, and `createElement('mrow')`
 * would produce an inert HTML element instead of a MathML one. They are therefore moved with
 * `importNode` — which preserves the namespace — after their attributes have been filtered in
 * place. Nothing inside a MathML subtree can execute script, and the allow-list still applies to
 * every element in it.
 */
function sanitizeNode(node) {
  const frag = document.createDocumentFragment()
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      frag.appendChild(document.createTextNode(child.nodeValue))
      continue
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue
    const tag = child.tagName.toUpperCase()
    if (DROP_TAGS.has(tag)) continue
    if (!ALLOWED_TAGS.has(tag)) {
      // Unknown but harmless (e.g. <u>, <font>): keep the text, drop the element.
      frag.appendChild(sanitizeNode(child))
      continue
    }
    // MathML: filter attributes on the live node, then import it with the namespace intact.
    if (child.namespaceURI === 'http://www.w3.org/1998/Math/MathML') {
      const keep = ALLOWED_ATTRS[tag] || []
      for (const attr of Array.from(child.attributes)) {
        if (!keep.includes(attr.name.toLowerCase())) child.removeAttribute(attr.name)
      }
      for (const sub of Array.from(child.children)) sanitizeMathInPlace(sub)
      frag.appendChild(document.importNode(child, true))
      continue
    }
    // SVG (KaTeX's stretchy delimiters, radicals, braces). Same treatment as MathML: it must
    // keep its namespace or it renders as an inert HTML element with no shape at all. It is
    // allowed ONLY under `.katex`, so a model reply's own `<svg>` is still unwrapped here.
    if (child.namespaceURI === 'http://www.w3.org/2000/svg') {
      if (!child.closest('.katex')) {
        frag.appendChild(sanitizeNode(child))
        continue
      }
      sanitizeForeignInPlace(child)
      frag.appendChild(document.importNode(child, true))
      continue
    }
    const el = document.createElement(tag)
    const allowed = ALLOWED_ATTRS[tag] || []
    // Inside a rendered formula, KaTeX positions every glyph with inline `style` (vlist
    // `top`/`height`, italic correction, sizing). Dropping it left the pieces of the formula
    // stacked and overlapped — a fraction collapsed to a dot, a matrix lost its cells. So the
    // attribute is kept, but ONLY within a `.katex` subtree and ONLY for a whitelisted set of
    // layout properties (see `safeKatexStyle`); nothing else in an answer may carry style.
    const inKatex = !!child.closest('.katex')
    for (const attr of Array.from(child.attributes)) {
      const name = attr.name.toLowerCase()
      if (name === 'style' && inKatex) {
        const css = safeKatexStyle(attr.value)
        if (css) el.setAttribute('style', css)
        continue
      }
      if (!allowed.includes(name)) continue
      if ((name === 'href' || name === 'src') && !safeUrl(attr.value)) continue
      el.setAttribute(name, attr.value)
    }
    // Images only ever come from a remote https/http origin; a relative path would resolve
    // against the app bundle and could be used to probe local files.
    if (tag === 'A') {
      el.setAttribute('rel', 'noreferrer noopener')
      el.setAttribute('target', '_blank')
    }
    el.appendChild(sanitizeNode(child))
    frag.appendChild(el)
  }
  return frag
}

// ---- math -------------------------------------------------------------------
//
// `marked` only understands Markdown, so LaTeX was rendered as literal text. KaTeX is vendored
// under ./katex and produces MathML plus HTML that the sanitizer must allow through.
//
// Order matters: formulas are pulled OUT of the text and replaced with a placeholder before
// Markdown runs. LaTeX is full of characters Markdown treats as syntax (`_` for subscripts,
// `*` for multiplication, `\\` for line breaks), so letting `marked` see a formula first
// mangled it — `x_i` became italics and `a*b*c` became emphasis.

/** Placeholder that survives Markdown untouched. */
const MATH_TOKEN = (i) => `\u0000MATH${i}\u0000`
const MATH_TOKEN_RE = /\u0000MATH(\d+)\u0000/g

/**
 * Pull `$$ … $$` (display) and `$ … $` (inline) out of the text.
 *
 * Returns the rewritten text plus the rendered HTML for each formula. A formula KaTeX rejects
 * is emitted as its own source text in `<code>`, so a typo shows what was written instead of
 * breaking the whole answer.
 *
 * While a turn is streaming, a closing delimiter may not have arrived yet. Such a tail is left
 * alone (still shown as plain text) rather than reported as an error: it becomes a formula on
 * the next render, which happens within ~60 ms.
 */
function extractMath(text) {
  const formulas = []
  // Display first: `$$…$$` must win over the inline rule, or `$$x$$` renders as `$` + `$x$`.
  // The inner `[\s\S]` and non-greedy match keep it spanning newlines, as display math should.
  let out = text.replace(/\$\$([\s\S]+?)\$\$/g, (_m, body) => {
    formulas.push({ tex: body, display: true })
    return MATH_TOKEN(formulas.length - 1)
  })
  // Inline: `$…$`. Not preceded by a backslash (an escaped dollar), not starting with
  // whitespace, and not containing a blank line — that is what keeps prices like "$5 to $10"
  // or prose dollars from becoming formulas.
  out = out.replace(/(^|[^\\$])\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\$)/g, (m, lead, body) => {
    // A body with no letter/digit/backslash is prose punctuation, not math.
    if (!/[a-zA-Z0-9\\]/.test(body)) return m
    formulas.push({ tex: body, display: false })
    return lead + MATH_TOKEN(formulas.length - 1)
  })
  // `\(…\)` and `\[…\]`: the other delimiter pair LaTeX itself uses, and models do emit it.
  // It used to be shown as literal source. Run after the dollar forms so a formula that
  // contains `\(` inside `$…$` is already out of the way.
  //
  // `\[` must not match a row spacing like `\\[4pt]`, which is common inside matrices: the
  // negative lookbehind rejects a backslash that was itself escaped.
  out = out.replace(/(?<!\\)\\\[([\s\S]+?)(?<!\\)\\\]/g, (_m, body) => {
    formulas.push({ tex: body, display: true })
    return MATH_TOKEN(formulas.length - 1)
  })
  out = out.replace(/(?<!\\)\\\(([\s\S]+?)(?<!\\)\\\)/g, (_m, body) => {
    formulas.push({ tex: body, display: false })
    return MATH_TOKEN(formulas.length - 1)
  })
  // A model sometimes drops the backslashes and writes `(\int f dx)` / `[\Delta m \approx V]`.
  // The tell is unmistakable: real LaTeX commands inside bare parentheses/brackets. Without this
  // the reader sees `\int f(x)dx` as literal text, which is a common way a reply looks broken.
  // Only a body that contains a backslash command qualifies, the match stays on one line, and a
  // bracket followed by `(` is excluded so a Markdown link is never taken for a formula.
  const BARE_MATH_BODY = /^[^\[\]()\n]*\\[a-zA-Z][^\[\]\n]*$/
  out = out.replace(/(^|[^\\])\[([^\[\]\n]+)\](?!\()/g, (m, lead, body) => {
    if (!BARE_MATH_BODY.test(body.trim()) || PROSE_CJK_RE.test(body)) return m
    formulas.push({ tex: body, display: true })
    return lead + MATH_TOKEN(formulas.length - 1)
  })
  out = out.replace(/(^|[^\\])\(([^()\n]+)\)/g, (m, lead, body) => {
    if (!BARE_MATH_BODY.test(body.trim()) || PROSE_CJK_RE.test(body)) return m
    formulas.push({ tex: body, display: false })
    return lead + MATH_TOKEN(formulas.length - 1)
  })
  return { text: out, formulas }
}

/**
 * Mark up a formula that is still being generated.
 *
 * While a turn streams, the closing `$` or `$$` has not arrived yet. `extractMath` leaves such a
 * tail as plain text (correct — it cannot be rendered), but it also means the answer shows raw
 * LaTeX that snaps into a formula the moment the delimiter arrives. Wrapping the unfinished part
 * in `<code>` makes it read as formula source from the first character, so the transition is a
 * change of typesetting rather than a jump in layout.
 *
 * Only a trailing, unterminated delimiter is touched; a closed formula has already become a
 * placeholder by the time this runs.
 */
/**
 * Chinese text (including punctuation and fullwidth forms) — never part of a formula body.
 *
 * A formula can technically hold it inside `\text{…}`, but that case is already closed by the
 * time this is consulted (it is only used for a trailing, unterminated delimiter).
 */
const PROSE_CJK_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/

/**
 * Could `body` be the beginning of a formula?
 *
 * Only consulted for a trailing, unterminated delimiter while a turn streams. It exists because
 * `价格约 $5 to $10。应用时…` has no closing `$`, so the prose after it was treated as a pending
 * formula and rendered as a code block — the text after a price was unreadable. A real formula
 * carries LaTeX structure (`\`, `^`, `_`, `{`, `}`) and is written without Chinese punctuation,
 * so requiring both rejects prose while accepting every formula.
 */
function looksLikeMathSource(body) {
  if (PROSE_CJK_RE.test(body)) return false
  return /[\\^_{}]/.test(body)
}

function markPendingMath(text) {
  // `$$…` at the end with no closer, then a lone `$…` at the end.
  return text
    .replace(/\$\$([\s\S]+)$/, (m, body) =>
      looksLikeMathSource(body) ? `<code class="math-pending">$$${body}</code>` : m
    )
    .replace(/(^|[^\\$])\$(?!\s)([^$\n]+)$/, (m, lead, body) =>
      looksLikeMathSource(body) ? `${lead}<code class="math-pending">$${body}</code>` : m
    )
}

/** Render one formula to HTML, falling back to its own source on a KaTeX error. */
function renderTex(tex, display) {
  try {
    return window.katex.renderToString(tex, {
      displayMode: display,
      throwOnError: true,
      // Keep the source in the DOM so a future re-render (or the user) can recover it.
      strict: false,
      trust: false
    })
  } catch (err) {
    // Show exactly what was written; a malformed formula must not swallow the rest of the answer.
    const src = display ? `$$${tex}$$` : `$${tex}$`
    const escaped = src.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    return `<code class="math-error" title="${String(err.message || err).replace(/"/g, '&quot;')}">${escaped}</code>`
  }
}

function renderMarkdown(el, text) {
  // Formulas are removed before Markdown sees them (see `extractMath`).
  const { text: extracted, formulas } = extractMath(text)
  // Whatever delimiter is still open is shown as formula source, not raw text.
  const marked = markPendingMath(extracted)
  let html
  try {
    // `marked` is provided by the vendored UMD build (marked.umd.js).
    html = window.marked.parse(marked, { breaks: true, gfm: true })
  } catch {
    // Never show a blank result: fall back to plain text if parsing fails.
    el.textContent = text
    return
  }
  // Swap the placeholders for rendered formulas. This happens on the string, before it is parsed
  // into the inert document, so KaTeX's output goes through the same sanitizer as everything
  // else rather than being injected afterwards.
  if (formulas.length) {
    html = html.replace(MATH_TOKEN_RE, (_m, i) => {
      const f = formulas[Number(i)]
      return f ? renderTex(f.tex, f.display) : ''
    })
  }
  // Parse into an inert document first: nothing in the parsed tree is connected to the live
  // page, so no event handler or image request fires before sanitizing.
  const doc = new DOMParser().parseFromString(html, 'text/html')
  el.innerHTML = ''
  el.appendChild(sanitizeNode(doc.body))
  // Links must not navigate the webview; the delegated handler below sends them to the OS.
  //
  // No listeners are attached here: this runs on every throttled streaming render, and
  // attaching per-anchor handlers would pile them up on the cell elements.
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
  // Only set when the backend reports the native backdrop is genuinely gone (Windows drops it
  // for windows open across a lock/unlock cycle). The page paints its own opaque surface in
  // that case, so black-on-black cannot happen; with a working backdrop it stays transparent
  // and the Mica/Acrylic shows through.
  if (p.noMaterial) el.setAttribute('data-no-material', '')
  else el.removeAttribute('data-no-material')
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
  els.model.textContent = ctx.hasProvider ? ctx.modelName || '' : ''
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

  if (!ctx.hasProvider) {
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
  // Cleared again once the turn ends, so a later first-turn failure is not mistaken for this one.
  pendingQuestion = text
  const res = await invoke('action_ask', { text })
  if (res && res.ok === false) {
    pendingQuestion = ''
    // The question was not sent: restore it so the user does not lose their typing.
    els.askInput.disabled = false
    els.askBtn.disabled = false
    els.askInput.value = text
    autoGrow()
    setEmpty(res.error || '发送失败', true)
    // Arriving here means the turn never started, so 重试 must re-send THIS question rather than
    // restart the conversation. The stream failure path sets `failedQuestion` itself (see
    // `action-error`), which cannot know the text from its payload.
    failedQuestion = text
    els.retry.hidden = false
  }
}

function autoGrow() {
  const t = els.askInput
  t.style.height = 'auto'
  t.style.height = Math.min(t.scrollHeight, 96) + 'px'
}

// ---- events -----------------------------------------------------------------

els.stop.addEventListener('click', () => invoke('action_stop'))
/** The follow-up text that failed, so 重试 can re-ask it instead of restarting the conversation. */
let failedQuestion = ''
/** The follow-up currently in flight, so a stream failure can attribute the error to it. */
let pendingQuestion = ''

els.retry.addEventListener('click', () => {
  els.retry.hidden = true
  if (failedQuestion) {
    // A FOLLOW-UP failed. Replaying the first turn here would wipe the whole conversation the
    // user can see (the backend resets to its initial messages), so re-ask just this question
    // and leave the earlier turns alone.
    const text = failedQuestion
    failedQuestion = ''
    els.askInput.value = text
    sendFollowUp()
    return
  }
  // The FIRST turn failed: replay it from a clean slate. The backend resets its conversation to
  // the same initial messages, so retrying never duplicates the selected text in the history.
  started = false
  streaming = false
  currentText = ''
  reasoning = ''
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
  // A follow-up streams exactly like the first turn, so it has to enter the same busy state.
  // Without this the 停止 button stayed hidden for the whole follow-up: there was no way to stop
  // it, `streaming` stayed false (so a second send was allowed), and a leftover 重试 button from
  // an earlier failure stayed clickable while the new answer was arriving.
  setBusy(true)
  els.retry.hidden = true
  failedQuestion = ''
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
  // The payload is `{ text, truncated }`; a bare string is still accepted so an older backend
  // (or a stale cached page) cannot break the window.
  const p = e && e.payload
  const text = typeof p === 'string' ? p : (p && p.text) || ''
  const truncated = !!(p && typeof p === 'object' && p.truncated)
  setBusy(false)
  paintReasoning()
  finishAnswer(text)
  setEmpty(truncated ? '已达到长度上限，回答被截断。' : '')
  pendingQuestion = ''
})
onOwn('action-error', (e) => {
  setBusy(false)
  paintReasoning()
  const message = e.payload || '请求失败'
  if (currentText) {
    // Some of the answer had already arrived. Finishing it and clearing the message made a
    // truncated answer look like a complete one — the only hint was a 重试 button, while a
    // length-truncated answer gets an explicit notice. Say the connection broke instead.
    finishAnswer()
    setEmpty('生成中断：' + message + '（上面的内容可能不完整）', true)
  } else {
    setEmpty(message, true)
  }
  // Retry is only meaningful once a turn has failed. If this was a FOLLOW-UP, remember its text:
  // the payload carries only the error, and 重试 must re-ask that question rather than replay the
  // first turn (which would erase the conversation the user can see).
  if (pendingQuestion) failedQuestion = pendingQuestion
  els.retry.hidden = false
})
onOwn('action-aborted', () => {
  setBusy(false)
  paintReasoning()
  if (currentText) finishAnswer()
  pendingQuestion = ''
  // The partial answer is kept as context for the next question, so say so instead of leaving
  // the window looking as if the turn had finished normally.
  setEmpty(currentText ? '已停止，上面的内容已保留为上下文。' : '已停止。')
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
