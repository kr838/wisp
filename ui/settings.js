'use strict'
/* Settings window (Tauri). */
;(function () {
const { invoke } = window.__TAURI__.core
const { listen } = window.__TAURI__.event

const content = document.getElementById('content')
const toastEl = document.getElementById('toast')
let S = null
let tab = 'general'
/**
 * Whether Windows will launch Wisp at login, as reported by the OS.
 *
 * Kept out of `S` on purpose: the login entry belongs to Windows (it can be turned off from Task
 * Manager's startup tab), so the stored preference would go stale. Read on boot and after every
 * change of the switch.
 */
let autostart = { enabled: false, loaded: false }

const PROVIDER_PRESETS = [
  // Base URLs taken from Cherry Studio's provider registry (official endpoints).
  { label: 'OpenAI', apiBase: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'DeepSeek', apiBase: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'Moonshot', apiBase: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  { label: '智谱 GLM', apiBase: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
  { label: '通义百炼', apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { label: '硅基流动', apiBase: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct' },
  { label: 'MiniMax', apiBase: 'https://api.minimaxi.com/v1', model: 'MiniMax-Text-01' },
  { label: 'OpenRouter', apiBase: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
  { label: 'OpenCode Go', apiBase: 'https://opencode.ai/zen/go/v1', model: 'deepseek-v4.1-flash' },
  { label: 'OpenCode Zen', apiBase: 'https://opencode.ai/zen/v1', model: 'deepseek-v4.1-flash' },
  { label: 'Ollama', apiBase: 'http://localhost:11434/v1', model: 'llama3.1' },
  { label: 'LM Studio', apiBase: 'http://localhost:1234/v1', model: 'local-model' }
]

// Rainbow palette used to colour actions (replaces the old emoji icons).
const RAINBOW = [
  '#3b6fe0', '#7c3aed', '#c2410c', '#0f766e',
  '#be185d', '#4d7c0f', '#0e7490', '#9333ea'
]

const THINKING_LEVELS = [
  { value: 'auto', label: '自动' },
  { value: 'off', label: '关闭思考' },
  { value: 'low', label: '轻度' },
  { value: 'medium', label: '标准' },
  { value: 'high', label: '深度' }
]
const THINKING_CAPS = [
  { value: 'auto', label: '自动识别' },
  { value: 'on', label: '支持' },
  { value: 'off', label: '不支持' }
]

/// Eye icons for the API-key reveal toggle (inline SVG so there is no icon dependency).
///
/// `hidden` is the default state and shows a plain eye ("click to reveal"); `shown` adds a
/// slash ("click to hide"), which is the convention most password fields use.
const EYE_ICONS = {
  hidden:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/>' +
    '<circle cx="12" cy="12" r="3.2"/></svg>',
  shown:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/>' +
    '<circle cx="12" cy="12" r="3.2"/><path d="M4 20 20 4"/></svg>'
}

const genId = (p) => p + '-' + Math.random().toString(36).slice(2, 9)
const HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const providerLabel = (p) => {
  const base = p.name || p.model || '未命名'
  // Only join when both parts exist: an empty name used to render "gpt-4o-mini · gpt-4o-mini".
  return p.name && p.model ? base + ' · ' + p.model : base
}
let toastTimer = null
/** A failure that disappears while the user is reading it may as well not have been shown. */
function hideToast() {
  clearTimeout(toastTimer)
  toastTimer = null
  toastEl.classList.remove('show', 'with-action')
}
function toast(m, opts) {
  const o = opts || {}
  clearTimeout(toastTimer)
  toastEl.textContent = ''
  toastEl.appendChild(document.createTextNode(m))
  if (o.action) {
    toastEl.appendChild(el('button', {
      class: 'toast-action',
      type: 'button',
      text: o.action.label,
      onclick: () => { hideToast(); o.action.onClick() }
    }))
    toastEl.classList.add('with-action')
  }
  toastEl.classList.add('show')
  // Errors can be long; a flat 1.7 s is only enough for "已保存".
  const ms = o.duration != null ? o.duration : 1700
  toastTimer = setTimeout(hideToast, ms)
}
function toastError(m) {
  toast(m, { duration: Math.min(8000, 1700 + String(m).length * 60) })
}

// ---- saving ---------------------------------------------------------------
// Edits auto-save (debounced). Enter, and leaving the window, force an immediate write.
// Saving is silent: a confirmation toast on every keystroke-batch was pure visual noise.
// Only a FAILED write is surfaced, because that one needs the user's attention.
let saveTimer = null
let pendingPatch = null

async function flushSave() {
  clearTimeout(saveTimer)
  saveTimer = null
  if (!pendingPatch) return
  const patch = pendingPatch
  pendingPatch = null
  try {
    const res = await invoke('settings_set', { patch })
    // settings_set may answer with the new settings or {settings, hookRunning}; keep the wrapper
    // out of `S` but hand it back so the caller can inspect the hook status.
    S = res?.settings ?? res
    return res
  } catch (err) {
    // Put the patch back so a retry (or Enter) can try again.
    pendingPatch = Object.assign({}, patch, pendingPatch || {})
    toastError('保存失败：' + (err && err.message ? err.message : err))
  }
}

function scheduleSave(patch) {
  pendingPatch = Object.assign({}, pendingPatch || {}, patch)
  clearTimeout(saveTimer)
  saveTimer = setTimeout(flushSave, 400)
}

async function saveNow(patch) {
  pendingPatch = Object.assign({}, pendingPatch || {}, patch)
  return flushSave()
}

/// Any text field commits on Enter, so "type then press Enter" always saves.
function onEnterSave(input) {
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      flushSave()
      input.blur()
    }
  })
  return input
}

function el(tag, props, children) {
  const n = document.createElement(tag)
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v == null) continue
    if (k === 'class') n.className = v
    else if (k === 'text') n.textContent = v
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v)
    else if (k === 'dataset') Object.assign(n.dataset, v)
    else n.setAttribute(k, v)
  }
  if (children != null) for (const c of (Array.isArray(children) ? children : [children])) {
    if (c == null) continue
    n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c)
  }
  return n
}
function section(title, body) {
  return el('div', { class: 'section' }, [el('h2', { text: title }), body])
}
function rowLabel(label, hint) {
  return el('div', { class: 'label' }, [label, hint ? el('small', { text: hint }) : null])
}
function switchRow(label, checked, onChange, hint) {
  const sw = el('button', {
    class: 'switch' + (checked ? ' on' : ''),
    type: 'button',
    role: 'switch',
    'aria-checked': String(!!checked),
    'aria-label': label
  })
  sw.addEventListener('click', () => {
    const next = !sw.classList.contains('on')
    sw.classList.toggle('on', next)
    sw.setAttribute('aria-checked', String(next))
    onChange(next)
  })
  return el('div', { class: 'row' }, [rowLabel(label, hint), el('div', { class: 'control' }, [sw])])
}
function selectRow(label, value, options, onChange, hint) {
  const sel = el('select')
  for (const o of options) { const op = el('option', { value: o.value, text: o.label }); if (o.value === value) op.selected = true; sel.appendChild(op) }
  sel.addEventListener('change', () => onChange(sel.value))
  return el('div', { class: 'row' }, [rowLabel(label, hint), el('div', { class: 'control' }, [sel])])
}
function iconBtn(text, title, disabled, onClick) {
  // A real `disabled` attribute also removes the button from the tab order; pointer-events did
  // not, so keyboard users could still "press" the first/last reorder button.
  const b = el('button', { class: 'btn sm', text, title, onclick: disabled ? null : onClick })
  b.disabled = !!disabled
  return b
}

