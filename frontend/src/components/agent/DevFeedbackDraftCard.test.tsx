import { describe, expect, it, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import DevFeedbackDraftCard from './DevFeedbackDraftCard'
import { api, type DevFeedbackDraftCardData } from '../../api'
import { redactText, sanitizeRoute } from '../../lib/devFeedbackContext'

describe('DevFeedbackDraftCard & context sanitization', () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.restoreAllMocks()
  })

  it('redacts sensitive tokens, phone numbers, emails and normalizes routes', () => {
    const cleaned = redactText('err Bearer secret1234567890 phone 13800138000 mail a@b.com')
    expect(cleaned).not.toContain('secret1234567890')
    expect(cleaned).not.toContain('13800138000')
    expect(cleaned).not.toContain('a@b.com')
    expect(sanitizeRoute('/mistakes/12345?token=abc')).toBe('/mistakes/:id')
    expect(sanitizeRoute('/unknown-secret/99')).toBe('')
  })

  it('stays unsubmitted until explicit click and transitions to co-creation panel', async () => {
    const submitSpy = vi.spyOn(api, 'submitDevFeedback').mockResolvedValue({
      id: 42,
      category: 'ui',
      surface: 'web',
      route: '/mistakes',
      description: '横屏下公式被裁切',
      repro_steps: '',
      expected_behavior: '',
      actual_behavior: '',
      target_mode: 'issue',
      draft_id: 'dfb_test_1',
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
      draft_id: 'dfb_test_1',
      category: 'ui',
      surface: 'web',
      route: '/mistakes',
      description: '横屏下公式被裁切',
      repro_steps: '',
      expected_behavior: '',
      actual_behavior: '',
      target_mode: 'issue',
      allow_antigravity_remote: false,
      allow_screenshot: true,
      allow_diagnostics: true,
      status: 'draft',
    }

    render(<DevFeedbackDraftCard draft={draft} />)
    expect(submitSpy).not.toHaveBeenCalled()
    expect(screen.getByText(/产品反馈确认卡/)).toBeInTheDocument()
    expect(screen.queryByText(/Antigravity 远程指令/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '确认提交反馈' }))
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText(/#42/)).toBeInTheDocument())
    expect(screen.getAllByText('已排队').length).toBeGreaterThanOrEqual(1)

    const refreshSpy = vi.spyOn(api, 'getMyDevFeedback').mockResolvedValue({
      id: 42,
      category: 'ui',
      surface: 'web',
      route: '/mistakes',
      description: '横屏下公式被裁切',
      repro_steps: '',
      expected_behavior: '',
      actual_behavior: '',
      target_mode: 'issue',
      draft_id: 'dfb_test_1',
      image_count: 0,
      feedback_status: 'acked',
      stage: 'shipped',
      stage_label: '已上线',
      hub_status: 'shipped',
      hub_request_id: 'REQ-42',
      release_ref: 'Build 71',
      system_reply: null,
      pending_interaction: null,
      cocreation_thread: [],
      user_resolution: 'none',
      sandbox_demo: false,
      created_at: '2026-12-31T10:00:00Z',
      updated_at: '2026-12-31T10:15:00Z',
    })
    fireEvent.click(screen.getByRole('button', { name: '↻ 刷新' }))
    await waitFor(() => expect(refreshSpy).toHaveBeenCalledWith(42))
    await waitFor(() => expect(screen.getByText(/Build 71/)).toBeInTheDocument())
  })

  it('shows Antigravity remote option only for admin and hides screenshot for parents', () => {
    const adminDraft: DevFeedbackDraftCardData = {
      card_type: 'dev_feedback_draft',
      draft_id: 'dfb_admin_1',
      category: 'idea',
      surface: 'web',
      route: '/agent',
      description: '测试管理员远程模式',
      repro_steps: '',
      expected_behavior: '',
      actual_behavior: '',
      target_mode: 'antigravity',
      allow_antigravity_remote: true,
      allow_screenshot: false,
      allow_diagnostics: false,
      status: 'draft',
    }
    render(<DevFeedbackDraftCard draft={adminDraft} />)
    expect(screen.getByText(/Antigravity 远程指令/)).toBeInTheDocument()
    expect(screen.getByText(/家长反馈仅提交文字/)).toBeInTheDocument()
  })
})
