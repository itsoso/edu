/**
 * MathText — 自动检测并渲染数学/科学公式的文本组件.
 *
 * 支持:
 * 1. 显式 LaTeX 分隔符: $$...$$ / \[...\] (块级), $...$ / \(...\) (行内), 含 \$ 转义与未闭合 $ 容错
 * 2. 裸 LaTeX 命令: \frac, \sqrt, \triangle, \angle, \text{CaCO}_3, \Omega, \perp, \parallel 等
 * 3. 伪数学文本自动识别与转写 (如 √(bx1-x2)=0, bx²+4x=0, 0 <= x <= 2)
 * 4. URL 安全保护, 纯中文/纯文本直出零开销
 */
import { useMemo } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'

type Props = {
  text: string
  className?: string
}

export type MathSegment = {
  text: string
  isMath: boolean
  isRawLatex?: boolean
  display?: boolean
}

const MATH_CHARS = /[a-zA-Z0-9\\√²³⁴⁵⁶⁷⁸⁹⁰°△∠⊥∥πΩ+\-*/=<>≤≥≠≈±×÷^_()\[\]{},. \t]/
const MATH_SIGNAL = /[√²³⁴⁵⁶⁷⁸⁹⁰^=≤≥≠±×÷△∠⊥∥]/
const CJK = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/

const BARE_LATEX_CMD_SOURCE =
  '\\\\(?:ce|frac|dfrac|tfrac|sqrt|triangle|angle|perp|parallel|cong|sim|leq|le|geq|ge|neq|ne|pm|mp|times|div|cdot|approx|equiv|infty|alpha|beta|gamma|delta|theta|lambda|mu|pi|rho|sigma|omega|Delta|Omega|Sigma|Phi|Psi|circ|degree|text|mathrm|mathbf|overline|overrightarrow|vec|hat|bar|sin|cos|tan|cot|log|ln|lg|lim|sum|int|left|right|uparrow|downarrow|rightarrow|leftrightarrow|Rightarrow|Leftrightarrow|because|therefore)\\b'

const BARE_LATEX_CMD = new RegExp(BARE_LATEX_CMD_SOURCE)
const BARE_LATEX_CMD_GLOBAL = new RegExp(BARE_LATEX_CMD_SOURCE, 'g')

const UNCLOSED_LATEX_CMD =
  /\\(?:ce|frac|dfrac|tfrac|sqrt|cdot|left|right|sum|int|times|div|leq|le|geq|ge|neq|ne|pm|mp|approx|infty|alpha|beta|gamma|theta|pi|rho|Omega|Delta|triangle|angle|perp|parallel|cong|sim|circ|text|mathrm|uparrow|downarrow|rightarrow)\b/

