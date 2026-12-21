import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import Desk from '../Desk'
import { api } from '../../api'

const mockUseAuth = vi.fn()
vi.mock('../../auth', () => ({
  useAuth: () => mockUseAuth(),
}))

describe('Desk (下一笔 iPad 副屏)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    mockUseAuth.mockReturnValue({
      user: { id: 1, username: 'liyan', display_name: '立言', role: 'student', stage: '初三' },
    })
  })

  it('家长账号访问时展示隐私说明，不展示伴学操作台', () => {
    mockUseAuth.mockReturnValue({
      user: { id: 2, username: 'dad', display_name: '爸爸', role: 'parent', student_id: 1 },
    })
    render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )
    expect(screen.getByText('「下一笔」仅限学生本人使用')).toBeInTheDocument()
  })

  it('学生开题、主动求助拿到一句短问句，并可点“看错了”撤回', async () => {
    vi.spyOn(api, 'getDeskConfig').mockResolvedValue({
      vision_configured: true,
      vision_model: 'qwen4-max',
      solver_configured: true,
      solver_model: 'qwen4-max',
      hint_model: 'qwen4-max',
      solver_protocol: 'openai',
    })
    vi.spyOn(api, 'listDeskLogs').mockResolvedValue([])
    vi.spyOn(api, 'getDeskStats').mockResolvedValue({
      days: 14,
      overall: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
      A_timer: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
      B_vision: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
    })

    const baseSession = {
      session_id: 'desk_1',
      experiment_mode: 'A_timer' as const,
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: 'ABC234',
      pair_code_expires_in: 600,
      camera_connected: false,
      camera_client: '',
      paused: false,
      occluded: false,
      ended: false,
      problem: null,
    }
    const activeProblem = {
      problem_id: 'p_1',
      label: '第 22 题',
      preset: 'challenge' as const,
      early_min: 6,
      late_min: 14,
      effective_late_min: 14,
      elapsed_sec: 120,
      has_clean_frame: true,
      draft_frame_count: 1,
      draft_revision: 2,
      blueprint_status: 'ready' as const,
      problem_extract: {
        topic_tag: '二次函数最值',
        difficulty_tier: 'challenge',
        problem_text: 'y = x^2 - 6x + 5, 0 <= x <= 2',
        given_conditions: ['0 <= x <= 2'],
        target_question: '求最小值',
        condition_regions: [],
        legible: true,
      },
      hints_given: [],
      hints_used: 0,
      max_hints: 2,
      misread_count: 0,
      pending_invite: null,
      late_reminded: false,
    }

    vi.spyOn(api, 'createDeskSession').mockResolvedValue(baseSession)
    vi.spyOn(api, 'startDeskProblem').mockResolvedValue({ ...baseSession, problem: activeProblem })
    vi.spyOn(api, 'requestDeskHint').mockResolvedValue({
      action: 'ask_question',
      question: '你圈出的顶点横坐标 3，落在题目允许的范围内吗？',
      hint_level: 1,
      hints_used: 1,
      max_hints: 2,
      revision: 2,
      source: 'gemini_solver',
    })
    vi.spyOn(api, 'getDeskSession').mockResolvedValue({
      ...baseSession,
      problem: { ...activeProblem, hints_used: 1 },
    })
    const misreadSpy = vi.spyOn(api, 'reportDeskMisread').mockResolvedValue({
      ...baseSession,
      problem: { ...activeProblem, hints_used: 0, misread_count: 1 },
    })

    render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )

    fireEvent.click(screen.getByText('压轴 6/14分'))
    fireEvent.click(screen.getByText('开始这一题'))

    await waitFor(() => {
      expect(screen.getByText('第 22 题')).toBeInTheDocument()
      expect(screen.getByText('● 预解就绪')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByText('我需要提示'))
    await waitFor(() => {
      expect(
        screen.getByText('你圈出的顶点横坐标 3，落在题目允许的范围内吗？')
      ).toBeInTheDocument()
    })

    fireEvent.click(screen.getByText('看错了'))
    await waitFor(() => {
      expect(misreadSpy).toHaveBeenCalledWith('desk_1')
      expect(screen.getByText('已撤回旧提示 · 告诉我应该看哪一行')).toBeInTheDocument()
    })
  })
})
