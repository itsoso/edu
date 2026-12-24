import { describe, expect, it } from 'vitest'
import { mathTextToSpeech } from './deskSpeech'

describe('deskSpeech mathTextToSpeech', () => {
  it('speaks \\(...\\), \\[...\\], \\dfrac, \\text, \\mathrm, and \\ce chemistry equations naturally', () => {
    const spoken = mathTextToSpeech(
      '由 \\(\\dfrac{1}{2}x^2\\) 和 \\[\\text{CaCO}_3\\] 与 \\mathrm{CO}_2\\uparrow 可知，反应 \\ce{CaCO3 ->[\\Delta] CaO + CO2 ^}。'
    )
    expect(spoken).toContain('2分之1x的平方')
    expect(spoken).toContain('碳酸钙')
    expect(spoken).toContain('二氧化碳气体')
    expect(spoken).toContain('加热生成')
    expect(spoken).toContain('氧化钙')
    expect(spoken).not.toContain('\\')
    expect(spoken).not.toContain('$')
    expect(spoken).not.toContain('[')
    expect(spoken).not.toContain(']')
  })

  it('handles geometry arrows and Greek letters cleanly', () => {
    const spoken = mathTextToSpeech('因为 \\(\\triangle ABC\\) 中 \\(\\alpha \\approx 30^\\circ\\)，\\(x \\Leftrightarrow y\\)')
    expect(spoken).toContain('三角形 ABC')
    expect(spoken).toContain('阿尔法 约等于 30度')
    expect(spoken).toContain('x 等价于 y')
    expect(spoken).not.toContain('\\')
  })
})
