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

it('uses plain Text fast-path for non-math strings and supports StyleProp arrays', () => {
  const plainTree = renderer.create(
    <MathText text="安静陪练中，放心在纸上推演。" style={[{ fontSize: 15 }, { color: '#fff' }]} />
  )
  expect(plainTree.root.findAllByType(WebView)).toHaveLength(0)
  expect(plainTree.root.findByType(Text).props.children).toBe('安静陪练中，放心在纸上推演。')
  act(() => plainTree.unmount())

  const mathTree = renderer.create(
    <MathText
      text="$$\frac{1}{2}mv^2$$"
      style={[{ fontSize: 16 }, { textAlign: 'center', fontWeight: '700' }]}
    />
  )
  const html = mathTree.root.findByType(WebView).props.source.html as string
  expect(html).toContain('text-align: center;')
  expect(html).toContain('font-weight: 700;')
  expect(html).toContain('math-display')
  act(() => mathTree.unmount())
})

it('renders LaTeX inside DeskVerifyBanner and DeskMicroBoardCard via MathText', () => {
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
  expect(verifyTree.root.findAllByType(WebView).length).toBe(2)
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
  expect(boardTree.root.findAllByType(WebView).length).toBe(1)
  act(() => boardTree.unmount())
})
