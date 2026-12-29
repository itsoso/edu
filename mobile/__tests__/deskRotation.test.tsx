import { afterEach, describe, expect, it, jest } from '@jest/globals'
import React from 'react'
import { Pressable, Text } from 'react-native'
import renderer, { act } from 'react-test-renderer'
import CuratorBlock from '../src/components/CuratorBlock'
import DeskCleanCropModal from '../src/components/DeskCleanCropModal'
import DeskLiveCameraView from '../src/components/DeskLiveCameraView'
import { toMobileLanMjpegUrl } from '../src/components/DeskWebRtcBridge'
import DeskLiveStatusStrip from '../src/components/DeskLiveStatusStrip'
import DeskYesterdayReviewCard from '../src/components/DeskYesterdayReviewCard'
import ImageLightboxModal from '../src/components/ImageLightboxModal'
import { api, deskImageSource } from '../src/lib/api'

function extractText(node: renderer.ReactTestInstance): string {
  return node.findAllByType(Text).map((t) => {
    const c = t.props.children
    if (Array.isArray(c)) return c.map((x) => (x == null ? '' : String(x))).join('')
    return c == null ? '' : String(c)
  }).join('')
}

function findPressableWithText(root: renderer.ReactTestInstance, substr: string) {
  const matches = root.findAllByType(Pressable).filter((p) => extractText(p).includes(substr))
  const found = matches[matches.length - 1]
  if (!found) {
    throw new Error(`Pressable containing "${substr}" not found`)
  }
  return found
}

afterEach(() => {
  jest.restoreAllMocks()
})

