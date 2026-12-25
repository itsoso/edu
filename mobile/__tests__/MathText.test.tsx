import { it, expect, jest } from '@jest/globals'
import React from 'react'
import renderer, { act } from 'react-test-renderer'
import { StyleSheet, Text, View } from 'react-native'
import { WebView } from 'react-native-webview'
import MathText from '../src/components/MathText'
import DeskVerifyBanner from '../src/components/DeskVerifyBanner'
import DeskMicroBoardCard from '../src/components/DeskMicroBoardCard'

it('grows and shrinks with content height without reloading the document', () => {
  const tree = renderer.create(<MathText text="**步骤**\n\n$x=1$" markdown />)
  const web = () => tree.root.findByType(WebView)
  const originalSource = web().props.source
  const height = () => StyleSheet.flatten(tree.root.findByType(View).props.style).height
  act(() => web().props.onMessage({ nativeEvent: { data: '24000' } }))
  expect(height()).toBe(24000)
  expect(web().props.scrollEnabled).toBe(false)
  expect(tree.root.findByType(View).props.pointerEvents).toBe('none')
  expect(web().props.source).toBe(originalSource)
  act(() => web().props.onMessage({ nativeEvent: { data: '126.2' } }))
  expect(height()).toBe(127)
  act(() => web().props.onMessage({ nativeEvent: { data: 'Infinity' } }))
  expect(height()).toBe(127)
  act(() => tree.unmount())
})

it('uses zero-WebView native Text fast-path for plain text and simple inline LaTeX', () => {
  const plainTree = renderer.create(
    <MathText text="安静陪练中，放心在纸上推演。" style={[{ fontSize: 15 }, { color: '#fff' }]} />
  )
  expect(plainTree.root.findAllByType(WebView)).toHaveLength(0)
  expect(plainTree.root.findByType(Text).props.children).toBe('安静陪练中，放心在纸上推演。')
  act(() => plainTree.unmount())

  const simpleMathCases: Array<[string, string]> = [
    ['观察 \\triangle ABC 与 \\angle A = 90^\\circ', '观察 △ABC 与 ∠A = 90°'],
    ['当 $x^2 + 1 = 0$ 时', '当 x² + 1 = 0 时'],
    ['气体 \\text{CO}_2\\uparrow', '气体 CO₂↑'],
  ]
  for (const [input, expected] of simpleMathCases) {
    const simpleTree = renderer.create(<MathText text={input} style={{ fontSize: 15 }} />)
    expect(simpleTree.root.findAllByType(WebView)).toHaveLength(0)
    expect(simpleTree.root.findByType(Text).props.children).toBe(expected)
    act(() => simpleTree.unmount())
  }
})

it('uses WebView KaTeX for complex LaTeX, display math, and chemistry reaction arrows', () => {
  const complexInputs = [
    '$$\\frac{1}{2}mv^2$$',
    '\\sqrt{x^2+1}',
    '$y_{max}$',
    '\\ce{CaCO3 ->[\\Delta] CaO + CO2 ^}',
  ]
  for (const input of complexInputs) {
    const tree = renderer.create(
      <MathText
        text={input}
        style={[{ fontSize: 16 }, { textAlign: 'center', fontWeight: '700' }]}
      />
    )
    const src = tree.root.findByType(WebView).props.source
    const html = src.html as string
    expect(src.baseUrl).toBeTruthy()
    expect(html).toContain('text-align: center;')
    expect(html).toContain('font-weight: 700;')
    act(() => tree.unmount())
  }
})

it('routes DeskVerifyBanner and DeskMicroBoardCard simple vs complex formulas efficiently', () => {
  const verifyTree = renderer.create(
    <DeskVerifyBanner
      verification={{
        verdict: 'minor_slip',
        feedback: '系数应该是 \\(\\frac{1}{2}\\)',
        first_issue_line: '\\triangle ABC 的面积',
        ts: 1,
      }}
      hasDraftImage={false}
      onRetryVerify={jest.fn()}
      onFinishSolved={jest.fn()}
      onDismiss={jest.fn()}
    />
  )
  // feedback has \frac -> WebView; first_issue_line is \triangle ABC -> zero-WebView native Text!
  expect(verifyTree.root.findAllByType(WebView)).toHaveLength(1)
  expect(
    verifyTree.root
      .findAllByType(Text)
      .some((t) => String(t.props.children).includes('△ABC'))
  ).toBe(true)
  act(() => verifyTree.unmount())

  const boardTree = renderer.create(
    <DeskMicroBoardCard
      board={{
        title: '相似三角形',
        viewBox: '0 0 240 160',
        steps: [{ caption: '观察 \\(\\angle A = 90^\\circ\\)', elements: [] }],
      }}
    />
  )
  expect(boardTree.root.findAllByType(WebView)).toHaveLength(0)
  expect(
    boardTree.root
      .findAllByType(Text)
      .some((t) => String(t.props.children).includes('∠A = 90°'))
  ).toBe(true)
  act(() => boardTree.unmount())
})
