import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import React from 'react'
import renderer, { act } from 'react-test-renderer'
import AsyncStorage from '@react-native-async-storage/async-storage'
import {
  DESK_RHYTHM_PRESETS,
  DEFAULT_DESK_PACING_PREFS,
  buildDeskStartProblemPayload,
  expandBoxToProblemCrop,
  isDeskSessionVisuallyEqual,
  isValidBbox,
  loadDeskPacingPrefs,
  saveDeskPacingPrefs,
  getRhythmPreset,
  type DeskRhythmKey,
} from '../src/lib/deskPacing'
import DeskYesterdayReviewCard from '../src/components/DeskYesterdayReviewCard'
import DeskEveningPlanCard from '../src/components/DeskEveningPlanCard'
import DeskFirstStepDrillModal from '../src/components/DeskFirstStepDrillModal'
import DeskLiveStatusStrip from '../src/components/DeskLiveStatusStrip'
import DeskParentWeeklyCard from '../src/components/DeskParentWeeklyCard'
import ImageLightboxModal from '../src/components/ImageLightboxModal'
import DeskStartCard from '../src/components/DeskStartCard'
import DeskParkModal from '../src/components/DeskParkModal'
import QrCodeSvg, { buildQrPathData } from '../src/components/QrCodeSvg'
import { authedImageSource, type DeskSessionState, type DeskYesterdayReviewItem } from '../src/lib/api'
import {
  DEFAULT_DESK_VOICE_PREFS,
  loadDeskVoicePrefs,
  mathTextToSpeech,
  parseVoiceCommand,
  saveDeskVoicePrefs,
} from '../src/lib/deskVoice'

function findByText(root: renderer.ReactTestInstance, text: string) {
  return root.findAll((node) => {
    if (String(node.type) !== 'Text') return false
    const children = node.props?.children
    if (typeof children === 'string') return children.includes(text)
    if (Array.isArray(children)) return children.join('').includes(text)
    return false
  })
}

function findInMathOrText(root: renderer.ReactTestInstance, text: string) {
  const plain = findByText(root, text)
  const web = root.findAll((node) => {
    const html = node.props?.source?.html
    return typeof html === 'string' && html.includes(text)
  })
  return [...plain, ...web]
}

function findPressableWithText(root: renderer.ReactTestInstance, text: string) {
  return root.find((node) => {
    if (typeof node.props?.onPress !== 'function') return false
    return findByText(node, text).length > 0
  })
}

function makeItem(overrides: Partial<DeskYesterdayReviewItem> = {}): DeskYesterdayReviewItem {
  return {
    id: 101,
    study_date: '2025-06-01',
    problem_label: '第 18 题',
    topic_tag: '二次函数',
    duration_sec: 240,
    hints_count: 2,
    parked: 0,
    park_note: null,
    stuck_reason: null,
    transfer_prompt: '先写出第一步：设顶点式 y=a(x-h)^2+k',
    transfer_status: 'pending',
    ...overrides,
  }
}

describe('deskPacing 节奏预设与开始题目 payload', () => {
  it('DESK_RHYTHM_PRESETS 暴露四个预设且字段完整', () => {
    expect(DESK_RHYTHM_PRESETS.map((p) => p.key)).toEqual([
      'standard',
      'gentle',
      'challenge',
      'compact',
    ])
    for (const preset of DESK_RHYTHM_PRESETS) {
      expect(preset.label.length).toBeGreaterThan(0)
      expect(['standard', 'challenge']).toContain(preset.backendPreset)
      expect(preset.earlyMin).toBeGreaterThan(0)
      expect(preset.lateMin).toBeGreaterThanOrEqual(preset.earlyMin)
    }
    expect(getRhythmPreset('challenge').backendPreset).toBe('challenge')
    expect(getRhythmPreset('gentle').backendPreset).toBe('standard')
  })

  it('buildDeskStartProblemPayload 对每个预设返回对应的后端字段', () => {
    for (const preset of DESK_RHYTHM_PRESETS) {
      const payload = buildDeskStartProblemPayload(preset.key, '第 3 题')
      expect(payload).toEqual({
        label: '第 3 题',
        preset: preset.backendPreset,
        early_min: preset.earlyMin,
        late_min: preset.lateMin,
      })
    }
  })

  it('buildDeskStartProblemPayload 对空/纯空白 label 返回 undefined', () => {
    expect(buildDeskStartProblemPayload('standard', '').label).toBeUndefined()
    expect(buildDeskStartProblemPayload('standard', '   \t\n ').label).toBeUndefined()
    expect(buildDeskStartProblemPayload('compact', '  压轴题  ').label).toBe('压轴题')
  })
})

