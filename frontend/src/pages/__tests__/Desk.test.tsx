import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import Desk from '../Desk'
import ErrorBook from '../ErrorBook'
import Feynman from '../Feynman'
import CuratorBlock from '../../components/CuratorBlock'
import DeskWebLiveView from '../../components/DeskWebLiveView'
import DeskWebTranslatePanel from '../../components/DeskWebTranslatePanel'
import { ToastProvider } from '../../components/Toast'
import TutorCard from '../../components/TutorCard'
import DeskCamera from '../DeskCamera'
import { api } from '../../api'
import {
  chunkBinaryFrame,
  DeskFrameReassembler,
  toLanMjpegUrl,
} from '../../lib/deskWebRtc'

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

    fireEvent.click(screen.getByText(/进阶设置/))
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
      expect(screen.getByText('⚠️ 原题偏糊或方向不正 · 可旋转或重拍')).toBeInTheDocument()
      expect(screen.getByText('🔄 旋转原题')).toBeInTheDocument()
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

  it('Build 39: Web 观测台支持昨晚微复盘、周末微练与PDF导出、防呆胶囊、micro_check 及动态微板书', async () => {
    vi.spyOn(api, 'getDeskConfig').mockResolvedValue({
      vision_configured: true,
      vision_model: 'qwen4-max',
      solver_configured: true,
      solver_model: 'qwen4-max',
      hint_model: 'qwen4-max',
      solver_protocol: 'openai',
    })
    vi.spyOn(api, 'getDeskStats').mockResolvedValue({
      days: 14,
      overall: { count: 1, avg_duration_sec: 320, max_duration_sec: 320, avg_hints: 1, misread_total: 0, parked_count: 1, transfer_checked: 0, transfer_pass_rate: null },
      A_timer: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
      B_vision: { count: 1, avg_duration_sec: 320, max_duration_sec: 320, avg_hints: 1, misread_total: 0, parked_count: 1, transfer_checked: 0, transfer_pass_rate: null },
    })
    const yesterdaySpy = vi.spyOn(api, 'getDeskYesterdayReview').mockResolvedValue({
      total_pending: 1,
      fire_compressed_count: 2,
      items: [
        {
          id: 901,
          study_date: '2026-12-23',
          subject: '数学',
          problem_label: '第 21 题',
          topic_tag: '相似三角形',
          duration_sec: 320,
          hints_count: 1,
          parked: 1,
          park_note: '辅助线没连出来',
          stuck_reason_label: '辅助线卡壳',
          transfer_prompt: '盖住旧稿画出第一步平行线',
          transfer_status: 'pending',
          saved_mistake_id: 55,
        },
      ],
    })
    vi.spyOn(api, 'listDeskLogs').mockResolvedValue([
      {
        id: 901,
        study_date: '2026-12-23',
        subject: '数学',
        experiment_mode: 'B_vision',
        problem_label: '第 21 题',
        topic_tag: '相似三角形',
        duration_sec: 320,
        hints_count: 1,
        misread_count: 0,
        parked: 1,
        park_note: '辅助线没连出来',
        transfer_prompt: '盖住旧稿画出第一步平行线',
        transfer_status: 'pending',
        saved_mistake_id: 55,
        created_at: '2026-12-23 20:00:00',
      },
    ])
    const transferSpy = vi.spyOn(api, 'updateDeskTransfer').mockResolvedValue({
      ok: true,
      id: 901,
      transfer_status: 'step1_ok',
    })
    const drillSpy = vi.spyOn(api, 'getDeskWeekendDrill').mockResolvedValue({
      focus_reason: 'aux_line',
      focus_label: '辅助线卡壳',
      source_count: 3,
      drills: [
        {
          title: '中位线变式',
          topic_tag: '相似三角形',
          stuck_reason_label: '辅助线卡壳',
          problem_text: '在 \\triangle ABC 中取中点 D',
          first_step_goal: '先标出平行关系',
          self_check_clue: '观察 \\frac{1}{2} 比例',
        },
      ],
    })
    const slipSession = {
      session_id: 'desk_web_39',
      experiment_mode: 'B_vision' as const,
      default_subject: '数学' as const,
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: null,
      pair_code_expires_in: 0,
      camera_connected: true,
      camera_client: 'ios',
      camera_last_seen_age_sec: 2,
      paused: false,
      occluded: false,
      ended: false,
      problem: {
        problem_id: 'p_39',
        label: '第 22 题',
        subject: '数学' as const,
        preset: 'standard' as const,
        early_min: 4,
        late_min: 10,
        effective_late_min: 10,
        elapsed_sec: 120,
        has_clean_frame: true,
        draft_frame_count: 1,
        draft_revision: 3,
        blueprint_status: 'ready' as const,
        problem_extract: null,
        hints_given: [],
        hints_used: 0,
        max_hints: 2,
        misread_count: 0,
        pending_invite: null,
        slip_alert: {
          id: 'slip_1',
          line_ref: '第 2 行',
          message: '符号疑似抄反，检查一下正负号',
          focus_bbox: [0.1, 0.2, 0.6, 0.35] as [number, number, number, number],
          revision: 3,
          created_at: 1000,
        },
        late_reminded: false,
      },
    }
    const dismissSlipSpy = vi.spyOn(api, 'dismissDeskSlipAlert').mockResolvedValue({
      ...slipSession,
      problem: { ...slipSession.problem, slip_alert: null },
    })
    const hintSpy = vi
      .spyOn(api, 'requestDeskHint')
      .mockResolvedValueOnce({
        action: 'micro_check',
        question: '这两条三角形是什么关系？',
        micro_check: {
          prompt: '先判断：这两组角相等能推出什么？',
          options: ['两个三角形相似', '两条直线平行'],
        },
        hints_used: 0,
        max_hints: 2,
      })
      .mockResolvedValueOnce({
        action: 'ask_question',
        question: '试试写出对应边比例？',
        hint_level: 1,
        hints_used: 1,
        max_hints: 2,
        micro_board: {
          title: '相似比例提示',
          viewBox: '0 0 240 160',
          steps: [
            { caption: '先看第一组等角', elements: [{ type: 'line', x1: 20, y1: 120, x2: 180, y2: 120, tone: 'focus' }] },
            { caption: '再标出对应边', elements: [{ type: 'point', cx: 100, cy: 50, label: 'A', tone: 'highlight' }] },
          ],
        },
      })
    const activeSpy = vi.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: null })
    vi.spyOn(api, 'getDeskSession').mockResolvedValue(slipSession)

    const { unmount } = render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(yesterdaySpy).toHaveBeenCalled()
      expect(screen.getByText(/昨晚 2 分钟微复盘/)).toBeInTheDocument()
      expect(screen.getByText(/FIRe 已合并免练 2 道/)).toBeInTheDocument()
    })

    const pdfLink = screen.getByText('🖨️ 导出 A4 纯净错题卷 PDF').closest('a')
    expect(pdfLink?.getAttribute('href')).toContain('/api/desk/printable-worksheet.pdf')

    fireEvent.click(screen.getByText('🎯 生成周末第一步微练'))
    await waitFor(() => {
      expect(drillSpy).toHaveBeenCalledWith(14, 'all')
      expect(screen.getByText(/中位线变式/)).toBeInTheDocument()
    })

    fireEvent.click(screen.getAllByText('第一步独立 ✓')[0])
    await waitFor(() => {
      expect(transferSpy).toHaveBeenCalledWith(901, 'step1_ok')
    })

    unmount()

    activeSpy.mockResolvedValue({ session: slipSession })
    render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByText(/符号疑似抄反/)).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('知道了'))
    await waitFor(() => {
      expect(dismissSlipSpy).toHaveBeenCalledWith('desk_web_39')
    })

    fireEvent.click(screen.getByText('我需要提示'))
    await waitFor(() => {
      expect(screen.getByText(/两个三角形相似/)).toBeInTheDocument()
    })

    fireEvent.click(screen.getByText(/两个三角形相似/))
    await waitFor(() => {
      expect(hintSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ micro_check_choice: '两个三角形相似' })
      )
      expect(screen.getByText(/动态示意微板书 · 相似比例提示/)).toBeInTheDocument()
      expect(screen.getByText('先看第一组等角')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByText('下一步 →'))
    expect(screen.getByText('再标出对应边')).toBeInTheDocument()
  })

  it('Build 40: Web 支持整页自动切题地图切换与家长零监控近晚轻复盘/前置根基周报', async () => {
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
    const sheetSession = {
      session_id: 'desk_web_40',
      experiment_mode: 'B_vision' as const,
      default_subject: '数学' as const,
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: 'ZX99CV',
      pair_code_expires_in: 600,
      camera_connected: true,
      camera_client: 'usb-bridge',
      camera_last_seen_age_sec: 1,
      has_sheet_frame: true,
      sheet_revision: 2,
      sheet_items: [
        {
          id: 'sheet_18',
          label: '第 18 题',
          title: '二次函数顶点最值',
          kind: 'hard' as const,
          est_min: 10,
          subject: '数学' as const,
          topic_tag: '二次函数',
          sheet_bbox: [0.05, 0.1, 0.9, 0.45] as [number, number, number, number],
          status: 'pending' as const,
        },
        {
          id: 'sheet_19',
          label: '第 19 题',
          title: '相似三角形比例',
          kind: 'base' as const,
          est_min: 5,
          subject: '数学' as const,
          topic_tag: '相似',
          sheet_bbox: [0.05, 0.5, 0.9, 0.9] as [number, number, number, number],
          status: 'done' as const,
        },
      ],
      paused: false,
      occluded: false,
      ended: false,
      problem: null,
    }
    vi.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: sheetSession })
    const selectSpy = vi.spyOn(api, 'selectDeskSheetProblem').mockResolvedValue({
      ok: true,
      problem_id: 'p_18',
      revision: 1,
      state: {
        ...sheetSession,
        problem: {
          problem_id: 'p_18',
          label: '第 18 题',
          subject: '数学' as const,
          preset: 'challenge' as const,
          early_min: 6,
          late_min: 14,
          effective_late_min: 14,
          elapsed_sec: 0,
          has_clean_frame: true,
          draft_frame_count: 0,
          draft_revision: 0,
          blueprint_status: 'solving' as const,
          problem_extract: null,
          hints_given: [],
          hints_used: 0,
          max_hints: 2,
          misread_count: 0,
          pending_invite: null,
          late_reminded: false,
        },
      },
    })

    const { unmount } = render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByText('打开整页题图（2 题）')).toBeInTheDocument()
      expect(screen.getByText('本页切题：')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByText('打开整页题图（2 题）'))
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: '整页自动切题地图' })).toBeInTheDocument()
    })

    fireEvent.click(screen.getByText('二次函数顶点最值'))
    await waitFor(() => {
      expect(selectSpy).toHaveBeenCalledWith(
        'desk_web_40',
        expect.objectContaining({ item_id: 'sheet_18', label: '第 18 题' })
      )
    })
    unmount()

    // 家长视角：零监控周报 + 近晚轻复盘 + 跨年级前置根基
    mockUseAuth.mockReturnValue({
      user: { id: 2, username: 'dad', display_name: '爸爸', role: 'parent', student_id: 1 },
    })
    vi.spyOn(api, 'getDeskParentWeeklySummary').mockResolvedValue({
      period_days: 7,
      active_days: 3,
      total_problems: 6,
      avg_finish_time: '21:40',
      finish_delta_min: 15,
      transfer_pass_rate: 0.75,
      smart_stop_count: 2,
      recent_nights: [
        {
          study_date: '2026-12-23',
          problems_count: 2,
          finish_time: '22:12',
          longest_min: 11,
          smart_stop_count: 1,
          sleep_guard_hit: true,
        },
      ],
      top_prereq_gaps: [
        {
          node_id: 'm8_completing_square',
          name: '配方法',
          grade: '初二',
          category: 'algebra',
          affected_topics: ['二次函数'],
          remediation_tip: '周末花 5 分钟复习完全平方常数项补半平方。',
        },
      ],
      sentences: ['本周收笔提前了 15 分钟。', '有 2 次主动止损。', '继续保持节奏。'],
      privacy_note: '不含草稿、原题内容与逐分钟轨迹。',
    })

    render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByText('近晚轻复盘节奏')).toBeInTheDocument()
      expect(screen.getByText(/12-23/)).toBeInTheDocument()
      expect(screen.getByText('🌙 22:00 后')).toBeInTheDocument()
      expect(screen.getByText(/初二·配方法/)).toBeInTheDocument()
    })
  })

  it('Build 41: Web 支持今晚防熬夜节奏编排与收笔 FIRe 小结 1 键直达下一题', async () => {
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
    const basePlan = {
      study_date: '2026-12-24',
      target_finish_time: '22:30',
      items: [
        {
          id: 'pl_1',
          title: '第 22 题几何综合',
          kind: 'hard' as const,
          subject: '数学' as const,
          est_min: 12,
          status: 'pending' as const,
        },
        {
          id: 'pl_2',
          title: '酸碱盐计算题',
          kind: 'hard' as const,
          subject: '科学' as const,
          est_min: 10,
          status: 'pending' as const,
        },
      ],
    }
    const basePacing = {
      total_count: 2,
      done_count: 0,
      parked_count: 0,
      remaining_count: 2,
      remaining_est_min: 22,
      remaining_hard_count: 2,
      remaining_base_count: 0,
      target_finish_time: '22:30',
      projected_finish_time: '21:55',
      buffer_min: 35,
      recommended_hard_budget_min: 12,
      needs_easy_first_sort: false,
      tone: 'ahead' as const,
      message: '按当前节奏预计 21:55 就能稳稳收笔。',
    }
    vi.spyOn(api, 'getDeskEveningPlan').mockResolvedValue({
      study_date: '2026-12-24',
      plan: basePlan,
      pacing: basePacing,
    })
    const waitingSess = {
      session_id: 'desk_web_41',
      experiment_mode: 'B_vision' as const,
      default_subject: '数学' as const,
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: 'PL41AB',
      pair_code_expires_in: 600,
      camera_connected: true,
      camera_client: 'usb-bridge',
      camera_last_seen_age_sec: 1,
      paused: false,
      occluded: false,
      ended: false,
      problem: null,
    }
    const startedSess = {
      ...waitingSess,
      problem: {
        problem_id: 'p_41_1',
        label: '第 22 题几何综合',
        subject: '数学' as const,
        preset: 'challenge' as const,
        early_min: 6,
        late_min: 14,
        effective_late_min: 14,
        elapsed_sec: 180,
        has_clean_frame: true,
        draft_frame_count: 0,
        draft_revision: 0,
        blueprint_status: 'ready' as const,
        problem_extract: null,
        hints_given: [],
        hints_used: 0,
        max_hints: 2,
        misread_count: 0,
        pending_invite: null,
        late_reminded: false,
      },
    }
    vi.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: waitingSess })
    vi.spyOn(api, 'getDeskSession').mockResolvedValue(waitingSess)
    const startSpy = vi
      .spyOn(api, 'startDeskProblem')
      .mockResolvedValueOnce(startedSess)
      .mockResolvedValueOnce({
        ...waitingSess,
        problem: { ...startedSess.problem, problem_id: 'p_41_2', label: '酸碱盐计算题', subject: '科学' as const },
      })
    const finishSpy = vi.spyOn(api, 'finishDeskProblem').mockResolvedValue({
      ok: true,
      log_id: 701,
      saved_mistake_id: null,
      evening_plan: {
        ...basePlan,
        items: [{ ...basePlan.items[0], status: 'done' as const }, basePlan.items[1]],
      },
      evening_pacing: { ...basePacing, done_count: 1, remaining_count: 1 },
      knowledge_node: {
        id: 'm9_sim',
        name: '相似三角形综合',
        grade: '初三',
        category: 'geometry',
        prereqs: [],
      },
      fire_outcome: {
        node_id: 'm9_sim',
        node_name: '相似三角形综合',
        credited_prereqs: [
          { id: 'm8_para', name: '平行线分线段', grade: '初二', credit: 0.6, interval_days: 7 },
        ],
        compressed_review_count: 2,
      },
      summary: {
        problem_label: '第 22 题几何综合',
        subject: '数学',
        topic_tag: '相似三角形',
        duration_sec: 180,
        hints_count: 0,
        misread_count: 0,
        parked: false,
        park_note: '',
        transfer_prompt: '',
      },
    })

    render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByText(/今晚防熬夜节奏编排/)).toBeInTheDocument()
      expect(screen.getByText('按当前节奏预计 21:55 就能稳稳收笔。')).toBeInTheDocument()
    })

    fireEvent.click(screen.getAllByText('上灯杆')[0])
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith(
        'desk_web_41',
        expect.objectContaining({ plan_item_id: 'pl_1', label: '第 22 题几何综合' })
      )
    })

    fireEvent.click(screen.getByText('写完了'))
    await waitFor(() => {
      expect(finishSpy).toHaveBeenCalled()
      expect(screen.getByText(/收笔利落：第 22 题几何综合/)).toBeInTheDocument()
      expect(screen.getByText(/已为复盘减负 2 道旧题/)).toBeInTheDocument()
      expect(screen.getByText('➡️ 继续下一项：酸碱盐计算题')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByText('➡️ 继续下一项：酸碱盐计算题'))
    await waitFor(() => {
      expect(startSpy).toHaveBeenLastCalledWith(
        'desk_web_41',
        expect.objectContaining({ plan_item_id: 'pl_2', subject: '科学' })
      )
    })
  })

  it('Build 42: 支持拍作业清单导入、固定书桌机位解绑与活跃提示单句一键朗读', async () => {
    const speakMock = vi.fn()
    const cancelMock = vi.fn()
    const origSynth = window.speechSynthesis
    const origUtterance = (window as any).SpeechSynthesisUtterance
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: { speak: speakMock, cancel: cancelMock },
    })
    ;(window as any).SpeechSynthesisUtterance = function (this: any, text: string) {
      this.text = text
      this.lang = ''
      this.rate = 1
      this.pitch = 1
    }

    try {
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
      vi.spyOn(api, 'getDeskYesterdayReview').mockResolvedValue({
        total_pending: 0,
        fire_compressed_count: 0,
        items: [],
      })

      const existingPlan = {
        study_date: '2026-12-24',
        target_finish_time: '22:15',
        items: [
          {
            id: 'ex_1',
            title: '数学基础卷第1-10题',
            kind: 'base' as const,
            subject: '数学' as const,
            est_min: 15,
            status: 'pending' as const,
          },
        ],
      }
      const basePacing = {
        total_count: 1,
        done_count: 0,
        parked_count: 0,
        remaining_count: 1,
        remaining_est_min: 15,
        remaining_hard_count: 0,
        remaining_base_count: 1,
        target_finish_time: '22:15',
        projected_finish_time: '21:30',
        buffer_min: 45,
        recommended_hard_budget_min: 12,
        needs_easy_first_sort: false,
        tone: 'on_track' as const,
        message: '节奏正好',
      }
      vi.spyOn(api, 'getDeskEveningPlan').mockResolvedValue({
        study_date: '2026-12-24',
        plan: existingPlan,
        pacing: basePacing,
      })

      const parsePhotoSpy = vi.spyOn(api, 'parseDeskEveningPlanPhoto').mockResolvedValue({
        items: [
          {
            id: '',
            title: '数学基础卷第1-10题',
            kind: 'base',
            subject: '数学',
            est_min: 15,
            status: 'pending',
          },
          {
            id: '',
            title: '科学浮力压轴第28题',
            kind: 'hard',
            subject: '科学',
            est_min: 12,
            status: 'pending',
          },
        ],
      })
      const savePlanSpy = vi.spyOn(api, 'saveDeskEveningPlan').mockResolvedValue({
        study_date: '2026-12-24',
        plan: {
          ...existingPlan,
          items: [
            existingPlan.items[0],
            {
              id: 'photo_new_1',
              title: '科学浮力压轴第28题',
              kind: 'hard',
              subject: '科学',
              est_min: 12,
              status: 'pending',
            },
          ],
        },
        pacing: { ...basePacing, total_count: 2, remaining_count: 2 },
      })

      const listCamSpy = vi.spyOn(api, 'listDeskTrustedCameras').mockResolvedValue([
        {
          id: 42,
          device_name: '书房树莓派俯拍眼',
          client_type: 'usb-bridge',
          created_at: '2026-12-24T12:00:00Z',
          last_seen_at: '2026-12-24T13:00:00Z',
        },
      ])
      const revokeCamSpy = vi.spyOn(api, 'revokeDeskTrustedCamera').mockResolvedValue({
        ok: true,
        id: 42,
      })

      const waitingSess = {
        session_id: 'desk_web_42',
        experiment_mode: 'B_vision' as const,
        default_subject: '数学' as const,
        sleep_guard_enabled: true,
        sleep_guard_hour: 22,
        sleep_guard_active: false,
        pair_code: 'XY42ZT',
        pair_code_expires_in: 600,
        camera_connected: false,
        camera_client: '',
        paused: false,
        occluded: false,
        ended: false,
        problem: null,
      }
      const activeSess = {
        ...waitingSess,
        problem: {
          problem_id: 'p_42_1',
          label: '第 28 题',
          subject: '科学' as const,
          preset: 'challenge' as const,
          early_min: 6,
          late_min: 14,
          effective_late_min: 14,
          elapsed_sec: 90,
          has_clean_frame: true,
          draft_frame_count: 1,
          draft_revision: 1,
          blueprint_status: 'ready' as const,
          problem_extract: null,
          hints_given: [],
          hints_used: 0,
          max_hints: 2,
          misread_count: 0,
          pending_invite: null,
          late_reminded: false,
        },
      }
      vi.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: waitingSess })
      vi.spyOn(api, 'getDeskSession').mockResolvedValueOnce(waitingSess).mockResolvedValue(activeSess)
      vi.spyOn(api, 'startDeskProblem').mockResolvedValue(activeSess)
      vi.spyOn(api, 'requestDeskHint').mockResolvedValue({
        action: 'ask_question',
        question: '先比较排开水的重力，单位统一了吗？',
        hint_level: 1,
        hints_used: 1,
        max_hints: 2,
        revision: 1,
      })

      render(
        <MemoryRouter>
          <Desk />
        </MemoryRouter>
      )

      await waitFor(() => {
        expect(listCamSpy).toHaveBeenCalled()
        expect(screen.getByText('书房树莓派俯拍眼')).toBeInTheDocument()
        expect(screen.getByText('📸 拍作业清单')).toBeInTheDocument()
      })

      // 1) 上传作业清单照片 -> 去重合并 -> 保存
      const input = screen.getByTestId('evening-plan-photo-input') as HTMLInputElement
      const imgFile = new File(['fake-jpg'], 'homework.jpg', { type: 'image/jpeg' })
      fireEvent.change(input, { target: { files: [imgFile] } })
      await waitFor(() => {
        expect(parsePhotoSpy).toHaveBeenCalled()
        expect(savePlanSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            target_finish_time: '22:15',
            items: expect.arrayContaining([
              expect.objectContaining({ title: '数学基础卷第1-10题' }),
              expect.objectContaining({ title: '科学浮力压轴第28题', subject: '科学' }),
            ]),
          })
        )
        expect(screen.getByText('科学浮力压轴第28题')).toBeInTheDocument()
      })

      // 2) 解绑固定书桌机位
      fireEvent.click(screen.getByText('解绑'))
      await waitFor(() => {
        expect(revokeCamSpy).toHaveBeenCalledWith(42)
        expect(screen.queryByText('书房树莓派俯拍眼')).not.toBeInTheDocument()
      })

      // 3) 开题拿到提示 -> 点击单句一键朗读
      fireEvent.click(screen.getByText('开始这一题'))
      await waitFor(() => {
        expect(screen.getByText('我需要提示')).toBeInTheDocument()
      })
      fireEvent.click(screen.getByText('我需要提示'))
      await waitFor(() => {
        expect(screen.getByText('🔊 听这句')).toBeInTheDocument()
      })
      fireEvent.click(screen.getByText('🔊 听这句'))
      expect(speakMock).toHaveBeenCalled()
      expect(speakMock.mock.calls[0][0].text).toContain('先比较排开水的重力')
    } finally {
      Object.defineProperty(window, 'speechSynthesis', {
        configurable: true,
        value: origSynth,
      })
      ;(window as any).SpeechSynthesisUtterance = origUtterance
    }
  })

  it('Build 44: Web 观测台开会话与刷新配对码具备并发防连点互斥锁', async () => {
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
    vi.spyOn(api, 'getDeskYesterdayReview').mockResolvedValue({
      total_pending: 0,
      fire_compressed_count: 0,
      items: [],
    })
    vi.spyOn(api, 'getDeskEveningPlan').mockResolvedValue({
      study_date: '2026-12-26',
      plan: null,
      pacing: {
        total_count: 0,
        done_count: 0,
        parked_count: 0,
        remaining_count: 0,
        remaining_est_min: 0,
        remaining_hard_count: 0,
        remaining_base_count: 0,
        target_finish_time: '22:30',
        projected_finish_time: '22:00',
        buffer_min: 30,
        recommended_hard_budget_min: 12,
        needs_easy_first_sort: false,
        tone: 'empty',
        message: '',
      },
    })
    vi.spyOn(api, 'listDeskTrustedCameras').mockResolvedValue([])

    const createdSess = {
      session_id: 'desk_web_44',
      experiment_mode: 'A_timer' as const,
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: 'AA44BB',
      pair_code_expires_in: 600,
      camera_connected: false,
      camera_client: '',
      paused: false,
      occluded: false,
      ended: false,
      problem: null,
    }
    let resolveCreate!: (s: typeof createdSess) => void
    const createSpy = vi.spyOn(api, 'createDeskSession').mockImplementation(
      () => new Promise((resolve) => { resolveCreate = resolve })
    )
    let resolveRefresh!: (s: typeof createdSess) => void
    const refreshSpy = vi.spyOn(api, 'refreshDeskPairCode').mockImplementation(
      () => new Promise((resolve) => { resolveRefresh = resolve })
    )

    render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByText('生成摄像头配对码')).toBeInTheDocument()
    })

    const openBtn = screen.getByText('生成摄像头配对码')
    fireEvent.click(openBtn)
    fireEvent.click(openBtn)
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(screen.getByText('正在生成配对码…')).toBeDisabled()

    resolveCreate(createdSess)
    await waitFor(() => {
      expect(screen.getByText('AA44BB')).toBeInTheDocument()
    })

    const refreshBtn = screen.getByText('刷新')
    fireEvent.click(refreshBtn)
    fireEvent.click(refreshBtn)
    expect(refreshSpy).toHaveBeenCalledTimes(1)
    expect(screen.getByText('刷新中…')).toBeDisabled()

    resolveRefresh({ ...createdSess, pair_code: 'CC44DD' })
    await waitFor(() => {
      expect(screen.getByText('CC44DD')).toBeInTheDocument()
    })
  })

  it('Build 48: 昨晚复盘为空时展示错题本待攻克一键重做，并在题干抽屉支持点图框选单题重识', async () => {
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
    vi.spyOn(api, 'getDeskYesterdayReview').mockResolvedValue({
      total_pending: 0,
      fire_compressed_count: 0,
      items: [],
      errorbook_suggestions: [
        {
          mistake_id: 88,
          subject: '科学',
          title: '滑轮组机械效率压轴题',
          reason: '未计入动滑轮重力',
        },
      ],
    })
    vi.spyOn(api, 'getDeskEveningPlan').mockResolvedValue({
      study_date: '2026-12-28',
      plan: null,
      pacing: {
        total_count: 0,
        done_count: 0,
        parked_count: 0,
        remaining_count: 0,
        remaining_est_min: 0,
        remaining_hard_count: 0,
        remaining_base_count: 0,
        target_finish_time: '22:30',
        projected_finish_time: '22:00',
        buffer_min: 30,
        recommended_hard_budget_min: 12,
        needs_easy_first_sort: false,
        tone: 'empty',
        message: '',
      },
    })
    vi.spyOn(api, 'listDeskTrustedCameras').mockResolvedValue([])

    const baseSess = {
      session_id: 'desk_web_48',
      experiment_mode: 'B_vision' as const,
      default_subject: '科学' as const,
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: 'EB48XY',
      pair_code_expires_in: 600,
      camera_connected: false,
      camera_client: '',
      paused: false,
      occluded: false,
      ended: false,
      problem: null,
    }
    const redoSess = {
      ...baseSess,
      problem: {
        problem_id: 'p_eb_88',
        label: '错题重做 · 滑轮组',
        subject: '科学' as const,
        preset: 'standard' as const,
        early_min: 5,
        late_min: 10,
        effective_late_min: 10,
        elapsed_sec: 12,
        has_clean_frame: true,
        clean_revision: 1,
        draft_frame_count: 0,
        draft_revision: 0,
        blueprint_status: 'solving' as const,
        problem_extract: {
          topic_tag: '滑轮组机械效率',
          difficulty_tier: 'medium',
          problem_text: '如图所示滑轮组提起 300N 重物',
          given_conditions: ['G=300N'],
          target_question: '求机械效率',
          condition_regions: [],
          legible: true,
        },
        hints_given: [],
        hints_used: 0,
        max_hints: 1,
        redo_mode: 'fading_1' as const,
        misread_count: 0,
        pending_invite: null,
        late_reminded: false,
      },
    }

    vi.spyOn(api, 'createDeskSession').mockResolvedValue(baseSess)
    const startMistakeSpy = vi
      .spyOn(api, 'startDeskProblemFromMistake')
      .mockResolvedValue(redoSess)
    const cropSpy = vi
      .spyOn(api, 'cropDeskCleanFrame')
      .mockResolvedValue({
        ok: true,
        problem_id: 'p_eb_88',
        revision: 2,
        clean_revision: 2,
        blueprint_status: 'extracting',
      })
    vi.spyOn(api, 'getDeskSession').mockResolvedValue(redoSess)

    render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByText(/错题本待攻克/)).toBeInTheDocument()
      expect(screen.getByText('滑轮组机械效率压轴题')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByText('上灯杆重做'))
    await waitFor(() => {
      expect(startMistakeSpy).toHaveBeenCalledWith('desk_web_48', {
        mistake_id: 88,
        redo_mode: 'fading_1',
        preset: 'standard',
      })
      expect(screen.getByText('✓ 题干已识 · 可随时求助')).toBeInTheDocument()
    })

    // 打开核对题干抽屉 -> 点击原题缩略图框选 -> 触发 cropDeskCleanFrame
    fireEvent.click(screen.getByText('核对已识题干'))
    const img = await screen.findByAltText('已定格原题预览')
    const wrapper = img.parentElement!
    Object.defineProperty(wrapper, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300 }),
    })
    fireEvent.click(wrapper, { clientX: 200, clientY: 150 })
    const confirmCropBtn = await screen.findByText('✂️ 只裁出框中这题重识')
    fireEvent.click(confirmCropBtn)

    await waitFor(() => {
      expect(cropSpy).toHaveBeenCalledWith(
        'desk_web_48',
        expect.objectContaining({
          x1: expect.any(Number),
          y1: expect.any(Number),
          x2: expect.any(Number),
          y2: expect.any(Number),
        })
      )
    })
  })

  it('Build 49: 支持 /desk?redo_mistake=99&redo_mode=solo_0 深链直启并常驻展示无原图错题文字题干', async () => {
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
    vi.spyOn(api, 'getDeskYesterdayReview').mockResolvedValue({
      total_pending: 0,
      fire_compressed_count: 0,
      items: [],
    })
    vi.spyOn(api, 'getDeskEveningPlan').mockResolvedValue({
      study_date: '2026-12-28',
      plan: null,
      pacing: {
        total_count: 0,
        done_count: 0,
        parked_count: 0,
        remaining_count: 0,
        remaining_est_min: 0,
        remaining_hard_count: 0,
        remaining_base_count: 0,
        target_finish_time: '22:30',
        projected_finish_time: '22:00',
        buffer_min: 30,
        recommended_hard_budget_min: 12,
        needs_easy_first_sort: false,
        tone: 'empty',
        message: '',
      },
    })
    vi.spyOn(api, 'listDeskTrustedCameras').mockResolvedValue([])

    const baseSess = {
      session_id: 'desk_web_49',
      experiment_mode: 'B_vision' as const,
      default_subject: '数学' as const,
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: 'DL49AB',
      pair_code_expires_in: 600,
      camera_connected: false,
      camera_client: '',
      paused: false,
      occluded: false,
      ended: false,
      problem: null,
    }
    const textRedoSess = {
      ...baseSess,
      problem: {
        problem_id: 'p_text_99',
        label: '重做 · 二次函数最值',
        subject: '数学' as const,
        preset: 'standard' as const,
        early_min: 3,
        late_min: 6,
        effective_late_min: 6,
        elapsed_sec: 0,
        has_clean_frame: false,
        draft_frame_count: 0,
        draft_revision: 0,
        blueprint_status: 'solving' as const,
        problem_extract: {
          topic_tag: '二次函数最值',
          difficulty_tier: 'standard',
          problem_text: '当区间为 [m-3, 5] 时，函数最大值与最小值的差为 8，求 m。',
          given_conditions: [],
          target_question: '',
          condition_regions: [],
          legible: true,
        },
        hints_given: [],
        hints_used: 0,
        max_hints: 0,
        redo_mode: 'solo_0' as const,
        misread_count: 0,
        pending_invite: null,
        late_reminded: false,
      },
    }

    vi.spyOn(api, 'createDeskSession').mockResolvedValue(baseSess)
    const startSpy = vi
      .spyOn(api, 'startDeskProblemFromMistake')
      .mockResolvedValue(textRedoSess)

    render(
      <MemoryRouter initialEntries={['/desk?redo_mistake=99&redo_mode=solo_0']}>
        <Desk />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith('desk_web_49', {
        mistake_id: 99,
        redo_mode: 'solo_0',
        preset: 'standard',
      })
      // 无需打开隐藏抽屉，直接在主舞台看到无原图错题文字题干
      expect(screen.getByText(/本次重做错题/)).toBeInTheDocument()
      expect(screen.getByText(/函数最大值与最小值的差为 8/)).toBeInTheDocument()
    })
  })

  it('Build 50: Web DeskWebLiveView 支持一键大窗切换，CuratorBlock 错题推荐直跳上灯杆重做与讲给 AI', async () => {
    vi.spyOn(api, 'getDeskLiveFrameMeta').mockResolvedValue({
      has_live_frame: true,
      live_revision: 3,
      live_view: true,
      camera_connected: true,
      paused: false,
      ended: false,
      rotation: 0,
    })

    const { unmount } = render(
      <DeskWebLiveView
        sessionId="sid_web_zoom"
        cameraConnected
        paused={false}
        cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: true }}
        onToggleLiveView={vi.fn()}
        onUpdateCameraSettings={vi.fn()}
      />
    )
    const expandBtn = screen.getByText('⤢ 大窗')
    fireEvent.click(expandBtn)
    expect(screen.getByText('⤡ 收小')).toBeInTheDocument()
    unmount()

    vi.spyOn(api, 'getCuratedToday').mockResolvedValue({
      date: '2026-12-28',
      items: [
        {
          id: 1543,
          kind: 'review_mistake',
          source_table: 'mistakes',
          source_id: 45,
          subject: '科学',
          title: '复习科学 · 金属阳离子',
          description: '判断反应顺序',
          rationale: '63天未碰',
          estimated_minutes: 5,
          priority: 1,
          status: 'pending',
          completed_at: null,
          created_at: '2026-12-28T01:00:00Z',
        },
      ],
    })
    const completeSpy = vi.spyOn(api, 'completeCuratedItem').mockResolvedValue({ ok: true })

    render(
      <MemoryRouter>
        <CuratorBlock />
      </MemoryRouter>
    )

    const redoBtn = await screen.findByText('🖋️ 上灯杆重做')
    expect(screen.getByText('🎓 讲给 AI')).toBeInTheDocument()
    fireEvent.click(redoBtn)
    // 不提前标完成，留待「下一笔」真正完成收笔时自动同步
    expect(completeSpy).not.toHaveBeenCalled()
  })

  it('Build 51: Web 费曼讲题页展示关联原题回顾卡，并在评估后提供去「下一笔」再做一遍回流入口', async () => {
    vi.spyOn(api, 'startFeynman').mockResolvedValue({
      session_id: 77,
      opening_question: '为什么一开始加 NaOH 没有立刻出现沉淀？',
      topic_seed: '反应顺序',
      max_turns: 4,
      source_context: {
        subject: '科学',
        question: '向 100g 混合溶液中滴加 NaOH 溶液，为什么沉淀不是从原点开始？',
        knowledge_point: '反应顺序',
        image_url: null,
      },
    })
    vi.spyOn(api, 'feynmanTurn').mockResolvedValue({
      session_id: 77,
      next_question: '我明白了！',
      finished: true,
      turn_count: 1,
      assessment: {
        understood: 'mechanical',
        weak_points: ['可以再说明离子反应的先后顺序'],
        confidence: 0.78,
        topic: '反应顺序',
      },
    })

    render(
      <MemoryRouter initialEntries={['/feynman?source_table=mistakes&source_id=45']}>
        <Feynman />
      </MemoryRouter>
    )

    expect(await screen.findByText(/要讲的原题 · 科学/)).toBeInTheDocument()
    expect(screen.getByText(/为什么沉淀不是从原点开始/)).toBeInTheDocument()

    // 点击破冰起手句并提交，结束后展示去「下一笔」再做一遍入口
    fireEvent.click(screen.getByText(/解题最关键的一步是/))
    fireEvent.click(screen.getByText('继续讲'))

    const deskRedoLink = await screen.findByText('🖋️ 去「下一笔」再做一遍')
    expect(deskRedoLink.getAttribute('href')).toBe('/desk?redo_mistake=45&redo_mode=fading_1')
  })

  it('Build 52: Web TutorCard 支持 navigate_to 跳转、练习集传 ?set=ID，并以中文可读列表渲染证据', async () => {
    function LocationProbe() {
      const loc = useLocation()
      return <div data-testid="loc-probe">{`${loc.pathname}${loc.search}`}</div>
    }

    const acceptSpy = vi.spyOn(api, 'acceptSuggestion').mockResolvedValueOnce({
      ok: true,
      action: { type: 'navigate', navigate_to: 'Mistakes' },
      result: {},
    } as any)

    const { unmount } = render(
      <MemoryRouter initialEntries={['/']}>
        <LocationProbe />
        <TutorCard
          suggestion={{
            id: 454,
            suggestion_id: 's_454',
            kind: 'subject_review',
            wording: '我注意到你最近科学化学式容易出错，想不想回看一题？',
            rationale: 'subject_review',
            evidence_refs: {
              subject: '科学',
              pattern_id: 'raw_internal_id',
              pattern_description: '化合价交叉法下标写反',
              occurrences: 4,
              avg_mastery: 0.25,
              evidence_mistake_ids: [42, 43],
            },
            accept_action: { type: 'navigate', navigate_to: 'Mistakes' },
            profile_version: 12,
            created_at: '2026-12-28T01:00:00Z',
          }}
          onResolved={vi.fn()}
        />
      </MemoryRouter>
    )

    expect(screen.getByText(/涉及学科：科学/)).toBeInTheDocument()
    expect(screen.getByText(/近期出现：4 次/)).toBeInTheDocument()
    expect(screen.getByText(/当前掌握度：约 25%/)).toBeInTheDocument()
    expect(screen.queryByText(/raw_internal_id/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByText('好, 我试试'))
    await waitFor(() => {
      expect(acceptSpy).toHaveBeenCalledWith(454)
      expect(screen.getByTestId('loc-probe').textContent).toBe('/mistakes')
    })
    unmount()

    vi.spyOn(api, 'acceptSuggestion').mockResolvedValueOnce({
      ok: true,
      action: { type: 'generate_practice', navigate_to: 'Practice' },
      result: { practice_set_id: 33 },
    } as any)

    render(
      <MemoryRouter initialEntries={['/']}>
        <LocationProbe />
        <TutorCard
          suggestion={{
            id: 455,
            suggestion_id: 's_455',
            kind: 'pattern_drill',
            wording: '练 3 道化合价交叉法？',
            rationale: 'pattern_drill',
            evidence_refs: { subject: '科学', occurrences: 3 },
            accept_action: { type: 'generate_practice', navigate_to: 'Practice' },
            profile_version: 12,
            created_at: '2026-12-28T01:00:00Z',
          }}
          onResolved={vi.fn()}
        />
      </MemoryRouter>
    )

    fireEvent.click(screen.getByText('好, 我试试'))
    await waitFor(() => {
      expect(screen.getByTestId('loc-probe').textContent).toBe('/practice?set=33')
    })
  })

  it('Build 53: TutorCard 放行站内相对路径跳转并拒绝协议相对外链，CuratorBlock 严格按结构化 subject 判定', async () => {
    function LocationProbe() {
      const loc = useLocation()
      return <div data-testid="loc-probe-53">{`${loc.pathname}${loc.search}`}</div>
    }

    vi.spyOn(api, 'acceptSuggestion').mockResolvedValueOnce({
      ok: true,
      action: { type: 'navigate', navigate_to: '/desk?redo_mistake=45' },
      result: {},
    } as any)

    const { unmount } = render(
      <MemoryRouter initialEntries={['/']}>
        <LocationProbe />
        <TutorCard
          suggestion={{
            id: 530,
            suggestion_id: 's_530',
            kind: 'knowledge_refresh',
            wording: '回看一道科学错题？',
            rationale: 'knowledge_refresh',
            evidence_refs: { subject: '科学' },
            accept_action: { type: 'navigate', navigate_to: '/desk?redo_mistake=45' },
            profile_version: 12,
            created_at: '2026-12-28T05:00:00Z',
          }}
          onResolved={vi.fn()}
        />
      </MemoryRouter>
    )

    fireEvent.click(screen.getByText('好, 我试试'))
    await waitFor(() => {
      expect(screen.getByTestId('loc-probe-53').textContent).toBe('/desk?redo_mistake=45')
    })
    unmount()

    // CuratorBlock: 即使标题含「数学」但 subject 缺失或为英语，也不展示「上灯杆重做」（fail-closed）
    vi.spyOn(api, 'getCuratedToday').mockResolvedValueOnce({
      date: '2026-12-28',
      items: [
        {
          id: 531,
          kind: 'review_mistake',
          source_table: 'mistakes',
          source_id: 91,
          subject: '英语',
          title: '复习英语 · 数学相关阅读词汇',
          description: '阅读理解',
          rationale: '巩固词汇',
          estimated_minutes: 5,
          priority: 1,
          status: 'pending',
          completed_at: null,
          created_at: '2026-12-28T05:00:00Z',
        },
      ],
    })

    render(
      <MemoryRouter>
        <CuratorBlock />
      </MemoryRouter>
    )

    expect(await screen.findByText('🎓 讲给 AI')).toBeInTheDocument()
    expect(screen.queryByText('🖋️ 上灯杆重做')).not.toBeInTheDocument()
  })

  it('Build 54: WebRTC 二进制 JPEG 分片重组器支持乱序重组、丢弃旧残帧与 LAN MJPEG URL 推导', () => {
    expect(toLanMjpegUrl('http://192.168.1.50:51234/frame.jpg?token=abc123')).toBe(
      'http://192.168.1.50:51234/stream.mjpeg?token=abc123'
    )
    expect(toLanMjpegUrl('https://edu.executor.life/frame.jpg?token=abc')).toBeNull()
    expect(toLanMjpegUrl(null)).toBeNull()

    const payload = new Uint8Array(35000)
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251
    const chunks = chunkBinaryFrame(10, payload, 16000)
    expect(chunks.length).toBe(3)

    const reassembler = new DeskFrameReassembler()
    const staleChunks = chunkBinaryFrame(9, new Uint8Array(20000), 16000)
    expect(reassembler.push(staleChunks[0])).toBeNull()
    expect(reassembler.push(chunks[2])).toBeNull()
    expect(reassembler.push(chunks[0])).toBeNull()
    const assembled = reassembler.push(chunks[1])
    expect(assembled).not.toBeNull()
    expect(assembled!.byteLength).toBe(payload.byteLength)
    expect(assembled![0]).toBe(payload[0])
    expect(assembled![payload.length - 1]).toBe(payload[payload.length - 1])

    expect(reassembler.push(staleChunks[1])).toBeNull()
  })

  it('Build 55: DeskWebTranslatePanel 支持实时画面翻译、中英/纯中文切换与本页追问', async () => {
    const trSpy = vi.spyOn(api, 'translateDeskSession').mockResolvedValue({
      status: 'ok',
      mode: 'paper',
      latency_ms: 1850,
      translation: {
        legible: true,
        detected_kind: 'paper',
        title: 'Scaling Laws',
        summary: '模型损失随计算量呈幂律下降。',
        paragraphs: [
          { en: 'Performance depends strongly on scale.', zh: '模型性能高度依赖规模。' },
        ],
        glossary: [
          { word: 'scale', phonetic: '/skeɪl/', meaning: '规模', note: '学术常用' },
        ],
        key_sentence: {
          en: 'Performance depends strongly on scale.',
          structure: '主谓宾简洁结构',
          zh: '该句意为性能强烈取决于规模。',
        },
        exam_tip: '',
      },
    })
    const askSpy = vi.spyOn(api, 'askDeskTranslation').mockResolvedValue({
      ok: true,
      answer: '这里的 scale 指参数量、数据量与算力的整体规模。',
      highlight_quote: 'depends strongly on scale',
      latency_ms: 920,
    })

    render(
      <DeskWebTranslatePanel
        sessionId="desk_tr_55"
        cameraConnected
        paused={false}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '⚙️ 模式/高清' }))
    fireEvent.click(screen.getByText('📄 论文精读'))
    fireEvent.click(screen.getByRole('button', { name: '📖 译当前画面' }))

    await waitFor(() => {
      expect(trSpy).toHaveBeenCalledWith(
        'desk_tr_55',
        expect.objectContaining({ mode: 'paper', auto: false })
      )
      expect(screen.getByText('模型性能高度依赖规模。')).toBeInTheDocument()
      expect(screen.getByText('scale')).toBeInTheDocument()
    })

    // 切纯中文模式隐藏段落英文原文（长难句区仍保留）
    fireEvent.click(screen.getByText('中英对照'))
    expect(screen.getByText('纯中文')).toBeInTheDocument()

    // 点击快捷追问芯片
    fireEvent.click(screen.getByText('提炼核心论点'))
    await waitFor(() => {
      expect(askSpy).toHaveBeenCalledWith(
        'desk_tr_55',
        '提炼核心论点',
        'paper',
        expect.objectContaining({ title: 'Scaling Laws' })
      )
      expect(screen.getByText(/参数量、数据量与算力/)).toBeInTheDocument()
    })
  })

  it('Build 55: DeskWebTranslatePanel 支持作业实时核对（手写选项/补充说明/展开答案与追问）', async () => {
    const checkSpy = vi.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      cropped: false,
      latency_ms: 1420,
      check: {
        legible: true,
        subject: '英语',
        overall_summary: '已核对第 1 题，你选的 B 有 1 处时态偏差。',
        items: [
          {
            question_ref: '第 1 题',
            question_summary: 'Where is Tom? He ___ to the library.',
            detected_answer: '手写 B',
            verdict: 'incorrect',
            feedback: 'B 表示去过已回来，但题干问他现在人在哪。',
            hint: '对比 has been to 和 has gone to 的含义。',
            correct_explanation: '正确答案选 C（has gone），表示去了还没回来。',
          },
        ],
      },
    })
    const askSpy = vi.spyOn(api, 'askDeskTranslation').mockResolvedValue({
      ok: true,
      answer: '因为题干问 Where is Tom，说明人不在现场，所以不能选 B。',
      latency_ms: 880,
    })

    render(
      <DeskWebTranslatePanel
        sessionId="desk_chk_55"
        cameraConnected
        paused={false}
      />
    )

    fireEvent.change(screen.getByPlaceholderText(/第一题我写了B/), {
      target: { value: '第一题我写了B' },
    })
    fireEvent.click(screen.getByRole('button', { name: '✅ 校验我的作答' }))

    await waitFor(() => {
      expect(checkSpy).toHaveBeenCalledWith(
        'desk_chk_55',
        expect.objectContaining({ studentNote: '第一题我写了B', source: 'live' })
      )
      expect(screen.getByText('❌ 有误')).toBeInTheDocument()
      expect(screen.getByText(/识别作答：手写 B/)).toBeInTheDocument()
      expect(screen.getByText(/对比 has been to 和 has gone to/)).toBeInTheDocument()
    })

    // 答案默认折叠，点击后展开完整解析
    expect(screen.queryByText(/正确答案选 C/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '👀 展开核对答案与解析' }))
    expect(screen.getByText(/正确答案选 C/)).toBeInTheDocument()

    // 紧接着追问这题
    fireEvent.change(screen.getByPlaceholderText(/为什么 B 不对/), {
      target: { value: '为什么 B 不对？' },
    })
    fireEvent.click(screen.getByRole('button', { name: '追问' }))
    await waitFor(() => {
      expect(askSpy).toHaveBeenCalledWith(
        'desk_chk_55',
        '为什么 B 不对？',
        'auto',
        expect.objectContaining({ title: '作业核对 · 英语' })
      )
      expect(screen.getByText(/说明人不在现场/)).toBeInTheDocument()
    })
  })

  it('Build 56: DeskWebTranslatePanel 支持写完自动检互斥开关与错题一键收入错题本', async () => {
    vi.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 1180,
      check: {
        legible: true,
        subject: '英语',
        overall_summary: '第 1 题作答有误。',
        items: [
          {
            question_ref: '第 1 题',
            question_summary: 'He ___ to Beijing twice.',
            detected_answer: '手写 B',
            verdict: 'incorrect',
            feedback: '应使用表示去过已回来的完成时短语。',
            hint: '对比 has been to 与 has gone to。',
            correct_explanation: '选 has been to。',
          },
        ],
      },
    })
    const saveMistakeSpy = vi.spyOn(api, 'saveDeskCheckMistake').mockResolvedValue({
      ok: true,
      mistake_id: 88,
      has_image: true,
    })

    render(
      <DeskWebTranslatePanel
        sessionId="desk_b56"
        cameraConnected
        paused={false}
      />
    )

    // 翻页自动译与写完自动检互斥切换
    fireEvent.click(screen.getByRole('button', { name: '🔄 翻页自动译' }))
    expect(screen.getByRole('button', { name: '🔄 翻页自动译 · 开' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '⚡ 写完自动检' }))
    expect(screen.getByRole('button', { name: '⚡ 写完自动检 · 开' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '🔄 翻页自动译' })).toBeInTheDocument()

    // 校验出有误项后可一键收入错题本
    fireEvent.click(screen.getByRole('button', { name: '✅ 校验我的作答' }))
    const saveBtn = await screen.findByRole('button', { name: '📌 收进错题本' })
    fireEvent.click(saveBtn)

    await waitFor(() => {
      expect(saveMistakeSpy).toHaveBeenCalledWith(
        'desk_b56',
        expect.objectContaining({
          subject: '英语',
          question_ref: '第 1 题',
          detected_answer: '手写 B',
          include_image: true,
        })
      )
      expect(screen.getByText('✓ 已收错题本 #88')).toBeInTheDocument()
    })
  })

  it('Build 57: Web 语音播报支持全局开关同步、开启即时试播与 Chrome/Safari cancel+speak 防吞音', async () => {
    const speakCalls: Array<{ text: string; lang: string }> = []
    let speakingFlag = false
    const mockCancel = vi.fn(() => {
      speakingFlag = false
    })
    const mockResume = vi.fn()
    const mockSpeak = vi.fn((utt: any) => {
      speakingFlag = true
      speakCalls.push({ text: utt.text, lang: utt.lang })
    })
    class MockUtterance {
      text: string
      lang = 'zh-CN'
      rate = 1
      volume = 1
      voice: any = null
      onend: any = null
      onerror: any = null
      constructor(t: string) {
        this.text = t
      }
    }
    const origSynth = window.speechSynthesis
    const origUtter = window.SpeechSynthesisUtterance
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: {
        get speaking() {
          return speakingFlag
        },
        pending: false,
        paused: true,
        cancel: mockCancel,
        resume: mockResume,
        speak: mockSpeak,
        getVoices: () => [{ lang: 'zh-CN', localService: true, name: 'Ting-Ting' }],
      },
    })
    Object.defineProperty(window, 'SpeechSynthesisUtterance', {
      configurable: true,
      value: MockUtterance,
    })

    try {
      const { getWebTtsEnabled, setWebTtsEnabled, speakDeskText } = await import('../../lib/deskSpeech')
      setWebTtsEnabled(false)

      vi.spyOn(api, 'checkDeskWork').mockResolvedValue({
        ok: true,
        status: 'ok',
        latency_ms: 900,
        check: {
          legible: true,
          subject: '英语',
          overall_summary: '第一题选 B 有误。',
          items: [
            {
              question_ref: '第 1 题',
              question_summary: 'He ___ to Beijing.',
              detected_answer: '手写 B',
              verdict: 'incorrect',
              feedback: '这里不能选 B。',
              hint: '注意区分 been 和 gone。',
              correct_explanation: '选 C。',
            },
          ],
        },
      })

      render(
        <DeskWebTranslatePanel
          sessionId="desk_tts_57"
          cameraConnected
          paused={false}
        />
      )

      // 点击开启面板播报 -> 同步持久化全局开关并立即试播确认
      fireEvent.click(screen.getByRole('button', { name: '🔇 朗读关' }))
      expect(getWebTtsEnabled()).toBe(true)
      expect(screen.getByRole('button', { name: '🔊 朗读开' })).toBeInTheDocument()
      expect(mockResume).toHaveBeenCalled()
      expect(speakCalls.some((c) => c.text.includes('语音播报已开启'))).toBe(true)

      // 正在朗读时再次触发 speakDeskText -> 先 cancel 再延迟入队，不丢弃新朗读
      vi.useFakeTimers()
      speakDeskText('新的中文反馈')
      expect(mockCancel).toHaveBeenCalled()
      vi.advanceTimersByTime(60)
      expect(speakCalls.some((c) => c.text.includes('新的中文反馈'))).toBe(true)
      vi.useRealTimers()
    } finally {
      Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: origSynth })
      Object.defineProperty(window, 'SpeechSynthesisUtterance', { configurable: true, value: origUtter })
    }
  })

  it('Build 58: DeskWebTranslatePanel 支持术语卡 +⭐ 收藏生词本、遮挡自测与翻页历史 0ms 秒回看', async () => {
    const trSpy = vi
      .spyOn(api, 'translateDeskSession')
      .mockResolvedValueOnce({
        status: 'ok',
        mode: 'paper',
        latency_ms: 1100,
        translation: {
          legible: true,
          detected_kind: 'paper',
          title: 'PageOne',
          summary: '第一页讲注意力机制。',
          paragraphs: [{ en: 'Attention maps queries.', zh: '注意力机制映射查询。' }],
          glossary: [{ word: 'attention', phonetic: '/əˈtenʃən/', meaning: '注意力', note: '核心词' }],
          key_sentence: null,
          exam_tip: '',
        },
      })
      .mockResolvedValueOnce({
        status: 'ok',
        mode: 'paper',
        latency_ms: 1050,
        translation: {
          legible: true,
          detected_kind: 'paper',
          title: 'PageTwo',
          summary: '第二页讲缩放律。',
          paragraphs: [{ en: 'Scale matters.', zh: '规模很重要。' }],
          glossary: [],
          key_sentence: null,
          exam_tip: '',
        },
      })
    const vocabListSpy = vi
      .spyOn(api, 'listDeskVocab')
      .mockResolvedValueOnce({ active_count: 0, mastered_count: 0, items: [] })
      .mockResolvedValue({
        active_count: 1,
        mastered_count: 0,
        items: [
          {
            id: 501,
            word: 'attention',
            phonetic: '/əˈtenʃən/',
            meaning: '注意力',
            note: '核心词',
            context_en: 'Attention maps queries.',
            source_title: 'PageOne',
            mode: 'paper',
            seen_count: 1,
            mastered: false,
            created_at: '2026-12-28',
            updated_at: '2026-12-28',
          },
        ],
      })
    const saveVocabSpy = vi.spyOn(api, 'saveDeskVocab').mockResolvedValue({
      ok: true,
      existed: false,
      item: {
        id: 501,
        word: 'attention',
        phonetic: '/əˈtenʃən/',
        meaning: '注意力',
        note: '核心词',
        context_en: 'Attention maps queries.',
        source_title: 'PageOne',
        mode: 'paper',
        seen_count: 1,
        mastered: false,
        created_at: '2026-12-28',
        updated_at: '2026-12-28',
      },
    })
    const updateVocabSpy = vi.spyOn(api, 'updateDeskVocab').mockResolvedValue({
      ok: true,
      item: {
        id: 501,
        word: 'attention',
        phonetic: '/əˈtenʃən/',
        meaning: '注意力',
        note: '核心词',
        context_en: '',
        source_title: 'PageOne',
        mode: 'paper',
        seen_count: 1,
        mastered: true,
        created_at: '2026-12-28',
        updated_at: '2026-12-28',
      },
    })

    render(
      <DeskWebTranslatePanel
        sessionId="desk_b58"
        cameraConnected
        paused={false}
      />
    )

    // 连续翻译 2 页
    fireEvent.click(screen.getByRole('button', { name: '📖 译当前画面' }))
    expect(await screen.findByText('第一页讲注意力机制。')).toBeInTheDocument()

    // 点术语卡旁 +⭐ 收藏生词
    fireEvent.click(screen.getByRole('button', { name: '+⭐' }))
    await waitFor(() => {
      expect(saveVocabSpy).toHaveBeenCalledWith(
        expect.objectContaining({ word: 'attention', meaning: '注意力' })
      )
      expect(screen.getByRole('button', { name: '⭐ 已收' })).toBeInTheDocument()
    })

    // 翻页翻译第 2 页 -> 历史快切条出现，点第 1 页胶囊 0ms 切回且不额外调 API
    fireEvent.click(screen.getByRole('button', { name: '📖 译当前画面' }))
    expect(await screen.findByText('第二页讲缩放律。')).toBeInTheDocument()
    expect(screen.getByText('🕘 本次记录：')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /PageOne/ }))
    expect(screen.getByText('第一页讲注意力机制。')).toBeInTheDocument()
    expect(trSpy).toHaveBeenCalledTimes(2)

    // 打开生词本抽屉 -> 开启遮挡自测 -> 点「✓ 记住了」
    fireEvent.click(screen.getByRole('button', { name: /⭐ 生词本/ }))
    await waitFor(() => {
      expect(vocabListSpy).toHaveBeenCalled()
      expect(screen.getByText('⭐ 我的伴读生词本')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: '🙈 遮挡自测' }))
    expect(screen.getByText('点击显示释义（先回忆一下）')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '✓ 记住了' }))
    await waitFor(() => {
      expect(updateVocabSpy).toHaveBeenCalledWith(501, true)
    })
  })

  it('Build 59: DeskWebTranslatePanel 支持单机无相机传图核对、粘贴截图核对与作业快捷追问芯片', async () => {
    vi.spyOn(api, 'listDeskVocab').mockResolvedValue({ active_count: 0, mastered_count: 0, items: [] })
    const soloCheckSpy = vi.spyOn(api, 'checkDeskWorkStandalone').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 980,
      check: {
        legible: true,
        subject: '数学',
        overall_summary: '第 1 题选 B 需复核。',
        items: [
          {
            question_ref: '第 1 题',
            question_summary: '已知 x^2=4 求 x',
            detected_answer: 'B',
            verdict: 'incorrect',
            feedback: '漏了负根。',
            hint: '注意平方根有两个。',
            correct_explanation: 'x = ±2。',
          },
        ],
      },
    })
    const soloAskSpy = vi.spyOn(api, 'askDeskTranslationStandalone').mockResolvedValue({
      ok: true,
      answer: '因为 (-2)^2 也等于 4，所以不能只选正数。',
      latency_ms: 710,
    })

    const { container } = render(
      <DeskWebTranslatePanel sessionId={null} cameraConnected={false} paused={false} />
    )

    // 单机模式依然展示备注框与「📷 传图核对」
    const noteInput = screen.getByPlaceholderText(/传图核对/)
    fireEvent.change(noteInput, { target: { value: '第一题我写了B' } })

    // 模拟 Cmd+V 粘贴一张作业截图 -> 因备注非空自动触发单机核对
    const fakeBlob = new Blob(['fake-img'], { type: 'image/png' })
    fireEvent.paste(container.firstChild as Element, {
      clipboardData: {
        items: [{ type: 'image/png', getAsFile: () => fakeBlob }],
      },
    })

    await waitFor(() => {
      expect(soloCheckSpy).toHaveBeenCalledWith(
        expect.objectContaining({ studentNote: '第一题我写了B', imageBlob: fakeBlob })
      )
      expect(screen.getByText('为什么我选的错？')).toBeInTheDocument()
    })

    // 一键点作业核对快捷追问芯片
    fireEvent.click(screen.getByRole('button', { name: '为什么我选的错？' }))
    await waitFor(() => {
      expect(soloAskSpy).toHaveBeenCalledWith(
        '为什么我选的错？',
        expect.objectContaining({ title: '作业核对 · 数学' }),
        'auto'
      )
      expect(screen.getByText(/不能只选正数/)).toBeInTheDocument()
    })
  })

  it('Build 60: 整卷批改统计条、全收错题、全展解析、模糊自救旋转与 CuratorBlock 生词待复习直达', async () => {
    vi.spyOn(api, 'listDeskVocab').mockResolvedValue({ active_count: 3, mastered_count: 1, items: [] })
    vi.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 1120,
      check: {
        legible: false,
        subject: '英语',
        overall_summary: '共核对 3 题：1 对 2 错，画面略斜。',
        items: [
          {
            question_ref: '第 1 题',
            question_summary: 'Q1',
            detected_answer: 'A',
            verdict: 'correct',
            feedback: '正确。',
            hint: '',
            correct_explanation: '解析一。',
          },
          {
            question_ref: '第 2 题',
            question_summary: 'Q2',
            detected_answer: 'B',
            verdict: 'incorrect',
            feedback: 'B 有误。',
            hint: '查时态。',
            correct_explanation: '解析二。',
          },
          {
            question_ref: '第 3 题',
            question_summary: 'Q3',
            detected_answer: 'D',
            verdict: 'partial',
            feedback: 'D 漏细节。',
            hint: '查介词。',
            correct_explanation: '解析三。',
          },
        ],
      },
    })
    const saveMistakeSpy = vi
      .spyOn(api, 'saveDeskCheckMistake')
      .mockResolvedValueOnce({ ok: true, mistake_id: 91, has_image: true })
      .mockResolvedValueOnce({ ok: true, mistake_id: 92, has_image: true })
    const onRotate90 = vi.fn()
    const onRequestHd = vi.fn()

    const { unmount } = render(
      <DeskWebTranslatePanel
        sessionId="desk_b60"
        cameraConnected
        paused={false}
        onRotate90={onRotate90}
        onRequestHdPreview={onRequestHd}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '✅ 校验我的作答' }))
    await waitFor(() => {
      expect(screen.getByText('✅ 1 对')).toBeInTheDocument()
      expect(screen.getByText('❌ 1 错')).toBeInTheDocument()
      expect(screen.getByText('⚠️ 1 偏')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '📌 全收错题 (2)' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '🔍 立即高清核对' })).toBeInTheDocument()
    })

    // 模糊自救旋转按钮生效
    fireEvent.click(screen.getByRole('button', { name: '🔄 旋转 90°' }))
    expect(onRotate90).toHaveBeenCalledTimes(1)

    // 全展解析
    fireEvent.click(screen.getByRole('button', { name: '👀 全展解析' }))
    expect(screen.getByText('解析二。')).toBeInTheDocument()
    expect(screen.getByText('解析三。')).toBeInTheDocument()

    // 一键全收 2 道错题
    fireEvent.click(screen.getByRole('button', { name: '📌 全收错题 (2)' }))
    await waitFor(() => {
      expect(saveMistakeSpy).toHaveBeenCalledTimes(2)
      expect(screen.getByText('✓ 已收错题本 #91')).toBeInTheDocument()
      expect(screen.getByText('✓ 已收错题本 #92')).toBeInTheDocument()
    })
    unmount()

    // CuratorBlock: 有待复习生词时展示复习入口并跳转 /desk?panel=vocab
    vi.spyOn(api, 'getCuratedToday').mockResolvedValueOnce({ date: '2026-12-28', items: [] })
    vi.spyOn(api, 'listDeskVocab').mockResolvedValueOnce({ active_count: 4, mastered_count: 0, items: [] })

    function LocProbe60() {
      const loc = useLocation()
      return <span data-testid="loc-probe-60">{loc.pathname + loc.search}</span>
    }

    render(
      <MemoryRouter initialEntries={['/']}>
        <CuratorBlock />
        <LocProbe60 />
      </MemoryRouter>
    )

    expect(await screen.findByText(/伴读生词待复习（4 词）/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '去自测 →' }))
    expect(screen.getByTestId('loc-probe-60').textContent).toBe('/desk?panel=vocab')
  })

  it('Build 61: 单机传图核对存错题附带原图、生词检索与遮挡自测进度全显全遮', async () => {
    const sampleVocab = [
      {
        id: 701,
        word: 'Momentum',
        phonetic: '/moʊˈmentəm/',
        meaning: '动量',
        note: '物理',
        context_en: '',
        source_title: 'Physics',
        mode: 'paper' as const,
        seen_count: 2,
        mastered: false,
        created_at: '2026-12-28',
        updated_at: '2026-12-28',
      },
      {
        id: 702,
        word: 'Torque',
        phonetic: '',
        meaning: '力矩',
        note: '物理',
        context_en: '',
        source_title: 'Physics',
        mode: 'paper' as const,
        seen_count: 1,
        mastered: false,
        created_at: '2026-12-28',
        updated_at: '2026-12-28',
      },
    ]
    const listVocabSpy = vi.spyOn(api, 'listDeskVocab').mockImplementation(async (_st, _lim, q) => ({
      active_count: 2,
      mastered_count: 0,
      items: q ? sampleVocab.filter((v) => v.word.toLowerCase().includes(q.toLowerCase())) : sampleVocab,
    }))
    vi.spyOn(api, 'checkDeskWorkStandalone').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 880,
      check: {
        legible: true,
        subject: '物理',
        overall_summary: '第18题有误。',
        items: [
          {
            question_ref: '第 18 题',
            question_summary: '求机械效率',
            detected_answer: 'B',
            verdict: 'incorrect',
            feedback: '应选 C。',
            hint: '注意有用功。',
            correct_explanation: 'η = W有/W总。',
          },
        ],
      },
    })
    const saveMistakeSpy = vi
      .spyOn(api, 'saveDeskCheckMistake')
      .mockResolvedValue({ ok: true, mistake_id: 611, has_image: true })

    render(<DeskWebTranslatePanel sessionId={null} cameraConnected={false} initialVocabOpen />)

    // 1. 遮挡自测进度 + 全显/全遮
    expect(await screen.findByText('Momentum')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '🙈 遮挡自测' }))
    expect(screen.getByText('已自测 0/2')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '👁️ 全显' }))
    expect(screen.getByText('已自测 2/2')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '🙈 全遮' }))
    expect(screen.getByText('已自测 0/2')).toBeInTheDocument()

    // 2. 生词关键词检索（回车立即触发）
    const searchInput = screen.getByPlaceholderText('🔍 搜索生词或释义…')
    fireEvent.change(searchInput, { target: { value: 'mom' } })
    fireEvent.keyDown(searchInput, { key: 'Enter' })
    await waitFor(() => {
      expect(listVocabSpy).toHaveBeenCalledWith('active', 60, 'mom')
      expect(screen.queryByText('Torque')).not.toBeInTheDocument()
      expect(screen.getByText('Momentum')).toBeInTheDocument()
    })

    // 3. 单机传图核对 -> 收入错题本时携带原图 Blob
    const checkUploadLabel = screen
      .getAllByText('📷 传图核对')
      .map((el) => el.closest('label'))
      .find((el): el is HTMLLabelElement => Boolean(el))!
    const fileInput = checkUploadLabel.querySelector('input[type="file"]') as HTMLInputElement
    const fakePhoto = new File(['fake-jpeg'], 'physics.jpg', { type: 'image/jpeg' })
    fireEvent.change(fileInput, { target: { files: [fakePhoto] } })
    expect(await screen.findByText('应选 C。')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '📌 收进错题本' }))
    await waitFor(() => {
      expect(saveMistakeSpy).toHaveBeenCalledWith(
        null,
        expect.objectContaining({
          subject: '物理',
          imageBlob: fakePhoto,
        })
      )
    })
  })

  it('Build 62: Web 低电提示、AI 自动摆正、单题追问、错题直达、生词 SRS/听音辨义/CSV 导出与本地历史持久化', async () => {
    if (typeof window.localStorage?.clear === 'function') {
      window.localStorage.clear()
    }
    const sampleVocab = [
      {
        id: 811,
        word: 'Entropy',
        phonetic: '/ˈentrəpi/',
        meaning: '熵',
        note: '热力学',
        context_en: '',
        source_title: 'Thermo',
        mode: 'paper' as const,
        seen_count: 1,
        mastered: false,
        interval_days: 1,
        next_review_date: '2026-12-29',
        review_count: 0,
        is_due: true,
        created_at: '2026-12-29',
        updated_at: '2026-12-29',
      },
    ]
    vi.spyOn(api, 'listDeskVocab').mockResolvedValue({
      due_count: 1,
      active_count: 1,
      mastered_count: 0,
      items: sampleVocab,
    })
    const updateVocabSpy = vi.spyOn(api, 'updateDeskVocab').mockResolvedValue({
      ok: true,
      item: { ...sampleVocab[0], interval_days: 3, is_due: false },
    })
    const autoRotSpy = vi.spyOn(api, 'autoRotateDeskCamera').mockResolvedValue({
      ok: true,
      applied_delta: 90,
      rotation: 90,
      confidence: 'high',
      reason: '文字朝左',
    })
    vi.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 610,
      check: {
        legible: true,
        subject: '物理',
        overall_summary: '第1题待改。',
        items: [
          {
            question_ref: '第1题',
            question_summary: '机械效率',
            detected_answer: 'B',
            verdict: 'incorrect',
            feedback: '应选 C。',
            hint: '注意有用功。',
            correct_explanation: '公式解析。',
          },
        ],
      },
    })
    const askSpy = vi.spyOn(api, 'askDeskTranslation').mockResolvedValue({
      ok: true,
      answer: '因为忽略了额外功。',
      highlight_quote: '',
    })
    vi.spyOn(api, 'saveDeskCheckMistake').mockResolvedValue({
      ok: true,
      existed: false,
      mistake_id: 621,
      has_image: true,
    })

    const onUpdateSettings = vi.fn()
    const onOpenErrorBook = vi.fn()
    const { unmount } = render(
      <DeskWebLiveView
        sessionId="desk_b62"
        cameraConnected
        paused={false}
        cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: true }}
        cameraTelemetry={{ battery_pct: 15, charging: false, thermal: 'nominal' }}
        onToggleLiveView={vi.fn()}
        onUpdateCameraSettings={onUpdateSettings}
        onOpenErrorBook={onOpenErrorBook}
      />
    )

    // 1. 低电提示 + 自动摆正
    expect(screen.getByText('🪫 低电 15%·建议插电')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '🧭 自动摆正' }))
    await waitFor(() => {
      expect(autoRotSpy).toHaveBeenCalledWith('desk_b62', null)
      expect(onUpdateSettings).toHaveBeenCalledWith({ rotation: 90 }, false)
    })

    // 2. 核对作答 -> 单题追问 + 错题直达 + 历史落盘 localStorage
    fireEvent.click(screen.getByRole('button', { name: '✅ 核对作答' }))
    expect(await screen.findByText('应选 C。')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '💬 追问这题' }))
    await waitFor(() => {
      expect(askSpy).toHaveBeenCalledWith('desk_b62', expect.stringContaining('第1题'), 'auto', expect.anything())
      expect(screen.getByText('因为忽略了额外功。')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: '📌 收进错题本' }))
    const viewBtn = await screen.findByRole('button', { name: '✓ 已收错题本 #621 · 查看' })
    fireEvent.click(viewBtn)
    expect(onOpenErrorBook).toHaveBeenCalledTimes(1)
    unmount()

    // 3. 重新挂载面板：验证历史已从 localStorage 恢复 + 生词本 SRS/CSV 导出
    render(<DeskWebTranslatePanel sessionId="desk_b62" cameraConnected initialVocabOpen />)
    expect(await screen.findByText('🕘 本次记录：')).toBeInTheDocument()
    expect(screen.getByText('今日到期 (1)')).toBeInTheDocument()
    expect(screen.getByText('⬇️ 导出CSV')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '⏩ 延后' }))
    await waitFor(() => {
      expect(updateVocabSpy).toHaveBeenCalledWith(811, { review_result: 'good' })
    })
  })

  it('Build 63: 焦点优先控制台、默认折叠低频项与作业准确率/只看错题优先视图', async () => {
    vi.spyOn(api, 'getDeskConfig').mockResolvedValue({
      vision_configured: true,
      vision_model: 'qwen4-max-secret-id',
      solver_configured: true,
      solver_model: 'qwen4-max-secret-id',
      hint_model: 'qwen4-max-secret-id',
      solver_protocol: 'openai',
    })
    vi.spyOn(api, 'listDeskLogs').mockResolvedValue([])
    vi.spyOn(api, 'getDeskStats').mockResolvedValue({
      days: 14,
      overall: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
      A_timer: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
      B_vision: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
    })
    vi.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: null })
    vi.spyOn(api, 'getDeskEveningPlan').mockResolvedValue({
      study_date: '2026-12-29',
      plan: { study_date: '2026-12-29', target_finish_time: '22:30', items: [] },
      pacing: {
        total_count: 0,
        done_count: 0,
        parked_count: 0,
        remaining_count: 0,
        remaining_est_min: 0,
        remaining_hard_count: 0,
        remaining_base_count: 0,
        target_finish_time: '22:30',
        projected_finish_time: '21:30',
        buffer_min: 60,
        recommended_hard_budget_min: 12,
        needs_easy_first_sort: false,
        tone: 'ahead',
        message: '今晚还未添加任务。',
      },
    })
    vi.spyOn(api, 'listMistakesPaged').mockResolvedValue({
      total: 2,
      items: [
        {
          id: 901,
          subject: '物理',
          exam_name: '期中卷',
          question_text: '第 18 题机械效率计算',
          wrong_answer: 'B',
          correct_answer: 'C',
          reason: '漏算额外功',
          knowledge_point: '机械效率',
          mastered: 0,
          created_at: '2026-12-29',
        },
        {
          id: 902,
          subject: '英语',
          exam_name: 'Unit 5',
          question_text: 'Where is Tom?',
          wrong_answer: 'has been',
          correct_answer: 'has gone',
          reason: '时态混淆',
          knowledge_point: '现在完成时',
          mastered: 0,
          created_at: '2026-12-29',
        },
      ],
    } as any)
    vi.spyOn(api, 'listDeskVocab').mockResolvedValue({
      due_count: 3,
      active_count: 5,
      mastered_count: 1,
      items: [],
    })

    const { unmount } = render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )

    // 1. 首屏学习焦点控制台、未掌握错题数、到期生词数与最近错题直达条
    expect(await screen.findByText('🎯 学习焦点控制台')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '✅ 立即查作业 · 找错题' })).toBeInTheDocument()
    expect(await screen.findByText('❌ 待攻克错题 (2)')).toBeInTheDocument()
    expect(await screen.findByText('⭐ 到期生词 (3)')).toBeInTheDocument()
    expect(screen.getByText('机械效率')).toBeInTheDocument()
    expect(screen.getByText('现在完成时')).toBeInTheDocument()

    // 2. 隐藏开发者模型 ID、空防熬夜清单默认折叠、进阶设置默认折叠
    expect(screen.queryByText(/qwen4-max-secret-id/)).not.toBeInTheDocument()
    expect(screen.queryByPlaceholderText(/写一项今晚要做的/)).not.toBeInTheDocument()
    expect(screen.queryByText('压轴 6/14分')).not.toBeInTheDocument()
    unmount()

    // 3. 作业批改：准确率 50% 仪表盘 + 默认只看错题 + 对题折叠绿条 + 全收错题直达错题本
    vi.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 680,
      check: {
        legible: true,
        subject: '物理',
        overall_summary: '2 题中 1 对 1 错，重点复盘第 2 题。',
        items: [
          {
            question_ref: '第 1 题',
            question_summary: '基础力学概念',
            detected_answer: 'A',
            verdict: 'correct',
            feedback: '第1题做得很稳！',
            hint: '',
            correct_explanation: '第1题标准解析。',
          },
          {
            question_ref: '第 2 题',
            question_summary: '滑轮组效率计算',
            detected_answer: 'B',
            verdict: 'incorrect',
            feedback: '第2题漏算动滑轮自重。',
            hint: '先区分有用功与总功。',
            correct_explanation: '第2题应选 C。',
          },
        ],
      },
    })
    vi.spyOn(api, 'saveDeskCheckMistake').mockResolvedValue({
      ok: true,
      mistake_id: 993,
      has_image: true,
    })
    const onOpenErrorBook = vi.fn()
    render(
      <DeskWebTranslatePanel
        sessionId="desk_b63"
        cameraConnected
        paused={false}
        onOpenErrorBook={onOpenErrorBook}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '✅ 校验我的作答' }))
    expect(await screen.findByText('准确率 50%')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '🔥 只看错题 (1)' })).toBeInTheDocument()
    // 错题置顶立即可见，已做对题默认折叠成紧凑绿条
    expect(screen.getByText('第2题漏算动滑轮自重。')).toBeInTheDocument()
    expect(screen.getByText(/已做对 1 题/)).toBeInTheDocument()
    expect(screen.queryByText('第1题做得很稳！')).not.toBeInTheDocument()

    // 展开全部后显示已做对题目完整反馈
    fireEvent.click(screen.getByRole('button', { name: '展开全部' }))
    expect(screen.getByText('第1题做得很稳！')).toBeInTheDocument()

    // 全收错题后出现直达错题本攻克按钮
    fireEvent.click(screen.getByRole('button', { name: '📌 全收错题 (1)' }))
    const goErrorBookBtn = await screen.findByRole('button', { name: '📓 去错题本集中攻克 →' })
    fireEvent.click(goErrorBookBtn)
    expect(onOpenErrorBook).toHaveBeenCalledTimes(1)
  })

  it('Build 64: 题号红绿灯速览条、控制台最近正确率战报、错题就地速学标掌握与错题本深链定位', async () => {
    window.localStorage.clear()
    vi.spyOn(api, 'listDeskVocab').mockResolvedValue({
      due_count: 1,
      active_count: 1,
      mastered_count: 0,
      items: [],
    })
    vi.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 520,
      check: {
        legible: true,
        subject: '物理',
        overall_summary: '3 题中 1 对 1 错 1 偏。',
        items: [
          {
            question_ref: '第 1 题',
            question_summary: '基础概念',
            detected_answer: 'A',
            verdict: 'correct',
            feedback: '第1题全对反馈。',
            hint: '',
            correct_explanation: '第1题解析。',
          },
          {
            question_ref: '第 2 题',
            question_summary: '机械效率',
            detected_answer: 'B',
            verdict: 'incorrect',
            feedback: '第2题漏额外功。',
            hint: '先算总功。',
            correct_explanation: '选 C。',
          },
          {
            question_ref: '第 3 题',
            question_summary: '滑轮受力',
            detected_answer: 'D',
            verdict: 'partial',
            feedback: '第3题漏摩擦力。',
            hint: '画受力图。',
            correct_explanation: '补阻力项。',
          },
        ],
      },
    })
    vi.spyOn(api, 'saveDeskCheckMistake').mockResolvedValue({
      ok: true,
      mistake_id: 964,
      has_image: true,
    })

    const onCheckCompleted = vi.fn()
    const onMistakeSaved = vi.fn()
    const onRedoMistake = vi.fn()
    const { unmount } = render(
      <DeskWebTranslatePanel
        sessionId="desk_b64"
        cameraConnected
        paused={false}
        onOpenErrorBook={vi.fn()}
        onCheckCompleted={onCheckCompleted}
        onMistakeSaved={onMistakeSaved}
        onRedoMistake={onRedoMistake}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '✅ 校验我的作答' }))
    expect(await screen.findByText('准确率 33%')).toBeInTheDocument()
    expect(onCheckCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: '物理',
        accuracyPct: 33,
        total: 3,
        correct: 1,
        incorrect: 1,
        partial: 1,
        wrongRefs: ['第 2 题', '第 3 题'],
      })
    )

    // 1. 题号红绿灯速览条：点击绿胶囊自动切回全部并显示第1题反馈
    expect(screen.getByRole('button', { name: '第 1 题 ✅' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '第 2 题 ❌' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '第 3 题 ⚠️' })).toBeInTheDocument()
    expect(screen.queryByText('第1题全对反馈。')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '第 1 题 ✅' }))
    expect(screen.getByText('第1题全对反馈。')).toBeInTheDocument()

    // 2. 单题收进错题本 -> 触发 onMistakeSaved 并暴露「🔁 立即重做」按钮
    fireEvent.click(screen.getAllByRole('button', { name: '📌 收进错题本' })[0])
    const redoNowBtn = await screen.findByRole('button', { name: '🔁 立即重做' })
    expect(onMistakeSaved).toHaveBeenCalledWith(964)
    fireEvent.click(redoNowBtn)
    expect(onRedoMistake).toHaveBeenCalledWith(964, '物理')
    unmount()

    // 3. 控制台：最近批改准确率脉冲条 + 待攻克错题就地展开与一键标已掌握
    window.localStorage.setItem(
      'edu.desk.lastCheck.v1:u1',
      JSON.stringify({
        subject: '物理',
        accuracyPct: 50,
        total: 2,
        correct: 1,
        incorrect: 1,
        partial: 0,
        wrongRefs: ['第 18 题'],
        ts: Date.now(),
      })
    )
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
    vi.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: null })
    vi.spyOn(api, 'getDeskEveningPlan').mockResolvedValue({
      study_date: '2026-12-29',
      plan: { study_date: '2026-12-29', target_finish_time: '22:30', items: [] },
      pacing: null as any,
    })
    const sampleMistakes = [
      {
        id: 901,
        subject: '物理',
        exam_name: '期中卷',
        question_text: '第 18 题机械效率计算',
        wrong_answer: 'B',
        correct_answer: 'C (75%)',
        reason: '漏算额外功',
        knowledge_point: '机械效率',
        mastered: 0,
        created_at: '2026-12-29',
      },
      {
        id: 902,
        subject: '英语',
        exam_name: 'Unit 5',
        question_text: 'Where is Tom?',
        wrong_answer: 'has been',
        correct_answer: 'has gone',
        reason: '时态混淆',
        knowledge_point: '现在完成时',
        mastered: 0,
        created_at: '2026-12-29',
      },
    ]
    const listMistakesSpy = vi
      .spyOn(api, 'listMistakesPaged')
      .mockResolvedValueOnce({ total: 2, items: sampleMistakes } as any)
      .mockResolvedValue({ total: 1, items: [sampleMistakes[1]] } as any)
    const updateMistakeSpy = vi.spyOn(api, 'updateMistake').mockResolvedValue({ ok: true } as any)

    const deskView = render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )
    expect(await screen.findByText('📊 最近核对 · 物理')).toBeInTheDocument()
    expect(screen.getByText('准确率 50%')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '🔥 直达本次错题 →' })).toBeInTheDocument()
    expect(await screen.findByText('❌ 待攻克错题 (2)')).toBeInTheDocument()

    // 轻点错题卡片就地展开错因与一键标已掌握
    fireEvent.click(screen.getByText('第 18 题机械效率计算'))
    expect(screen.getByText('漏算额外功')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '🔁 上灯杆重做' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '✅ 标已掌握' }))
    await waitFor(() => {
      expect(updateMistakeSpy).toHaveBeenCalledWith(901, { mastered: 1 })
      expect(screen.getByText('❌ 待攻克错题 (1)')).toBeInTheDocument()
    })
    deskView.unmount()

    // 4. ErrorBook 深链 ?status=0&focus=902：默认过滤未掌握并高亮目标错题
    vi.spyOn(api, 'mistakeStats').mockResolvedValue({ by_reason: [], by_subject: [] })
    vi.spyOn(api, 'listPracticeSets').mockResolvedValue([])
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/mistakes?status=0&focus=902']}>
          <ErrorBook />
        </MemoryRouter>
      </ToastProvider>
    )
    expect(await screen.findByText('🎯 控制台定位')).toBeInTheDocument()
    expect(listMistakesSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ mastered: 0 })
    )
  })

  it('Build 65: 今日多批次综合准确率、分学科错题快筛胶囊、展开原图+练同款与错题本关键词秒搜', async () => {
    window.localStorage.clear()
    const d = new Date()
    const todayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    window.localStorage.setItem(
      'edu.desk.todayChecks.v1:u1',
      JSON.stringify({
        date: todayKey,
        items: [
          {
            subject: '物理',
            accuracyPct: 50,
            total: 2,
            correct: 1,
            incorrect: 1,
            partial: 0,
            wrongRefs: ['第 18 题'],
            ts: Date.now(),
          },
          {
            subject: '英语',
            accuracyPct: 100,
            total: 2,
            correct: 2,
            incorrect: 0,
            partial: 0,
            wrongRefs: [],
            ts: Date.now() - 60_000,
          },
        ],
      })
    )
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
    vi.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: null })
    vi.spyOn(api, 'getDeskEveningPlan').mockResolvedValue({
      study_date: todayKey,
      plan: { study_date: todayKey, target_finish_time: '22:30', items: [] },
      pacing: null as any,
    })
    vi.spyOn(api, 'listDeskVocab').mockResolvedValue({
      due_count: 0,
      active_count: 0,
      mastered_count: 0,
      items: [],
    })
    const physMistake = {
      id: 951,
      subject: '物理',
      exam_name: '期中卷',
      question_text: '动滑轮机械效率计算',
      wrong_answer: 'B',
      correct_answer: 'C',
      reason: '漏算额外功',
      knowledge_point: '机械效率',
      image_url: '/api/mistakes/951/image',
      mastered: 0,
      created_at: todayKey,
    }
    const engMistake = {
      id: 952,
      subject: '英语',
      exam_name: 'Unit 5',
      question_text: 'Where is Tom?',
      wrong_answer: 'has been',
      correct_answer: 'has gone',
      reason: '时态混淆',
      knowledge_point: '现在完成时',
      mastered: 0,
      created_at: todayKey,
    }
    vi.spyOn(api, 'mistakeStats').mockResolvedValue({
      by_reason: [],
      by_subject: [
        { subject: '物理', n: 2, mastered_n: 0 },
        { subject: '英语', n: 1, mastered_n: 0 },
      ],
    })
    const listMistakesSpy = vi
      .spyOn(api, 'listMistakesPaged')
      .mockImplementation(async (params) => {
        if (params.subject === '英语') {
          return { total: 1, items: [engMistake] } as any
        }
        return { total: 3, items: [physMistake, engMistake] } as any
      })
    const genPracticeSpy = vi.spyOn(api, 'generatePractice').mockResolvedValue({ id: 777 } as any)

    const deskView = render(
      <MemoryRouter>
        <Desk />
      </MemoryRouter>
    )

    // 1. 今日 2 次核对自动汇总综合准确率 75%（3 对 / 4 题）
    expect(await screen.findByText('📊 今日 2 次核对 · 最近 物理')).toBeInTheDocument()
    expect(screen.getByText('综合准确率 75%')).toBeInTheDocument()

    // 2. 分学科快筛胶囊：点「英语 (1)」原地切学科且保持总待攻克数 3
    expect(await screen.findByRole('button', { name: '物理 (2)' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '英语 (1)' }))
    await waitFor(() => {
      expect(listMistakesSpy).toHaveBeenCalledWith(
        expect.objectContaining({ mastered: 0, subject: '英语', limit: 3 })
      )
      expect(screen.getByText('❌ 待攻克错题 (3)')).toBeInTheDocument()
    })

    // 切回全科 -> 展开带原图错题卡 -> 看到原图缩略图 + 点「🏋️ 练同款」
    fireEvent.click(screen.getByRole('button', { name: '全科 (3)' }))
    expect(await screen.findByText('动滑轮机械效率计算')).toBeInTheDocument()
    fireEvent.click(screen.getByText('动滑轮机械效率计算'))
    const img = screen.getByAltText('错题原图') as HTMLImageElement
    expect(img.getAttribute('src')).toBe('/api/mistakes/951/image')
    fireEvent.click(screen.getByRole('button', { name: '🏋️ 练同款' }))
    await waitFor(() => {
      expect(genPracticeSpy).toHaveBeenCalledWith(951, 3)
    })
    deskView.unmount()

    // 3. ErrorBook 深链 ?status=0&subject=英语 + 关键词秒搜
    vi.spyOn(api, 'listPracticeSets').mockResolvedValue([])
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/mistakes?status=0&subject=%E8%8B%B1%E8%AF%AD']}>
          <ErrorBook />
        </MemoryRouter>
      </ToastProvider>
    )
    await waitFor(() => {
      expect(listMistakesSpy).toHaveBeenCalledWith(
        expect.objectContaining({ mastered: 0, subject: '英语' })
      )
    })
    const searchBox = screen.getByPlaceholderText('🔍 搜索题干、知识点、错因…')
    fireEvent.change(searchBox, { target: { value: 'Tom' } })
    fireEvent.keyDown(searchBox, { key: 'Enter' })
    await waitFor(() => {
      expect(listMistakesSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ mastered: 0, subject: '英语', q: 'Tom' })
      )
    })
  })
})