// ---- general ----
function renderGeneral() {
  content.appendChild(section('通用', el('div', {}, [
    switchRow('启用 Wisp', S.enabled, async (v) => {
      const res = await saveNow({ enabled: v })
      // The write can succeed while the hook fails to start. Leaving the switch on would promise
      // selection capture that is not happening, so put it back and say why.
      if (v && res?.hookRunning === false) {
        await saveNow({ enabled: false })
        const why = res.hookError || res.error
        toastError('取词钩子启动失败，已关闭启用' + (why ? '：' + why : '，请查看日志后重试'))
      }
      render()
    }),
    // Launching at login is not a stored preference: it writes/removes the Windows Run entry, so
    // it is set through the plugin and the switch reflects what the OS reports afterwards.
    (() => {
      const sw = el('button', {
        class: 'switch' + (autostart.enabled ? ' on' : ''),
        type: 'button',
        role: 'switch',
        'aria-checked': String(!!autostart.enabled),
        'aria-label': '开机自启动',
        title: autostart.loaded ? '' : '正在读取…',
        style: autostart.loaded ? '' : 'opacity:.4;pointer-events:none'
      })
      sw.addEventListener('click', async () => {
        const next = !sw.classList.contains('on')
        sw.classList.toggle('on', next) // optimistic; corrected from the OS response below
        sw.setAttribute('aria-checked', String(next))
        sw.style.pointerEvents = 'none'
        try {
          const res = await invoke('autostart_set', { enabled: next })
          autostart = { enabled: !!res.enabled, loaded: true }
          if (!res.ok) toastError('设置失败：' + (res.error || '未知原因'))
          else if (res.enabled !== next) toastError('系统未接受该设置')
        } catch (err) {
          autostart.enabled = !next
          toastError('设置失败：' + (err && err.message ? err.message : err))
        } finally {
          sw.classList.toggle('on', autostart.enabled)
          sw.setAttribute('aria-checked', String(autostart.enabled))
          sw.style.pointerEvents = ''
        }
      })
      return el('div', { class: 'row' }, [
        el('div', { class: 'label', text: '开机自启动' }),
        el('div', { class: 'control' }, [sw])
      ])
    })(),
    selectRow('触发方式', S.triggerMode,
      [{ value: 'selected', label: '选中即弹出' }, { value: 'ctrlkey', label: '按住 Ctrl' }],
      (v) => saveNow({ triggerMode: v }).then(render),
      '选中即弹出：松开鼠标后自动出现；按住 Ctrl：需按住 Ctrl 才出现'),
    switchRow('结果窗口跟随悬浮条', S.followToolbar, (v) => saveNow({ followToolbar: v }),
      '关闭则结果窗口出现在屏幕中央'),
    switchRow('剪贴板辅助取词', S.clipboardFallback, (v) => saveNow({ clipboardFallback: v }),
      '某些程序取不到选中文字时，模拟 Ctrl+C 读取剪贴板')
  ])))
  content.appendChild(section('应用过滤', el('div', {}, [
    selectRow('过滤模式', S.filterMode,
      [
        // 「默认」 is not "no filter": it applies a built-in blacklist (file managers, Office,
        // image editors, remote desktop…). Calling the three options by what they do stops the
        // user from switching to 黑名单 and unknowingly losing that protection.
        { value: 'default', label: '内置黑名单（推荐）' },
        { value: 'blacklist', label: '自定义黑名单' },
        { value: 'whitelist', label: '仅白名单' }
      ],
      (v) => saveNow({ filterMode: v }).then(render)),
    el('p', {
      class: 'desc',
      text: {
        default: '已在资源管理器、Office、图片/视频编辑、远程桌面等程序中屏蔽划词。',
        blacklist: '只在下面列出的程序中屏蔽划词；内置列表不再生效。',
        whitelist: '只在下面列出的程序中允许划词。列表为空时按「不屏蔽」处理，以免划词完全失效。'
      }[S.filterMode] || ''
    }),
    S.filterMode !== 'default'
      ? el('div', { class: 'field' }, [
          el('label', { text: '程序名，每行一个' }),
          (() => {
            const ta = el('textarea', { placeholder: 'chrome.exe\nnotepad.exe', rows: '4' })
            ta.value = (S.filterList || []).join('\n')
            ta.dataset.field = 'filterList'
            ta.addEventListener('input', () => scheduleSave({ filterList: ta.value.split('\n').map((s) => s.trim()).filter(Boolean) }))
            return ta
          })(),
          // An empty whitelist is handled on the backend (treated as "no filter"), but saying so
          // here avoids the user believing the feature is broken when nothing triggers.
          S.filterMode === 'whitelist' && !(S.filterList || []).length
            ? el('p', { class: 'desc warn', text: '白名单为空，当前不会屏蔽任何程序。' })
            : null
        ])
      : null
  ])))
  content.appendChild(section('外观', el('div', {}, [
    // 「悬浮条主题」 used to sit here as a second light/dark control that nothing read: the
    // backend resolves one theme from 材质明暗 alone, so changing it did nothing while the row
    // below it worked. One control, one meaning.
    selectRow('窗口材质', S.material || 'mica', [
      { value: 'mica', label: 'Mica' },
      { value: 'mica_alt', label: 'Mica Alt' },
      { value: 'acrylic', label: 'Acrylic' },
      { value: 'none', label: '无' }
    ], (v) => saveNow({ material: v })),
    selectRow('材质明暗', S.materialDark || 'auto', [
      { value: 'auto', label: '跟随系统' },
      { value: 'light', label: '浅色' },
      { value: 'dark', label: '深色' }
    ], (v) => saveNow({ materialDark: v })),
    el('div', { class: 'row' }, [
      el('div', { class: 'label', text: '不透明度' }),
      el('div', { class: 'control' }, [
        (() => {
          const val = el('span', { class: 'rangeval', text: String(Math.round((S.glassOpacity ?? 0.62) * 100)) + '%' })
          const r = el('input', { type: 'range', min: '15', max: '95', step: '1' })
          r.value = String(Math.round((S.glassOpacity ?? 0.62) * 100))
          r.addEventListener('input', () => { val.textContent = r.value + '%' })
          r.addEventListener('change', () => saveNow({ glassOpacity: Number(r.value) / 100 }))
          return el('span', { class: 'range-wrap' }, [r, val])
        })()
      ])
    ])
  ])))
  // Resetting also wipes saved API keys, so it belongs behind an explicit final confirmation on
  // the page users already visit for global settings — not at the bottom of 关于.
  content.appendChild(section('危险操作', el('div', {}, [
    el('p', { class: 'desc', text: '恢复默认设置会清除所有动作与模型配置，包括已保存的 API Key。' }),
    el('button', {
      class: 'btn danger',
      text: '恢复默认设置',
      onclick: async () => {
        if (!confirm('确定恢复默认设置？所有动作与模型配置将被清除，包括已保存的 API Key。')) return
        try {
          const res = await invoke('settings_reset')
          S = res?.settings ?? res
          toast('已恢复默认设置')
          render()
        } catch (err) {
          toastError('恢复失败：' + (err && err.message ? err.message : err))
        }
      }
    })
  ])))
}