describe('expandBoxToProblemCrop 边界钳制', () => {
  it('左上角 (0,0) 附近的窄框被扩展并钳制到 [0,1]', () => {
    const out = expandBoxToProblemCrop({ x1: 0, y1: 0, x2: 0.05, y2: 0.05 })
    expect(out.x1).toBe(0)
    expect(out.y1).toBe(0)
    expect(out.x2).toBeCloseTo(0.48, 4)
    expect(out.y2).toBeCloseTo(0.34, 4)
  })

  it('右下角 (1,1) 附近的窄框被扩展并钳制到 [0,1]', () => {
    const out = expandBoxToProblemCrop({ x1: 0.95, y1: 0.95, x2: 1, y2: 1 })
    expect(out.x2).toBe(1)
    expect(out.y2).toBe(1)
    expect(out.x1).toBeCloseTo(1 - 0.48, 4)
    expect(out.y1).toBeCloseTo(1 - 0.34, 4)
  })

  it('保留更大的框并做 [0,1] 钳制', () => {
    const big = { x1: 0.1, y1: 0.1, x2: 0.9, y2: 0.8 }
    expect(expandBoxToProblemCrop(big)).toEqual(big)
    const outOfRange = { x1: -0.2, y1: 0.5, x2: 1.4, y2: 0.6 }
    const clamped = expandBoxToProblemCrop(outOfRange)
    expect(clamped.x1).toBe(0)
    expect(clamped.x2).toBe(1)
    expect(clamped.y1).toBeGreaterThanOrEqual(0)
    expect(clamped.y2).toBeLessThanOrEqual(1)
  })
})

describe('loadDeskPacingPrefs / saveDeskPacingPrefs', () => {
  beforeEach(async () => {
    await AsyncStorage.clear()
  })

  it('存储为空时返回默认偏好', async () => {
    expect(await loadDeskPacingPrefs()).toEqual(DEFAULT_DESK_PACING_PREFS)
  })

  it('save 后再 load 能完整往返', async () => {
    const prefs = {
      rhythmKey: 'challenge' as DeskRhythmKey,
      sleepGuardEnabled: false,
      sleepGuardHour: 21 as const,
      slipSentinelEnabled: false,
      defaultSubject: '科学' as const,
    }
    await saveDeskPacingPrefs(prefs)
    expect(await loadDeskPacingPrefs()).toEqual(prefs)
  })

  it('损坏 JSON 时回退到默认偏好', async () => {
    await AsyncStorage.setItem('edu.desk.pacingPrefs.v1', '{not valid json!!')
    expect(await loadDeskPacingPrefs()).toEqual(DEFAULT_DESK_PACING_PREFS)
  })

  it('字段非法时逐字段回退到默认值', async () => {
    await AsyncStorage.setItem(
      'edu.desk.pacingPrefs.v1',
      JSON.stringify({ rhythmKey: 'nope', sleepGuardEnabled: 'yes', sleepGuardHour: 99 })
    )
    expect(await loadDeskPacingPrefs()).toEqual(DEFAULT_DESK_PACING_PREFS)
  })
})

