import katex from 'katex'
import type { Mistake, PracticeSet } from '../api'

export type PrintableMode = 'questions' | 'answers' | 'combined'

type PrintableEntry = {
  label: string
  subject: string
  source: string
  prompt: string
  answer: string
  meta: string[]
}

type PrintableSection = {
  title: string
  entries: PrintableEntry[]
}

export type PrintablePayload = {
  title: string
  sections: PrintableSection[]
}

function joinLines(lines: Array<string | null | undefined | false>) {
  return lines.filter(Boolean).join('\n')
}

function fromMistake(m: Mistake, index: number, includeSolutions: boolean): PrintableEntry {
  return {
    label: `错题 ${index + 1}`,
    subject: m.subject,
    source: m.exam_name || '错题本',
    prompt: joinLines([
      m.question_text,
      m.knowledge_point ? `知识点：${m.knowledge_point}` : '',
      '',
      '作答区：',
      '\n\n\n',
    ]),
    answer: joinLines([
      m.correct_answer ? `正确答案：${m.correct_answer}` : '',
      `错因：${m.reason}`,
      includeSolutions && m.solution_steps ? `解析：${m.solution_steps}` : '',
    ]),
    meta: [m.reason, m.knowledge_point || ''],
  }
}

function fromPracticeItem(
  item: PracticeSet['items'][number],
  set: PracticeSet,
  index: number,
  includeSolutions: boolean
): PrintableEntry {
  return {
    label: `训练 ${index + 1}`,
    subject: set.subject || '训练',
    source: set.title,
    prompt: joinLines([
      item.question_text,
      '',
      '作答区：',
      '\n\n\n',
    ]),
    answer: joinLines([
      item.expected_answer ? `参考答案：${item.expected_answer}` : '',
      includeSolutions && item.solution_steps ? `解析：${item.solution_steps}` : '',
    ]),
    meta: [set.knowledge_point || '', item.difficulty || ''],
  }
}

export function buildPrintablePayload(params: {
  title: string
  mode: PrintableMode
  includeSolutions: boolean
  mistakes: Mistake[]
  practiceSets: PracticeSet[]
}): PrintablePayload {
  const entries = [
    ...params.mistakes.map((m, index) => fromMistake(m, index, params.includeSolutions)),
    ...params.practiceSets.flatMap((set) =>
      set.items.map((item, index) => fromPracticeItem(item, set, index, params.includeSolutions))
    ),
  ]

  const sections: PrintableSection[] = []
  if (params.mode !== 'answers') {
    sections.push({
      title: '题目册',
      entries,
    })
  }
  if (params.mode !== 'questions') {
    sections.push({
      title: '答案册',
      entries,
    })
  }

  return { title: params.title, sections }
}

function escapeHtml(text: string) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 渲染含 $...$ 的文本: 数学段交给 KaTeX, 其他段保留换行 (escape).
 *  打印 PDF 用的纯字符串 → HTML, 不进 React. */
function renderMathHtml(text: string): string {
  if (!text) return ''
  const parts: string[] = []
  const re = /\$([^$\n]+)\$/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(escapeHtml(text.slice(last, m.index)))
    try {
      parts.push(katex.renderToString(m[1], { throwOnError: false, displayMode: false }))
    } catch {
      parts.push(escapeHtml(`$${m[1]}$`))
    }
    last = re.lastIndex
  }
  if (last < text.length) parts.push(escapeHtml(text.slice(last)))
  return parts.join('').replace(/\n/g, '<br/>')
}

function renderEntry(entry: PrintableEntry, isAnswerSection: boolean) {
  const content = isAnswerSection ? entry.answer : entry.prompt
  return `
    <article class="entry">
      <div class="entry-head">
        <div>
          <div class="entry-label">${escapeHtml(entry.label)}</div>
          <div class="entry-subject">${escapeHtml(entry.subject)} · ${escapeHtml(entry.source)}</div>
        </div>
        <div class="entry-meta">${escapeHtml(entry.meta.filter(Boolean).join(' · '))}</div>
      </div>
      <div class="entry-body">${renderMathHtml(content)}</div>
    </article>
  `
}

export function buildPrintableDocument(payload: PrintablePayload) {
  const sectionHtml = payload.sections
    .map(
      (section) => `
        <section class="section">
          <header class="section-head">
            <h1>${escapeHtml(payload.title)}</h1>
            <h2>${escapeHtml(section.title)}</h2>
          </header>
          ${section.entries
            .map((entry) => renderEntry(entry, section.title.includes('答案')))
            .join('')}
        </section>
      `
    )
    .join('')

  const katexCssHref =
    typeof window !== 'undefined' && /^https?:\/\//.test(window.location?.origin || '')
      ? `${window.location.origin}/katex/katex.min.css`
      : '/katex/katex.min.css'

  return `<!doctype html>
  <html lang="zh-CN">
    <head>
      <meta charset="UTF-8" />
      <title>${escapeHtml(payload.title)}</title>
      <link rel="stylesheet" href="${katexCssHref}" />
      <style>
        @page { size: A4; margin: 12mm; }
        body { font-family: "PingFang SC", "Noto Serif SC", serif; color: #0f172a; margin: 0; }
        .section { page-break-after: always; padding: 4mm 0; }
        .section:last-child { page-break-after: auto; }
        .section-head { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 2px solid #cbd5e1; padding-bottom: 4mm; margin-bottom: 6mm; }
        .section-head h1, .section-head h2 { margin: 0; }
        .section-head h1 { font-size: 20px; }
        .section-head h2 { font-size: 14px; color: #475569; }
        .entry { break-inside: avoid; border: 1px solid #cbd5e1; border-radius: 10px; padding: 4mm; margin-bottom: 5mm; }
        .entry-head { display: flex; justify-content: space-between; gap: 4mm; margin-bottom: 3mm; }
        .entry-label { font-size: 16px; font-weight: 700; }
        .entry-subject, .entry-meta { font-size: 11px; color: #475569; }
        .entry-body { font-size: 14px; line-height: 1.75; word-break: break-word; }
        .entry-body .katex { font-size: 1em; }
      </style>
    </head>
    <body>${sectionHtml}</body>
  </html>`
}

export function openPrintableHtmlWindow(html: string): boolean {
  // HTML 规范规定 window.open(..., 'noopener') 必须返回 null，
  // 因此先打开空白窗口拿到 WindowProxy，再立刻清空 opener 并写入打印文档。
  const win = window.open('', '_blank')
  if (!win) return false
  try {
    win.opener = null
  } catch {
    /* ignore readonly opener */
  }
  win.document.open()
  win.document.write(html)
  win.document.close()
  win.focus()
  win.print()
  return true
}

export function openPrintWindow(payload: PrintablePayload) {
  const html = buildPrintableDocument(payload)
  if (!openPrintableHtmlWindow(html)) {
    throw new Error('无法打开打印窗口')
  }
}