const URL_REGEX = /https?:\/\/[^\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+/g

/**
 * 找到从 openBrace ('{') 开始匹配的闭合 '}' 索引; 未找到则返回 -1.
 */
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

/**
 * 确定性字符扫描器: 拆分 $$...$$, \[...\], \(...\), $...$ 与转义 \$.
 */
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

    // 转义 \$ -> 字面量 $, 不触发公式
    if (ch === '\\' && raw[i + 1] === '$') {
      flushPlain(i)
      segments.push({ text: '$', isMath: false })
      i += 2
      plainStart = i
      continue
    }

    // 块级 \[...\]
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

    // 行内 \(...\)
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

    // 块级 $$...$$ (允许跨行)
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

    // 行内 $...$ (不跨 \n\n)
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

      // 容错: 未闭合尾部 $ 且包含明确 LaTeX 命令 -> 恢复为行内公式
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

  // 1) 裸 LaTeX 命令种子 (若为 \text{...}/\mathrm{...}/\mathbf{...}, 连同配对花括号一起保护)
  BARE_LATEX_CMD_GLOBAL.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = BARE_LATEX_CMD_GLOBAL.exec(chunk)) !== null) {
    const start = match.index
    let end = start + match[0].length
    const cmd = match[0]
    if (
      (cmd === '\\text' || cmd === '\\mathrm' || cmd === '\\mathbf' || cmd === '\\ce') &&
      chunk[end] === '{'
    ) {
      const close = findMatchingBrace(chunk, end)
      if (close > end) end = close + 1
    }
    for (let k = start; k < end; k++) mask[k] = true
    seeds.push({ start, end })
  }

  // 2) 数学符号种子
  for (let i = 0; i < chunk.length; i++) {
    if (MATH_SIGNAL.test(chunk[i])) {
      mask[i] = true
      seeds.push({ start: i, end: i + 1 })
    }
  }

  // 3) 向左右扩展连续数学字符 (不跨中文与换行)
  for (const seed of seeds) {
    for (let j = seed.start - 1; j >= 0; j--) {
      if (MATH_CHARS.test(chunk[j]) && !CJK.test(chunk[j])) {
        mask[j] = true
      } else break
    }
    for (let j = seed.end; j < chunk.length; ) {
      if (
        chunk.startsWith('\\text{', j) ||
        chunk.startsWith('\\mathrm{', j) ||
        chunk.startsWith('\\mathbf{', j) ||
        chunk.startsWith('\\ce{', j)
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

  // 4) 合并连续段, 并把首尾空白及末尾英文句读剥离回纯文本 (保证 100% 无损拼接)
  const segments: MathSegment[] = []
  let i = 0
  while (i < chunk.length) {
    const isMath = mask[i]
    let j = i + 1
    while (j < chunk.length && mask[j] === isMath) j++
    const slice = chunk.slice(i, j)
    if (!isMath) {
      segments.push({ text: slice, isMath: false })
    } else {
      const leadMatch = slice.match(/^[ \t]+/)
      const lead = leadMatch ? leadMatch[0] : ''
      const afterLead = slice.slice(lead.length)
      const trailMatch = afterLead.match(/[,.;: \t]+$/)
      const trail = trailMatch ? trailMatch[0] : ''
      const core = afterLead.slice(0, afterLead.length - trail.length)
      if (lead) segments.push({ text: lead, isMath: false })
      if (core) {
        segments.push({
          text: core,
          isMath: true,
          isRawLatex: core.includes('\\'),
          display: false,
        })
      }
      if (trail) segments.push({ text: trail, isMath: false })
    }
    i = j
  }
  return segments
}

function splitPlainTextForMath(raw: string): MathSegment[] {
  if (!raw) return []
  if (!BARE_LATEX_CMD.test(raw) && !MATH_SIGNAL.test(raw)) {
    return [{ text: raw, isMath: false }]
  }

  // 保护 URL, 防止 ?code=123 等参数被误判为公式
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

/**
 * 把含数学/科学公式的文本拆成 [文本段, 数学段, ...].
 */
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

/**
 * 把伪数学/伪科学文本转成 LaTeX.
 */
export function toLatex(expr: string): string {
  let s = expr.trim()

  // √(expr) → \sqrt{expr} (支持中英文括号)
  s = s.replace(/√[（(]([^)）]+)[)）]/g, (_, inner) => `\\sqrt{${toLatex(inner)}}`)
  // 独立 √x → \sqrt{x}
  s = s.replace(/√(\w+)/g, (_, inner) => `\\sqrt{${inner}}`)

  // 上标 Unicode
  const superscripts: Record<string, string> = {
    '²': '2', '³': '3', '⁴': '4', '⁵': '5',
    '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9', '⁰': '0',
  }
  for (const [sup, num] of Object.entries(superscripts)) {
    s = s.replace(new RegExp(sup, 'g'), `^{${num}}`)
  }

  // 变量下标: x1 → x_{1}, H2O → H_{2}O (不影响纯数字如 123)
  s = s.replace(/([a-zA-Z])(\d+)(?![}\d])/g, '$1_{$2}')

  // ASCII 比较符
  s = s.replace(/<=/g, '\\leq ')
  s = s.replace(/>=/g, '\\geq ')
  s = s.replace(/!=/g, '\\neq ')

  // 常见数学与科学 Unicode 符号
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

function formatChemSpeciesToken(token: string): string {
  if (!token) return token
  if (token === '^' || token === '↑') return '\\uparrow'
  if (token === 'v' || token === '↓') return '\\downarrow'
  if (token === '+' || token === '=' || token === ',' || token === ';') return token

  let t = token
  let gasPrecip = ''
  if (t.endsWith('↑') || t.endsWith('↓')) {
    gasPrecip = t.endsWith('↑') ? '\\uparrow' : '\\downarrow'
    t = t.slice(0, -1)
  } else if (t.length > 1 && t.endsWith('^')) {
    gasPrecip = '\\uparrow'
    t = t.slice(0, -1)
  }

  // Split leading stoichiometric coefficient (e.g. 2H2O -> "2" + "H2O")
  const coeffMatch = t.match(/^(\d+)(.+)$/)
  const coeff = coeffMatch ? coeffMatch[1] : ''
  let body = coeffMatch ? coeffMatch[2] : t

  // Extract ionic charge: e.g. Fe^3+, SO4^2-, OH-, H+
  let charge = ''
  const caretCharge = body.match(/^(.+?)\^(\{?[0-9]*[+-]\}?)$/)
  if (caretCharge) {
    body = caretCharge[1]
    charge = `^{${caretCharge[2].replace(/[{}]/g, '')}}`
  } else {
    const plainCharge = body.match(/^([A-Za-z][A-Za-z0-9()]*?)(\d*[+-])$/)
    if (plainCharge && /[A-Za-z)]$/.test(plainCharge[1])) {
      body = plainCharge[1]
      charge = `^{${plainCharge[2]}}`
    }
  }

  if (!body || !/[A-Za-z]/.test(body)) return token
  if (body.includes('\\')) return token

  // Format chemical formula: letters/parens in \mathrm{...}, trailing digits as _{...}
  const formattedBody = body
    .replace(/([A-Za-z()]+)(\d+)/g, (_, letters: string, digits: string) => `\\mathrm{${letters}}_{${digits}}`)
    .replace(/(^|\})([A-Za-z()]+)(?=$|\\)/g, (_, pre: string, letters: string) => `${pre}\\mathrm{${letters}}`)
  const finalBody = formattedBody.includes('\\mathrm') ? formattedBody : `\\mathrm{${body}}`
  return `${coeff}${finalBody}${charge}${gasPrecip}`
}