describe('DeskYesterdayReviewCard', () => {
  it('items 为空数组时返回 null', () => {
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskYesterdayReviewCard items={[]} totalPending={0} onMarkTransfer={jest.fn()} />
      )
    })
    expect(findByText(tree.root, '昨晚 2 分钟微复盘').length).toBe(0)
    act(() => {
      tree.unmount()
    })
  })

  it('渲染标题、标签、transfer_prompt 与 park_note', () => {
    const items = [
      makeItem(),
      makeItem({
        id: 102,
        problem_label: '第 24 题',
        topic_tag: null,
        stuck_reason_label: '卡壳',
        park_note: '辅助线没想到',
      }),
    ]
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskYesterdayReviewCard items={items} totalPending={2} onMarkTransfer={jest.fn()} />
      )
    })
    expect(findByText(tree.root, '昨晚 2 分钟微复盘').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '二次函数').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '卡壳').length).toBeGreaterThan(0)
    expect(findInMathOrText(tree.root, '先写出第一步').length).toBe(2)
    expect(findByText(tree.root, '昨晚记号：辅助线没想到').length).toBeGreaterThan(0)
    act(() => {
      tree.unmount()
    })
  })

  it('点击「暂不复盘」折叠列表，再点「展开」恢复', () => {
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskYesterdayReviewCard items={[makeItem()]} totalPending={1} onMarkTransfer={jest.fn()} />
      )
    })
    expect(findInMathOrText(tree.root, '先写出第一步').length).toBe(1)
    act(() => {
      findPressableWithText(tree.root, '暂不复盘').props.onPress()
    })
    expect(findInMathOrText(tree.root, '先写出第一步').length).toBe(0)
    expect(findByText(tree.root, '展开').length).toBeGreaterThan(0)
    act(() => {
      findPressableWithText(tree.root, '展开').props.onPress()
    })
    expect(findInMathOrText(tree.root, '先写出第一步').length).toBe(1)
    act(() => {
      tree.unmount()
    })
  })

  it('三个按钮分别回调 step1_ok / full_ok / skipped', () => {
    const onMarkTransfer = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskYesterdayReviewCard items={[makeItem()]} totalPending={1} onMarkTransfer={onMarkTransfer} />
      )
    })
    act(() => {
      findPressableWithText(tree.root, '写出第一步了').props.onPress()
    })
    expect(onMarkTransfer).toHaveBeenLastCalledWith(101, 'step1_ok')
    act(() => {
      findPressableWithText(tree.root, '独立全做对').props.onPress()
    })
    expect(onMarkTransfer).toHaveBeenLastCalledWith(101, 'full_ok')
    act(() => {
      findPressableWithText(tree.root, '留到周末').props.onPress()
    })
    expect(onMarkTransfer).toHaveBeenLastCalledWith(101, 'skipped')
    act(() => {
      tree.unmount()
    })
  })

  it('busyId 匹配 item.id 时禁用该条目的操作按钮', () => {
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskYesterdayReviewCard
          items={[makeItem(), makeItem({ id: 202, problem_label: '第 20 题' })]}
          totalPending={2}
          busyId={101}
          onMarkTransfer={jest.fn()}
        />
      )
    })
    // busy 条目 (id=101, 第 1 条) 的 3 个操作按钮均被禁用，非 busy 条目 (id=202, 第 2 条) 不禁用
    for (const label of ['写出第一步了', '独立全做对', '留到周末']) {
      const matches = tree.root.findAll((node) => {
        if (typeof node.props?.onPress !== 'function') return false
        return findByText(node, label).length > 0
      })
      const uniqueBtns = matches.filter((node) => typeof node.props?.disabled === 'boolean')
      expect(uniqueBtns.length).toBeGreaterThanOrEqual(2)
      expect(uniqueBtns[0].props.disabled).toBe(true)
      expect(uniqueBtns[uniqueBtns.length - 1].props.disabled).toBe(false)
    }
    act(() => {
      tree.unmount()
    })
  })
})

function makeDeskSession(overrides: Partial<DeskSessionState> = {}): DeskSessionState {
  return {
    session_id: 'desk_perf_1',
    experiment_mode: 'B_vision',
    sleep_guard_enabled: true,
    sleep_guard_hour: 22,
    sleep_guard_active: false,
    pair_code: 'ABC123',
    pair_code_expires_in: 580,
    camera_connected: true,
    camera_client: 'ios-app',
    camera_last_seen_age_sec: 4,
    camera_settings: { zoom: 1, rotation: 0, dim_screen: false },
    has_preview_frame: false,
    preview_revision: 0,
    pending_camera_cmd: null,
    paused: false,
    occluded: false,
    ended: false,
    problem: null,
    ...overrides,
  }
}