// ---- actions ----
function renderActions() {
  // Local 复制/搜索 still work, but every AI action silently waits for a provider; saying so up
  // front points the user at the one page that fixes it.
  if (!(S.providers || []).length) {
    content.appendChild(el('div', { class: 'notice' }, [
      el('span', { class: 'notice-text', text: '尚未配置模型，AI 动作无法使用。' }),
      el('button', { class: 'btn primary sm', text: '去配置模型', onclick: () => { tab = 'models'; render() } })
    ]))
  }
  const list = el('div', { class: 'card-list' })
  ;(S.actions || []).forEach((a, index) => {
    // Resolve the CURRENT action on every edit: saving replaces `S` with fresh objects, so a
    // captured reference goes stale and the next keystroke would be discarded.
    const cur = () => (S.actions || []).find((x) => x.id === a.id) || a
    // The two local actions are identified by id; there is no action-type field.
    const isLocal = a.id === 'copy' || a.id === 'search'
    const card = el('div', { class: 'item-card' + (a.enabled === false ? ' is-off' : '') })
    card.appendChild(el('div', { class: 'item-head' }, [
      el('span', { class: 'swatch', style: `background:${a.color || RAINBOW[0]}` }),
      el('div', { class: 'grow' }, [
        el('div', { class: 'nm' }, [
          el('span', { text: a.name || '未命名' }),
          isLocal ? el('span', { class: 'badge', text: '本地' }) : null,
          a.enabled === false ? el('span', { class: 'badge danger', text: '已停用' }) : null
        ])
      ]),
      el('div', { class: 'item-actions' }, [
        iconBtn('↑', '上移', index === 0, () => moveAction(index, -1)),
        iconBtn('↓', '下移', index === (S.actions.length - 1), () => moveAction(index, 1)),
        (() => {
          const enabled = a.enabled !== false
          const sw = el('button', {
            class: 'switch' + (enabled ? ' on' : ''),
            type: 'button',
            role: 'switch',
            'aria-checked': String(enabled),
            'aria-label': (enabled ? '停用' : '启用') + '「' + (a.name || '未命名') + '」'
          })
          sw.addEventListener('click', () => {
            const q = cur()
            q.enabled = q.enabled === false
            sw.classList.toggle('on', q.enabled !== false)
            sw.setAttribute('aria-checked', String(q.enabled !== false))
            saveNow({ actions: S.actions }).then(render)
          })
          return sw
        })(),
        // Local actions cannot be deleted: they are recognised by a fixed id (see
        // store::is_local_action) and 添加动作 only creates ordinary prompt actions, so a
        // deleted 复制/搜索 could never be recreated. No button is rendered at all — the switch
        // above is how a local action is taken out of the toolbar.
        isLocal
          ? null
          : el('button', { class: 'btn sm danger', text: '删除', onclick: () => deleteAction(index) })
      ])
    ]))
    const body = el('div', { class: 'item-body' })
    const nameInput = el('input', { type: 'text', value: a.name || '' })
    onEnterSave(nameInput)
    nameInput.addEventListener('input', () => { cur().name = nameInput.value; scheduleSave({ actions: S.actions }) })
    // Colour picker: a swatch row plus a free-form hex field.
    const colorRow = el('div', { class: 'swatches' })
    for (const c of RAINBOW) {
      const sw = el('button', {
        class: 'swatch-btn' + ((a.color || '').toLowerCase() === c ? ' on' : ''),
        type: 'button',
        title: c,
        style: `background:${c}`
      })
      sw.addEventListener('click', () => { cur().color = c; saveNow({ actions: S.actions }).then(render) })
      colorRow.appendChild(sw)
    }
    const colorInput = el('input', { type: 'text', value: a.color || RAINBOW[0], maxlength: '9' })
    const validateColor = () => {
      const ok = HEX_COLOR.test(colorInput.value.trim())
      colorInput.classList.toggle('invalid', !ok)
      return ok
    }
    onEnterSave(colorInput)
    colorInput.addEventListener('input', () => {
      // Never store a value the swatch cannot render; the red border says why nothing happens.
      if (!validateColor()) return
      cur().color = colorInput.value.trim()
      scheduleSave({ actions: S.actions })
    })
    validateColor()
    body.appendChild(el('div', { class: 'grid2' }, [
      el('div', { class: 'field' }, [el('label', { text: '名称' }), nameInput]),
      el('div', { class: 'field' }, [el('label', { text: '颜色' }), colorRow, colorInput])
    ]))
    if (!isLocal) {
      // One field: the prompt IS the action. There is no type selector — the built-in
      // presets simply ship with their instruction already written here.
      const ta = el('textarea', { placeholder: '给模型的提示词', rows: '4' })
      ta.value = a.prompt || ''
      ta.addEventListener('input', () => { cur().prompt = ta.value; scheduleSave({ actions: S.actions }) })
      body.appendChild(el('div', { class: 'field' }, [el('label', { text: '提示词' }), ta]))
      const provSel = el('select')
      provSel.appendChild(el('option', { value: '', text: '使用默认模型' }))
      for (const p of S.providers || []) { const op = el('option', { value: p.id, text: providerLabel(p) }); if (p.id === a.providerId) op.selected = true; provSel.appendChild(op) }
      provSel.addEventListener('change', () => { cur().providerId = provSel.value || undefined; saveNow({ actions: S.actions }).then(render) })
      const thinkSel = el('select')
      thinkSel.appendChild(el('option', { value: 'inherit', text: '跟随默认' }))
      for (const lv of THINKING_LEVELS) { const op = el('option', { value: lv.value, text: lv.label }); if ((a.thinkingLevel || 'inherit') === lv.value) op.selected = true; thinkSel.appendChild(op) }
      thinkSel.addEventListener('change', () => { cur().thinkingLevel = thinkSel.value; saveNow({ actions: S.actions }).then(render) })
      body.appendChild(el('div', { class: 'grid2' }, [
        el('div', { class: 'field' }, [el('label', { text: '模型' }), provSel]),
        el('div', { class: 'field' }, [el('label', { text: '思考强度' }), thinkSel])
      ]))
    }
    if (a.id === 'search') {
      // The search URL belongs to the search action, not to 外观. It also needs `{query}`:
      // without it the browser opens a bare homepage and the selected text is silently dropped.
      const inp = el('input', { type: 'text', value: S.searchUrl || '', placeholder: 'https://www.bing.com/search?q={query}' })
      inp.dataset.field = 'searchUrl'
      const hint = el('p', { class: 'desc' })
      const validate = () => {
        const v = inp.value.trim()
        const okUrl = /^https?:\/\/\S+$/i.test(v)
        const okQuery = v.includes('{query}')
        hint.classList.toggle('warn', !(okUrl && okQuery))
        hint.textContent = !v ? '' : !okUrl ? '地址需要以 http:// 或 https:// 开头。'
          : !okQuery ? '缺少 {query} 占位符，搜索时会丢失选中的文字。' : ''
        return okUrl && okQuery
      }
      inp.addEventListener('input', () => { if (validate()) scheduleSave({ searchUrl: inp.value.trim() }) })
      validate()
      body.appendChild(el('div', { class: 'field' }, [
        el('label', { text: '搜索引擎地址' }),
        inp,
        el('p', { class: 'desc', text: '用 {query} 表示选中的文字，例如 https://www.bing.com/search?q={query}' }),
        hint
      ]))
    }
    card.appendChild(body)
    list.appendChild(card)
  })
  if (!(S.actions || []).length) list.appendChild(el('div', { class: 'empty-state', text: '还没有动作。' }))
  content.appendChild(section('动作', list))
  content.appendChild(el('div', {}, [el('button', {
    class: 'btn primary',
    text: '添加动作',
    onclick: () => {
      S.actions = S.actions || []
      S.actions.push({ id: genId('act'), name: '新动作', color: RAINBOW[S.actions.length % RAINBOW.length], prompt: '', enabled: true, thinkingLevel: 'inherit' })
      saveNow({ actions: S.actions }).then(render)
    }
  })]))
}
/** Remove an action but keep it for five seconds: a misclick on 删除 used to be final. */
function deleteAction(index) {
  const removed = S.actions[index]
  if (!removed) return
  S.actions.splice(index, 1)
  saveNow({ actions: S.actions }).then(() => {
    render()
    toast('已删除「' + (removed.name || '未命名') + '」', {
      duration: 5000,
      action: {
        label: '撤销',
        onClick: async () => {
          S.actions = S.actions || []
          S.actions.splice(Math.min(index, S.actions.length), 0, removed)
          await saveNow({ actions: S.actions })
          render()
        }
      }
    })
  })
}
function moveAction(index, delta) {
  const arr = S.actions, target = index + delta
  if (target < 0 || target >= arr.length) return
  const [it] = arr.splice(index, 1); arr.splice(target, 0, it)
  saveNow({ actions: arr }).then(render)
}

