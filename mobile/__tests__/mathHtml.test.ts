import { describe, it, expect, jest } from '@jest/globals'
import { runInNewContext } from 'node:vm'
import {
  buildMathHtml,
  expandChemCe,
  formatSimpleNativeMath,
  renderReadingBody,
  splitMathSegments,
} from '../src/components/mathHtml'

describe('readable solutions', () => {
  it('renders inline step labels as separate paragraphs with bold headings', () => {
    const body = renderReadingBody('**第一步：分析** 函数开口向下。 **第二步：讨论** 比较端点。', true)
    expect(body).toContain('<p><strong>第一步：分析</strong></p>')
    expect(body).toContain('<p>函数开口向下。</p>')
    expect(body).toContain('<p><strong>第二步：讨论</strong></p>')
    expect(body).not.toContain('**')
  })

  it('preserves hard breaks, paragraphs, and lists', () => {
    const body = renderReadingBody('首行\n下一行\n\n- 比较左端点\n- 比较右端点', true)
    expect(body).toContain('首行<br>\n下一行')
    expect(body).toContain('<li>比较左端点</li>')
    expect(body).toContain('<li>比较右端点</li>')
  })

  it('protects LaTeX delimiters and subscripts from Markdown', () => {
    const body = renderReadingBody('**最大值** $y_{max} = \\frac{a_1}{b_2}$\n\n$$x^2+1$$\n\n\\(x_1+x_2\\)', true)
    expect(body).toContain('<strong>最大值</strong>')
    expect(body).toContain('<span class="math">y_{max} = \\frac{a_1}{b_2}</span>')
    expect(body).toContain('<span class="math math-display">x^2+1</span>')
    expect(body).toContain('<span class="math">x_1+x_2</span>')
  })

  it('does not absorb newlines into automatically detected formulas', () => {
    const segments = splitMathSegments('x=1\ny=2\n末尾')
    expect(segments.filter(s => s.isMath).map(s => s.text)).toEqual(['x=1', 'y=2'])
    expect(segments.map(s => s.text).join('')).toBe('x=1\ny=2\n末尾')
  })

  it('retains every paragraph of a long answer including the end', () => {
    const body = renderReadingBody(('内容 $x=1$\n\n').repeat(300) + '**最后结论** 完整结束', true)
    expect(body.match(/<p>/g)).toHaveLength(301)
    expect(body).toContain('<strong>最后结论</strong> 完整结束')
  })

  it('does not execute embedded HTML or navigate Markdown links', () => {
    const body = renderReadingBody('<script>alert(1)</script>\n\n[链接](https://example.com)\n\n![图](https://example.com/a.png)', true)
    expect(body).not.toContain('<script>')
    expect(body).not.toContain('<a ')
    expect(body).not.toContain('<img')
    expect(body).toContain('链接')
  })

  it('reports readable height before CDN responses, then tracks growing and shrinking content', () => {
    let contentHeight = 12000
    let onResize = () => {}
    const messages: string[] = []
    const content = {
      getBoundingClientRect: () => ({ height: contentHeight }),
      querySelectorAll: () => [{ textContent: 'x=1' }],
    }
    const status = { hidden: true, textContent: '' }
    const observer = class {
      constructor(callback: () => void) { onResize = callback }
      observe() {}
    }
    const script = buildMathHtml('$x=1$', 14, '#000', true).split('<script>')[1].split('</script>')[0]
    runInNewContext(script, {
      document: {
        getElementById: (id: string) => id === 'content' ? content : status,
        createElement: () => ({}),
        head: { appendChild: jest.fn() },
      },
      window: { ResizeObserver: observer, addEventListener: jest.fn(), ReactNativeWebView: { postMessage: (h: string) => messages.push(h) } },
      ResizeObserver: observer,
      requestAnimationFrame: (fn: () => void) => fn(),
      setTimeout: jest.fn(),
      clearTimeout: jest.fn(),
    })
    expect(messages).toEqual(['12000'])
    contentHeight = 14000
    onResize()
    contentHeight = 8000
    onResize()
    onResize()
    expect(messages).toEqual(['12000', '14000', '8000'])
  })

  it('supports $$...$$, \\(...\\), \\[...\\], bare LaTeX, science symbols, and URL safety', () => {
    const raw = '用 \\(a^2+b^2=c^2\\) 与 \\[\\frac{1}{2}mv^2\\]，还有 \\triangle ABC 和 \\text{CO}_2\\uparrow'
    const segs = splitMathSegments(raw)
    expect(segs.filter((s) => s.isMath)).toEqual([
      { text: 'a^2+b^2=c^2', isMath: true, isRawLatex: true, display: false },
      { text: '\\frac{1}{2}mv^2', isMath: true, isRawLatex: true, display: true },
      { text: '\\triangle ABC', isMath: true, isRawLatex: true, display: false },
      { text: '\\text{CO}_2\\uparrow', isMath: true, isRawLatex: true, display: false },
    ])

    const unclosed = splitMathSegments('化简得 $\\frac{x+1}{x-1}')
    expect(unclosed).toEqual([
      { text: '化简得 ', isMath: false },
      { text: '\\frac{x+1}{x-1}', isMath: true, isRawLatex: true, display: false },
    ])

    const url = '打开 https://edu.executor.life/desk/camera?code=123456 配对'
    expect(splitMathSegments(url)).toEqual([{ text: url, isMath: false }])

    const plainBody = renderReadingBody('$$x^2+1$$ 与 \\(\\angle A=90^\\circ\\)', false)
    expect(plainBody).toContain('<span class="math math-display">x^2+1</span>')
    expect(plainBody).toContain('<span class="math">\\angle A=90^\\circ</span>')
  })

  it('loads self-hosted KaTeX first with CDN fallback, passes displayMode, and formats offline fallback', () => {
    const html = buildMathHtml(
      '$$\\frac{1}{2} + \\text{CO}_2\\uparrow$$ 与 $\\angle A = 90^{\\circ}$',
      16,
      '#ffffff',
      false,
      { textAlign: 'center', fontWeight: '700', assetBaseUrl: 'https://edu.executor.life' },
    )
    expect(html).toContain('text-align: center;')
    expect(html).toContain('font-weight: 700;')
    expect(html).toContain('https://edu.executor.life/katex')
    expect(html).toContain('https://cdn.jsdelivr.net/npm/katex@0.16.45/dist')

    const script = html.split('<script>')[1].split('</script>')[0]

    // 1) Self-hosted KaTeX succeeds -> displayMode matches classList
    const appended: Array<{ rel?: string; href?: string; src?: string; onload?: () => void; onerror?: () => void }> = []
    const renderCalls: Array<{ raw: string; displayMode: boolean }> = []
    const formulas = [
      {
        textContent: '\\frac{1}{2} + \\text{CO}_2\\uparrow',
        classList: { contains: (c: string) => c === 'math-display', add: jest.fn() },
      },
      {
        textContent: '\\angle A = 90^{\\circ}',
        classList: { contains: () => false, add: jest.fn() },
      },
    ]
    const status = { hidden: true, textContent: '' }
    runInNewContext(script, {
      document: {
        getElementById: (id: string) => (id === 'content' ? { getBoundingClientRect: () => ({ height: 40 }), querySelectorAll: () => formulas } : status),
        createElement: () => ({}),
        head: { appendChild: (el: typeof appended[number]) => appended.push(el) },
      },
      window: {
        addEventListener: jest.fn(),
        katex: { render: (raw: string, _el: unknown, opts: { displayMode: boolean }) => renderCalls.push({ raw, displayMode: opts.displayMode }) },
      },
      requestAnimationFrame: (fn: () => void) => fn(),
      setTimeout: jest.fn(),
      clearTimeout: jest.fn(),
    })
    expect(appended[0].href).toBe('https://edu.executor.life/katex/katex.min.css')
    appended[0].onload?.()
    expect(renderCalls).toEqual([
      { raw: '\\frac{1}{2} + \\text{CO}_2\\uparrow', displayMode: true },
      { raw: '\\angle A = 90^{\\circ}', displayMode: false },
    ])

    // 2) Both primary and CDN fail -> offline Unicode fallback formats cleanly
    const offAppended: typeof appended = []
    const offFormulas = [
      { textContent: '\\frac{a+1}{2} + \\text{CO}_2\\uparrow', classList: { contains: () => true, add: jest.fn() } },
      { textContent: '\\triangle ABC, \\angle A = 90^{\\circ}, \\sqrt{x^2+1}', classList: { contains: () => false, add: jest.fn() } },
    ]
    const offStatus = { hidden: true, textContent: '' }
    runInNewContext(script, {
      document: {
        getElementById: (id: string) => (id === 'content' ? { getBoundingClientRect: () => ({ height: 40 }), querySelectorAll: () => offFormulas } : offStatus),
        createElement: () => ({}),
        head: { appendChild: (el: typeof appended[number]) => offAppended.push(el) },
      },
      window: { addEventListener: jest.fn() },
      requestAnimationFrame: (fn: () => void) => fn(),
      setTimeout: jest.fn(),
      clearTimeout: jest.fn(),
    })
    expect(offAppended[0].href).toBe('https://edu.executor.life/katex/katex.min.css')
    offAppended[0].onerror?.()
    expect(offAppended[2].href).toBe('https://cdn.jsdelivr.net/npm/katex@0.16.45/dist/katex.min.css')
    offAppended[2].onerror?.()
    expect(offStatus.hidden).toBe(false)
    expect(offStatus.textContent).toBe('离线简排模式')
    expect(offFormulas[0].textContent).toBe('(a+1)/2 + CO₂↑')
    expect(offFormulas[1].textContent).toBe('△ABC, ∠A = 90°, √(x²+1)')
  })

  it('expands \\ce{...} chemistry equations and handles reaction arrows in offline fallback', () => {
    expect(expandChemCe('\\ce{CaCO3 ->[\\Delta] CaO + CO2 ^}')).toContain('\\xrightarrow{\\Delta}')
    expect(expandChemCe('\\ce{CuSO4 + 2NaOH -> Cu(OH)2 v + Na2SO4}')).toContain('\\downarrow')
    expect(splitMathSegments('反应：\\ce{H2SO4 + 2NaOH -> Na2SO4 + 2H2O}').some((s) => s.isMath)).toBe(true)

    const html = buildMathHtml('$\\ce{CaCO3 ->[\\Delta] CaO + CO2 ^}$', 16, '#fff', false)
    const script = html.split('<script>')[1].split('</script>')[0]
    const offAppended: Array<{ href?: string; onerror?: () => void }> = []
    const offFormulas = [
      { textContent: '\\mathrm{CaCO}_{3} \\xrightarrow{\\Delta} \\mathrm{CaO} + \\mathrm{CO}_{2}\\uparrow', classList: { contains: () => false, add: jest.fn() } },
    ]
    const offStatus = { hidden: true, textContent: '' }
    runInNewContext(script, {
      document: {
        getElementById: (id: string) => (id === 'content' ? { getBoundingClientRect: () => ({ height: 40 }), querySelectorAll: () => offFormulas } : offStatus),
        createElement: () => ({}),
        head: { appendChild: (el: { href?: string; onerror?: () => void }) => offAppended.push(el) },
      },
      window: { addEventListener: jest.fn() },
      requestAnimationFrame: (fn: () => void) => fn(),
      setTimeout: jest.fn(),
      clearTimeout: jest.fn(),
    })
    offAppended[0].onerror?.()
    offAppended[2].onerror?.()
    expect(offFormulas[0].textContent).toContain('→')
    expect(offFormulas[0].textContent).toContain('CO₂↑')
  })

  it('formatSimpleNativeMath handles simple inline formulas and defers complex LaTeX to WebView', () => {
    expect(formatSimpleNativeMath('由 \\triangle ABC 中 \\angle A = 90^\\circ 得')).toBe('由 △ABC 中 ∠A = 90° 得')
    expect(formatSimpleNativeMath('二次方程 $x^2 + 1 = 0$')).toBe('二次方程 x² + 1 = 0')
    expect(formatSimpleNativeMath('生成 \\text{CO}_2\\uparrow')).toBe('生成 CO₂↑')
    expect(formatSimpleNativeMath('纯中文文本')).toBeNull()
    expect(formatSimpleNativeMath('分式 $\\frac{1}{2}$')).toBeNull()
    expect(formatSimpleNativeMath('根号 $\\sqrt{x^2+1}$')).toBeNull()
    expect(formatSimpleNativeMath('块级 $$x^2+1$$')).toBeNull()
    expect(formatSimpleNativeMath('复杂下标 $y_{max}$')).toBeNull()
    expect(formatSimpleNativeMath('\\ce{CaCO3 ->[\\Delta] CaO + CO2 ^}')).toBeNull()
  })
})