describe('Desk 画面旋转交互与全屏图旋转', () => {
  it('DeskLiveCameraView 顶栏与底栏均提供清晰的一键左/右旋转按钮', () => {
    jest.spyOn(api, 'getDeskLiveFrameMeta').mockResolvedValue({
      has_live_frame: true,
      live_revision: 12,
      live_view: true,
      camera_connected: true,
      paused: false,
      ended: false,
      rotation: 0,
    })
    const onUpdateSettings = jest.fn()

    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskLiveCameraView
          sessionId="sid_rot_pad"
          authToken="tok"
          cameraConnected
          paused={false}
          cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: true }}
          onToggleLiveView={jest.fn()}
          onUpdateCameraSettings={onUpdateSettings}
        />
      )
    })

    act(() => {
      findPressableWithText(tree.root, '🔄 旋转').props.onPress()
      findPressableWithText(tree.root, '⚙️ 机位微调').props.onPress()
    })
    act(() => {
      findPressableWithText(tree.root, '↺ 左转').props.onPress()
      findPressableWithText(tree.root, '↻ 右转 0°').props.onPress()
    })

    expect(onUpdateSettings).toHaveBeenNthCalledWith(1, { rotation: 90 }, false)
    expect(onUpdateSettings).toHaveBeenNthCalledWith(2, { rotation: 270 }, false)
    expect(onUpdateSettings).toHaveBeenNthCalledWith(3, { rotation: 90 }, false)
    act(() => tree.unmount())
  })

  it('ImageLightboxModal 支持左转/右转 90° 查看并在切换图片时自动归零', () => {
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <ImageLightboxModal
          visible
          source={{ uri: 'https://edu.executor.life/api/desk/sessions/s1/clean-frame?rev=1' }}
          title="干净原题 (T0)"
          onClose={jest.fn()}
        />
      )
    })

    act(() => {
      findPressableWithText(tree.root, '↻ 右转').props.onPress()
    })
    expect(extractText(tree.root)).toContain('↻ 右转 90°')

    act(() => {
      findPressableWithText(tree.root, '↺ 左转').props.onPress()
      findPressableWithText(tree.root, '↺ 左转').props.onPress()
    })
    expect(extractText(tree.root)).toContain('↻ 右转 270°')

    // 切换新图片源后自动复位 0°
    act(() => {
      tree.update(
        <ImageLightboxModal
          visible
          source={{ uri: 'https://edu.executor.life/api/desk/sessions/s1/clean-frame?rev=2' }}
          title="干净原题 (T0)"
          onClose={jest.fn()}
        />
      )
    })
    expect(extractText(tree.root)).not.toContain('270°')
    act(() => tree.unmount())
  })

  it('deskImageSource 支持 thumb 轻量化参数，且 DeskYesterdayReviewCard 在昨晚记录为空时展示错题本待攻克卡片', () => {
    const thumbSrc = deskImageSource('sid_1', 'draft-frame', 7, 'tok', { thumb: true })
    expect(thumbSrc.uri).toContain('/draft-frame?rev=7&thumb=1')
    const fullSrc = deskImageSource('sid_1', 'draft-frame', 7, 'tok')
    expect(fullSrc.uri).toContain('/draft-frame?rev=7')
    expect(fullSrc.uri).not.toContain('thumb=1')

    const onRedoErrorbook = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskYesterdayReviewCard
          items={[]}
          totalPending={0}
          errorbookSuggestions={[
            { mistake_id: 45, subject: '科学', title: '滑轮组机械效率', reason: '计算错' },
          ]}
          onMarkTransfer={jest.fn()}
          onRedoErrorbook={onRedoErrorbook}
        />
      )
    })

    expect(extractText(tree.root)).toContain('错题本待攻克')
    expect(extractText(tree.root)).toContain('滑轮组机械效率')
    act(() => {
      findPressableWithText(tree.root, '上灯杆重做').props.onPress()
    })
    expect(onRedoErrorbook).toHaveBeenCalledWith(45, 'fading_1')
    act(() => tree.unmount())
  })

  it('DeskCleanCropModal 支持竖屏点图框选单题并确认裁剪，且 DeskLiveStatusStrip 暴露选单题入口与已识题状态', () => {
    const onConfirmCrop = jest.fn()
    const onRotateClean = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskCleanCropModal
          visible
          source={{ uri: 'https://edu.executor.life/api/desk/sessions/s1/clean-frame?rev=2' }}
          onConfirmCrop={onConfirmCrop}
          onRotateClean={onRotateClean}
          onClose={jest.fn()}
        />
      )
    })

    // 旋转原题按钮
    act(() => {
      findPressableWithText(tree.root, '🔄 旋转 90°').props.onPress()
    })
    expect(onRotateClean).toHaveBeenCalledWith(90)

    // 模拟舞台尺寸布局并轻点中下方位置，再切大题含图档并确认裁剪
    const stagePressable = tree.root
      .findAllByType(Pressable)
      .find((p) => typeof p.props.onLayout === 'function')
    expect(stagePressable).toBeDefined()
    act(() => {
      stagePressable!.props.onLayout({ nativeEvent: { layout: { width: 400, height: 300 } } })
    })
    act(() => {
      stagePressable!.props.onPress({ nativeEvent: { locationX: 200, locationY: 180 } })
    })
    act(() => {
      findPressableWithText(tree.root, '大题含图').props.onPress()
    })
    act(() => {
      findPressableWithText(tree.root, '✂️ 只裁出框中这题并重识').props.onPress()
    })
    expect(onConfirmCrop).toHaveBeenCalledTimes(1)
    const box = onConfirmCrop.mock.calls[0][0] as { x1: number; y1: number; x2: number; y2: number }
    expect(box.x1).toBeGreaterThanOrEqual(0)
    expect(box.x2).toBeLessThanOrEqual(1)
    expect(box.x2 - box.x1).toBeGreaterThanOrEqual(0.7)
    act(() => tree.unmount())

    // DeskLiveStatusStrip 展示「✓ 已识题·可求助」与「✂️ 选单题」按钮
    const onOpenCropClean = jest.fn()
    act(() => {
      tree = renderer.create(
        <DeskLiveStatusStrip
          hasCleanFrame
          blueprintStatus="solving"
          legible
          draftFrameCount={0}
          draftAnalysisWarm={false}
          hintsUsed={0}
          maxHints={2}
          paused={false}
          occluded={false}
          cameraConnected
          showThumbnails
          cleanImgSource={{ uri: 'https://edu.executor.life/api/desk/sessions/s_strip/clean-frame?rev=1' }}
          cleanThumbSource={{ uri: 'https://edu.executor.life/api/desk/sessions/s_strip/clean-frame?rev=1&thumb=1' }}
          onOpenImage={jest.fn()}
          onOpenCropClean={onOpenCropClean}
        />
      )
    })

    const stripText = extractText(tree.root)
    expect(stripText).toContain('✓ 已识题·可求助')
    act(() => {
      findPressableWithText(tree.root, '✂️ 选单题').props.onPress({ stopPropagation: () => {} })
    })
    expect(onOpenCropClean).toHaveBeenCalledTimes(1)
    act(() => tree.unmount())

    // 无原图纯文本错题重做态：态势条应展示「✓ 题干已载入」而非「待远程拍摄」
    act(() => {
      tree = renderer.create(
        <DeskLiveStatusStrip
          hasCleanFrame={false}
          hasTextExtract
          blueprintStatus="solving"
          legible
          draftFrameCount={0}
          draftAnalysisWarm={false}
          hintsUsed={0}
          maxHints={1}
          redoMode="fading_1"
          paused={false}
          occluded={false}
          cameraConnected
          showThumbnails={false}
          onOpenImage={jest.fn()}
        />
      )
    })
    const textRedoStrip = extractText(tree.root)
    expect(textRedoStrip).toContain('✓ 题干已载入')
    expect(textRedoStrip).toContain('✓ 已识题·可求助')
    expect(textRedoStrip).not.toContain('待远程拍摄')
    act(() => tree.unmount())
  })

  it('DeskLiveCameraView 支持一键切换大窗/收小，且 CuratorBlock 错题卡片直跳上灯杆重做或讲给 AI', async () => {
    jest.spyOn(api, 'getDeskLiveFrameMeta').mockResolvedValue({
      has_live_frame: true,
      live_revision: 5,
      live_view: true,
      camera_connected: true,
      paused: false,
      ended: false,
      rotation: 0,
    })

    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskLiveCameraView
          sessionId="sid_zoom_toggle"
          authToken="tok"
          cameraConnected
          paused={false}
          cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: true }}
          onToggleLiveView={jest.fn()}
          onUpdateCameraSettings={jest.fn()}
        />
      )
    })

    expect(extractText(tree.root)).toContain('⤢ 大窗')
    act(() => {
      findPressableWithText(tree.root, '⤢ 大窗').props.onPress()
    })
    expect(extractText(tree.root)).toContain('⤡ 收小')
    act(() => tree.unmount())

    // CuratorBlock: 科学错题提供「🖋️ 上灯杆重做」与「🎓 讲给 AI」，且点击重做不提前标完成
    jest.spyOn(api, 'getCuratedToday').mockResolvedValue({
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
          rationale: '63天未碰，记忆需重建',
          estimated_minutes: 5,
          priority: 1,
          status: 'pending',
          completed_at: null,
          created_at: '2026-12-28T01:00:00Z',
        },
        {
          id: 1544,
          kind: 'review_mistake',
          source_table: 'mistakes',
          source_id: 20,
          subject: '社会',
          title: '复习社会 · 宪法原则',
          description: '理解民主集中制',
          rationale: '巩固基础',
          estimated_minutes: 5,
          priority: 1,
          status: 'pending',
          completed_at: null,
          created_at: '2026-12-28T01:00:00Z',
        },
      ],
    })
    const completeSpy = jest.spyOn(api, 'completeCuratedItem').mockResolvedValue({ ok: true })
    const onNavigate = jest.fn()

    await act(async () => {
      tree = renderer.create(<CuratorBlock onNavigate={onNavigate} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(extractText(tree.root)).toContain('🖋️ 上灯杆重做')
    act(() => {
      findPressableWithText(tree.root, '🖋️ 上灯杆重做').props.onPress()
    })
    expect(completeSpy).not.toHaveBeenCalled()
    expect(onNavigate).toHaveBeenCalledWith(
      'Desk',
      expect.objectContaining({ redoMistakeId: 45, redoMode: 'fading_1' })
    )
    act(() => tree.unmount())
  })

  it('Build 54: DeskLiveCameraView 在局域网地址可用时优先使用 15fps MJPEG 直连并在超时后自动回退云中继', () => {
    expect(toMobileLanMjpegUrl('http://192.168.31.18:54321/frame.jpg?token=tok123')).toBe(
      'http://192.168.31.18:54321/stream.mjpeg?token=tok123'
    )
    expect(toMobileLanMjpegUrl('https://edu.executor.life/frame.jpg?token=tok123')).toBeNull()

    const metaSpy = jest.spyOn(api, 'getDeskLiveFrameMeta').mockResolvedValue({
      has_live_frame: true,
      live_revision: 8,
      live_view: true,
      camera_connected: true,
      paused: false,
      ended: false,
      rotation: 0,
    })

    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskLiveCameraView
          sessionId="sid_lan_mjpeg"
          authToken="tok"
          cameraConnected
          paused={false}
          lanPreviewUrl="http://192.168.31.18:54321/frame.jpg?token=tok123"
          cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: true }}
          onToggleLiveView={jest.fn()}
          onUpdateCameraSettings={jest.fn()}
        />
      )
    })

    // 局域网 MJPEG 模式挂起时，不打扰云中继轮询，且内嵌 WebView 指向 stream.mjpeg
    const wv = tree.root.findByType('WebView' as any)
    expect(wv.props.source.html).toContain('http://192.168.31.18:54321/stream.mjpeg?token=tok123')
    expect(metaSpy).not.toHaveBeenCalled()

    // 模拟首帧就绪 -> 顶栏展示 ⚡ 局域网 MJPEG · 15fps
    act(() => {
      wv.props.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready', width: 720, height: 540 }) } })
    })
    expect(extractText(tree.root)).toContain('⚡ 局域网 MJPEG · 15fps')

    // 模拟离开局域网超时 -> 自动切回云中继拉帧并展示 ⚡ 试直连
    act(() => {
      wv.props.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'error', reason: 'timeout' }) } })
    })
    expect(metaSpy).toHaveBeenCalledWith('sid_lan_mjpeg')
    expect(extractText(tree.root)).toContain('⚡ 试直连')
    act(() => tree.unmount())
  })

  it('Build 55: DeskLiveCameraView 内置实时翻译面板支持一键译当前画面与本页追问', async () => {
    jest.spyOn(api, 'getDeskLiveFrameMeta').mockResolvedValue({
      has_live_frame: true,
      live_revision: 3,
      live_view: true,
      camera_connected: true,
      paused: false,
      ended: false,
      rotation: 0,
    })
    const trSpy = jest.spyOn(api, 'translateDeskSession').mockResolvedValue({
      status: 'ok',
      mode: 'exam',
      latency_ms: 1620,
      translation: {
        legible: true,
        detected_kind: 'exam',
        title: '阅读理解 B 篇',
        summary: '介绍了城市绿化对降温的积极作用。',
        paragraphs: [
          { en: 'Urban trees significantly reduce heat islands.', zh: '城市树木能显著缓解热岛效应。' },
        ],
        glossary: [
          { word: 'significantly', meaning: '显著地', note: '阅读高频副词' },
        ],
        key_sentence: null,
        exam_tip: '注意 significantly 对应的程度副词替换考点。',
      },
    })

    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskLiveCameraView
          sessionId="sid_tr_55"
          authToken="tok"
          cameraConnected
          paused={false}
          cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: true }}
          onToggleLiveView={jest.fn()}
          onUpdateCameraSettings={jest.fn()}
        />
      )
    })

    act(() => {
      findPressableWithText(tree.root, '📖 实时翻译').props.onPress()
    })
    expect(extractText(tree.root)).toContain('📖 译当前画面')

    act(() => {
      findPressableWithText(tree.root, '⚙️ 模式/高清').props.onPress()
    })
    act(() => {
      findPressableWithText(tree.root, '📝 英语做题').props.onPress()
    })
    await act(async () => {
      findPressableWithText(tree.root, '📖 译当前画面').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(trSpy).toHaveBeenCalledWith(
      'sid_tr_55',
      expect.objectContaining({ mode: 'exam', auto: false })
    )
    expect(extractText(tree.root)).toContain('城市树木能显著缓解热岛效应。')
    expect(extractText(tree.root)).toContain('significantly')
    expect(extractText(tree.root)).toContain('做题线索')
    act(() => tree.unmount())
  })

  it('Build 55: DeskLiveCameraView 内置作业实时核对支持补充作答、一键校验与折叠解析', async () => {
    jest.spyOn(api, 'getDeskLiveFrameMeta').mockResolvedValue({
      has_live_frame: true,
      live_revision: 4,
      live_view: true,
      camera_connected: true,
      paused: false,
      ended: false,
      rotation: 0,
    })
    const checkSpy = jest.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      cropped: false,
      latency_ms: 1380,
      check: {
        legible: true,
        subject: '英语',
        overall_summary: '第 1 题选 B 有误，建议再看时态线索。',
        items: [
          {
            question_ref: '第 1 题',
            question_summary: 'Where is Tom? He ___ to the library.',
            detected_answer: '手写 B',
            verdict: 'incorrect',
            feedback: 'B 表示去过已回来，与题干语境不符。',
            hint: '区分 has been to 与 has gone to。',
            correct_explanation: '正确选项是 C（has gone）。',
          },
        ],
      },
    })

    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskLiveCameraView
          sessionId="sid_chk_55"
          authToken="tok"
          cameraConnected
          paused={false}
          cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: true }}
          onToggleLiveView={jest.fn()}
          onUpdateCameraSettings={jest.fn()}
        />
      )
    })

    act(() => {
      findPressableWithText(tree.root, '📖 实时翻译').props.onPress()
    })

    const noteInput = tree.root
      .findAllByType(require('react-native').TextInput)
      .find((el) => String(el.props.placeholder || '').includes('第一题我写了B'))
    expect(noteInput).toBeDefined()
    act(() => {
      noteInput!.props.onChangeText('第一题我写了B')
    })

    await act(async () => {
      findPressableWithText(tree.root, '✅ 校验我的作答').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(checkSpy).toHaveBeenCalledWith(
      'sid_chk_55',
      expect.objectContaining({ studentNote: '第一题我写了B', source: 'live' })
    )
    const beforeReveal = extractText(tree.root)
    expect(beforeReveal).toContain('❌ 有误')
    expect(beforeReveal).toContain('作答：手写 B')
    expect(beforeReveal).not.toContain('正确选项是 C')

    act(() => {
      findPressableWithText(tree.root, '👀 展开核对答案与解析').props.onPress()
    })
    expect(extractText(tree.root)).toContain('正确选项是 C')
    act(() => tree.unmount())
  })

  it('Build 56: DeskLiveCameraView 顶栏一级「✅ 核对作答」一键直检、支持写完自动检与收进错题本', async () => {
    jest.spyOn(api, 'getDeskLiveFrameMeta').mockResolvedValue({
      has_live_frame: true,
      live_revision: 6,
      live_view: true,
      camera_connected: true,
      paused: false,
      ended: false,
      rotation: 0,
    })
    const checkSpy = jest.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 1210,
      check: {
        legible: true,
        subject: '英语',
        overall_summary: '第 1 题选 B 需复核。',
        items: [
          {
            question_ref: '第 1 题',
            question_summary: 'He ___ to Beijing twice.',
            detected_answer: '手写 B',
            verdict: 'incorrect',
            feedback: '应区分去过已回来和去了未回来。',
            hint: '留意 twice 提示。',
            correct_explanation: '正确选项为 has been to。',
          },
        ],
      },
    })
    const saveMistakeSpy = jest.spyOn(api, 'saveDeskCheckMistake').mockResolvedValue({
      ok: true,
      mistake_id: 77,
      has_image: true,
    })

    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskLiveCameraView
          sessionId="sid_b56"
          authToken="tok"
          cameraConnected
          paused={false}
          cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: true }}
          onToggleLiveView={jest.fn()}
          onUpdateCameraSettings={jest.fn()}
        />
      )
    })

    // 顶栏一级按钮「✅ 核对作答」一键打开面板并立即触发核对
    await act(async () => {
      findPressableWithText(tree.root, '✅ 核对作答').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(checkSpy).toHaveBeenCalledWith(
      'sid_b56',
      expect.objectContaining({ source: 'live', auto: false })
    )
    expect(extractText(tree.root)).toContain('📌 收进错题本')

    // 切换写完自动检
    act(() => {
      findPressableWithText(tree.root, '⚡ 写完自动检').props.onPress()
    })
    expect(extractText(tree.root)).toContain('⚡ 写完自动检 · 开')

    // 一键收入错题本
    await act(async () => {
      findPressableWithText(tree.root, '📌 收进错题本').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(saveMistakeSpy).toHaveBeenCalledWith(
      'sid_b56',
      expect.objectContaining({
        subject: '英语',
        question_ref: '第 1 题',
        detected_answer: '手写 B',
      })
    )
    expect(extractText(tree.root)).toContain('✓ 已收错题本 #77')
    act(() => tree.unmount())
  })

  it('Build 57: 移动端语音播报开关双向同步、开启即时播报，且支持作业核对自动朗读与英词 en-US 发音', async () => {
    const voiceMod = require('../src/lib/deskVoice')
    const origSupported = voiceMod.deskVoiceNative.isSupported
    voiceMod.deskVoiceNative.isSupported = true
    const speakSpy = jest.spyOn(voiceMod.deskVoiceNative, 'speak').mockImplementation(() => {})
    const speakEnSpy = jest.spyOn(voiceMod.deskVoiceNative, 'speakEnglish').mockImplementation(() => {})

    jest.spyOn(api, 'getDeskLiveFrameMeta').mockResolvedValue({
      has_live_frame: true,
      live_revision: 7,
      live_view: true,
      camera_connected: true,
      paused: false,
      ended: false,
      rotation: 0,
    })
    jest.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 920,
      check: {
        legible: true,
        subject: '英语',
        overall_summary: '第一题选 B 有误。',
        items: [
          {
            question_ref: '第 1 题',
            question_summary: 'Where is Tom?',
            detected_answer: '手写 B',
            verdict: 'incorrect',
            feedback: 'B 不符合语境。',
            hint: '区分 has been to 和 has gone to。',
            correct_explanation: '选 C。',
          },
        ],
      },
    })

    let tree!: renderer.ReactTestRenderer
    try {
      await act(async () => {
        tree = renderer.create(
          <DeskLiveCameraView
            sessionId="sid_tts_57"
            authToken="tok"
            cameraConnected
            paused={false}
            cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: true }}
            onToggleLiveView={jest.fn()}
            onUpdateCameraSettings={jest.fn()}
          />
        )
        await Promise.resolve()
      })

      act(() => {
        findPressableWithText(tree.root, '📖 实时翻译').props.onPress()
      })
      await act(async () => {
        await Promise.resolve()
      })

      // 开启播报开关 -> 立即试播确认并持久化偏好
      act(() => {
        findPressableWithText(tree.root, '🔇 朗读关').props.onPress()
      })
      expect(extractText(tree.root)).toContain('🔊 朗读开')
      expect(speakSpy).toHaveBeenCalledWith('语音播报已开启', expect.objectContaining({ rate: 0.48 }))

      // 执行核对 -> 自动朗读核对结果与提示
      await act(async () => {
        findPressableWithText(tree.root, '✅ 校验我的作答').props.onPress()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(speakSpy).toHaveBeenCalledWith(
        expect.stringContaining('B 不符合语境'),
        expect.any(Object)
      )
      expect(speakEnSpy).not.toHaveBeenCalled()
      act(() => tree.unmount())
    } finally {
      voiceMod.deskVoiceNative.isSupported = origSupported
    }
  })

  it('Build 58: DeskTranslatePanel 支持术语卡 +⭐ 收藏生词、生词本遮挡自测与翻页历史 0ms 回看', async () => {
    jest.spyOn(api, 'getDeskLiveFrameMeta').mockResolvedValue({
      has_live_frame: true,
      live_revision: 9,
      live_view: true,
      camera_connected: true,
      paused: false,
      ended: false,
      rotation: 0,
    })
    const trSpy = jest
      .spyOn(api, 'translateDeskSession')
      .mockResolvedValueOnce({
        status: 'ok',
        mode: 'paper',
        latency_ms: 950,
        translation: {
          legible: true,
          detected_kind: 'paper',
          title: 'PageAlpha',
          summary: '第一页摘要内容。',
          paragraphs: [{ en: 'Gradient descent converges.', zh: '梯度下降收敛。' }],
          glossary: [{ word: 'gradient', meaning: '梯度', note: '数学术语' }],
          key_sentence: null,
          exam_tip: '',
        },
      })
      .mockResolvedValueOnce({
        status: 'ok',
        mode: 'paper',
        latency_ms: 910,
        translation: {
          legible: true,
          detected_kind: 'paper',
          title: 'PageBeta',
          summary: '第二页摘要内容。',
          paragraphs: [{ en: 'Loss decreases.', zh: '损失下降。' }],
          glossary: [],
          key_sentence: null,
          exam_tip: '',
        },
      })
    jest
      .spyOn(api, 'listDeskVocab')
      .mockResolvedValueOnce({ active_count: 0, mastered_count: 0, items: [] })
      .mockResolvedValue({
        active_count: 1,
        mastered_count: 0,
        items: [
          {
            id: 601,
            word: 'gradient',
            phonetic: '',
            meaning: '梯度',
            note: '数学术语',
            context_en: 'Gradient descent converges.',
            source_title: 'PageAlpha',
            mode: 'paper',
            seen_count: 1,
            mastered: false,
            created_at: '2026-12-28',
            updated_at: '2026-12-28',
          },
        ],
      })
    const saveVocabSpy = jest.spyOn(api, 'saveDeskVocab').mockResolvedValue({
      ok: true,
      existed: false,
      item: {
        id: 601,
        word: 'gradient',
        phonetic: '',
        meaning: '梯度',
        note: '数学术语',
        context_en: 'Gradient descent converges.',
        source_title: 'PageAlpha',
        mode: 'paper',
        seen_count: 1,
        mastered: false,
        created_at: '2026-12-28',
        updated_at: '2026-12-28',
      },
    })
    const updateVocabSpy = jest.spyOn(api, 'updateDeskVocab').mockResolvedValue({
      ok: true,
      item: {
        id: 601,
        word: 'gradient',
        phonetic: '',
        meaning: '梯度',
        note: '数学术语',
        context_en: '',
        source_title: 'PageAlpha',
        mode: 'paper',
        seen_count: 1,
        mastered: true,
        created_at: '2026-12-28',
        updated_at: '2026-12-28',
      },
    })

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <DeskLiveCameraView
          sessionId="sid_b58"
          authToken="tok"
          cameraConnected
          paused={false}
          cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: true }}
          onToggleLiveView={jest.fn()}
          onUpdateCameraSettings={jest.fn()}
        />
      )
      await Promise.resolve()
    })

    act(() => {
      findPressableWithText(tree.root, '📖 实时翻译').props.onPress()
    })
    await act(async () => {
      findPressableWithText(tree.root, '📖 译当前画面').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(extractText(tree.root)).toContain('第一页摘要内容。')

    await act(async () => {
      findPressableWithText(tree.root, '+⭐').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(saveVocabSpy).toHaveBeenCalledWith(
      expect.objectContaining({ word: 'gradient', meaning: '梯度' })
    )
    expect(extractText(tree.root)).toContain('⭐ 已收')

    // 译第 2 页 -> 历史快切条切回第 1 页（不额外调 API）
    await act(async () => {
      findPressableWithText(tree.root, '📖 译当前画面').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(extractText(tree.root)).toContain('第二页摘要内容。')
    act(() => {
      findPressableWithText(tree.root, 'PageAlpha').props.onPress()
    })
    expect(extractText(tree.root)).toContain('第一页摘要内容。')
    expect(trSpy).toHaveBeenCalledTimes(2)

    // 打开生词本抽屉 -> 遮挡自测 -> 点记住了
    await act(async () => {
      findPressableWithText(tree.root, '⭐ 生词本').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    act(() => {
      findPressableWithText(tree.root, '🙈 遮挡自测').props.onPress()
    })
    expect(extractText(tree.root)).toContain('轻点显示释义')
    await act(async () => {
      findPressableWithText(tree.root, '✓ 记住了').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(updateVocabSpy).toHaveBeenCalledWith(601, true)
    act(() => tree.unmount())
  })

  it('Build 59: DeskTranslatePanel 支持单机无相机「📷 拍照核对」与核对快捷追问芯片', async () => {
    const DeskTranslatePanel = require('../src/components/DeskTranslatePanel').default
    const imgPicker = require('react-native-image-picker')
    jest.spyOn(api, 'listDeskVocab').mockResolvedValue({ active_count: 0, mastered_count: 0, items: [] })
    jest.spyOn(imgPicker, 'launchCamera').mockResolvedValue({
      assets: [{ base64: 'ZmFrZV9qcGc=' }],
    })
    const soloCheckSpy = jest.spyOn(api, 'checkDeskWorkStandalone').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 870,
      check: {
        legible: true,
        subject: '英语',
        overall_summary: '第一题选 B 有误。',
        items: [
          {
            question_ref: '第 1 题',
            question_summary: 'He ___ to London.',
            detected_answer: 'B',
            verdict: 'incorrect',
            feedback: 'B 时态不对。',
            hint: '注意现在完成时。',
            correct_explanation: '选 C。',
          },
        ],
      },
    })
    const soloAskSpy = jest.spyOn(api, 'askDeskTranslationStandalone').mockResolvedValue({
      ok: true,
      answer: '这里强调动作对现在的影响，应用完成时。',
      latency_ms: 640,
    })

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <DeskTranslatePanel sessionId={null} cameraConnected={false} paused={false} />
      )
      await Promise.resolve()
    })

    expect(extractText(tree.root)).toContain('📷 拍照核对')

    await act(async () => {
      findPressableWithText(tree.root, '📷 拍照核对').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(soloCheckSpy).toHaveBeenCalledWith(
      expect.objectContaining({ imageB64: 'data:image/jpeg;base64,ZmFrZV9qcGc=' })
    )
    expect(extractText(tree.root)).toContain('为什么我选的错？')

    await act(async () => {
      findPressableWithText(tree.root, '为什么我选的错？').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(soloAskSpy).toHaveBeenCalledWith(
      '为什么我选的错？',
      expect.objectContaining({ title: '作业核对 · 英语' }),
      'auto'
    )
    expect(extractText(tree.root)).toContain('强调动作对现在的影响')
    act(() => tree.unmount())
  })

  it('Build 60: 移动端整卷批改统计/全收错题/模糊旋转自救与 CuratorBlock 生词待复习直达', async () => {
    const DeskTranslatePanel = require('../src/components/DeskTranslatePanel').default
    jest.spyOn(api, 'listDeskVocab').mockResolvedValue({ active_count: 5, mastered_count: 0, items: [] })
    jest.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 990,
      check: {
        legible: false,
        subject: '英语',
        overall_summary: '2 题待改。',
        items: [
          {
            question_ref: '第 1 题',
            question_summary: 'Q1',
            detected_answer: 'B',
            verdict: 'incorrect',
            feedback: '错一。',
            hint: '提示一。',
            correct_explanation: '解析一。',
          },
          {
            question_ref: '第 2 题',
            question_summary: 'Q2',
            detected_answer: 'D',
            verdict: 'partial',
            feedback: '偏二。',
            hint: '提示二。',
            correct_explanation: '解析二。',
          },
        ],
      },
    })
    const saveMistakeSpy = jest
      .spyOn(api, 'saveDeskCheckMistake')
      .mockResolvedValueOnce({ ok: true, mistake_id: 101, has_image: true })
      .mockResolvedValueOnce({ ok: true, mistake_id: 102, has_image: true })
    const onRotate90 = jest.fn()

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <DeskTranslatePanel
          sessionId="sid_b60"
          cameraConnected
          paused={false}
          onRotate90={onRotate90}
        />
      )
      await Promise.resolve()
    })

    await act(async () => {
      findPressableWithText(tree.root, '✅ 校验我的作答').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    const txt = extractText(tree.root)
    expect(txt).toContain('错1')
    expect(txt).toContain('偏1')
    expect(txt).toContain('📌 全收错题 (2)')

    act(() => {
      findPressableWithText(tree.root, '🔄 旋转 90°').props.onPress()
    })
    expect(onRotate90).toHaveBeenCalledTimes(1)

    await act(async () => {
      findPressableWithText(tree.root, '📌 全收错题 (2)').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(saveMistakeSpy).toHaveBeenCalledTimes(2)
    expect(extractText(tree.root)).toContain('✓ 已收错题本 #101')
    expect(extractText(tree.root)).toContain('✓ 已收错题本 #102')
    act(() => tree.unmount())

    // CuratorBlock: 有待复习生词时点击「去自测 →」导航至 Desk openPanel='vocab'
    jest.spyOn(api, 'getCuratedToday').mockResolvedValueOnce({ date: '2026-12-28', items: [] })
    jest.spyOn(api, 'listDeskVocab').mockResolvedValueOnce({ active_count: 5, mastered_count: 0, items: [] })
    const onNavigate = jest.fn()
    await act(async () => {
      tree = renderer.create(<CuratorBlock onNavigate={onNavigate} />)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(extractText(tree.root)).toContain('伴读生词待复习（5 词）')
    act(() => {
      findPressableWithText(tree.root, '去自测 →').props.onPress()
    })
    expect(onNavigate).toHaveBeenCalledWith(
      'Desk',
      expect.objectContaining({ openPanel: 'vocab' })
    )
    act(() => tree.unmount())
  })

  it('Build 61: 移动端 WebRTC 鲜帧直采、生词检索与遮挡自测进度全显全遮', async () => {
    const DeskTranslatePanel = require('../src/components/DeskTranslatePanel').default
    const sampleVocab = [
      {
        id: 801,
        word: 'Momentum',
        phonetic: '',
        meaning: '动量',
        note: '物理',
        context_en: '',
        source_title: 'Physics',
        mode: 'paper' as const,
        seen_count: 1,
        mastered: false,
        created_at: '2026-12-28',
        updated_at: '2026-12-28',
      },
      {
        id: 802,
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
    const listVocabSpy = jest.spyOn(api, 'listDeskVocab').mockImplementation(async (_st, _lim, q) => ({
      active_count: 2,
      mastered_count: 0,
      items: q ? sampleVocab.filter((v) => v.word.toLowerCase().includes(q.toLowerCase())) : sampleVocab,
    }))
    const captureRtcFrameB64 = jest.fn(async () => 'data:image/jpeg;base64,RTC_FRESH_FRAME')
    const checkSpy = jest.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 620,
      check: {
        legible: true,
        subject: '物理',
        overall_summary: '核对完成。',
        items: [
          {
            question_ref: '第 18 题',
            question_summary: '滑轮组',
            detected_answer: 'C',
            verdict: 'correct',
            feedback: '正确。',
            hint: '',
            correct_explanation: '',
          },
        ],
      },
    })

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <DeskTranslatePanel
          sessionId="sid_b61"
          cameraConnected
          paused={false}
          initialVocabOpen
          captureRtcFrameB64={captureRtcFrameB64}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    // 1. WebRTC 鲜帧直采优先于云帧
    await act(async () => {
      findPressableWithText(tree.root, '✅ 校验我的作答').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(captureRtcFrameB64).toHaveBeenCalledTimes(1)
    expect(checkSpy).toHaveBeenCalledWith(
      'sid_b61',
      expect.objectContaining({ imageB64: 'data:image/jpeg;base64,RTC_FRESH_FRAME' })
    )

    // 2. 生词遮挡自测进度 + 全显/全遮
    act(() => {
      findPressableWithText(tree.root, '🙈 遮挡自测').props.onPress()
    })
    expect(extractText(tree.root)).toContain('已自测 0/2')
    act(() => {
      findPressableWithText(tree.root, '👁️ 全显').props.onPress()
    })
    expect(extractText(tree.root)).toContain('已自测 2/2')

    // 3. 生词关键词搜索
    const inputs = tree.root.findAll((n) => n.props && n.props.placeholder === '🔍 搜索生词或释义…')
    expect(inputs.length).toBeGreaterThan(0)
    act(() => {
      inputs[0].props.onChangeText('mom')
    })
    await act(async () => {
      tree.root
        .findAll((n) => n.props && n.props.placeholder === '🔍 搜索生词或释义…')[0]
        .props.onSubmitEditing()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(listVocabSpy).toHaveBeenCalledWith('active', 60, 'mom')
    act(() => tree.unmount())
  })

  it('Build 62: 移动端自动摆正、语音外部请求派发、单题追问、错题直达与生词 SRS/听音辨义', async () => {
    const DeskTranslatePanel = require('../src/components/DeskTranslatePanel').default
    const sampleVocab = [
      {
        id: 901,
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
    jest.spyOn(api, 'listDeskVocab').mockResolvedValue({
      due_count: 1,
      active_count: 1,
      mastered_count: 0,
      items: sampleVocab,
    })
    const updateVocabSpy = jest.spyOn(api, 'updateDeskVocab').mockResolvedValue({
      ok: true,
      item: { ...sampleVocab[0], interval_days: 3, is_due: false },
    })
    const autoRotSpy = jest.spyOn(api, 'autoRotateDeskCamera').mockResolvedValue({
      ok: true,
      applied_delta: 90,
      rotation: 90,
      confidence: 'high',
      reason: '文字朝左',
    })
    const checkSpy = jest.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 520,
      check: {
        legible: true,
        subject: '物理',
        overall_summary: '第1题有误。',
        items: [
          {
            question_ref: '第1题',
            question_summary: '滑轮机械效率',
            detected_answer: 'B',
            verdict: 'incorrect',
            feedback: '应选 C。',
            hint: '查有用功。',
            correct_explanation: '公式推导。',
          },
        ],
      },
    })
    const askSpy = jest.spyOn(api, 'askDeskTranslation').mockResolvedValue({
      ok: true,
      answer: '因为动滑轮自重产生额外功。',
      highlight_quote: '',
    })
    const saveMistakeSpy = jest.spyOn(api, 'saveDeskCheckMistake').mockResolvedValue({
      ok: true,
      existed: false,
      mistake_id: 721,
      has_image: true,
    })

    const onUpdateSettings = jest.fn()
    const onOpenErrorBook = jest.fn()
    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <DeskLiveCameraView
          sessionId="sid_b62"
          authToken="tok"
          cameraConnected
          paused={false}
          cameraSettings={{ zoom: 1, rotation: 0, dim_screen: false, exposure: 'standard', live_view: true }}
          onToggleLiveView={jest.fn()}
          onUpdateCameraSettings={onUpdateSettings}
          onOpenErrorBook={onOpenErrorBook}
          externalPanelRequest={{ id: 1, kind: 'check', box: null, note: '第一题我选B' }}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    // 1. 外部语音请求自动展开面板并携带口述作答核对
    expect(checkSpy).toHaveBeenCalledWith(
      'sid_b62',
      expect.objectContaining({ studentNote: '第一题我选B' })
    )

    // 2. 点击「🧭 自动摆正」触发 AI 旋转纠偏
    await act(async () => {
      findPressableWithText(tree.root, '🧭 自动摆正').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(autoRotSpy).toHaveBeenCalledWith('sid_b62', null)
    expect(onUpdateSettings).toHaveBeenCalledWith({ rotation: 90 }, false)

    // 3. 单题「💬 追问这题」与错题本保存后直达跳转
    await act(async () => {
      findPressableWithText(tree.root, '💬 追问这题').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(askSpy).toHaveBeenCalledWith('sid_b62', expect.stringContaining('第1题'), 'auto', expect.anything())

    await act(async () => {
      findPressableWithText(tree.root, '📌 收进错题本').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(saveMistakeSpy).toHaveBeenCalledTimes(1)
    act(() => {
      findPressableWithText(tree.root, '✓ 已收错题本 #721 · 查看').props.onPress()
    })
    expect(onOpenErrorBook).toHaveBeenCalledTimes(1)
    act(() => tree.unmount())

    // 4. 生词本 SRS 延后与听音辨义模式
    await act(async () => {
      tree = renderer.create(
        <DeskTranslatePanel sessionId={null} cameraConnected={false} initialVocabOpen />
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(extractText(tree.root)).toContain('今日到期 (1)')
    await act(async () => {
      findPressableWithText(tree.root, '⏩ 延后').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(updateVocabSpy).toHaveBeenCalledWith(901, { review_result: 'good' })
    act(() => tree.unmount())
  })

  it('Build 63: 移动端准确率仪表盘、默认只看错题优先视图、对题折叠绿条与默认折叠低频设置', async () => {
    const DeskTranslatePanel = require('../src/components/DeskTranslatePanel').default
    const DeskEveningPlanCard = require('../src/components/DeskEveningPlanCard').default
    const DeskStartCard = require('../src/components/DeskStartCard').default
    jest.spyOn(api, 'listDeskVocab').mockResolvedValue({
      due_count: 0,
      active_count: 0,
      mastered_count: 0,
      items: [],
    })
    jest.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 540,
      check: {
        legible: true,
        subject: '物理',
        overall_summary: '1 对 1 错，重点攻克第 2 题。',
        items: [
          {
            question_ref: '第 1 题',
            question_summary: '基础力学',
            detected_answer: 'A',
            verdict: 'correct',
            feedback: '第1题思路正确。',
            hint: '',
            correct_explanation: '第1题解析。',
          },
          {
            question_ref: '第 2 题',
            question_summary: '动滑轮机械效率',
            detected_answer: 'B',
            verdict: 'incorrect',
            feedback: '第2题漏算额外功。',
            hint: '先算有用功。',
            correct_explanation: '第2题选 C。',
          },
        ],
      },
    })
    jest.spyOn(api, 'saveDeskCheckMistake').mockResolvedValue({
      ok: true,
      mistake_id: 963,
      has_image: true,
    })

    const onOpenErrorBook = jest.fn()
    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <DeskTranslatePanel
          sessionId="sid_b63"
          cameraConnected
          paused={false}
          onOpenErrorBook={onOpenErrorBook}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      findPressableWithText(tree.root, '✅ 校验我的作答').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })

    const wrongOnlyText = extractText(tree.root)
    expect(wrongOnlyText).toContain('50%')
    expect(wrongOnlyText).toContain('🔥 只看错题 (1)')
    expect(wrongOnlyText).toContain('第2题漏算额外功。')
    expect(wrongOnlyText).toContain('已做对 1 题')
    expect(wrongOnlyText).not.toContain('第1题思路正确。')

    // 点击展开全部 -> 展示已做对题目的完整反馈
    act(() => {
      findPressableWithText(tree.root, '展开全部').props.onPress()
    })
    expect(extractText(tree.root)).toContain('第1题思路正确。')

    // 一键全收错题 -> 出现直达错题本按钮并触发跳转
    await act(async () => {
      findPressableWithText(tree.root, '📌 全收错题 (1)').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    act(() => {
      findPressableWithText(tree.root, '📓 去错题本集中攻克 →').props.onPress()
    })
    expect(onOpenErrorBook).toHaveBeenCalledTimes(1)
    act(() => tree.unmount())

    // 空防熬夜清单默认折叠，且 DeskStartCard 进阶设置默认折叠
    act(() => {
      tree = renderer.create(
        <DeskEveningPlanCard
          plan={{ study_date: '2026-12-29', target_finish_time: '22:30', items: [] }}
          pacing={null}
          busy={false}
          cameraConnected={false}
          onAddItem={jest.fn()}
          onImportPlanImage={jest.fn()}
          onPickItem={jest.fn()}
          onToggleDone={jest.fn()}
          onRemoveItem={jest.fn()}
          onSortEasyFirst={jest.fn()}
          onSetTargetTime={jest.fn()}
        />
      )
    })
    expect(extractText(tree.root)).toContain('展开')
    expect(extractText(tree.root)).not.toContain('先易后难')
    act(() => tree.unmount())

    act(() => {
      tree = renderer.create(
        <DeskStartCard
          subject="数学"
          label=""
          rhythmKey="standard"
          experimentMode="B_vision"
          sleepGuard
          sleepGuardHour={22}
          busy={false}
          cameraConnected={false}
          onChangeSubject={jest.fn()}
          onChangeLabel={jest.fn()}
          onChangeRhythm={jest.fn()}
          onToggleExperimentMode={jest.fn()}
          onToggleSleepGuard={jest.fn()}
          onStart={jest.fn()}
        />
      )
    })
    expect(extractText(tree.root)).toContain('▸ 进阶设置')
    expect(extractText(tree.root)).not.toContain('实验模式')
    act(() => {
      findPressableWithText(tree.root, '▸ 进阶设置').props.onPress()
    })
    expect(extractText(tree.root)).toContain('引导:')
    act(() => tree.unmount())
  })

  it('Build 64: 移动端题号红绿灯速览条、收错后一键立即重做与 MistakesScreen 深链过滤定位', async () => {
    const DeskTranslatePanel = require('../src/components/DeskTranslatePanel').default
    const MistakesScreen = require('../src/screens/MistakesScreen').default
    jest.spyOn(api, 'listDeskVocab').mockResolvedValue({
      due_count: 0,
      active_count: 0,
      mastered_count: 0,
      items: [],
    })
    jest.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 490,
      check: {
        legible: true,
        subject: '物理',
        overall_summary: '1 对 1 错。',
        items: [
          {
            question_ref: '第 1 题',
            question_summary: '基础力学',
            detected_answer: 'A',
            verdict: 'correct',
            feedback: '第1题移动端全对反馈。',
            hint: '',
            correct_explanation: '第1题解析。',
          },
          {
            question_ref: '第 2 题',
            question_summary: '滑轮效率',
            detected_answer: 'B',
            verdict: 'incorrect',
            feedback: '第2题漏额外功。',
            hint: '先算总功。',
            correct_explanation: '选 C。',
          },
        ],
      },
    })
    jest.spyOn(api, 'saveDeskCheckMistake').mockResolvedValue({
      ok: true,
      mistake_id: 964,
      has_image: true,
    })

    const onCheckCompleted = jest.fn()
    const onMistakeSaved = jest.fn()
    const onRedoMistake = jest.fn()
    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <DeskTranslatePanel
          sessionId="sid_b64"
          cameraConnected
          paused={false}
          onOpenErrorBook={jest.fn()}
          onCheckCompleted={onCheckCompleted}
          onMistakeSaved={onMistakeSaved}
          onRedoMistake={onRedoMistake}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      findPressableWithText(tree.root, '✅ 校验我的作答').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(onCheckCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: '物理',
        accuracyPct: 50,
        correct: 1,
        incorrect: 1,
        wrongRefs: ['第 2 题'],
      })
    )
    expect(extractText(tree.root)).toContain('第 1 题 ✅')
    expect(extractText(tree.root)).toContain('第 2 题 ❌')
    expect(extractText(tree.root)).not.toContain('第1题移动端全对反馈。')

    // 点绿胶囊自动切回全部并显示第 1 题反馈
    act(() => {
      findPressableWithText(tree.root, '第 1 题 ✅').props.onPress()
    })
    expect(extractText(tree.root)).toContain('第1题移动端全对反馈。')

    // 收进错题本 -> 回调 onMistakeSaved 并暴露「🔁 立即重做」
    await act(async () => {
      findPressableWithText(tree.root, '📌 收进错题本').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onMistakeSaved).toHaveBeenCalledWith(964)
    act(() => {
      findPressableWithText(tree.root, '🔁 立即重做').props.onPress()
    })
    expect(onRedoMistake).toHaveBeenCalledWith(964, '物理')
    act(() => tree.unmount())

    // MistakesScreen 接收 status='0' & focusMistakeId=964 自动仅拉未掌握错题
    const { NavigationContext } = require('@react-navigation/native')
    const authMod = require('../src/lib/auth')
    jest.spyOn(authMod, 'useAuth').mockReturnValue({
      user: { id: 1, username: 'stu', role: 'student' },
    })
    const fakeNav = { navigate: jest.fn(), goBack: jest.fn(), addListener: jest.fn(() => () => {}) }
    const listMistakesSpy = jest.spyOn(api, 'listMistakesPaged').mockResolvedValue({
      total: 1,
      items: [
        {
          id: 964,
          subject: '物理',
          exam_name: '作业核对',
          question_text: '滑轮效率',
          wrong_answer: 'B',
          correct_answer: 'C',
          reason: '漏额外功',
          knowledge_point: '机械效率',
          mastered: 0,
          created_at: '2026-12-29',
        },
      ],
    } as any)
    await act(async () => {
      tree = renderer.create(
        <NavigationContext.Provider value={fakeNav}>
          <MistakesScreen route={{ params: { status: '0', focusMistakeId: 964 } }} />
        </NavigationContext.Provider>
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(listMistakesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ mastered: 0 })
    )
    act(() => tree.unmount())
  })

  it('Build 65: 移动端收错后「🏋️ 练同款」直达与 MistakesScreen 学科深链 + 关键词秒搜', async () => {
    const DeskTranslatePanel = require('../src/components/DeskTranslatePanel').default
    const MistakesScreen = require('../src/screens/MistakesScreen').default
    const { NavigationContext } = require('@react-navigation/native')
    const authMod = require('../src/lib/auth')
    jest.spyOn(authMod, 'useAuth').mockReturnValue({
      user: { id: 1, username: 'stu', role: 'student' },
    })
    jest.spyOn(api, 'listDeskVocab').mockResolvedValue({
      due_count: 0,
      active_count: 0,
      mastered_count: 0,
      items: [],
    })
    jest.spyOn(api, 'checkDeskWork').mockResolvedValue({
      ok: true,
      status: 'ok',
      latency_ms: 480,
      check: {
        legible: true,
        subject: '物理',
        overall_summary: '第1题有误。',
        items: [
          {
            question_ref: '第 1 题',
            question_summary: '滑轮效率',
            detected_answer: 'B',
            verdict: 'incorrect',
            feedback: '漏算额外功。',
            hint: '查总功。',
            correct_explanation: '选 C。',
          },
        ],
      },
    })
    jest.spyOn(api, 'saveDeskCheckMistake').mockResolvedValue({
      ok: true,
      mistake_id: 965,
      has_image: true,
    })

    const onPracticeMistake = jest.fn()
    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <DeskTranslatePanel
          sessionId="sid_b65"
          cameraConnected
          paused={false}
          onOpenErrorBook={jest.fn()}
          onPracticeMistake={onPracticeMistake}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      findPressableWithText(tree.root, '✅ 校验我的作答').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      findPressableWithText(tree.root, '📌 收进错题本').props.onPress()
      await Promise.resolve()
      await Promise.resolve()
    })
    act(() => {
      findPressableWithText(tree.root, '🏋️ 练同款').props.onPress()
    })
    expect(onPracticeMistake).toHaveBeenCalledWith(965)
    act(() => tree.unmount())

    // MistakesScreen 学科深链 + 关键词秒搜
    const fakeNav = { navigate: jest.fn(), goBack: jest.fn(), addListener: jest.fn(() => () => {}) }
    const listMistakesSpy = jest.spyOn(api, 'listMistakesPaged').mockResolvedValue({
      total: 1,
      items: [],
    } as any)
    await act(async () => {
      tree = renderer.create(
        <NavigationContext.Provider value={fakeNav}>
          <MistakesScreen route={{ params: { status: '0', subject: '物理' } }} />
        </NavigationContext.Provider>
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(listMistakesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ subject: '物理', mastered: 0 })
    )
    const searchInput = tree.root.find(
      (n) => n.props && n.props.placeholder === '🔍 搜索题干、知识点、错因…'
    )
    act(() => {
      searchInput.props.onChangeText('动滑轮')
    })
    await act(async () => {
      searchInput.props.onSubmitEditing()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(listMistakesSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ subject: '物理', mastered: 0, q: '动滑轮' })
    )
    act(() => tree.unmount())
  })
})
