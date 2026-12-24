import MarkdownIt from 'markdown-it'
import { API_BASE_URL } from '../lib/config'

const MATH_CHARS = /[a-zA-Z0-9\\√²³⁴⁵⁶⁷⁸⁹⁰°△∠⊥∥πΩ+\-*/=<>≤≥≠≈±×÷^_()\[\]{},. \t]/
const MATH_SIGNAL = /[√²³⁴⁵⁶⁷⁸⁹⁰^=≤≥≠±×÷△∠⊥∥]/
const CJK = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/

const BARE_LATEX_CMD_SOURCE =
  '\\\\(?:frac|dfrac|tfrac|sqrt|triangle|angle|perp|parallel|cong|sim|leq|le|geq|ge|neq|ne|pm|mp|times|div|cdot|approx|equiv|infty|alpha|beta|gamma|delta|theta|lambda|mu|pi|rho|sigma|omega|Delta|Omega|Sigma|Phi|Psi|circ|degree|text|mathrm|mathbf|overline|overrightarrow|vec|hat|bar|sin|cos|tan|cot|log|ln|lg|lim|sum|int|left|right|uparrow|downarrow|rightarrow|leftrightarrow|Rightarrow|Leftrightarrow|because|therefore)\\b'

const BARE_LATEX_CMD = new RegExp(BARE_LATEX_CMD_SOURCE)
const BARE_LATEX_CMD_GLOBAL = new RegExp(BARE_LATEX_CMD_SOURCE, 'g')

const UNCLOSED_LATEX_CMD =
  /\\(?:frac|dfrac|tfrac|sqrt|cdot|left|right|sum|int|times|div|leq|le|geq|ge|neq|ne|pm|mp|approx|infty|alpha|beta|gamma|theta|pi|rho|Omega|Delta|triangle|angle|perp|parallel|cong|sim|circ|text|mathrm|uparrow|downarrow|rightarrow)\b/

