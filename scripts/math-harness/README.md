# 公式渲染测试台

不 mock 渲染管线的测试台：用**真实 Chrome + 真实 `ui/action/action.js`** 渲染，
再用真实 API 生成的语料喂进去。1.5.0 的三个公式 bug 都是它发现的。

## 为什么需要它

结构性检查（数 KaTeX 报错、量公式几何）只能证明「我想到的都没坏」。真实模型输出里
有大量没预料到的写法：三行矩阵触发 SVG 路径、`\(…\)` 定界符、`$5 to $10` 这类价格文本。
这些只有把真实输出真的渲染一遍才看得见。

## 用法

```bash
# 1. 起静态服务（把 index.html 重写为插入 stub 与检查器，其余文件原样）
node scripts/math-harness/serve.js 8798 &

# 2. 跑语料（--shot 目录可选，会写截图）
node scripts/math-harness/run.js scripts/math-harness/corpus.json --shot .tmp-math/shots

# 3. 设置窗口截图（浅色 / 深色）
node scripts/math-harness/shot-settings.js general --dark
```

## 文件

| 文件 | 作用 |
|---|---|
| `serve.js` | 静态服务仓库；只重写 `ui/action/index.html` |
| `stub-tauri.js` | 只替身 IPC 表面（`invoke`/`listen`），渲染仍走真实 `action.js` |
| `check.js` | 页面内检查器：差分渲染、SVG 存活、定界符绘制、字体加载 |
| `run.js` | 无头 Chrome + CDP，把语料流式喂进窗口并跑检查 |
| `gen-corpus.js` / `gen-corpus2.js` | 用真实 API 生成语料（广度 / 伸缩 / 表格 / 行内） |
| `probe.js` | 逐元素对比消毒前后的 KaTeX 输出（找被误删的属性） |
| `shot-settings.js` | 设置窗口截图，支持 `--dark` |
| `corpus*.json` | 已生成的语料，可直接跑 |

## 关键检查

- **差分渲染**：同一公式渲染两次（原样 / 过消毒器），比较几何。消毒器删掉任何影响布局的
  东西都会表现为尺寸差异。
- **`svg-stripped`**：对比原始 KaTeX 输出的 `<svg>` 数量与渲染结果。KaTeX 用内联 SVG 画
  高于一行的符号（矩阵括号、根号、大括号），删掉它不会报错，只会「尺寸在、形状没了」。
- **`no-viewbox`**：SVG 少了 `viewBox` 就没有坐标参照系，同样画不出来。
- **`delim-clipped`**：多段拼接的定界符，包装盒必须装得下内容。
