import { afterEach, describe, expect, it, jest } from '@jest/globals'
import React from 'react'
import renderer, { act } from 'react-test-renderer'
import AsyncStorage from '@react-native-async-storage/async-storage'
import DevFeedbackDraftCard from '../src/components/agent/DevFeedbackDraftCard'
import { api, type DevFeedbackDraftCardData } from '../src/lib/api'
import { redactFeedbackText, sanitizeMobileRoute } from '../src/lib/devFeedbackContext'

afterEach(async () => {
  jest.restoreAllMocks()
  await AsyncStorage.clear()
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

describe('Mobile DevFeedbackDraftCard & context sanitization', () => {
  it('redacts sensitive credentials and normalizes RN screen names', () => {
    const cleaned = redactFeedbackText('token Bearer secret123456789012 tel 13912345678 a@b.cn')
    expect(cleaned).not.toContain('secret123456789012')
    expect(cleaned).not.toContain('13912345678')
    expect(cleaned).not.toContain('a@b.cn')
    expect(sanitizeMobileRoute('Mistakes')).toBe('/mistakes')
    expect(sanitizeMobileRoute('/mistakes/12345?token=xyz')).toBe('/mistakes/:id')
    expect(sanitizeMobileRoute('/unknown/99')).toBe('')
  })

  it('requires explicit button press before submitting and transitions to co-creation panel', async () => {
    const submitSpy = jest.spyOn(api, 'submitDevFeedback').mockResolvedValue({
      id: 77,
      category: 'ui',
      surface: 'mobile',
      route: '/mistakes',
      description: '横屏下公式被截断',
      repro_steps: '',
      expected_behavior: '',
      actual_behavior: '',
      target_mode: 'issue',
      draft_id: 'dfb_m_1',
      image_count: 0,
      feedback_status: 'pending',
      stage: 'queued',
      stage_label: '已排队',
      hub_status: 'queued',
      hub_request_id: null,
      release_ref: null,
      system_reply: null,
      pending_interaction: null,
      cocreation_thread: [],
      user_resolution: 'none',
      sandbox_demo: false,
      created_at: '2026-12-31T10:00:00Z',
      updated_at: '2026-12-31T10:00:00Z',
    })

    const draft: DevFeedbackDraftCardData = {
      card_type: 'dev_feedback_draft',
      draft_id: 'dfb_m_1',
      category: 'ui',
      surface: 'mobile',
      route: '/mistakes',
      description: '横屏下公式被截断',
      repro_steps: '',
      expected_behavior: '',
      actual_behavior: '',
      target_mode: 'issue',
      allow_antigravity_remote: false,
      allow_screenshot: true,
      allow_diagnostics: true,
      status: 'draft',
    }

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(<DevFeedbackDraftCard draft={draft} />)
    })

    expect(submitSpy).not.toHaveBeenCalled()
    expect(findText(tree.root, '产品反馈确认卡').length).toBeGreaterThan(0)
    expect(findText(tree.root, 'Antigravity').length).toBe(0)

    const submitBtn = tree.root.find(
      (node) => typeof node.props?.onPress === 'function' && findText(node, '确认提交反馈').length > 0
    )

    await act(async () => {
      await submitBtn.props.onPress()
    })

    expect(submitSpy).toHaveBeenCalledTimes(1)
    expect(findText(tree.root, '#77').length).toBeGreaterThan(0)
    expect(findText(tree.root, '已排队').length).toBeGreaterThan(0)

    await act(async () => {
      tree.unmount()
    })
  })

  it('enforces parent text-only UI and enables Antigravity switch only for admin', async () => {
    const draft: DevFeedbackDraftCardData = {
      card_type: 'dev_feedback_draft',
      draft_id: 'dfb_m_admin',
      category: 'idea',
      surface: 'mobile',
      route: '/agent',
      description: '管理员远程指令卡片测试',
      repro_steps: '',
      expected_behavior: '',
      actual_behavior: '',
      target_mode: 'antigravity',
      allow_antigravity_remote: true,
      allow_screenshot: false,
      allow_diagnostics: false,
      status: 'draft',
    }

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(<DevFeedbackDraftCard draft={draft} />)
    })

    expect(findText(tree.root, 'Antigravity').length).toBeGreaterThan(0)
    expect(findText(tree.root, '家长反馈仅提交文字').length).toBeGreaterThan(0)

    await act(async () => {
      tree.unmount()
    })
  })
})