describe('iPad Pro 性能防卡顿：单 Path 二维码与轮询去重', () => {
  it('buildQrPathData 将整张二维码合并为单条紧凑 SVG Path', () => {
    expect(buildQrPathData('')).toBeNull()
    const qr = buildQrPathData('https://edu.executor.life/desk/camera?code=ABC123')
    expect(qr).not.toBeNull()
    expect(qr!.viewSize).toBeGreaterThan(25)
    expect(qr!.pathData).toMatch(/^M\d+ \d+h\d+v1h-\d+z/)
  })

  it('QrCodeSvg 只渲染 1 个背景 Rect + 1 条 Path（不再渲染 500+ 个 Rect）', () => {
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <QrCodeSvg value="https://edu.executor.life/desk/camera?code=ABC123" size={146} />
      )
    })
    const rects = tree.root.findAll((node) => String(node.type) === 'Rect')
    const paths = tree.root.findAll((node) => String(node.type) === 'Path')
    expect(rects.length).toBe(1)
    expect(paths.length).toBe(1)
    act(() => {
      tree.unmount()
    })
  })

  it('isDeskSessionVisuallyEqual 忽略 pair_code_expires_in 与未超时心跳漂移，但检测真实状态变化', () => {
    const base = makeDeskSession()
    const tick = makeDeskSession({ pair_code_expires_in: 577, camera_last_seen_age_sec: 7 })
    expect(isDeskSessionVisuallyEqual(base, tick, false)).toBe(true)

    const stale = makeDeskSession({ camera_last_seen_age_sec: 46 })
    expect(isDeskSessionVisuallyEqual(base, stale, false)).toBe(false)

    const connectedChanged = makeDeskSession({ camera_connected: false })
    expect(isDeskSessionVisuallyEqual(base, connectedChanged, false)).toBe(false)

    const probA = makeDeskSession({
      problem: {
        problem_id: 'p1',
        label: '第 22 题',
        preset: 'standard',
        early_min: 4,
        late_min: 10,
        effective_late_min: 10,
        elapsed_sec: 30,
        has_clean_frame: true,
        draft_frame_count: 1,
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
    const probB = makeDeskSession({
      problem: { ...probA.problem!, elapsed_sec: 33 },
    })
    // 隐藏用时（includeElapsed=false）时不触发整页重渲染；展开用时或 clean_revision 变化时触发更新
    expect(isDeskSessionVisuallyEqual(probA, probB, false)).toBe(true)
    expect(isDeskSessionVisuallyEqual(probA, probB, true)).toBe(false)
    const probCleanCrop = makeDeskSession({
      problem: { ...probA.problem!, clean_revision: 2 },
    })
    expect(isDeskSessionVisuallyEqual(probA, probCleanCrop, false)).toBe(false)
  })
})

describe('DeskStartCard 与 DeskParkModal 局部状态隔离', () => {
  it('DeskStartCard 局部持有题号并在点击「开始这一题」时传入父回调', () => {
    const onStartProblem = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskStartCard
          isTablet
          rhythmKey="standard"
          experimentMode="B_vision"
          sleepGuard
          sleepGuardHour={22}
          onChangeRhythm={jest.fn()}
          onChangeExperimentMode={jest.fn()}
          onChangeSleepGuard={jest.fn()}
          onChangeSleepGuardHour={jest.fn()}
          onStartProblem={onStartProblem}
        />
      )
    })
    const input = tree.root.findByProps({ placeholder: '例如 第 22 题' })
    act(() => {
      input.props.onChangeText('第 25 题')
    })
    act(() => {
      findPressableWithText(tree.root, '开始这一题').props.onPress()
    })
    expect(onStartProblem).toHaveBeenCalledWith('第 25 题')
    act(() => {
      tree.unmount()
    })
  })

  it('DeskParkModal 选择卡壳错因并填写笔记后提交完整 payload', () => {
    const onSubmit = jest.fn()
    const onClose = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskParkModal visible onClose={onClose} onSubmit={onSubmit} />
      )
    })
    act(() => {
      findPressableWithText(tree.root, '辅助线/模型卡壳').props.onPress()
    })
    const knownInput = tree.root.findByProps({ placeholder: '例如：两个三角形相似 / 已经配完方' })
    const stuckInput = tree.root.findByProps({ placeholder: '例如：怎样用上梯形面积 / 取值范围' })
    act(() => {
      knownInput.props.onChangeText('已知 AB=AC')
      stuckInput.props.onChangeText('不会连中线')
    })
    act(() => {
      findPressableWithText(tree.root, '留好记号，做下一题').props.onPress()
    })
    expect(onSubmit).toHaveBeenCalledWith({
      parkKnown: '已知 AB=AC',
      parkStuck: '不会连中线',
      parkReason: 'aux_line',
      saveToMistakes: true,
    })
    act(() => {
      tree.unmount()
    })
  })

  it('DeskLiveStatusStrip 展示 4 步实时答题态势与关键双图缩略图并支持点击放大', () => {
    const onOpenImage = jest.fn()
    const cleanSrc = { uri: 'https://edu.executor.life/api/desk/sessions/s1/clean-frame?rev=1' }
    const draftSrc = { uri: 'https://edu.executor.life/api/desk/sessions/s1/draft-frame?rev=2' }
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskLiveStatusStrip
          hasCleanFrame
          blueprintStatus="ready"
          legible
          draftFrameCount={2}
          draftAnalysisWarm
          hintsUsed={1}
          maxHints={2}
          paused={false}
          occluded={false}
          cameraConnected
          showThumbnails
          cleanImgSource={cleanSrc}
          draftImgSource={draftSrc}
          onOpenImage={onOpenImage}
        />
      )
    })
    expect(findByText(tree.root, '● 蓝图就绪').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '已同步2帧·热缓存').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '干净原题 (T0)').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '最新草稿').length).toBeGreaterThan(0)
    act(() => {
      findPressableWithText(tree.root, '干净原题 (T0)').props.onPress()
    })
    expect(onOpenImage).toHaveBeenCalledWith(
      cleanSrc,
      '干净原题 (T0)',
      expect.any(String),
      null,
      'clean'
    )
    act(() => {
      tree.unmount()
    })
  })

  it('DeskYesterdayReviewCard 有 clean_image_url 时展示错题原图缩略图并可点击放大', () => {
    const onOpenImage = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskYesterdayReviewCard
          items={[makeItem({ clean_image_url: '/api/mistakes/9/image' })]}
          totalPending={1}
          authToken="tok_test"
          onMarkTransfer={jest.fn()}
          onOpenImage={onOpenImage}
        />
      )
    })
    expect(findByText(tree.root, '🔍 原题图').length).toBeGreaterThan(0)
    act(() => {
      findPressableWithText(tree.root, '🔍 原题图').props.onPress()
    })
    expect(onOpenImage).toHaveBeenCalledWith(
      '/api/mistakes/9/image',
      expect.stringContaining('第 18 题'),
      expect.any(String)
    )
    act(() => {
      tree.unmount()
    })
  })

  it('DeskLiveStatusStrip 区分识题异常与偏糊状态，authedImageSource 仅对同源路径附加 Bearer', () => {
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskLiveStatusStrip
          hasCleanFrame
          blueprintStatus="failed"
          legible
          draftFrameCount={0}
          draftAnalysisWarm={false}
          hintsUsed={0}
          maxHints={2}
          paused={false}
          occluded={false}
          cameraConnected
          showThumbnails={false}
          onOpenImage={jest.fn()}
        />
      )
    })
    expect(findByText(tree.root, '识题异常·可重拍').length).toBeGreaterThan(0)
    act(() => {
      tree.unmount()
    })

    const sameOrigin = authedImageSource('/api/mistakes/9/image', 'secret_tok')
    expect(sameOrigin.headers).toEqual({ Authorization: 'Bearer secret_tok' })
    const thirdParty = authedImageSource('https://evil.example/a.jpg', 'secret_tok')
    expect(thirdParty.headers).toBeUndefined()
  })

  it('DeskLiveStatusStrip 展示撤脚手架横幅、零提示挑战态与双图定位框回调', () => {
    const onOpenImage = jest.fn()
    const cleanSrc = { uri: 'https://edu.executor.life/api/desk/sessions/s1/clean-frame?rev=1' }
    const draftSrc = { uri: 'https://edu.executor.life/api/desk/sessions/s1/draft-frame?rev=1' }
    const cleanReg = { label: 'PA与圆O相切', bbox: [0.1, 0.1, 0.5, 0.25] as [number, number, number, number] }
    const draftReg = { label: '核对：第 2 行', bbox: [0.2, 0.5, 0.7, 0.65] as [number, number, number, number] }
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskLiveStatusStrip
          hasCleanFrame
          blueprintStatus="ready"
          legible
          draftFrameCount={1}
          draftAnalysisWarm
          hintsUsed={0}
          maxHints={0}
          redoMode="solo_0"
          paused={false}
          occluded={false}
          cameraConnected
          showThumbnails
          cleanImgSource={cleanSrc}
          draftImgSource={draftSrc}
          cleanHighlightRegion={cleanReg}
          draftHighlightRegion={draftReg}
          onOpenImage={onOpenImage}
        />
      )
    })
    expect(findByText(tree.root, '零提示独立挑战').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '🏆 零提示挑战').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '🎯 已标条件·放大').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '🎯 已标疑点·放大').length).toBeGreaterThan(0)
    act(() => {
      findPressableWithText(tree.root, '最新草稿').props.onPress()
    })
    expect(onOpenImage).toHaveBeenCalledWith(
      draftSrc,
      '最新纸面草稿 (Tn)',
      expect.stringContaining('核对：第 2 行'),
      draftReg,
      'draft'
    )
    act(() => {
      tree.unmount()
    })
  })

  it('DeskYesterdayReviewCard 支持一键上灯杆重做与零提示挑战回调', () => {
    const onRedo = jest.fn()
    const item = makeItem({ saved_mistake_id: 77, clean_image_url: '/api/mistakes/77/image' })
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskYesterdayReviewCard
          items={[item]}
          totalPending={1}
          authToken="tok_test"
          onMarkTransfer={jest.fn()}
          onRedo={onRedo}
        />
      )
    })
    act(() => {
      findPressableWithText(tree.root, '上灯杆重做').props.onPress()
    })
    expect(onRedo).toHaveBeenLastCalledWith(item, 'fading_1')
    act(() => {
      findPressableWithText(tree.root, '零提示挑战').props.onPress()
    })
    expect(onRedo).toHaveBeenLastCalledWith(item, 'solo_0')
    act(() => {
      tree.unmount()
    })
  })

  it('ImageLightboxModal 关闭时不渲染，打开时支持 highlightRegion 展示', () => {
    let hiddenTree!: renderer.ReactTestRenderer
    act(() => {
      hiddenTree = renderer.create(
        <ImageLightboxModal visible={false} onClose={jest.fn()} />
      )
    })
    expect(hiddenTree.toJSON()).toBeNull()
    act(() => {
      hiddenTree.unmount()
    })

    let openTree!: renderer.ReactTestRenderer
    act(() => {
      openTree = renderer.create(
        <ImageLightboxModal
          visible
          source={{ uri: 'https://edu.executor.life/api/mistakes/1/image' }}
          title="原题图"
          highlightRegion={{ label: 'AB=AC', bbox: [0.1, 0.2, 0.5, 0.4] }}
          highlightTone="clean"
          onClose={jest.fn()}
        />
      )
    })
    expect(findByText(openTree.root, '原题图').length).toBeGreaterThan(0)
    act(() => {
      openTree.unmount()
    })

    expect(isValidBbox([0.1, 0.2, 0.5, 0.8])).toBe(true)
    expect(isValidBbox([0.1, 0.2, 0.5])).toBe(false)
    expect(isValidBbox([0.5, 0.2, 0.1, 0.8])).toBe(false)
    expect(isValidBbox([0.1, NaN, 0.5, 0.8])).toBe(false)
    expect(isValidBbox([-0.1, 0.2, 0.5, 0.8])).toBe(false)
  })

  it('DeskEveningPlanCard 支持快捷模板、先易后难排序、勾选完成、开灯杆陪练与手动添题', () => {
    const onSavePlan = jest.fn()
    const onParsePhoto = jest.fn()
    const onStartItem = jest.fn()

    // 空态：一键模板 + 拍清单
    let emptyTree!: renderer.ReactTestRenderer
    act(() => {
      emptyTree = renderer.create(
        <DeskEveningPlanCard
          plan={null}
          pacing={{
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
          }}
          onSavePlan={onSavePlan}
          onParsePhoto={onParsePhoto}
          onStartItemInDesk={onStartItem}
        />
      )
    })
    act(() => {
      findPressableWithText(emptyTree.root, '展开').props.onPress()
    })
    act(() => {
      findPressableWithText(emptyTree.root, '常规晚自习模板').props.onPress()
    })
    expect(onSavePlan).toHaveBeenCalledWith(
      expect.objectContaining({
        target_finish_time: '22:30',
        items: expect.arrayContaining([expect.objectContaining({ kind: 'base' })]),
      })
    )
    act(() => {
      emptyTree.unmount()
    })

    // 活跃态：先易后难排序 + 开陪练 + 添加新题
    const planItems = [
      { id: 'h1', title: '压轴第 24 题', kind: 'hard' as const, est_min: 12, status: 'pending' as const },
      { id: 'b1', title: '基础卷 1-15', kind: 'base' as const, est_min: 20, status: 'pending' as const },
    ]
    let activeTree!: renderer.ReactTestRenderer
    act(() => {
      activeTree = renderer.create(
        <DeskEveningPlanCard
          plan={{ study_date: '2026-12-23', target_finish_time: '22:30', items: planItems }}
          pacing={{
            total_count: 2,
            done_count: 0,
            parked_count: 0,
            remaining_count: 2,
            remaining_est_min: 32,
            remaining_hard_count: 1,
            remaining_base_count: 1,
            target_finish_time: '22:30',
            projected_finish_time: '22:18',
            buffer_min: 12,
            recommended_hard_budget_min: 10,
            needs_easy_first_sort: true,
            tone: 'ahead',
            message: '按当前节奏，今晚大概 22:18 就能收笔 🌙',
          }}
          onSavePlan={onSavePlan}
          onParsePhoto={onParsePhoto}
          onStartItemInDesk={onStartItem}
        />
      )
    })
    expect(findByText(activeTree.root, '预计收笔 22:18').length).toBeGreaterThan(0)
    act(() => {
      findPressableWithText(activeTree.root, '先易后难排好').props.onPress()
    })
    expect(onSavePlan).toHaveBeenLastCalledWith(
      expect.objectContaining({ sort_easy_first: true })
    )
    act(() => {
      const startBtns = activeTree.root.findAll(
        (node) => typeof node.props?.onPress === 'function' && findByText(node, '开陪练').length > 0
      )
      startBtns[0].props.onPress()
    })
    expect(onStartItem).toHaveBeenCalledWith(planItems[0])

    const input = activeTree.root.findByProps({
      placeholder: '添一项，如：压轴第 24 题 / 基础卷 1-15',
    })
    act(() => {
      input.props.onChangeText('二次函数综合题')
    })
    act(() => {
      findPressableWithText(activeTree.root, '+ 添加').props.onPress()
    })
    expect(onSavePlan).toHaveBeenLastCalledWith(
      expect.objectContaining({
        items: expect.arrayContaining([
          expect.objectContaining({ title: '二次函数综合题', kind: 'hard' }),
        ]),
      })
    )
    act(() => {
      activeTree.unmount()
    })
  })
})

