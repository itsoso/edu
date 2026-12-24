/**
 * SolutionSteps — 渲染 AI 输出的解题过程.
 *
 * 输入格式: Markdown + LaTeX 混合文本
 *   - **加粗标题**
 *   - $...$ / $$...$$ / \(...\) / \[...\] / 裸 LaTeX 公式
 *   - 换行分步 (跨行 $$...$$ 与 \[...\] 会先合并为单行块再按行渲染)
 */
import { useMemo } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { fixCommonLatex, splitMathSegments, toLatex } from './MathText'

type Props = {
  steps: string
  className?: string
}

function normalizeMultilineDisplayMath(steps: string): string {
  return steps
    .replace(/\$\$([\s\S]*?)\$\$/g, (_, inner: string) => `$$${inner.replace(/\s*\n\s*/g, ' ').trim()}$$`)
    .replace(/\\\[([\s\S]*?)\\\]/g, (_, inner: string) => `\\[${inner.replace(/\s*\n\s*/g, ' ').trim()}\\]`)
}

export default function SolutionSteps({ steps, className }: Props) {
  const lines = useMemo(() => normalizeMultilineDisplayMath(steps).split('\n'), [steps])
  return (
    <div className={`space-y-2 text-sm leading-relaxed ${className || ''}`}>
      {lines.map((line, i) => {
        const trimmed = line.trim()
        if (!trimmed) return <div key={i} className="h-1" />
        return <StepLine key={i} line={trimmed} />
      })}
    </div>
  )
}

/** 一行文本: 先拆 bold, 每段再交给 splitMathSegments + KaTeX 渲染 */
function StepLine({ line }: { line: string }) {
  const rendered = useMemo(() => renderLine(line), [line])
  return <div>{rendered}</div>
}

function renderLine(line: string): JSX.Element[] {
  const boldParts = splitBold(line)
  const elements: JSX.Element[] = []

  for (let i = 0; i < boldParts.length; i++) {
    const part = boldParts[i]
    const mathParts = splitMathSegments(part.text)

    for (let j = 0; j < mathParts.length; j++) {
      const mp = mathParts[j]
      const key = `${i}-${j}`
      if (mp.isMath) {
        const latex = mp.isRawLatex ? fixCommonLatex(mp.text) : toLatex(mp.text)
        const display = Boolean(mp.display)
        try {
          const html = katex.renderToString(latex, {
            throwOnError: false,
            displayMode: display,
          })
          if (display) {
            elements.push(
              <span
                key={key}
                className="block my-1.5 overflow-x-auto"
                dangerouslySetInnerHTML={{ __html: html }}
              />
            )
          } else {
            elements.push(
              part.bold ? (
                <b key={key} className="text-slate-900" dangerouslySetInnerHTML={{ __html: html }} />
              ) : (
                <span key={key} dangerouslySetInnerHTML={{ __html: html }} />
              )
            )
          }
        } catch {
          elements.push(
            <span key={key} className="text-red-600 font-mono text-xs">
              {mp.isRawLatex ? `$${mp.text}$` : mp.text}
            </span>
          )
        }
      } else {
        elements.push(
          part.bold ? (
            <b key={key} className="text-slate-900">{mp.text}</b>
          ) : (
            <span key={key} className="text-slate-700">{mp.text}</span>
          )
        )
      }
    }
  }
  return elements
}

/** 拆 **bold** 段 */
function splitBold(text: string): { text: string; bold: boolean }[] {
  const parts: { text: string; bold: boolean }[] = []
  const regex = /\*\*([^*]+)\*\*/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ text: text.slice(lastIndex, match.index), bold: false })
    }
    parts.push({ text: match[1], bold: true })
    lastIndex = regex.lastIndex
  }
  if (lastIndex < text.length) {
    parts.push({ text: text.slice(lastIndex), bold: false })
  }
  if (parts.length === 0) parts.push({ text, bold: false })
  return parts
}