// ---- models ----
function renderModels() {
  const frag = document.createDocumentFragment()
  frag.appendChild(section('思考设置',
    selectRow('默认思考强度', S.thinkingLevel || 'auto', THINKING_LEVELS, (v) => saveNow({ thinkingLevel: v }).then(render))))
  const list = el('div', { class: 'card-list' })
  ;(S.providers || []).forEach((p) => {
    // Resolve the CURRENT provider object on every edit (stale references used to discard
    // every keystroke after the first).
    const cur = () => (S.providers || []).find((x) => x.id === p.id) || p
    // A provider is only usable with BOTH an endpoint and a model name. Anything less is
    // skipped when choosing a provider, so it must be labelled — otherwise a newly added card
    // looks active while every action keeps silently using the first provider.
    const complete = !!(p.apiBase || '').trim() && !!(p.model || '').trim()
    const isDefault = (S.defaultProviderId || '') === p.id || (!S.defaultProviderId && (S.providers || [])[0] === p)
    const testResult = el('span', { class: 'test-result', role: 'status', 'aria-live': 'polite' })
    const card = el('div', { class: 'item-card' })
    card.appendChild(el('div', { class: 'item-head' }, [
      el('span', { class: 'swatch', style: `background:${complete ? 'var(--accent)' : 'var(--muted)'}` }),
      el('div', { class: 'grow' }, [
        el('div', { class: 'nm' }, [
          el('span', { text: p.name || '未命名' }),
          complete ? null : el('span', { class: 'badge danger', text: '缺少地址或模型' }),
          isDefault && complete ? el('span', { class: 'badge', text: '默认' }) : null
        ]),
        el('div', { class: 'sub', text: (p.model || '未设置模型') + ' · ' + (p.apiBase || '未设置地址') })
      ]),
      el('div', { class: 'item-actions' }, [
        isDefault || !complete
          ? null
          : el('button', { class: 'btn sm', text: '设为默认', onclick: () => saveNow({ defaultProviderId: p.id }).then(() => { toast('已设为默认'); render() }) }),
        el('button', { class: 'btn sm', text: '测试', onclick: (e) => testProvider(cur(), e.target, testResult) }),
        testResult,
        el('button', { class: 'btn sm danger', text: '删除', onclick: () => {
          if (!confirm(`确定删除「${p.name || p.model || '未命名'}」？引用它的动作会改用默认模型。`)) return
          S.providers = S.providers.filter((x) => x.id !== p.id)
          // An action that pointed at this provider must not keep a dangling id: the select then
          // shows 「使用默认模型」 while the saved value still names a provider that is gone, so the
          // UI disagrees with what is stored (and would silently come back if an id were reused).
          let actionsChanged = false
          for (const a of S.actions || []) {
            if (a.providerId === p.id) {
              a.providerId = undefined
              actionsChanged = true
            }
          }
          const patch = {
            providers: S.providers,
            defaultProviderId: S.defaultProviderId === p.id ? '' : S.defaultProviderId
          }
          if (actionsChanged) patch.actions = S.actions
          saveNow(patch).then(render)
        } })
      ])
    ]))
    const body = el('div', { class: 'item-body' })
    const presetRow = el('div', { class: 'toolbar-line' })
    for (const preset of PROVIDER_PRESETS) {
      presetRow.appendChild(el('button', { class: 'btn sm', text: preset.label, onclick: () => { const q = cur(); q.apiBase = preset.apiBase; q.model = preset.model; if (!q.name) q.name = preset.label; saveNow({ providers: S.providers }).then(render) } }))
    }
    // Twelve preset buttons used to fill the top of every provider card. A collapsed disclosure
    // keeps them one click away without pushing the fields below the fold.
    body.appendChild(el('details', { class: 'presets' }, [
      el('summary', { text: '套用预设…' }),
      presetRow
    ]))
    const mk = (label, key, type) => {
      const i = onEnterSave(el('input', { type: type || 'text', value: p[key] != null ? p[key] : '' }))
      i.addEventListener('input', () => {
        cur()[key] = i.value
        scheduleSave({ providers: S.providers })
      })
      return el('div', { class: 'field' }, [el('label', { text: label }), i])
    }
    // API Key is masked by default, with an eye toggle to reveal it. Revealing is per-view
    // and never persisted: the field starts hidden again next time the settings window opens.
    const keyInput = onEnterSave(el('input', { type: 'password', value: p.apiKey != null ? p.apiKey : '', spellcheck: 'false', autocomplete: 'off' }))
    keyInput.addEventListener('input', () => {
      cur().apiKey = keyInput.value
      scheduleSave({ providers: S.providers })
    })
    const eye = el('button', {
      class: 'eye',
      type: 'button',
      title: '显示 API Key',
      'aria-label': '显示 API Key',
      'aria-pressed': 'false'
    })
    eye.innerHTML = EYE_ICONS.hidden
    eye.addEventListener('click', () => {
      const reveal = keyInput.type === 'password'
      keyInput.type = reveal ? 'text' : 'password'
      eye.innerHTML = reveal ? EYE_ICONS.shown : EYE_ICONS.hidden
      eye.classList.toggle('on', reveal)
      eye.title = reveal ? '隐藏 API Key' : '显示 API Key'
      eye.setAttribute('aria-pressed', String(reveal))
    })
    const keyWrap = el('div', { class: 'secret' }, [keyInput, eye])
    body.appendChild(el('div', { class: 'grid2' }, [mk('名称', 'name'), mk('API 地址', 'apiBase')]))
    body.appendChild(el('div', { class: 'grid2' }, [
      el('div', { class: 'field' }, [el('label', { text: 'API Key' }), keyWrap]),
      mk('模型', 'model')
    ]))
    const tempInput = onEnterSave(el('input', { type: 'number', value: p.temperature != null ? p.temperature : 0.7, min: '0', max: '2', step: '0.1' }))
    const validTemperature = () => {
      const v = parseFloat(tempInput.value)
      const ok = Number.isFinite(v) && v >= 0 && v <= 2
      tempInput.classList.toggle('invalid', !ok)
      return ok ? v : null
    }
    tempInput.addEventListener('input', () => {
      // An empty or out-of-range box must not reach the store as NaN/5.0; keep the last valid
      // value in `S` and let the red border explain why this keystroke was ignored.
      const v = validTemperature()
      if (v == null) return
      cur().temperature = v
      scheduleSave({ providers: S.providers })
    })
    validTemperature()
    const capSel = el('select')
    for (const c of THINKING_CAPS) { const op = el('option', { value: c.value, text: c.label }); if ((p.thinking || 'auto') === c.value) op.selected = true; capSel.appendChild(op) }
    capSel.addEventListener('change', () => { cur().thinking = capSel.value; saveNow({ providers: S.providers }).then(render) })
    body.appendChild(el('div', { class: 'grid2' }, [
      el('div', { class: 'field' }, [el('label', { text: '温度' }), tempInput]),
      el('div', { class: 'field' }, [el('label', { text: '思考能力' }), capSel])
    ]))

    // Extra request headers, one "Name: Value" per line (some gateways require them).
    const hdrTa = el('textarea', { placeholder: 'X-Custom-Header: value', rows: '2' })
    hdrTa.value = (p.headers || []).map((h) => `${h.name}: ${h.value}`).join('\n')
    const hdrHint = el('p', { class: 'desc warn', hidden: 'hidden' })
    hdrTa.addEventListener('input', () => {
      let missing = 0
      const pairs = hdrTa.value
        .split('\n')
        .map((line) => {
          if (!line.trim()) return null
          const i = line.indexOf(':')
          if (i < 0) { missing++; return null }
          const name = line.slice(0, i).trim()
          const value = line.slice(i + 1).trim()
          return name ? { name, value } : null
        })
        .filter(Boolean)
      // Silent drops look like the app forgot the header; name the count so the fix is obvious.
      hdrHint.hidden = missing === 0
      hdrHint.textContent = missing ? `${missing} 行缺少冒号，已忽略` : ''
      cur().headers = pairs
      scheduleSave({ providers: S.providers })
    })
    body.appendChild(el('div', { class: 'field' }, [el('label', { text: '请求头' }), hdrTa, hdrHint]))
    card.appendChild(body)
    list.appendChild(card)
  })
  if (!(S.providers || []).length) list.appendChild(el('div', { class: 'empty-state', text: '还没有模型提供商。' }))
  frag.appendChild(section('模型提供商', list))
  frag.appendChild(el('div', {}, [el('button', {
    class: 'btn primary',
    text: '添加提供商',
    onclick: () => {
      S.providers = S.providers || []
      const id = genId('prov')
      S.providers.push({ id, name: '', apiBase: '', apiKey: '', model: '', temperature: 0.7, thinking: 'auto', headers: [] })
      // Make the new provider the default as soon as it is complete. Without this, a newly
      // added provider is skipped until the user also remembers to press 设为默认, and every
      // action keeps using the old one.
      const patch = { providers: S.providers }
      if (!(S.defaultProviderId || '').trim()) patch.defaultProviderId = id
      saveNow(patch).then(render)
    }
  })]))
  content.appendChild(frag)
}
async function testProvider(p, btn, resultEl) {
  const original = btn.textContent
  btn.textContent = '测试中'
  btn.disabled = true
  resultEl.className = 'test-result'
  resultEl.textContent = '测试中…'
  try {
    const res = await invoke('test_provider', { provider: p })
    // On success the model's own reply ("ok") is not useful feedback — it is just the probe
    // instruction being echoed back. The failure text, on the other hand, is the whole point,
    // and it stays in the card instead of vanishing with the toast.
    const ok = res === true || !!(res && res.ok)
    const detail = ok ? '连接成功' : '连接失败：' + ((res && res.message) || '未知原因')
    resultEl.classList.add(ok ? 'ok' : 'err')
    resultEl.textContent = detail
    toast(ok ? '连接成功' : '连接失败')
  } catch (err) {
    resultEl.classList.add('err')
    resultEl.textContent = '连接失败：' + (err && err.message ? err.message : err)
    toast('连接失败')
  } finally {
    btn.disabled = false
    btn.textContent = original
  }
}

