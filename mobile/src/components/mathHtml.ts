import MarkdownIt from 'markdown-it'

const MATH_CHARS = /[a-zA-Z0-9√²³⁴⁵⁶⁷⁸⁹⁰+\-*/=<>≤≥≠≈±×÷^_()\[\]{},. \t]/
const MATH_SIGNAL = /[√²³⁴⁵⁶⁷⁸⁹⁰^=≤≥≠±×÷]/
const CJK = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/

type Seg = { text: string; isMath: boolean; isRawLatex?: boolean }

function splitByDollar(raw: string): Seg[] {
  const out: Seg[] = []
  const regex = /\$([^$]+)\$/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = regex.exec(raw)) !== null) {
    if (m.index > last) out.push({ text: raw.slice(last, m.index), isMath: false })
    out.push({ text: m[1], isMath: true, isRawLatex: true })
    last = regex.lastIndex
  }
  if (last < raw.length) out.push({ text: raw.slice(last), isMath: false })
  return out
}

export function splitMathSegments(raw: string): Seg[] {
  if (raw.includes('$')) return splitByDollar(raw)
  if (!MATH_SIGNAL.test(raw)) return [{ text: raw, isMath: false }]

  const mask = new Array(raw.length).fill(false)
  for (let i = 0; i < raw.length; i++) {
    if (MATH_SIGNAL.test(raw[i])) {
      mask[i] = true
      for (let j = i - 1; j >= 0; j--) {
        if (MATH_CHARS.test(raw[j]) && !CJK.test(raw[j])) mask[j] = true
        else break
      }
      for (let j = i + 1; j < raw.length; j++) {
        if (MATH_CHARS.test(raw[j]) && !CJK.test(raw[j])) mask[j] = true
        else break
      }
    }
  }

  const segs: Seg[] = []
  let i = 0
  while (i < raw.length) {
    const m = mask[i]
    let j = i + 1
    while (j < raw.length && mask[j] === m) j++
    segs.push({ text: raw.slice(i, j), isMath: m })
    i = j
  }
  return segs
}

function toLatex(expr: string): string {
  let s = expr.trim()
  s = s.replace(/√[（(]([^)）]+)[)）]/g, (_, inner) => `\\sqrt{${toLatex(inner)}}`)
  s = s.replace(/√(\w+)/g, (_, inner) => `\\sqrt{${inner}}`)
  const sups: Record<string, string> = {
    '²': '2', '³': '3', '⁴': '4', '⁵': '5',
    '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9', '⁰': '0',
  }
  for (const [u, n] of Object.entries(sups)) {
    s = s.replace(new RegExp(u, 'g'), `^{${n}}`)
  }
  s = s.replace(/([a-zA-Z])(\d+)(?![}\d])/g, '$1_{$2}')
  s = s.replace(/×/g, '\\times ')
  s = s.replace(/÷/g, '\\div ')
  s = s.replace(/≤/g, '\\leq ')
  s = s.replace(/≥/g, '\\geq ')
  s = s.replace(/≠/g, '\\neq ')
  s = s.replace(/±/g, '\\pm ')
  s = s.replace(/≈/g, '\\approx ')
  return s
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}


function renderMath(text: string, display = false): string {
  return '<span class="math' + (display ? ' math-display' : '') + '">' + escapeHtml(text) + '</span>'
}

function renderPlain(text: string): string {
  return splitMathSegments(text).map(seg => seg.isMath
    ? renderMath(seg.isRawLatex ? seg.text : toLatex(seg.text))
    : escapeHtml(seg.text)).join('')
}

const markdown = new MarkdownIt({ html: false, breaks: true, linkify: false })
// Consume formulas before Markdown interprets underscores, backslashes, or stars.
markdown.inline.ruler.before('escape', 'math', (state, silent) => {
  const rest = state.src.slice(state.pos)
  const open = rest.startsWith('$$') ? '$$' : rest.startsWith('$') ? '$'
    : rest.startsWith('\\(') ? '\\(' : rest.startsWith('\\[') ? '\\[' : null
  if (!open) return false
  const close = open === '\\(' ? '\\)' : open === '\\[' ? '\\]' : open
  const end = state.src.indexOf(close, state.pos + open.length)
  if (end < 0 || end === state.pos + open.length) return false
  if (!silent) {
    const token = state.push('math', '', 0)
    token.content = state.src.slice(state.pos + open.length, end)
    token.block = open === '$$' || open === '\\['
  }
  state.pos = end + close.length
  return true
})
markdown.renderer.rules.math = (tokens, index) => renderMath(tokens[index].content, tokens[index].block)
markdown.renderer.rules.text = (tokens, index) => renderPlain(tokens[index].content)
// Explanation content is read-only: keep labels without navigating out of the WebView.
markdown.renderer.rules.link_open = () => '<span>'
markdown.renderer.rules.link_close = () => '</span>'
markdown.renderer.rules.image = (tokens, index) => escapeHtml(tokens[index].content)