describe('不抬头轻语音伴学（数学口语化、唤醒解析与离线偏好）', () => {
  beforeEach(async () => {
    await AsyncStorage.clear()
  })

  it('mathTextToSpeech 将 LaTeX 数学表达式转为自然中文口语', () => {
    const spoken = mathTextToSpeech(
      '在 $\\triangle ABC$ 中，$\\angle A = 90°$，$\\frac{1}{2}x^2 \\leqslant \\sqrt[3]{8}$ 且 $AB \\perp CD \\rightarrow x \\ge 0$？'
    )
    expect(spoken).toContain('三角形 ABC')
    expect(spoken).toContain('角 A = 90度')
    expect(spoken).toContain('2分之1x的平方 小于等于 三次根号8')
    expect(spoken).toContain('AB 垂直于 CD 推出 x 大于等于 0')
    expect(spoken).not.toContain('\\')
    expect(spoken).not.toContain('$')
    expect(spoken).not.toContain('slant')
    expect(spoken).not.toContain('arrow')

    const scienceSpoken = mathTextToSpeech(
      '\\(\\dfrac{1}{2}x^2\\) 与 \\[\\text{CaCO}_3\\] 及 \\mathrm{CO}_2\\uparrow，反应 \\ce{CaCO3 ->[\\Delta] CaO + CO2 ^}'
    )
    expect(scienceSpoken).toContain('2分之1x的平方')
    expect(scienceSpoken).toContain('碳酸钙')
    expect(scienceSpoken).toContain('二氧化碳气体')
    expect(scienceSpoken).toContain('加热生成')
    expect(scienceSpoken).not.toContain('\\')
    expect(scienceSpoken).not.toContain('[')
    expect(scienceSpoken).not.toContain(']')
  })

  it('parseVoiceCommand 在免唤醒模式防误触、在一键轻说模式直接提取意图与卡点', () => {
    // wake 模式忽略日常自言自语
    expect(parseVoiceCommand('嗯让我再画一条线看看', true)).toEqual({
      matched: false,
      intent: 'none',
      studentNote: '',
    })
    // wake 模式识别“下一笔”唤醒词并剥离前缀
    expect(parseVoiceCommand('下一笔，这里为什么推不动？', true)).toEqual({
      matched: true,
      intent: 'hint',
      studentNote: '这里为什么推不动',
    })
    expect(parseVoiceCommand('下一笔，看错了', true)).toEqual({
      matched: true,
      intent: 'misread',
      studentNote: '',
    })
    expect(parseVoiceCommand('下一笔，先暂停一下', true)).toEqual({
      matched: true,
      intent: 'pause',
      studentNote: '',
    })
    // oneshot 模式无需唤醒词
    expect(parseVoiceCommand('这一行写的是DB不是AB', false)).toEqual({
      matched: true,
      intent: 'hint',
      studentNote: '这一行写的是DB不是AB',
    })
    expect(parseVoiceCommand('啊', false).matched).toBe(false)
  })

  it('loadDeskVoicePrefs 默认严格静默，支持持久化往返与坏 JSON 兜底', async () => {
    expect(await loadDeskVoicePrefs()).toEqual(DEFAULT_DESK_VOICE_PREFS)
    await saveDeskVoicePrefs({ ttsEnabled: true, wakeListeningEnabled: false })
    expect(await loadDeskVoicePrefs()).toEqual({ ttsEnabled: true, wakeListeningEnabled: false })
    await AsyncStorage.setItem('edu.desk.voicePrefs.v1', '{bad json')
    expect(await loadDeskVoicePrefs()).toEqual(DEFAULT_DESK_VOICE_PREFS)
  })
})

