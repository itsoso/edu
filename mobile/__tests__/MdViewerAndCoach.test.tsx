import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import React from 'react'
import renderer, { act } from 'react-test-renderer'
import MdViewer from '../src/components/MdViewer'
import CoachScreen from '../src/screens/CoachScreen'
import { api } from '../src/lib/api'

const mockUseAuth = jest.fn()
jest.mock('../src/lib/auth', () => ({
  useAuth: () => mockUseAuth(),
}))

function findText(root: renderer.ReactTestInstance, needle: string) {
  return root.findAll((node) => {
    if (String(node.type) !== 'Text') return false
    const c = node.props?.children
    if (typeof c === 'string') return c.includes(needle)
    if (Array.isArray(c)) return c.join('').includes(needle)
    return false
  })
}

describe('Mobile MdViewer LaTeX parity & CoachScreen polling', () => {
  beforeEach(() => {
    jest.restoreAllMocks()
    mockUseAuth.mockReturnValue({
      user: { id: 1, username: 'alice', display_name: 'Alice', role: 'student' },
    })
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('uses native Markdown for plain text and MathText WebView when LaTeX formulas are present', async () => {
    let plainTree!: renderer.ReactTestRenderer
    await act(async () => {
      plainTree = renderer.create(<MdViewer markdown={'## 本周总结\n\n保持好节奏。'} />)
    })
    expect(plainTree.root.findAllByType('WebView' as any)).toHaveLength(0)
    await act(async () => {
      plainTree.unmount()
    })

    let mathTree!: renderer.ReactTestRenderer
    await act(async () => {
      mathTree = renderer.create(
        <MdViewer markdown={'## 二次函数复盘\n\n顶点公式 $x = -\\frac{b}{2a}$ 需熟记。'} />
      )
    })
    const webviews = mathTree.root.findAllByType('WebView' as any)
    expect(webviews).toHaveLength(1)
    expect(webviews[0].props.source?.html).toContain('\\frac{b}{2a}')
    await act(async () => {
      mathTree.unmount()
    })
  })

  it('polls CoachScreen every 3s while generating and renders math highlights once done', async () => {
    jest.useFakeTimers()
    const getWeekSpy = jest
      .spyOn(api, 'getCoachThisWeek')
      .mockResolvedValueOnce({
        exists: true,
        week_start: '2026-12-21',
        status: 'generating',
      })
      .mockResolvedValueOnce({
        exists: true,
        week_start: '2026-12-21',
        status: 'done',
        content_md: '### 本周重点\n\n配方法公式 $a^2 + 2ab + b^2 = (a+b)^2$',
        highlights: {
          strengths: ['解方程 $\\frac{1}{2}x = 3$ 很稳'],
          watchouts: ['几何辅助线需先标条件'],
          focus_for_next_week: '每天练两道二次函数压轴题',
        },
      })
    const historySpy = jest.spyOn(api, 'listCoachHistory').mockResolvedValue([
      { week_start: '2026-12-21', status: 'done', build_method: 'manual', created_at: '2026-12-26' },
    ])

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(<CoachScreen />)
      await Promise.resolve()
    })

    expect(findText(tree.root, 'AI 正在写本周复盘').length).toBeGreaterThan(0)
    expect(getWeekSpy).toHaveBeenCalledTimes(1)

    await act(async () => {
      await jest.advanceTimersByTimeAsync(3100)
    })

    expect(getWeekSpy).toHaveBeenCalledTimes(2)
    expect(historySpy).toHaveBeenCalledTimes(2)
    expect(tree.root.findAllByType('WebView' as any).length).toBeGreaterThanOrEqual(1)

    await act(async () => {
      tree.unmount()
    })
  })
})