// ---- about ----
async function renderAbout() {
  const info = await invoke('app_info')
  // A wedged retrieval worker keeps `hookRunning` true while dropping every selection, so the
  // status row reports what the worker itself says, not just the flag.
  const w = info.worker || {}
  let engine = info.hookRunning ? '运行中' : '已停止'
  if (info.hookRunning && w.timedOut) engine = '运行中（上一次取词超时，已自动恢复）'
  else if (info.hookRunning && w.recovered > 0) engine = `运行中（已自动恢复 ${w.recovered} 次）`
  // The log lives next to the config, so its directory is the folder worth opening. Fall back to
  // the config path itself when the backend does not expose a log file.
  const logDir = info.logPath ? info.logPath.replace(/[\\/][^\\/]*$/, '') : ''
  const folder = logDir || info.userDataPath || ''
  const configPath = info.userDataPath || folder
  const openFolder = el('button', {
    class: 'btn sm',
    text: '打开所在文件夹',
    onclick: async () => {
      try {
        // The path is resolved by the backend, so the page never hands the OS a local path.
        const res = await invoke('open_config_folder')
        if (res === false) toastError('打开文件夹失败，请手动打开上方路径')
      } catch (err) {
        toastError('打开文件夹失败：' + (err && err.message ? err.message : err))
      }
    }
  })
  content.appendChild(section('关于', el('div', { class: 'kv' }, [
    el('div', { class: 'k', text: '版本' }), el('div', { class: 'v', text: info.version }),
    el('div', { class: 'k', text: '选词引擎' }), el('div', { class: 'v', text: engine }),
    el('div', { class: 'k', text: '配置路径' }),
    el('div', { class: 'v mono path-row' }, [
      el('span', { class: 'path-text', text: configPath }),
      folder ? openFolder : null
    ])
  ])))
  // A corrupt settings file is moved aside and the app starts from defaults, which wipes every
  // provider and API key. That used to happen in total silence — from the user's point of view
  // their configuration had simply disappeared.
  if (info.corruptBackup) {
    content.appendChild(section('配置已损坏', el('div', {}, [
      el('p', { class: 'desc warn', text: '上一次的配置文件无法解析，已改用默认设置。原文件已备份到：' }),
      el('p', { class: 'mono', style: 'word-break:break-all;margin:0 0 10px', text: info.corruptBackup }),
      el('p', { class: 'desc', text: '需要恢复时，把备份文件改名回 settings.json 并修正其内容，然后重启 Wisp。' })
    ])))
  }
  // Recovery should be automatic, but a user whose selection just stopped working gets a
  // one-click repair instead of being told to restart the app.
  content.appendChild(section('选词异常时', el('div', {}, [
    el('button', {
      class: 'btn',
      text: '重新安装取词钩子',
      onclick: async (e) => {
        const btn = e.target
        btn.disabled = true
        try {
          const res = await invoke('repair_hooks')
          if (res.ok) toast('已重新安装')
          else toastError('重新安装失败，请尝试重启应用')
          render()
        } catch (err) {
          toastError('重新安装失败：' + (err && err.message ? err.message : err))
        } finally {
          btn.disabled = false
        }
      }
    })
  ])))
  content.appendChild(section('说明', el('div', {}, [
    el('a', { class: 'link', text: 'Cherry Studio (GitHub)', onclick: () => invoke('open_external', { url: 'https://github.com/CherryHQ/cherry-studio' }) })
  ])))
}

