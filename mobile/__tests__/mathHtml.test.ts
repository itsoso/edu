import { describe, it, expect, jest } from '@jest/globals'
import { runInNewContext } from 'node:vm'
import { buildMathHtml, renderReadingBody, splitMathSegments } from '../src/components/mathHtml'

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
})
