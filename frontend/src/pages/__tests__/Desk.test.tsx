import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import Desk from '../Desk'
import DeskCamera from '../DeskCamera'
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
    vi.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: null })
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

  it('刷新页面可自动续接活跃会话，支持远程快门拍原题与压轴分问聚焦', async () => {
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

    const activeSession = {
      session_id: 'desk_live',
      experiment_mode: 'B_vision' as const,
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: null,
      pair_code_expires_in: 0,
      camera_connected: true,
      camera_client: 'web-iphone',
      camera_last_seen_age_sec: 2,
      paused: false,
      occluded: false,
      ended: false,
      problem: {
        problem_id: 'p_2',
        label: '第 25 题',
        preset: 'challenge' as const,
        early_min: 6,
        late_min: 14,
        effective_late_min: 14,
        elapsed_sec: 200,
        has_clean_frame: false,
        draft_frame_count: 1,
        draft_revision: 1,
        blueprint_status: 'idle' as const,
        problem_extract: null,
        hints_given: [
          {
            level: 1,
            question: '先看第一问给出的垂直条件怎么传递到第二问？',
            reason_tag: 'check',
            region: null,
            show_clean_diagram: false,
            source: 'gemini_solver',
            ts: 1000,
          },
        ],
        hints_used: 1,
        max_hints: 2,
        misread_count: 0,
        pending_invite: null,
        late_reminded: false,
      },
    }

    vi.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: activeSession })
    const cmdSpy = vi.spyOn(api, 'sendDeskCameraCommand').mockResolvedValue({
      ok: true,
      command: { id: 'cmd_1', action: 'capture_clean', ts: Date.now() / 1000 },
    })
    const hintSpy = vi.spyOn(api, 'requestDeskHint').mockResolvedValue({
      action: 'ask_question',
      question: '第二问里哪两条线段构成直角三角形？',
      hint_level: 2,
      hints_used: 2,
      max_hints: 2,
      revision: 1,
      source: 'gemini_solver',
    })
    vi.spyOn(api, 'getDeskSession').mockResolvedValue(activeSession)

    render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )

    // 自动续接后直接展示题号与远程快门按钮
    await waitFor(() => {
      expect(screen.getByText('第 25 题')).toBeInTheDocument()
      expect(screen.getByText('📸 远程拍原题 (T0)')).toBeInTheDocument()
      expect(screen.getByText('回顾上次线索')).toBeInTheDocument()
    })

    // 点击远程拍原题
    fireEvent.click(screen.getByText('📸 远程拍原题 (T0)'))
    await waitFor(() => {
      expect(cmdSpy).toHaveBeenCalledWith('desk_live', 'capture_clean')
    })

    // 选中第(2)问并求助
    fireEvent.click(screen.getByText('第(2)问'))
    fireEvent.click(screen.getByText('试过了，再给一句'))
    await waitFor(() => {
      expect(hintSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          session_id: 'desk_live',
          student_note: '当前主要卡在第(2)问',
        })
      )
    })
  })

  it('T0 识题偏糊或失败时展示重拍提醒，并支持无剧透核对已识题干', async () => {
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
    vi.spyOn(api, 'getActiveDeskSession').mockResolvedValue({
      session: {
        session_id: 'desk_blur',
        experiment_mode: 'B_vision',
        sleep_guard_enabled: true,
        sleep_guard_hour: 22,
        sleep_guard_active: false,
        pair_code: null,
        pair_code_expires_in: 0,
        camera_connected: true,
        camera_client: 'web-iphone',
        paused: false,
        occluded: false,
        ended: false,
        problem: {
          problem_id: 'p_blur',
          label: '第 23 题',
          preset: 'challenge',
          early_min: 6,
          late_min: 14,
          effective_late_min: 14,
          elapsed_sec: 30,
          has_clean_frame: true,
          draft_frame_count: 0,
          draft_revision: 1,
          blueprint_status: 'failed',
          problem_extract: {
            topic_tag: '圆与切线',
            difficulty_tier: 'challenge',
            problem_text: '已知圆 O 半径为 5，求证 AB 为切线。',
            given_conditions: ['圆 O 半径为 5'],
            target_question: '求证 AB 为切线',
            condition_regions: [],
            legible: false,
          },
          hints_given: [],
          hints_used: 0,
          max_hints: 2,
          misread_count: 0,
          pending_invite: null,
          late_reminded: false,
        },
      },
    })

    render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByText('⚠️ 原题偏糊或被遮挡 · 建议重拍')).toBeInTheDocument()
      expect(screen.getByText('核对已识题干')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByText('核对已识题干'))
    await waitFor(() => {
      expect(screen.getByText('已知圆 O 半径为 5，求证 AB 为切线。')).toBeInTheDocument()
      expect(screen.getByText('拍歪了，远程重拍原题')).toBeInTheDocument()
    })
  })

  it('开题前支持在 iPad 远程取景校准与调节头顶 iPhone 变焦和旋转', async () => {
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

    const readySession = {
      session_id: 'desk_calib',
      experiment_mode: 'B_vision' as const,
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: null,
      pair_code_expires_in: 0,
      camera_connected: true,
      camera_client: 'web-iphone',
      camera_settings: { zoom: 1 as const, rotation: 0 as const, dim_screen: false },
      has_preview_frame: true,
      preview_revision: 1,
      paused: false,
      occluded: false,
      ended: false,
      problem: null,
    }
    vi.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: readySession })
    const settingsSpy = vi.spyOn(api, 'updateDeskCameraSettings').mockResolvedValue({
      ...readySession,
      camera_settings: { zoom: 1.5, rotation: 0, dim_screen: false },
    })
    const previewCmdSpy = vi.spyOn(api, 'sendDeskCameraCommand').mockResolvedValue({
      ok: true,
      command: { id: 'cmd_p1', action: 'capture_preview', ts: Date.now() / 1000 },
    })

    render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByText('🔭 看一眼取景')).toBeInTheDocument()
      expect(screen.getByAltText('摄像头实时取景校准')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByText('🔭 看一眼取景'))
    await waitFor(() => {
      expect(previewCmdSpy).toHaveBeenCalledWith('desk_calib', 'capture_preview')
    })

    fireEvent.click(screen.getByText('1.5×'))
    await waitFor(() => {
      expect(settingsSpy).toHaveBeenCalledWith('desk_calib', { zoom: 1.5, trigger_preview: true })
    })
  })

  it('Build 37: Web 观测台支持科学学科切换、USB/RTSP 接入指引、一键重试识题与不剧透核对解答', async () => {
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

    const waitingSess = {
      session_id: 'desk_web_37',
      experiment_mode: 'B_vision' as const,
      default_subject: '科学' as const,
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: 'HK89PQ',
      pair_code_expires_in: 600,
      camera_connected: false,
      camera_client: '',
      paused: false,
      occluded: false,
      ended: false,
      problem: null,
    }
    const failedSciProb = {
      problem_id: 'p_sci_37',
      label: '科学第 28 题',
      subject: '科学' as const,
      preset: 'standard' as const,
      early_min: 4,
      late_min: 10,
      effective_late_min: 10,
      elapsed_sec: 45,
      has_clean_frame: true,
      draft_frame_count: 1,
      draft_revision: 1,
      blueprint_status: 'failed' as const,
      problem_extract: null,
      hints_given: [],
      hints_used: 0,
      max_hints: 2,
      misread_count: 0,
      pending_invite: null,
      late_reminded: false,
    }

    vi.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: waitingSess })
    const startSpy = vi.spyOn(api, 'startDeskProblem').mockResolvedValue({
      ...waitingSess,
      problem: failedSciProb,
    })
    const retrySpy = vi.spyOn(api, 'retryDeskPresolve').mockResolvedValue({
      ok: true,
      state: {
        ...waitingSess,
        problem: { ...failedSciProb, blueprint_status: 'extracting' },
      },
    })
    const verifySpy = vi.spyOn(api, 'verifyDeskSolution').mockResolvedValue({
      verdict: 'minor_slip',
      feedback: '单位换算里 cm³ 到 m³ 少除了 10^6，复核一下第 2 行吧。',
      first_issue_line: '第 2 行单位换算',
      ts: 123456,
    })
    vi.spyOn(api, 'getDeskSession').mockResolvedValue({
      ...waitingSess,
      problem: { ...failedSciProb, blueprint_status: 'ready' },
    })

    render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByText('🔌 USB/RTSP 摄像头')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('🔌 USB/RTSP 摄像头'))
    expect(screen.getByText(/desk_cam_bridge\.py/)).toBeInTheDocument()

    fireEvent.click(screen.getByText('🔬 科学'))
    fireEvent.click(screen.getByText('开始这一题'))
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith(
        'desk_web_37',
        expect.objectContaining({ subject: '科学' })
      )
      expect(screen.getByText('🔄 重试识题')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByText('🔄 重试识题'))
    await waitFor(() => {
      expect(retrySpy).toHaveBeenCalledWith('desk_web_37')
    })

    fireEvent.click(screen.getByText('✓ 核对解答'))
    await waitFor(() => {
      expect(verifySpy).toHaveBeenCalledWith('desk_web_37')
      expect(screen.getByText(/第 2 行单位换算/)).toBeInTheDocument()
    })
  })

  it('Build 38: 零安装浏览器摄像头 DeskCamera 支持配对、抗反光曝光循环与远程设置同步', async () => {
    const pairSpy = vi.spyOn(api, 'pairDeskCamera').mockResolvedValue({
      session_id: 'desk_webcam_38',
      camera_token: 'tok_web_38',
      experiment_mode: 'B_vision',
      problem: null,
    })
    vi.spyOn(api, 'getDeskCameraStatus').mockResolvedValue({
      session_id: 'desk_webcam_38',
      paused: false,
      ended: false,
      experiment_mode: 'B_vision',
      problem: null,
      camera_settings: { zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: false },
      pending_command: null,
    })

    render(
      <MemoryRouter initialEntries={['/desk/camera']}>
        <DeskCamera />
      </MemoryRouter>
    )

    expect(screen.getByText('下一笔 · 摄像头观察眼')).toBeInTheDocument()
    fireEvent.change(screen.getByPlaceholderText('输入 6 位配对码'), { target: { value: 'AB78CD' } })
    fireEvent.click(screen.getByText('配对并开启俯拍'))

    await waitFor(() => {
      expect(pairSpy).toHaveBeenCalledWith('AB78CD', expect.stringMatching(/^web-/))
      expect(screen.getByText('☀️ 标准')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByText('☀️ 标准'))
    expect(screen.getByText('🌑 抗反光')).toBeInTheDocument()
  })
})