// ---- shell ----
/**
 * Apply the resolved appearance to this window.
 *
 * The backend resolves one theme for every surface from the material's light/dark setting (or
 * the system, when it follows). Reusing that value here is what makes all three windows switch
 * together; this window previously had no dark style at all and stayed bright white on a dark
 * system while the other two went dark.
 */
function paintAppearance(p) {
  if (!p) return
  document.documentElement.setAttribute('data-theme', p.theme === 'dark' ? 'dark' : 'light')
}

/** Rebuild the current page, restoring scroll position and focus. */
function render() {
  document.querySelectorAll('.nav').forEach((n) => {
    const on = n.dataset.tab === tab
    n.classList.toggle('active', on)
    // Keyboard and screen-reader users need to know which page they are on.
    if (on) n.setAttribute('aria-current', 'page')
    else n.removeAttribute('aria-current')
  })
  // Every state change used to rebuild the page from scratch, which reset the scroll position to
  // the top and dropped keyboard focus — painful on the long 模型 page. Remember both, keyed by
  // a stable identifier that survives the rebuild, and put them back afterwards.
  const keepScroll = content.scrollTop
  const active = document.activeElement
  const focusKey = active && content.contains(active) ? describeFocus(active) : null
  content.innerHTML = ''
  if (tab === 'general') renderGeneral()
  else if (tab === 'actions') renderActions()
  else if (tab === 'models') renderModels()
  else if (tab === 'about') renderAbout()
  content.scrollTop = keepScroll
  if (focusKey) {
    const again = findFocus(focusKey)
    // Never steal focus into a text field on first paint; only restore what the user had.
    if (again) again.focus({ preventScroll: true })
  }
}