const URL_REGEX = /https?:\/\/[^\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+/g

export type MathSegment = {
  text: string
  isMath: boolean
  isRawLatex?: boolean
  display?: boolean
}

export type MathHtmlOptions = {
  textAlign?: string
  fontWeight?: string
  lineHeight?: number
  assetBaseUrl?: string
}

function findMatchingBrace(s: string, openBrace: number): number {
  if (s[openBrace] !== '{') return -1
  let depth = 0
  for (let i = openBrace; i < s.length; i++) {
    if (s[i] === '\\' && i + 1 < s.length) {
      i++
      continue
    }
    if (s[i] === '{') depth++
    else if (s[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function splitByDelimiters(raw: string): MathSegment[] {
  const segments: MathSegment[] = []
  let plainStart = 0
  let i = 0

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      segments.push({ text: raw.slice(plainStart, end), isMath: false })
    }
  }

  while (i < raw.length) {
    const ch = raw[i]

    if (ch === '\\' && raw[i + 1] === '$') {
      flushPlain(i)
      segments.push({ text: '$', isMath: false })
      i += 2
      plainStart = i
      continue
    }

    if (ch === '\\' && raw[i + 1] === '[') {
      const end = raw.indexOf('\\]', i + 2)
      if (end >= 0) {
        const inner = raw.slice(i + 2, end).trim()
        if (inner.length > 0) {
          flushPlain(i)
          segments.push({ text: inner, isMath: true, isRawLatex: true, display: true })
          i = end + 2
          plainStart = i
          continue
        }
      }
      i += 2
      continue
    }

    if (ch === '\\' && raw[i + 1] === '(') {
      const end = raw.indexOf('\\)', i + 2)
      if (end >= 0) {
        const inner = raw.slice(i + 2, end).trim()
        if (inner.length > 0) {
          flushPlain(i)
          segments.push({ text: inner, isMath: true, isRawLatex: true, display: false })
          i = end + 2
          plainStart = i
          continue
        }
      }
      i += 2
      continue
    }

    if (ch === '$' && raw[i + 1] === '$') {
      const end = raw.indexOf('$$', i + 2)
      if (end >= 0) {
        const inner = raw.slice(i + 2, end).trim()
        if (inner.length > 0) {
          flushPlain(i)
          segments.push({ text: inner, isMath: true, isRawLatex: true, display: true })
          i = end + 2
          plainStart = i
          continue
        }
      }
      i += 2
      continue
    }

    if (ch === '$') {
      let end = -1
      let j = i + 1
      while (j < raw.length) {
        if (raw[j] === '\\' && j + 1 < raw.length && raw[j + 1] === '$') {
          j += 2
          continue
        }
        if (raw[j] === '\n' && raw[j + 1] === '\n') {
          break
        }
        if (raw[j] === '$') {
          end = j
          break
        }
        j++
      }

      if (end > i + 1) {
        const inner = raw.slice(i + 1, end)
        if (inner.trim().length > 0) {
          flushPlain(i)
          segments.push({ text: inner, isMath: true, isRawLatex: true, display: false })
          i = end + 1
          plainStart = i
          continue
        }
        i = end + 1
        continue
      }

      const paraEnd = raw.indexOf('\n\n', i + 1)
      const tailEnd = paraEnd >= 0 ? paraEnd : raw.length
      const tail = raw.slice(i + 1, tailEnd)
      if (end === -1 && tail.trim().length > 0 && UNCLOSED_LATEX_CMD.test(tail)) {
        flushPlain(i)
        segments.push({ text: tail, isMath: true, isRawLatex: true, display: false })
        i = tailEnd
        plainStart = i
        continue
      }
    }

    i++
  }

  flushPlain(raw.length)
  return segments
}

function splitNonUrlChunkForMath(chunk: string): MathSegment[] {
  if (!BARE_LATEX_CMD.test(chunk) && !MATH_SIGNAL.test(chunk)) {
    return [{ text: chunk, isMath: false }]
  }

  const mask = new Array<boolean>(chunk.length).fill(false)
  const seeds: Array<{ start: number; end: number }> = []

  BARE_LATEX_CMD_GLOBAL.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = BARE_LATEX_CMD_GLOBAL.exec(chunk)) !== null) {
    const start = match.index
    let end = start + match[0].length
    const cmd = match[0]
    if ((cmd === '\\text' || cmd === '\\mathrm' || cmd === '\\mathbf') && chunk[end] === '{') {
      const close = findMatchingBrace(chunk, end)
      if (close > end) end = close + 1
    }
    for (let k = start; k < end; k++) mask[k] = true
    seeds.push({ start, end })
  }

  for (let i = 0; i < chunk.length; i++) {
    if (MATH_SIGNAL.test(chunk[i])) {
      mask[i] = true
      seeds.push({ start: i, end: i + 1 })
    }
  }

  for (const seed of seeds) {
    for (let j = seed.start - 1; j >= 0; j--) {
      if (MATH_CHARS.test(chunk[j]) && !CJK.test(chunk[j])) mask[j] = true
      else break
    }
    for (let j = seed.end; j < chunk.length; ) {
      if (
        chunk.startsWith('\\text{', j) ||
        chunk.startsWith('\\mathrm{', j) ||
        chunk.startsWith('\\mathbf{', j)
      ) {
        const openBrace = chunk.indexOf('{', j)
        const close = findMatchingBrace(chunk, openBrace)
        if (close > openBrace) {
          for (let k = j; k <= close; k++) mask[k] = true
          j = close + 1
          continue
        }
      }
      if (MATH_CHARS.test(chunk[j]) && !CJK.test(chunk[j])) {
        mask[j] = true
        j++
      } else break
    }
  }

  const segs: MathSegment[] = []
  let i = 0
  while (i < chunk.length) {
    const m = mask[i]
    let j = i + 1
    while (j < chunk.length && mask[j] === m) j++
    const slice = chunk.slice(i, j)
    if (!m) {
      segs.push({ text: slice, isMath: false })
    } else {
      const leadMatch = slice.match(/^[ \t]+/)
      const lead = leadMatch ? leadMatch[0] : ''
      const afterLead = slice.slice(lead.length)
      const trailMatch = afterLead.match(/[,.;: \t]+$/)
      const trail = trailMatch ? trailMatch[0] : ''
      const core = afterLead.slice(0, afterLead.length - trail.length)
      if (lead) segs.push({ text: lead, isMath: false })
      if (core) {
        segs.push({
          text: core,
          isMath: true,
          isRawLatex: core.includes('\\'),
          display: false,
        })
      }
      if (trail) segs.push({ text: trail, isMath: false })
    }
    i = j
  }
  return segs
}

function splitPlainTextForMath(raw: string): MathSegment[] {
  if (!raw) return []
  if (!BARE_LATEX_CMD.test(raw) && !MATH_SIGNAL.test(raw)) {
    return [{ text: raw, isMath: false }]
  }
  const out: MathSegment[] = []
  URL_REGEX.lastIndex = 0
  let last = 0
  let m: RegExpExecArray | null
  while ((m = URL_REGEX.exec(raw)) !== null) {
    if (m.index > last) {
      out.push(...splitNonUrlChunkForMath(raw.slice(last, m.index)))
    }
    out.push({ text: m[0], isMath: false })
    last = m.index + m[0].length
  }
  if (last < raw.length) {
    out.push(...splitNonUrlChunkForMath(raw.slice(last)))
  }
  return out
}

export function splitMathSegments(raw: string): MathSegment[] {
  if (!raw) return [{ text: raw, isMath: false }]
  const hasExplicit = raw.includes('$') || raw.includes('\\(') || raw.includes('\\[')
  const base = hasExplicit ? splitByDelimiters(raw) : [{ text: raw, isMath: false }]
  const out: MathSegment[] = []
  for (const seg of base) {
    const expanded = seg.isMath ? [seg] : splitPlainTextForMath(seg.text)
    for (const part of expanded) {
      if (!part.isMath && out.length > 0 && !out[out.length - 1].isMath) {
        out[out.length - 1] = {
          text: out[out.length - 1].text + part.text,
          isMath: false,
        }
      } else {
        out.push(part)
      }
    }
  }
  return out
}

export function toLatex(expr: string): string {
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
  s = s.replace(/<=/g, '\\leq ')
  s = s.replace(/>=/g, '\\geq ')
  s = s.replace(/!=/g, '\\neq ')
  s = s.replace(/°/g, '^{\\circ}')
  s = s.replace(/×/g, '\\times ')
  s = s.replace(/÷/g, '\\div ')
  s = s.replace(/≤/g, '\\leq ')
  s = s.replace(/≥/g, '\\geq ')
  s = s.replace(/≠/g, '\\neq ')
  s = s.replace(/±/g, '\\pm ')
  s = s.replace(/≈/g, '\\approx ')
  s = s.replace(/△/g, '\\triangle ')
  s = s.replace(/∠/g, '\\angle ')
  s = s.replace(/⊥/g, '\\perp ')
  s = s.replace(/∥/g, '\\parallel ')
  s = s.replace(/π/g, '\\pi ')
  s = s.replace(/Ω/g, '\\Omega ')
  s = s.replace(/↑/g, '\\uparrow ')
  s = s.replace(/↓/g, '\\downarrow ')
  return s
}

export function fixCommonLatex(s: string): string {
  let out = s
  out = out.replace(
    /(^|[^\\a-zA-Z])(sqrt|frac|dfrac|tfrac|cdot|times|div|leq|geq|neq|pm|approx|infty|alpha|beta|gamma|theta|pi|rho|Omega|Delta|sum|int|left|right|triangle|angle|perp|parallel|cong|uparrow|downarrow|rightarrow)\b/g,
    '$1\\$2'
  )
  out = out.replace(/(^|[^\\a-zA-Z])(text|mathrm)(?=\{)/g, '$1\\$2')
  out = out.replace(/°/g, '^{\\circ}')
  out = out.replace(/²/g, '^{2}')
  out = out.replace(/³/g, '^{3}')
  out = out.replace(/×/g, '\\times ')
  out = out.replace(/÷/g, '\\div ')
  out = out.replace(/≤/g, '\\leq ')
  out = out.replace(/≥/g, '\\geq ')
  out = out.replace(/≠/g, '\\neq ')
  out = out.replace(/±/g, '\\pm ')
  out = out.replace(/≈/g, '\\approx ')
  out = out.replace(/△/g, '\\triangle ')
  out = out.replace(/∠/g, '\\angle ')
  out = out.replace(/⊥/g, '\\perp ')
  out = out.replace(/∥/g, '\\parallel ')
  out = out.replace(/↑/g, '\\uparrow ')
  out = out.replace(/↓/g, '\\downarrow ')
  out = out.replace(/π/g, '\\pi ')
  out = out.replace(/Ω/g, '\\Omega ')
  return out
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
    ? renderMath(seg.isRawLatex ? fixCommonLatex(seg.text) : toLatex(seg.text), Boolean(seg.display))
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
markdown.renderer.rules.math = (tokens, index) =>
  renderMath(fixCommonLatex(tokens[index].content), tokens[index].block)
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

function sanitizeTextAlign(align?: string): string {
  if (align === 'left' || align === 'center' || align === 'right' || align === 'justify') {
    return align
  }
  return ''
}

function sanitizeFontWeight(weight?: string): string {
  if (weight && /^(normal|bold|bolder|lighter|[1-9]00)$/.test(weight)) {
    return weight
  }
  return ''
}

function safeJsString(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

export function buildMathHtml(
  text: string,
  fontSize: number,
  color: string,
  rich = false,
  options?: MathHtmlOptions,
): string {
  const body = renderReadingBody(text, rich)
  const lineHeightCss =
    options?.lineHeight && Number.isFinite(options.lineHeight) && options.lineHeight > 0
      ? `${options.lineHeight}px`
      : '1.75'
  const textAlign = sanitizeTextAlign(options?.textAlign)
  const fontWeight = sanitizeFontWeight(options?.fontWeight)
  const bodyExtraCss =
    (textAlign ? ` text-align: ${textAlign};` : '') +
    (fontWeight ? ` font-weight: ${fontWeight};` : '')
  const baseUrl = (options?.assetBaseUrl || API_BASE_URL).replace(/\/+$/, '')
  const originsJson = safeJsString(
    `${baseUrl}/katex`
  )
  const cdnBaseJson = safeJsString('https://cdn.jsdelivr.net/npm/katex@0.16.45/dist')

  return `<!doctype html>
<html><head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
html, body { margin: 0; padding: 0; background: transparent; }
body { font: ${fontSize}px/${lineHeightCss} -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; color: ${escapeHtml(color)};${bodyExtraCss} }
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
.math-display { display: block; margin: .55em 0; overflow-x: auto; text-align: center; }
.math-fallback { font-family: Georgia, "Times New Roman", "PingFang SC", serif; }
.math { overflow-wrap: anywhere; }
#formula-status { font-size: .78em; color: #64748b; margin-top: .35em; opacity: .85; }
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
  var supMap = { '0':'⁰','1':'¹','2':'²','3':'³','4':'⁴','5':'⁵','6':'⁶','7':'⁷','8':'⁸','9':'⁹','+':'⁺','-':'⁻','=':'⁼','(':'⁽',')':'⁾','n':'ⁿ' }
  var subMap = { '0':'₀','1':'₁','2':'₂','3':'₃','4':'₄','5':'₅','6':'₆','7':'₇','8':'₈','9':'₉','+':'₊','-':'₋','=':'₌','(':'₍',')':'₎','a':'ₐ','e':'ₑ','x':'ₓ' }
  function mapChars(str, table) {
    var ok = true
    var out = ''
    for (var i = 0; i < str.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(table, str[i])) { ok = false; break }
      out += table[str[i]]
    }
    return ok ? out : null
  }
  function readBraceGroup(s, start) {
    if (s[start] !== '{') return null
    var depth = 0
    for (var i = start; i < s.length; i++) {
      if (s[i] === '\\\\' && i + 1 < s.length) { i++; continue }
      if (s[i] === '{') depth++
      else if (s[i] === '}') {
        depth--
        if (depth === 0) return { text: s.slice(start + 1, i), end: i + 1 }
      }
    }
    return null
  }
  function formatLatexFallback(input) {
    var s = String(input || '')
    // Unwrap \text{...}, \mathrm{...}, \mathbf{...}
    s = s.replace(/\\\\(?:text|mathrm|mathbf)\\{([^{}]*)\\}/g, '$1')
    // Replace \frac{a}{b}, \dfrac{a}{b}, \tfrac{a}{b} (supports nested braces)
    var fracIdx
    var guard = 0
    while ((fracIdx = s.search(/\\\\[dt]?frac\\{/)) >= 0 && guard++ < 20) {
      var open1 = s.indexOf('{', fracIdx)
      var g1 = readBraceGroup(s, open1)
      if (!g1 || s[g1.end] !== '{') break
      var g2 = readBraceGroup(s, g1.end)
      if (!g2) break
      var num = g1.text.trim()
      var den = g2.text.trim()
      var nPart = /[+\\-\\s]/.test(num) ? '(' + num + ')' : num
      var dPart = /[+\\-\\s]/.test(den) ? '(' + den + ')' : den
      s = s.slice(0, fracIdx) + nPart + '/' + dPart + s.slice(g2.end)
    }
    // Replace \sqrt[n]{x} and \sqrt{x}
    s = s.replace(/\\\\sqrt\\[([^\\]]+)\\]\\{([^{}]+)\\}/g, function (_, idx, body) {
      return idx === '3' ? '∛(' + body + ')' : idx + '√(' + body + ')'
    })
    s = s.replace(/\\\\sqrt\\{([^{}]+)\\}/g, '√($1)')
    s = s.replace(/\\\\left|\\\\right/g, '')
    // Replace common geometry, algebra, Greek & science commands
    var syms = [
      [/\\\\triangle\\s*/g, '△'],
      [/\\\\angle\\s*/g, '∠'],
      [/\\\\perp\\b/g, '⊥'],
      [/\\\\parallel\\b/g, '∥'],
      [/\\\\cong\\b/g, '≌'],
      [/\\\\sim\\b/g, '∽'],
      [/\\\\times\\b/g, '×'],
      [/\\\\div\\b/g, '÷'],
      [/\\\\cdot\\b/g, '·'],
      [/\\\\pm\\b/g, '±'],
      [/\\\\mp\\b/g, '∓'],
      [/\\\\leq?\\b/g, '≤'],
      [/\\\\geq?\\b/g, '≥'],
      [/\\\\neq?\\b/g, '≠'],
      [/\\\\approx\\b/g, '≈'],
      [/\\\\equiv\\b/g, '≡'],
      [/\\\\infty\\b/g, '∞'],
      [/\\\\circ\\b/g, '°'],
      [/\\\\pi\\b/g, 'π'],
      [/\\\\Omega\\b/g, 'Ω'],
      [/\\\\rho\\b/g, 'ρ'],
      [/\\\\Delta\\b/g, 'Δ'],
      [/\\\\alpha\\b/g, 'α'],
      [/\\\\beta\\b/g, 'β'],
      [/\\\\gamma\\b/g, 'γ'],
      [/\\\\theta\\b/g, 'θ'],
      [/\\\\uparrow\\b/g, '↑'],
      [/\\\\downarrow\\b/g, '↓'],
      [/\\\\rightarrow\\b/g, '→'],
      [/\\\\leftrightarrow\\b/g, '↔'],
      [/\\\\Rightarrow\\b/g, '⇒'],
      [/\\\\Leftrightarrow\\b/g, '⇔'],
      [/\\\\because\\b/g, '∵'],
      [/\\\\therefore\\b/g, '∴'],
      [/\\\\degree\\b/g, '°']
    ]
    for (var k = 0; k < syms.length; k++) s = s.replace(syms[k][0], syms[k][1])
    // Superscripts & subscripts
    s = s.replace(/\\^\\{([^{}]+)\\}/g, function (_, inner) {
      if (inner === '°') return '°'
      var m = mapChars(inner, supMap)
      return m !== null ? m : '^(' + inner + ')'
    })
    s = s.replace(/\\^([0-9n])/g, function (_, c) { return supMap[c] || '^' + c })
    s = s.replace(/_\\{([^{}]+)\\}/g, function (_, inner) {
      var m = mapChars(inner, subMap)
      return m !== null ? m : '_' + inner
    })
    s = s.replace(/_([0-9aex])/g, function (_, c) { return subMap[c] || '_' + c })
    s = s.replace(/\\{([^{}]+)\\}/g, '$1')
    return s.replace(/\\s{2,}/g, ' ').trim()
  }
  var rawSources = []
  for (var idx = 0; idx < formulas.length; idx++) {
    rawSources.push(formulas[idx].textContent || '')
  }
  var rendered = false
  var fellBack = false
  function applyFallback() {
    if (rendered || fellBack) return
    fellBack = true
    for (var i = 0; i < formulas.length; i++) {
      var el = formulas[i]
      el.textContent = formatLatexFallback(rawSources[i])
      if (el.classList && el.classList.add) el.classList.add('math-fallback')
    }
    status.hidden = false
    status.textContent = '离线简排模式'
    measure()
  }
  var timeout = setTimeout(applyFallback, 6000)
  var origins = [${originsJson}, ${cdnBaseJson}]
  var originIdx = 0
  var cssReady = false
  var jsReady = false
  var advancing = false
  function renderAll() {
    if (rendered || !cssReady || !jsReady || !window.katex) return
    rendered = true
    clearTimeout(timeout)
    status.hidden = true
    var hadError = false
    for (var i = 0; i < formulas.length; i++) {
      var el = formulas[i]
      var raw = rawSources[i]
      var isDisplay = Boolean(el.classList && el.classList.contains && el.classList.contains('math-display'))
      try {
        window.katex.render(raw, el, { throwOnError: false, trust: false, displayMode: isDisplay })
      } catch (error) {
        el.textContent = formatLatexFallback(raw)
        if (el.classList && el.classList.add) el.classList.add('math-fallback')
        hadError = true
      }
    }
    if (hadError) {
      status.hidden = false
      status.textContent = '离线简排模式'
    }
    measure()
  }
  function tryOrigin(index) {
    if (rendered || fellBack) return
    if (index >= origins.length) {
      clearTimeout(timeout)
      applyFallback()
      return
    }
    originIdx = index
    advancing = false
    cssReady = false
    jsReady = false
    var base = origins[index]
    function failOrigin() {
      if (rendered || fellBack || advancing || originIdx !== index) return
      advancing = true
      tryOrigin(index + 1)
    }
    // Load styles after the first measurement; a slow host must not block body height.
    var stylesheet = document.createElement('link')
    stylesheet.rel = 'stylesheet'
    stylesheet.href = base + '/katex.min.css'
    stylesheet.onload = function () { if (originIdx === index) { cssReady = true; renderAll() } }
    stylesheet.onerror = failOrigin
    document.head.appendChild(stylesheet)
    if (window.katex) {
      jsReady = true
      renderAll()
      return
    }
    var script = document.createElement('script')
    script.src = base + '/katex.min.js'
    script.onerror = failOrigin
    script.onload = function () {
      if (originIdx !== index) return
      if (!window.katex) { failOrigin(); return }
      jsReady = true
      renderAll()
    }
    document.head.appendChild(script)
  }
  tryOrigin(0)
})()
</script></body></html>`
}