export function renderReadingBody(text: string, rich: boolean): string {
  if (!rich) return '<div class="plain">' + renderPlain(text) + '</div>'
  const paragraphs = text.replace(
    /\*\*((?:第[一二三四五六七八九十\d]+步|步骤\s*\d+|情况\s*[一二三四五六七八九十\d]+|修正|结论)[^*\n]*?)\*\*/g,
    '\n\n**$1**\n\n',
  )
  return markdown.render(paragraphs)
}

export function buildMathHtml(text: string, fontSize: number, color: string, rich = false): string {
  const body = renderReadingBody(text, rich)
  return `<!doctype html>
<html><head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
html, body { margin: 0; padding: 0; background: transparent; }
body { font: ${fontSize}px/1.75 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; color: ${escapeHtml(color)}; }
#content { display: flow-root; padding: 2px 0 6px; overflow-wrap: anywhere; }
.plain { white-space: pre-wrap; }
p { margin: 0 0 .9em; }
h1, h2, h3, h4, h5, h6 { font-size: 1.08em; line-height: 1.6; margin: 1em 0 .5em; }
ul, ol { padding-left: 1.5em; margin: .5em 0 1em; }
li { margin: .35em 0; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; }
blockquote { margin: .7em 0; padding-left: .8em; border-left: 3px solid #cbd5e1; }
table { width: 100%; table-layout: fixed; border-collapse: collapse; margin: .7em 0; }
td, th { border: 1px solid #cbd5e1; padding: .4em; }
#content > :first-child { margin-top: 0; }
#content > :last-child { margin-bottom: 0; }
.katex { font-size: 1.05em; white-space: normal; }
.math-display { display: block; margin: .7em 0; }
.math { overflow-wrap: anywhere; }
#formula-status { font-size: .85em; color: #64748b; margin-top: .5em; }
</style></head><body>
<div id="content">${body}<div id="formula-status" role="status" hidden></div></div>
<script>
(function () {
  var content = document.getElementById('content')
  var lastHeight = 0
  var pending = false
  function measure() {
    if (pending) return
    pending = true
    requestAnimationFrame(function () {
      pending = false
      // Measure content, never the viewport, so native height can grow AND shrink.
      var height = Math.ceil(content.getBoundingClientRect().height)
      if (height > 0 && height !== lastHeight) {
        lastHeight = height
        if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(String(height))
      }
    })
  }
  measure()
  if (window.ResizeObserver) new ResizeObserver(measure).observe(content)
  window.addEventListener('resize', measure)
  window.addEventListener('load', measure)
  if (document.fonts) {
    document.fonts.ready.then(measure)
    document.fonts.addEventListener('loadingdone', measure)
  }
  var formulas = content.querySelectorAll('.math')
  if (!formulas.length) return
  var status = document.getElementById('formula-status')
  function unavailable() {
    status.hidden = false
    status.textContent = '公式排版暂不可用，已显示原始公式。'
    measure()
  }
  var timeout = setTimeout(unavailable, 8000)
  var cssReady = false
  var jsReady = false
  function renderAll() {
    if (!cssReady || !jsReady) return
    clearTimeout(timeout)
    status.hidden = true
    formulas.forEach(function (el) {
      var raw = el.textContent
      try {
        window.katex.render(raw, el, { throwOnError: false, trust: false, displayMode: false })
      } catch (error) {
        el.textContent = raw
        unavailable()
      }
    })
    measure()
  }
  // Load styles after the first measurement; a slow CDN must not block body height.
  var stylesheet = document.createElement('link')
  stylesheet.rel = 'stylesheet'
  stylesheet.href = 'https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.css'
  stylesheet.onload = function () { cssReady = true; renderAll() }
  stylesheet.onerror = function () { clearTimeout(timeout); unavailable() }
  document.head.appendChild(stylesheet)
  var script = document.createElement('script')
  script.src = 'https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.js'
  script.onerror = function () { clearTimeout(timeout); unavailable() }
  script.onload = function () {
    if (!window.katex) { unavailable(); return }
    jsReady = true
    renderAll()
  }
  document.head.appendChild(script)
})()
</script></body></html>`
}