/** Identify the currently focused control well enough to find it again after a rebuild. */
function describeFocus(node) {
  const index = node.closest('[data-card]')
  return {
    tag: node.tagName,
    type: node.getAttribute('type') || '',
    field: node.dataset.field || '',
    card: index ? Number(index.dataset.card) : -1,
    value: node.value != null ? String(node.value).slice(0, 40) : ''
  }
}

/** Locate the control `describeFocus` described, or null when it is gone. */
function findFocus(k) {
  const scope = k.card >= 0
    ? content.querySelector(`[data-card="${k.card}"]`)
    : content
  if (!scope) return null
  const nodes = Array.from(scope.querySelectorAll(`input, select, textarea, button`))
    .filter((n) => n.tagName === k.tag)
  if (k.field) return nodes.find((n) => n.dataset.field === k.field) || null
  if (k.type) {
    const byType = nodes.filter((n) => (n.getAttribute('type') || '') === k.type)
    if (byType.length === 1) return byType[0]
  }
  return nodes.length === 1 ? nodes[0] : null
}

document.querySelectorAll('.nav').forEach((n) => n.addEventListener('click', () => { tab = n.dataset.tab; render() }))

// Never lose an edit because the window went away.
window.addEventListener('blur', () => { void flushSave() })
window.addEventListener('beforeunload', () => { void flushSave() })