/**
 * 将简易 mhchem 语法 \ce{...} 预处理为标准 KaTeX (支持初中常见化学方程式与离子).
 */
export function expandChemCe(s: string): string {
  if (!s.includes('\\ce{')) return s
  let out = ''
  let i = 0
  while (i < s.length) {
    const idx = s.indexOf('\\ce{', i)
    if (idx < 0) {
      out += s.slice(i)
      break
    }
    out += s.slice(i, idx)
    const openBrace = idx + 3
    const closeBrace = findMatchingBrace(s, openBrace)
    if (closeBrace < 0) {
      out += s.slice(idx)
      break
    }
    let inner = s.slice(openBrace + 1, closeBrace).trim()
    const arrowPlaceholders: string[] = []

    // ->[cond] -> \xrightarrow{cond}
    inner = inner.replace(/->\[([^\]]*)\]/g, (_, rawCond: string) => {
      const cond = rawCond.trim()
      let texCond: string
      if (cond === '\\Delta' || cond === 'Δ' || cond === '△') {
        texCond = '\\Delta'
      } else if (cond.includes('\\')) {
        texCond = cond
      } else {
        texCond = `\\text{${cond}}`
      }
      const key = `__CHEMARROW_${arrowPlaceholders.length}__`
      arrowPlaceholders.push(`\\xrightarrow{${texCond}}`)
      return ` ${key} `
    })
    inner = inner.replace(/<=>/g, ' \\rightleftharpoons ')
    inner = inner.replace(/->/g, ' \\rightarrow ')
    inner = inner.replace(/([A-Za-z0-9)])\+(?=[A-Z(\d])/g, '$1 + ')
    inner = inner.replace(/(\s+)\+(\s+)/g, ' + ')
    inner = inner.replace(/(\s+)=(\s+)/g, ' = ')

    const rawTokens = inner.split(/\s+/).filter(Boolean)
    const converted = rawTokens.map((tok) => {
      const phMatch = tok.match(/^__CHEMARROW_(\d+)__$/)
      if (phMatch) return arrowPlaceholders[Number(phMatch[1])]
      if (tok === '\\rightleftharpoons' || tok === '\\rightarrow') return tok
      return formatChemSpeciesToken(tok)
    })

    out += converted.join(' ')
    i = closeBrace + 1
  }
  return out
}

/**
 * 修复 LLM 生成 LaTeX 时常见错误:
 *  - \ce{...} 化学方程式预处理
 *  - 缺反斜杠: sqrt{x} → \sqrt{x}, frac{a}{b} → \frac{a}{b}, text{CaCO}_3 → \text{CaCO}_3
 *  - 混入 Unicode 符号: ° / ² / ³ / × / △ / ∠ / ⊥ / ∥ / ↑ / ↓ / π / Ω 等
 */
export function fixCommonLatex(s: string): string {
  let out = expandChemCe(s)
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

function renderSegments(
  segments: MathSegment[]
): (string | { html: string; display: boolean })[] {
  return segments.map((seg) => {
    if (!seg.isMath) return seg.text
    const latex = seg.isRawLatex ? fixCommonLatex(seg.text) : toLatex(seg.text)
    const display = Boolean(seg.display)
    try {
      const html = katex.renderToString(latex, {
        throwOnError: false,
        displayMode: display,
      })
      return { html, display }
    } catch {
      return seg.isRawLatex ? `$${seg.text}$` : seg.text
    }
  })
}

export default function MathText({ text, className }: Props) {
  const parts = useMemo(() => {
    const segments = splitMathSegments(text)
    return renderSegments(segments)
  }, [text])

  const hasMath = parts.some((p) => typeof p !== 'string')
  if (!hasMath) {
    return <span className={className}>{text}</span>
  }

  return (
    <span className={className}>
      {parts.map((part, i) =>
        typeof part === 'string' ? (
          <span key={i}>{part}</span>
        ) : part.display ? (
          <span
            key={i}
            className="block my-1.5 overflow-x-auto"
            dangerouslySetInnerHTML={{ __html: part.html }}
          />
        ) : (
          <span key={i} dangerouslySetInnerHTML={{ __html: part.html }} />
        )
      )}
    </span>
  )
}
