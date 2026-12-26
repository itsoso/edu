import { afterEach, describe, expect, it, jest } from '@jest/globals'
import React from 'react'
import { Text } from 'react-native'
import renderer, { act } from 'react-test-renderer'
import ErrorBoundary from '../src/components/ErrorBoundary'

afterEach(() => {
  jest.restoreAllMocks()
})

function findText(root: renderer.ReactTestInstance, needle: string) {
  return root.findAll((node) => {
    if (String(node.type) !== 'Text') return false
    const c = node.props?.children
    if (typeof c === 'string') return c.includes(needle)
    if (Array.isArray(c)) return c.join('').includes(needle)
    return false
  })
}

describe('Mobile ErrorBoundary', () => {
  it('catches screen render crashes and remounts cleanly on reload press', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {})
    const onReset = jest.fn()
    let shouldCrash = true

    function FlakyScreen() {
      if (shouldCrash) {
        throw new Error('screen render exploded')
      }
      return <Text>页面已恢复</Text>
    }

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <ErrorBoundary onReset={onReset}>
          <FlakyScreen />
        </ErrorBoundary>
      )
    })

    expect(findText(tree.root, '页面出了点小状况').length).toBeGreaterThan(0)
    expect(findText(tree.root, 'screen render exploded').length).toBeGreaterThan(0)

    const reloadBtn = tree.root.find(
      (node) => typeof node.props?.onPress === 'function' && findText(node, '重新加载页面').length > 0
    )

    shouldCrash = false
    await act(async () => {
      reloadBtn.props.onPress()
    })

    expect(onReset).toHaveBeenCalledTimes(1)
    expect(findText(tree.root, '页面已恢复').length).toBeGreaterThan(0)

    await act(async () => {
      tree.unmount()
    })
  })
})
