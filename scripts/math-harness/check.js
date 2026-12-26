/**
 * Structural and visual checks run INSIDE the page against a rendered answer.
 *
 * Every check answers "would the user see something wrong?", not "does the markup look like X",
 * because the previous round of fixes passed structural tests while fractions collapsed to a dot.
 *
 * The most important one is `diffRender`: it renders the same formula twice — once through the
 * sanitizer and once raw — and compares geometry. Any style property the allow-list drops shows
 * up as a size difference, which is exactly how the fraction/matrix collapse happened.
 */
;(() => {
  // ---- instrument the allow-list so dropped declarations are named, not just counted ---------
  const droppedStyles = new Map() // "prop:value" -> count
  const origSafeKatexStyle = window.safeKatexStyle
  if (typeof origSafeKatexStyle === 'function') {
    window.safeKatexStyle = function (value) {
      const out = origSafeKatexStyle.call(this, value)
      const kept = new Set(
        out
          .split(';')
          .map((d) => d.split(':')[0].trim().toLowerCase())
          .filter(Boolean)
      )
      for (const decl of String(value).split(';')) {
        const i = decl.indexOf(':')
        if (i < 0) continue
        const prop = decl.slice(0, i).trim().toLowerCase()
        if (kept.has(prop)) continue
        const key = prop + ':' + decl.slice(i + 1).trim()
        droppedStyles.set(key, (droppedStyles.get(key) || 0) + 1)
      }
      return out
    }
  }

  const HIDDEN_BOX =
    'position:absolute;left:-99999px;top:0;visibility:hidden;white-space:nowrap;width:max-content'

  /**
   * Render `tex` twice — sanitized and raw — and compare the geometry.
   * Returns null when both agree, or a description of the divergence.
   */
  window.__diffRender = function diffRender(tex, display) {
    let raw
    try {
      raw = window.katex.renderToString(tex, { displayMode: display, throwOnError: true, strict: false })
    } catch {
      return null // an invalid formula is expected to fall back; not a sanitizer problem
    }
    const make = (html) => {
      const box = document.createElement('div')
      box.setAttribute('style', HIDDEN_BOX)
      box.innerHTML = html
      document.body.appendChild(box)
      return box
    }
    let rawBox, cleanBox
    try {
      rawBox = make(raw)
      const doc = new DOMParser().parseFromString(raw, 'text/html')
      const clean = document.createElement('div')
      clean.appendChild(sanitizeNode(doc.body))
      cleanBox = make(clean.innerHTML)
      const a = rawBox.getBoundingClientRect()
      const b = cleanBox.getBoundingClientRect()
      const dw = b.width - a.width
      const dh = b.height - a.height
      // 1% or 1px tolerance: font hinting legitimately moves things by a hair.
      if (Math.abs(dw) > Math.max(1, a.width * 0.01) || Math.abs(dh) > Math.max(1, a.height * 0.02)) {
        return {
          tex: tex.slice(0, 90),
          display,
          raw: { w: Math.round(a.width * 10) / 10, h: Math.round(a.height * 10) / 10 },
          sanitized: { w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 }
        }
      }
      return null
    } finally {
      rawBox && rawBox.remove()
      cleanBox && cleanBox.remove()
    }
  }

  window.__check = async function check(root) {
    const problems = []
    const note = (kind, detail) => problems.push({ kind, detail })

    // 1. Unrendered LaTeX left in the text: a `$...$` that survived as literal characters means
    //    the extractor did not recognise it, and the user sees raw source.
    //
    //    A surviving `$…$` is only a bug when the body looks like a formula. `价格约 $5 to $10。`
    //    is prose about a price and must stay literal — the extractor is supposed to reject it.
    const looksLikeMathBody = (body) => /[\\^_{}]/.test(body) && !/[\u4e00-\u9fff]/.test(body)
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const leftover = []
    while (walker.nextNode()) {
      const t = walker.currentNode.nodeValue
      if (!t) continue
      const inline = t.match(/\$[^$\n]{2,}\$/g) || []
      for (const m of inline) {
        if (looksLikeMathBody(m.slice(1, -1))) leftover.push(t.trim().slice(0, 90))
      }
      // An unclosed `$$` in finished output is always wrong.
      if (/\$\$/.test(t)) leftover.push(t.trim().slice(0, 90))
    }
    if (leftover.length) note('leftover-latex', leftover)

    // 1b. Any `\(…\)` / `\[…\]` still present means the model used the other common delimiter
    //     set and the extractor ignored it. `\\[4pt]` (row spacing inside a matrix) is NOT a
    //     delimiter, so it must not be reported — the backslash there is escaped.
    const altDelims = []
    const w2 = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    while (w2.nextNode()) {
      const t = w2.currentNode.nodeValue
      if (t && (/[^\\]\\\(|^\s*\\\(|\\\)/.test(t) || /[^\\]\\\[|^\s*\\\[|\\\]/.test(t))) {
        altDelims.push(t.trim().slice(0, 90))
      }
    }
    if (altDelims.length) note('latex-delims-unhandled', altDelims)

    // 2. KaTeX failures are shown as `.math-error` with the reason in `title`.
    for (const el of root.querySelectorAll('.math-error')) {
      note('katex-error', { tex: el.textContent.slice(0, 120), why: el.getAttribute('title') })
    }

    // 3. A formula still pending after the turn finished means the closer never matched.
    for (const el of root.querySelectorAll('.math-pending')) {
      note('still-pending', el.textContent.slice(0, 120))
    }

    // 4. Layout sanity. KaTeX positions glyphs absolutely inside a `.katex` box; if the box has
    //    no height, or the visible HTML layer is missing, the formula is invisible or stacked.
    const katex = Array.from(root.querySelectorAll('.katex'))
    for (const k of katex) {
      const html = k.querySelector('.katex-html')
      if (!html) {
        note('no-html-layer', k.textContent.slice(0, 60))
        continue
      }
      const r = k.getBoundingClientRect()
      if (r.height < 6) note('collapsed', { tex: k.textContent.slice(0, 60), h: r.height })
      const hr = html.getBoundingClientRect()
      if (hr.width < 4) note('zero-width', { tex: k.textContent.slice(0, 60), w: hr.width })
    }

    // 5. Overlap between sibling formulas.
    const boxes = katex.map((k) => ({ k, r: k.getBoundingClientRect() }))
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i].r
        const b = boxes[j].r
        if (a.width < 2 || b.width < 2) continue
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left)
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
        if (overlapX > 6 && overlapY > 6) {
          note('overlap', {
            a: boxes[i].k.textContent.slice(0, 40),
            b: boxes[j].k.textContent.slice(0, 40),
            overlapX: Math.round(overlapX),
            overlapY: Math.round(overlapY)
          })
        }
      }
    }

    // 6. A formula wider than its container without a way to scroll means content is cut off.
    for (const k of katex) {
      const box = k.closest('.katex-display') || k.parentElement
      if (!box) continue
      const cs = getComputedStyle(box)
      const scrollable = cs.overflowX === 'auto' || cs.overflowX === 'scroll'
      if (k.scrollWidth > box.clientWidth + 2 && !scrollable) {
        note('clipped', { tex: k.textContent.slice(0, 50), need: k.scrollWidth, have: box.clientWidth })
      }
    }

    // 7. Webfonts. KaTeX draws with KaTeX_* faces; a face that failed to load silently falls
    //    back to a system font and every radical/italic correction is then wrong.
    const faces = Array.from(document.fonts)
      .filter((f) => /KaTeX/i.test(f.family))
      .map((f) => ({ family: f.family, status: f.status }))
    const errored = faces.filter((f) => f.status === 'error').map((f) => f.family)
    if (errored.length) note('font-missing', errored)

    // 7b. Stretchy pieces. A delimiter too tall for a font glyph is drawn as an inline <svg>; if
    //     the sanitizer drops it the formula keeps its size but loses the bracket, which no
    //     geometry check can see. Compare the rendered SVG count against what KaTeX produced.
    for (const k of katex) {
      const tex = k.querySelector('annotation[encoding="application/x-tex"]')?.textContent
      if (!tex) continue
      const display = !!k.closest('.katex-display')
      let rawSvg = 0
      try {
        rawSvg = (window.katex.renderToString(tex, { displayMode: display, throwOnError: true })
          .match(/<svg/g) || []).length
      } catch {
        continue
      }
      const domSvg = k.querySelectorAll('svg').length
      if (domSvg < rawSvg) {
        note('svg-stripped', { tex: tex.slice(0, 60), raw: rawSvg, rendered: domSvg })
      }
      // An svg with no painted box is equally invisible.
      for (const s of k.querySelectorAll('svg')) {
        const r = s.getBoundingClientRect()
        if (r.width < 1 || r.height < 1) {
          note('svg-collapsed', { tex: tex.slice(0, 50), w: r.width, h: r.height })
        }
        // The path's coordinates are in the viewBox space, so without it the shape is drawn at
        // the wrong scale — the box keeps its size but paints nothing. Attribute names must be
        // compared case-insensitively; `viewBox` is camelCase and mismatching it is silent.
        if (!s.getAttribute('viewBox')) {
          note('svg-no-viewbox', { tex: tex.slice(0, 50) })
        }
      }
    }

    // 7c. Every tall delimiter must occupy real space. `delimsizing mult` is the multi-piece
    //     path that used to render as an empty 18px box.
    for (const d of root.querySelectorAll('.delimsizing')) {
      const r = d.getBoundingClientRect()
      const hasSvg = !!d.querySelector('svg')
      const innerH = d.firstElementChild ? d.firstElementChild.getBoundingClientRect().height : 0
      if (r.height < 4) note('delim-empty', { cls: d.getAttribute('class'), h: r.height })
      // A multi-piece delimiter is only correct if its pieces are visibly stacked: the wrapper
      // must be tall enough to hold them (or it is drawing an svg instead).
      if (!hasSvg && innerH > r.height + 4) {
        note('delim-clipped', {
          cls: d.getAttribute('class'), wrapper: Math.round(r.height), content: Math.round(innerH),
          text: d.textContent.trim().slice(0, 6)
        })
      }
    }

    // 8. Differential render: the sanitizer must not change a formula's geometry.
    for (const k of katex) {
      const tex = k.querySelector('annotation[encoding="application/x-tex"]')?.textContent
      if (!tex) continue
      const display = !!k.closest('.katex-display')
      const d = window.__diffRender(tex, display)
      if (d) note('style-dropped', d)
    }

    return {
      ok: problems.length === 0,
      count: problems.length,
      katexCount: katex.length,
      fontsLoaded: faces.filter((f) => f.status === 'loaded').length,
      fontsTotal: faces.length,
      droppedStyles: Array.from(droppedStyles.entries()).map(([k, n]) => ({ decl: k, n })),
      problems
    }
  }
})()
