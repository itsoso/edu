import { it, expect } from '@jest/globals'
import React from 'react'
import renderer, { act } from 'react-test-renderer'
import { StyleSheet, View } from 'react-native'
import { WebView } from 'react-native-webview'
import MathText from '../src/components/MathText'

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
