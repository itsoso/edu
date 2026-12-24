import React, { useEffect, useMemo, useState } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { api } from '../api'
import MathText from './MathText'

const MATH_TOKEN_PREFIX = '\uE000MATH_'
const MATH_TOKEN_SUFFIX = '\uE001'
const MATH_PLACEHOLDER_RE = /\uE000MATH_(\d+)\uE001/g
const HAS_INLINE_MATH_SIGNAL = /[√²³⁴⁵⁶⁷⁸⁹⁰^=≤≥≠±×÷△∠⊥∥\\$]/

function protectMarkdownMath(md: string): { text: string; formulas: string[] } {
  const formulas: string[] = []
  const stash = (expr: string) => {
    const idx = formulas.length
    formulas.push(expr)
    return `${MATH_TOKEN_PREFIX}${idx}${MATH_TOKEN_SUFFIX}`
  }

  let out = ''
  let i = 0
  while (i < md.length) {
    // Preserve fenced code blocks ```...```
    if (md.startsWith('```', i)) {
      const end = md.indexOf('```', i + 3)
      if (end >= 0) {
        out += md.slice(i, end + 3)
        i = end + 3
        continue
      }
    }
    // Preserve inline code spans `...`
    if (md[i] === '`') {
      let tickLen = 1
      while (md[i + tickLen] === '`') tickLen++
      const fence = '`'.repeat(tickLen)
      const end = md.indexOf(fence, i + tickLen)
      if (end >= 0) {
        out += md.slice(i, end + tickLen)
        i = end + tickLen
        continue
      }
    }
    // Escaped \$ stays literal
    if (md[i] === '\\' && md[i + 1] === '$') {
      out += '\\$'
      i += 2
      continue
    }
    // Display $$...$$ (do not cross paragraph breaks)
    if (md[i] === '$' && md[i + 1] === '$') {
      const end = md.indexOf('$$', i + 2)
      if (end >= 0) {
        const inner = md.slice(i + 2, end)
        if (inner.trim().length > 0 && !inner.includes('\n\n')) {
          out += stash(md.slice(i, end + 2))
          i = end + 2
          continue
        }
      }
    }
    // Display \[...\]
    if (md[i] === '\\' && md[i + 1] === '[') {
      const end = md.indexOf('\\]', i + 2)
      if (end >= 0) {
        out += stash(md.slice(i, end + 2))
        i = end + 2
        continue
      }
    }
    // Inline \(...\)
    if (md[i] === '\\' && md[i + 1] === '(') {
      const end = md.indexOf('\\)', i + 2)
      if (end >= 0) {
        out += stash(md.slice(i, end + 2))
        i = end + 2
        continue
      }
    }
    // Inline $...$ (single line, no leading/trailing spaces, closing $ not followed by digit to avoid currency like "$5 ... $10")
    if (md[i] === '$') {
      let j = i + 1
      let end = -1
      while (j < md.length) {
        if (md[j] === '\\' && j + 1 < md.length && md[j + 1] === '$') {
          j += 2
          continue
        }
        if (md[j] === '\n') break
        if (md[j] === '$') {
          end = j
          break
        }
        j++
      }
      if (end > i + 1) {
        const inner = md.slice(i + 1, end)
        const nextChar = md[end + 1] || ''
        if (
          inner.trim().length > 0 &&
          !/^\s/.test(inner) &&
          !/\s$/.test(inner) &&
          !/\d/.test(nextChar)
        ) {
          out += stash(md.slice(i, end + 1))
          i = end + 1
          continue
        }
      }
    }
    // Bare \ce{...}
    if (md.startsWith('\\ce{', i)) {
      let depth = 0
      let k = i + 3
      for (; k < md.length; k++) {
        if (md[k] === '\\' && k + 1 < md.length) {
          k++
          continue
        }
        if (md[k] === '{') depth++
        else if (md[k] === '}') {
          depth--
          if (depth === 0) break
        }
      }
      if (depth === 0 && k < md.length) {
        out += stash(md.slice(i, k + 1))
        i = k + 1
        continue
      }
    }
    out += md[i]
    i++
  }
  return { text: out, formulas }
}

function restoreMathText(s: string, formulas: string[]): string {
  return s.replace(MATH_PLACEHOLDER_RE, (_, idx: string) => formulas[Number(idx)] ?? '')
}

function renderChildrenWithMath(
  children: React.ReactNode,
  formulas: string[]
): React.ReactNode {
  return React.Children.map(children, (child, idx) => {
    if (typeof child === 'string') {
      if (child.includes(MATH_TOKEN_PREFIX)) {
        return <MathText key={idx} text={restoreMathText(child, formulas)} />
      }
      if (HAS_INLINE_MATH_SIGNAL.test(child)) {
        return <MathText key={idx} text={child} />
      }
    }
    return child
  })
}

export function MarkdownMathContent({ content }: { content: string }) {
  const { text, formulas } = useMemo(() => protectMarkdownMath(content), [content])

  const components = useMemo<Components>(() => {
    const wrap =
      (Tag: 'p' | 'li' | 'td' | 'th' | 'blockquote' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'strong' | 'em') =>
      ({ children, node: _node, ...rest }: any) =>
        <Tag {...rest}>{renderChildrenWithMath(children, formulas)}</Tag>

    return {
      p: wrap('p'),
      li: wrap('li'),
      td: wrap('td'),
      th: wrap('th'),
      blockquote: wrap('blockquote'),
      h1: wrap('h1'),
      h2: wrap('h2'),
      h3: wrap('h3'),
      h4: wrap('h4'),
      h5: wrap('h5'),
      h6: wrap('h6'),
      strong: wrap('strong'),
      em: wrap('em'),
    }
  }, [formulas])

  return (
    <div className="md-content">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
}

export default function MdViewer({ name }: { name: string }) {
  const [content, setContent] = useState('')
  const [err, setErr] = useState('')

  useEffect(() => {
    setErr('')
    api
      .getContent(name)
      .then((r) => setContent(r.content))
      .catch((e) => setErr(String(e)))
  }, [name])

  if (err) return <div className="text-red-600">加载失败: {err}</div>
  if (!content) return <div className="text-slate-400">加载中...</div>
  return <MarkdownMathContent content={content} />
}
