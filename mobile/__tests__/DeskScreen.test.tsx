import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import React from 'react'
import renderer, { act } from 'react-test-renderer'
import DeskScreen from '../src/screens/DeskScreen'
import DeskCameraScreen from '../src/screens/DeskCameraScreen'
import { api } from '../src/lib/api'

const mockUseAuth = jest.fn()
jest.mock('../src/lib/auth', () => ({
  useAuth: () => mockUseAuth(),
}))

function findByText(root: renderer.ReactTestInstance, text: string) {
  return root.findAll((node) => {
    if (String(node.type) !== 'Text') return false
    const children = node.props?.children
    if (typeof children === 'string') return children.includes(text)
    if (Array.isArray(children)) return children.join('').includes(text)
    return false
  })
}

function findPressableWithText(root: renderer.ReactTestInstance, text: string) {
  return root.find((node) => {
    if (typeof node.props?.onPress !== 'function') return false
    return findByText(node, text).length > 0
  })
}

async function flushPromises() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

describe('EduMobile 原生下一笔双屏', () => {
  beforeEach(() => {
    jest.restoreAllMocks()
    jest.spyOn(api, 'getDeskYesterdayReview').mockResolvedValue({ items: [], total_pending: 0 })
    jest.spyOn(api, 'getDeskEveningPlan').mockResolvedValue({
      study_date: '2026-12-23',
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
        projected_finish_time: '21:00',
        buffer_min: 90,
        recommended_hard_budget_min: 12,
        needs_easy_first_sort: false,
        tone: 'empty',
        message: '15 秒列好今晚题单',
      },
    })
    jest.spyOn(api, 'getDeskParentWeeklySummary').mockResolvedValue({
      period_days: 7,
      active_days: 0,
      total_problems: 0,
      avg_finish_time: null,
      finish_delta_min: null,
      transfer_pass_rate: null,
      smart_stop_count: 0,
      sentences: ['这周一切节奏由孩子自己掌握中。'],
      privacy_note: '不含草稿、原题内容与逐分钟轨迹。',
    })
    mockUseAuth.mockReturnValue({
      user: { id: 1, username: 'liyan', display_name: '立言', role: 'student', stage: '初三' },
    })
  })

  it('家长账号在原生 App 访问 DeskScreen 时展示隐私边界拦截', async () => {
    mockUseAuth.mockReturnValue({
      user: { id: 2, username: 'dad', display_name: '爸爸', role: 'parent', student_id: 1 },
    })
    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(<DeskScreen navigation={{ goBack: jest.fn() }} />)
    })
    expect(findByText(tree.root, '「下一笔」仅限学生本人使用').length).toBeGreaterThan(0)
    await act(async () => {
      tree.unmount()
    })
  })

  it('学生原生端自动续接会话并支持远程取景校准与远程变焦', async () => {
    jest.spyOn(api, 'getDeskConfig').mockResolvedValue({
      vision_configured: true,
      vision_model: 'qwen4-max',
      solver_configured: true,
      solver_model: 'qwen4-max',
      hint_model: 'qwen4-max',
      solver_protocol: 'openai',
    })
    jest.spyOn(api, 'listDeskLogs').mockResolvedValue([])
    jest.spyOn(api, 'listDeskTrustedCameras').mockResolvedValue([
      {
        id: 9,
        device_name: '大路灯 iPhone 17 Pro Max',
        client_type: 'ios-app',
        created_at: '2026-12-22T00:00:00Z',
        last_seen_at: '2026-12-22T00:10:00Z',
      },
    ])
    jest.spyOn(api, 'getDeskStats').mockResolvedValue({
      days: 14,
      overall: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
      A_timer: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
      B_vision: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
    })

    const activeSess = {
      session_id: 'desk_native_1',
      experiment_mode: 'B_vision' as const,
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: null,
      pair_code_expires_in: 0,
      camera_connected: true,
      camera_client: 'ios-app',
      camera_settings: { zoom: 1 as const, rotation: 0 as const, dim_screen: false },
      has_preview_frame: true,
      preview_revision: 1,
      paused: false,
      occluded: false,
      ended: false,
      problem: null,
    }
    jest.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: activeSess })
    const cmdSpy = jest.spyOn(api, 'sendDeskCameraCommand').mockResolvedValue({
      ok: true,
      command: { id: 'cmd_1', action: 'capture_preview', ts: 1000 },
    })
    const settingsSpy = jest.spyOn(api, 'updateDeskCameraSettings').mockResolvedValue({
      ...activeSess,
      camera_settings: { zoom: 1.5, rotation: 0, dim_screen: false },
    })

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(<DeskScreen navigation={{ goBack: jest.fn() }} />)
    })
    await flushPromises()

    expect(findByText(tree.root, '🔭 看一眼取景').length).toBeGreaterThan(0)

    await act(async () => {
      findPressableWithText(tree.root, '🔭 看一眼取景').props.onPress()
    })
    expect(cmdSpy).toHaveBeenCalledWith('desk_native_1', 'capture_preview')

    await act(async () => {
      findPressableWithText(tree.root, '1.5×').props.onPress()
    })
    expect(settingsSpy).toHaveBeenCalledWith('desk_native_1', { zoom: 1.5, trigger_preview: true })

    await act(async () => {
      tree.unmount()
    })
  })

  it('原生 iPhone 观察眼支持免登输入 6 位码配对', async () => {
    const pairSpy = jest.spyOn(api, 'pairDeskCamera').mockResolvedValue({
      session_id: 'desk_cam_1',
      camera_token: 'tok_abc',
      experiment_mode: 'B_vision',
      problem: null,
    })
    jest.spyOn(api, 'postDeskCameraTelemetry').mockResolvedValue({ ok: true } as any)

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(<DeskCameraScreen navigation={{ goBack: jest.fn() }} />)
    })
    await flushPromises()

    const input = tree.root.findByProps({ placeholder: '输入 6 位配对码' })
    await act(async () => {
      input.props.onChangeText('ABC234')
    })
    await act(async () => {
      findPressableWithText(tree.root, '配对').props.onPress()
    })
    await flushPromises()

    expect(pairSpy).toHaveBeenCalledWith('ABC234', 'ios-app', {
      rememberDevice: true,
      deviceName: '灯杆观察眼',
    })

    await act(async () => {
      tree.unmount()
    })
  })

  it('iPad 横屏 / iPhone Duo 展开态做题中展示常驻对照图与题中远程变焦', async () => {
    const RN = require('react-native')
    jest.spyOn(RN, 'useWindowDimensions').mockReturnValue({
      width: 1194,
      height: 834,
      scale: 2,
      fontScale: 1,
    })
    jest.spyOn(api, 'getDeskConfig').mockResolvedValue({
      vision_configured: true,
      vision_model: 'qwen4-max',
      solver_configured: true,
      solver_model: 'qwen4-max',
      hint_model: 'qwen4-max',
      solver_protocol: 'openai',
    })
    jest.spyOn(api, 'listDeskLogs').mockResolvedValue([])
    jest.spyOn(api, 'listDeskTrustedCameras').mockResolvedValue([])
    jest.spyOn(api, 'getDeskStats').mockResolvedValue({
      days: 14,
      overall: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
      A_timer: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
      B_vision: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
    })
    const activeProbSess = {
      session_id: 'desk_ipad_split',
      experiment_mode: 'B_vision' as const,
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: null,
      pair_code_expires_in: 0,
      camera_connected: true,
      camera_client: 'ios-app',
      camera_settings: { zoom: 1 as const, rotation: 0 as const, dim_screen: false },
      has_preview_frame: true,
      preview_revision: 2,
      paused: false,
      occluded: false,
      ended: false,
      problem: {
        problem_id: 'p_22',
        label: '第 22 题',
        preset: 'standard' as const,
        early_min: 4,
        late_min: 10,
        effective_late_min: 10,
        elapsed_sec: 90,
        hints_used: 0,
        max_hints: 2,
        hints_given: [],
        misread_count: 0,
        has_clean_frame: true,
        draft_frame_count: 1,
        draft_revision: 1,
        draft_analysis_warm: false,
        blueprint_status: 'ready' as const,
        problem_extract: {
          problem_text: '已知 $AB=AC$',
          topic_tag: '几何综合',
          difficulty_tier: 'medium',
          given_conditions: ['AB=AC'],
          target_question: '求证三角形全等',
          condition_regions: [],
          legible: true,
        },
        pending_invite: null,
        late_reminded: false,
      },
    }
    jest.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: activeProbSess })
    const settingsSpy = jest.spyOn(api, 'updateDeskCameraSettings').mockResolvedValue({
      ...activeProbSess,
      camera_settings: { zoom: 2, rotation: 0, dim_screen: false },
    })

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(<DeskScreen navigation={{ goBack: jest.fn() }} />)
    })
    await flushPromises()

    expect(findByText(tree.root, '点图问卡点 · 机位侧栏').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '最新草稿').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '单栏专注').length).toBeGreaterThan(0)

    await act(async () => {
      findPressableWithText(tree.root, '2×').props.onPress()
    })
    expect(settingsSpy).toHaveBeenCalledWith('desk_ipad_split', { zoom: 2, trigger_preview: true })

    await act(async () => {
      tree.unmount()
    })
  })

  it('支持展示并一键生成周末同类微练与解绑固定灯杆机位', async () => {
    jest.spyOn(api, 'getDeskConfig').mockResolvedValue({
      vision_configured: true,
      vision_model: 'qwen4-max',
      solver_configured: true,
      solver_model: 'qwen4-max',
      hint_model: 'qwen4-max',
      solver_protocol: 'openai',
    })
    jest.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: null })
    jest.spyOn(api, 'listDeskTrustedCameras').mockResolvedValue([
      {
        id: 7,
        device_name: '大路灯 iPhone',
        client_type: 'ios-app',
        created_at: '2026-12-22T00:00:00Z',
        last_seen_at: '2026-12-22T01:00:00Z',
      },
    ])
    const revokeSpy = jest.spyOn(api, 'revokeDeskTrustedCamera').mockResolvedValue({ ok: true, id: 7 })
    jest.spyOn(api, 'listDeskLogs').mockResolvedValue([
      {
        id: 11,
        study_date: '2026-12-22',
        experiment_mode: 'B_vision',
        problem_label: '第 23 题',
        topic_tag: '几何综合',
        duration_sec: 600,
        hints_count: 2,
        misread_count: 0,
        parked: 1,
        park_note: '不会作辅助线',
        stuck_reason: 'aux_line',
        stuck_reason_label: '辅助线/模型卡壳',
        transfer_prompt: null,
        transfer_status: 'pending',
        saved_mistake_id: null,
        created_at: '2026-12-22T00:00:00Z',
      },
    ])
    jest.spyOn(api, 'getDeskStats').mockResolvedValue({
      days: 14,
      overall: { count: 1, avg_duration_sec: 600, max_duration_sec: 600, avg_hints: 2, misread_total: 0, parked_count: 1, transfer_checked: 0, transfer_pass_rate: null },
      A_timer: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
      B_vision: { count: 1, avg_duration_sec: 600, max_duration_sec: 600, avg_hints: 2, misread_total: 0, parked_count: 1, transfer_checked: 0, transfer_pass_rate: null },
      stuck_breakdown: [{ reason: 'aux_line', label: '辅助线/模型卡壳', count: 1 }],
      weekend_focus: { top_reason: 'aux_line', top_label: '辅助线/模型卡壳', recent_topics: ['几何综合'] },
    })
    const drillSpy = jest.spyOn(api, 'generateDeskWeekendDrill').mockResolvedValue({
      focus_reason: 'aux_line',
      focus_label: '辅助线/模型卡壳',
      source_count: 1,
      drills: [
        {
          title: '第一步破题 · 几何综合',
          topic_tag: '几何综合',
          stuck_reason_label: '辅助线/模型卡壳',
          problem_text: '已知等腰三角形 ABC 中 AB=AC',
          first_step_goal: '画出底边上的中线或高',
          self_check_clue: '三线合一会产生哪两个全等三角形？',
        },
      ],
    })

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(<DeskScreen navigation={{ goBack: jest.fn() }} />)
    })
    await flushPromises()

    expect(findByText(tree.root, '大路灯 iPhone').length).toBeGreaterThan(0)
    await act(async () => {
      findPressableWithText(tree.root, '解绑').props.onPress()
    })
    expect(revokeSpy).toHaveBeenCalledWith(7)

    await act(async () => {
      findPressableWithText(tree.root, '⚡ 5 分钟第一步破题卡').props.onPress()
    })
    await flushPromises()
    expect(drillSpy).toHaveBeenCalled()
    expect(findByText(tree.root, '第一步破题 · 几何综合').length).toBeGreaterThan(0)

    await act(async () => {
      tree.unmount()
    })
  })

  it('展示昨晚 2 分钟微复盘、持久化个人节奏并支持裁出单题重识', async () => {
    jest.spyOn(api, 'getDeskConfig').mockResolvedValue({
      vision_configured: true,
      vision_model: 'qwen3.6-plus',
      solver_configured: true,
      solver_model: 'gemini-4-neon',
      hint_model: 'gemini-4-hydrogen',
      solver_protocol: 'openai',
      solver_fallback_configured: true,
      solver_fallback_model: 'qwen3.6-plus',
    })
    jest.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: null })
    jest.spyOn(api, 'listDeskLogs').mockResolvedValue([])
    jest.spyOn(api, 'listDeskTrustedCameras').mockResolvedValue([])
    jest.spyOn(api, 'getDeskStats').mockResolvedValue({
      days: 14,
      overall: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
      A_timer: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
      B_vision: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
    })
    jest.spyOn(api, 'getDeskYesterdayReview').mockResolvedValue({
      total_pending: 1,
      items: [
        {
          id: 42,
          study_date: '2026-12-21',
          problem_label: '第 22 题',
          topic_tag: '圆的切线',
          duration_sec: 540,
          hints_count: 1,
          parked: 1,
          park_note: '没连半径',
          stuck_reason: 'aux_line',
          stuck_reason_label: '辅助线/模型卡壳',
          transfer_prompt: '盖住旧稿，写出切线带来的第一条垂直关系',
          transfer_status: 'pending',
        },
      ],
    })
    const transferSpy = jest
      .spyOn(api, 'updateDeskTransfer')
      .mockResolvedValue({ ok: true, id: 42, transfer_status: 'step1_ok' })
    const createSessSpy = jest.spyOn(api, 'createDeskSession').mockResolvedValue({
      session_id: 'desk_pace_1',
      experiment_mode: 'B_vision',
      sleep_guard_enabled: true,
      sleep_guard_hour: 21,
      sleep_guard_active: false,
      pair_code: 'ABC123',
      pair_code_expires_in: 600,
      camera_connected: true,
      camera_client: 'ios-app',
      paused: false,
      occluded: false,
      ended: false,
      problem: null,
    })
    const startProbSpy = jest.spyOn(api, 'startDeskProblem').mockResolvedValue({
      session_id: 'desk_pace_1',
      experiment_mode: 'B_vision',
      sleep_guard_enabled: true,
      sleep_guard_hour: 21,
      sleep_guard_active: false,
      pair_code: null,
      pair_code_expires_in: 0,
      camera_connected: true,
      camera_client: 'ios-app',
      paused: false,
      occluded: false,
      ended: false,
      problem: {
        problem_id: 'p_crop_1',
        label: '第 1 题',
        preset: 'standard',
        early_min: 5,
        late_min: 12,
        effective_late_min: 12,
        elapsed_sec: 0,
        has_clean_frame: true,
        draft_frame_count: 0,
        draft_revision: 1,
        blueprint_status: 'ready',
        problem_extract: null,
        hints_given: [],
        hints_used: 0,
        max_hints: 2,
        misread_count: 0,
        pending_invite: null,
        late_reminded: false,
      },
    })

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(<DeskScreen navigation={{ goBack: jest.fn() }} />)
    })
    await flushPromises()

    // 展示昨晚 2 分钟微复盘并支持一键打卡
    expect(findByText(tree.root, '昨晚 2 分钟微复盘').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '热备:qwen3.6-plus').length).toBeGreaterThan(0)
    await act(async () => {
      findPressableWithText(tree.root, '写出第一步了').props.onPress()
    })
    await flushPromises()
    expect(transferSpy).toHaveBeenCalledWith(42, 'step1_ok')

    // 切换个人节奏到「温和 5/12分」和「21点」后开题，正确传递参数
    await act(async () => {
      findPressableWithText(tree.root, '▸ 进阶设置').props.onPress()
    })
    await act(async () => {
      findPressableWithText(tree.root, '温和 5/12分').props.onPress()
      findPressableWithText(tree.root, '21点').props.onPress()
    })
    await act(async () => {
      findPressableWithText(tree.root, '开始这一题').props.onPress()
    })
    await flushPromises()
    expect(createSessSpy).toHaveBeenCalledWith(
      expect.objectContaining({ sleep_guard_hour: 21 })
    )
    expect(startProbSpy).toHaveBeenCalledWith(
      'desk_pace_1',
      expect.objectContaining({ early_min: 5, late_min: 12 })
    )

    await act(async () => {
      tree.unmount()
    })
  })

  it('乐观更新：远程旋转/变焦 0ms 响应并在接口报错时干净回滚', async () => {
    jest.spyOn(api, 'getDeskConfig').mockResolvedValue({
      vision_configured: true,
      vision_model: 'qwen4-max',
      solver_configured: true,
      solver_model: 'qwen4-max',
      hint_model: 'qwen4-max',
      solver_protocol: 'openai',
    })
    jest.spyOn(api, 'listDeskLogs').mockResolvedValue([])
    jest.spyOn(api, 'listDeskTrustedCameras').mockResolvedValue([])
    jest.spyOn(api, 'getDeskStats').mockResolvedValue({
      days: 14,
      overall: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
      A_timer: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
      B_vision: { count: 0, avg_duration_sec: 0, max_duration_sec: 0, avg_hints: 0, misread_total: 0, parked_count: 0, transfer_checked: 0, transfer_pass_rate: null },
    })
    const activeSess = {
      session_id: 'desk_opt_1',
      experiment_mode: 'B_vision' as const,
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: null,
      pair_code_expires_in: 0,
      camera_connected: true,
      camera_client: 'ios-app',
      camera_settings: { zoom: 1 as const, rotation: 0 as const, dim_screen: false },
      has_preview_frame: false,
      preview_revision: 0,
      paused: false,
      occluded: false,
      ended: false,
      problem: null,
    }
    jest.spyOn(api, 'getActiveDeskSession').mockResolvedValue({ session: activeSess })

    let rejectSettings!: (err: Error) => void
    jest.spyOn(api, 'updateDeskCameraSettings').mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectSettings = reject
        })
    )

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(<DeskScreen navigation={{ goBack: jest.fn() }} />)
    })
    await flushPromises()

    expect(findByText(tree.root, '↻ 右转 (0°)').length).toBeGreaterThan(0)

    // 点击旋转后在网络请求返回前，UI 已 0ms 乐观切换到 90°
    await act(async () => {
      findPressableWithText(tree.root, '↻ 右转 (0°)').props.onPress()
    })
    expect(findByText(tree.root, '↻ 右转 (90°)').length).toBeGreaterThan(0)

    // 网络失败后回滚到 0° 并提示错误
    await act(async () => {
      rejectSettings(new Error('网络暂时不可用'))
    })
    await flushPromises()
    expect(findByText(tree.root, '↻ 右转 (0°)').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '网络暂时不可用').length).toBeGreaterThan(0)

    await act(async () => {
      tree.unmount()
    })
  })
})