describe('P2 收官闭环：家长端零监控 3 句话周报与周末 5 分钟第一步破题卡', () => {
  it('DeskParentWeeklyCard 渲染 3 句话温和周报与隐私说明', () => {
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskParentWeeklyCard
          theme="light"
          initialSummary={{
            period_days: 7,
            active_days: 4,
            total_problems: 6,
            avg_finish_time: '22:14',
            finish_delta_min: 18,
            transfer_pass_rate: 0.75,
            smart_stop_count: 3,
            sentences: [
              '本周伴学共 4 天，平均在 22:14 收笔，比上周提前了 18 分钟 🌙',
              '次日独立写出第一步的迁移通过率达到 75%，有 3 次主动留记号止损。',
              '今晚可以夸一句：“我发现你这周收笔越来越利落了，真棒！”',
            ],
            privacy_note: '不含草稿、原题内容与逐分钟轨迹。',
          }}
        />
      )
    })
    expect(findByText(tree.root, '3 句话温和周报').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '平均收笔 22:14（提前 18 分）').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '次日独立突破 75%').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '不含草稿、原题内容与逐分钟轨迹').length).toBeGreaterThan(0)
    act(() => {
      tree.unmount()
    })
  })

  it('DeskFirstStepDrillModal 优先展示带原图母题、支持画笔切换与上灯杆重做回调', () => {
    const onClose = jest.fn()
    const onRedoMistake = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskFirstStepDrillModal
          visible
          authToken="tok_test"
          onClose={onClose}
          onRedoMistake={onRedoMistake}
          drill={{
            focus_reason: 'aux_line',
            focus_label: '辅助线/模型卡壳',
            source_count: 3,
            real_photo_cards: [
              {
                mistake_id: 88,
                log_id: 12,
                title: '第 25 题 圆切线',
                topic_tag: '圆的切线',
                stuck_reason_label: '辅助线/模型卡壳',
                question_text: '已知 PA 与圆 O 相切',
                image_url: '/api/mistakes/88/image',
                first_step_goal: '限 90 秒在图上圈出条件并试画草线',
                self_check_clue: '想想切点与圆心连线带来什么角',
              },
            ],
            drills: [
              {
                title: '变式巩固题',
                topic_tag: '相似三角形',
                stuck_reason_label: '辅助线/模型卡壳',
                problem_text: '在三角形 ABC 中……',
                first_step_goal: '只写出第一步相似比例式',
                self_check_clue: '找公共角与对应边',
              },
            ],
          }}
        />
      )
    })
    expect(findByText(tree.root, '第 25 题 圆切线').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '试画辅助线').length).toBeGreaterThan(0)
    act(() => {
      findPressableWithText(tree.root, '核对第一步自检点').props.onPress()
    })
    expect(findByText(tree.root, '想想切点与圆心连线带来什么角').length).toBeGreaterThan(0)
    act(() => {
      findPressableWithText(tree.root, '上灯杆完整重做这题').props.onPress()
    })
    expect(onClose).toHaveBeenCalled()
    expect(onRedoMistake).toHaveBeenCalledWith(88, 12)
    act(() => {
      tree.unmount()
    })
  })
})