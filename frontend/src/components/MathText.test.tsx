import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import MathText, { expandChemCe, fixCommonLatex, splitMathSegments, toLatex } from './MathText'
import SolutionSteps from './SolutionSteps'
import { MarkdownMathContent } from './MdViewer'

describe('MathText LaTeX parsing & rendering (Web)', () => {
  it('supports $...$, $$...$$, \\(...\\), \\[...\\], and escaped \\$', () => {
    const raw =
      '价格 \\$100，行内 $a+b=c$，另一处 \\(x^2-4x+3=0\\)，块级：$$\\frac{1}{2}mv^2$$ 以及 \\[E=mc^2\\]'
    const segs = splitMathSegments(raw)
    const mathSegs = segs.filter((s) => s.isMath)

    expect(mathSegs).toEqual([
      { text: 'a+b=c', isMath: true, isRawLatex: true, display: false },
      { text: 'x^2-4x+3=0', isMath: true, isRawLatex: true, display: false },
      { text: '\\frac{1}{2}mv^2', isMath: true, isRawLatex: true, display: true },
      { text: 'E=mc^2', isMath: true, isRawLatex: true, display: true },
    ])
    expect(segs.some((s) => !s.isMath && s.text.includes('$100'))).toBe(true)

    const { container } = render(<MathText text={raw} />)
    expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(4)
    expect(container.querySelectorAll('.katex-display').length).toBe(2)
    expect(container.textContent).toContain('$100')
  })

  it('recovers unclosed trailing $ when a LaTeX command is present', () => {
    const segs = splitMathSegments('化简得 $\\frac{x+1}{x-1}')
    expect(segs).toEqual([
      { text: '化简得 ', isMath: false },
      { text: '\\frac{x+1}{x-1}', isMath: true, isRawLatex: true, display: false },
    ])
  })

  it('detects bare geometry & science LaTeX commands without delimiters', () => {
    const raw =
      '连接\\triangle ABC的中线，\\angle A = 90^\\circ，注意\\frac{1}{2}的系数，反应生成\\text{CaCO}_3和\\text{CO}_2\\uparrow，电阻为5\\Omega且AB\\perp CD，MN\\parallel PQ。'
    const { container } = render(<MathText text={raw} />)
    expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(6)
    const htmlRendered = Array.from(container.querySelectorAll('.katex-html'))
      .map((el) => el.textContent || '')
      .join(' ')
    expect(htmlRendered).toContain('△')
    expect(htmlRendered).toContain('∠')
    expect(htmlRendered).toContain('CaCO')
    expect(htmlRendered).toContain('↑')
    expect(htmlRendered).toContain('Ω')
    expect(htmlRendered).toContain('⊥')
    expect(htmlRendered).toContain('∥')
    expect(htmlRendered).not.toContain('\\triangle')
    expect(htmlRendered).not.toContain('\\text{CaCO}')
  })

  it('keeps URLs safe from math auto-detection and preserves plain Chinese text', () => {
    const url = '请打开 https://edu.executor.life/desk/camera?code=123456 配对'
    expect(splitMathSegments(url)).toEqual([{ text: url, isMath: false }])

    const plain = '安静陪练中，放心在纸上推演。'
    const { container } = render(<MathText text={plain} />)
    expect(container.querySelectorAll('.katex').length).toBe(0)
    expect(container.textContent).toBe(plain)
  })

  it('does not absorb newlines into auto-detected formulas', () => {
    const segs = splitMathSegments('x=1\ny=2\n末尾')
    expect(segs.filter((s) => s.isMath).map((s) => s.text)).toEqual(['x=1', 'y=2'])
    expect(segs.map((s) => s.text).join('')).toBe('x=1\ny=2\n末尾')
  })

  it('fixes missing backslashes and normalizes geometry/science Unicode symbols', () => {
    expect(fixCommonLatex('frac{1}{2} + triangle ABC, text{CO}_2↑, 90°')).toBe(
      '\\frac{1}{2} + \\triangle ABC, \\text{CO}_2\\uparrow , 90^{\\circ}'
    )
    expect(toLatex('0 <= x <= 2')).toBe('0 \\leq  x \\leq  2')
    expect(toLatex('△ABC ⊥ CD')).toBe('\\triangle ABC \\perp  CD')
  })

  it('renders SolutionSteps with \\(...\\), multi-line $$...$$, and bare LaTeX', () => {
    const steps = [
      '**第一步**：由 \\(\\angle A = 90^\\circ\\) 可知',
      '$$',
      '\\frac{1}{2}ab',
      '= 6',
      '$$',
      '再代入 \\triangle ABC 中。',
    ].join('\n')
    const { container } = render(<SolutionSteps steps={steps} />)
    expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(3)
    expect(container.querySelectorAll('.katex-display').length).toBe(1)
  })

  it('expands \\ce{...} chemistry equations cleanly with zero KaTeX errors', () => {
    expect(expandChemCe('\\ce{CaCO3 ->[\\Delta] CaO + CO2 ^}')).toContain('\\xrightarrow{\\Delta}')
    expect(expandChemCe('\\ce{CuSO4 + 2NaOH -> Cu(OH)2 v + Na2SO4}')).toContain('\\downarrow')
    expect(expandChemCe('\\ce{Fe^3+ + 3OH-}')).toContain('^{3+}')
    expect(expandChemCe('\\ce{SO4^2-}')).toContain('^{2-}')
    expect(expandChemCe('\\ce{H2O+CO2->H2CO3}')).toContain(' + ')

    const eq =
      '反应1：$\\ce{CaCO3 ->[\\Delta] CaO + CO2 ^}$；反应2：\\ce{CuSO4 + 2NaOH -> Cu(OH)2 v + Na2SO4}；酸：\\ce{H2SO4}'
    const { container } = render(<MathText text={eq} />)
    expect(container.querySelectorAll('.katex-error').length).toBe(0)
    expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(3)
    const rendered = Array.from(container.querySelectorAll('.katex-html'))
      .map((el) => el.textContent || '')
      .join(' ')
    expect(rendered).toContain('CaCO')
    expect(rendered).toContain('↑')
    expect(rendered).toContain('↓')
    expect(rendered).toContain('SO')
  })

  it('renders MarkdownMathContent with LaTeX while protecting subscripts and code blocks', () => {
    const md = [
      '说明：当 $x_1 + x_2 = 5$ 且包含 \\ce{CO2 ^} 时：',
      '',
      '$$\\frac{1}{2}mv^2$$',
      '',
      '```txt',
      'keep $raw_code_1$ untouched',
      '```',
    ].join('\n')
    const { container } = render(<MarkdownMathContent content={md} />)
    expect(container.querySelectorAll('.katex-error').length).toBe(0)
    expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(3)
    expect(container.querySelectorAll('.katex-display').length).toBe(1)
    expect(container.querySelector('em')).toBeNull()
    expect(container.querySelector('code')?.textContent).toContain('$raw_code_1$')
  })
})