;(async function boot() {
  // Paint before the first data arrives so the window never flashes white into dark.
  try {
    paintAppearance(await invoke('ui_prefs'))
  } catch {
    /* keep the light default */
  }
  try {
    S = await invoke('settings_get')
  } catch (err) {
    // A blank window with no explanation is worse than a failed load the user can retry.
    content.appendChild(section('加载失败', el('div', {}, [
      el('p', { class: 'desc', text: '无法读取设置：' + (err && err.message ? err.message : String(err)) }),
      el('button', { class: 'btn', text: '重试', onclick: () => location.reload() })
    ])))
    return
  }
  render()
  // The login entry lives in the OS, so its state is fetched separately and the 通用 page is
  // repainted once it arrives. Not awaited before `render()`: a provider-policy failure here
  // must not delay or break the rest of the settings window.
  try {
    const res = await invoke('autostart_get')
    autostart = { enabled: !!(res && res.enabled), loaded: true }
  } catch {
    // `loaded: false` keeps the switch disabled and honest: an unreadable state is not "off".
    autostart = { enabled: false, loaded: false, failed: true }
  }
  if (tab === 'general') render()
})()

// Settings can change while this window is open (e.g. the tray toggles 启用) or right after
// one of our own saves. Refresh the view only when the user is not interacting with it:
// re-rendering under the cursor would move focus and the caret out of the active field.
listen('settings-changed', (e) => {
  // Never clobber an edit that has not been committed yet: the payload is the SERVER's snapshot,
  // so adopting it while `pendingPatch` holds newer local text would silently discard typing.
  if (pendingPatch) return
  S = e.payload
  if (!document.hasFocus()) render()
})

// Follow a theme change made while this window is open (外观 → 材质明暗), so the settings window
// repaints with the same surface the other windows just switched to.
listen('ui-theme', (e) => {
  paintAppearance(e && e.payload)
})
})()
