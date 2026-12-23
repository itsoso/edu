import { describe, it, expect, jest } from '@jest/globals'
import React from 'react'
import renderer, { act } from 'react-test-renderer'
import DeskParkModal from '../src/components/DeskParkModal'
import DeskVerifyBanner from '../src/components/DeskVerifyBanner'
import DeskHistorySection from '../src/components/DeskHistorySection'
import DeskSplitRailPanel from '../src/components/DeskSplitRailPanel'
import { mathTextToSpeech, parseVoiceCommand } from '../src/lib/deskVoice'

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

describe('Build 31 语音秒核对、科学 TTS、科学止损与分屏侧栏组件化', () => {
  it('parseVoiceCommand 识别免抬头语音核对意图，不误扣启发提示次数', () => {
    expect(parseVoiceCommand('下一笔，帮我核对一下', true)).toEqual({
      matched: true,
      intent: 'verify',
      studentNote: '帮我核对一下',
    })
    expect(parseVoiceCommand('算对了吗', true).intent).toBe('verify')
    expect(parseVoiceCommand('帮我检查一下最后一行对不对', false).intent).toBe('verify')
    // 普通卡点仍走 hint
    expect(parseVoiceCommand('下一笔，这一步推不动了', true).intent).toBe('hint')
  })

  it('mathTextToSpeech 将初三物理/化学科学符号与公式转为自然中文口语', () => {
    const spoken = mathTextToSpeech(
      '当 ρ = 1.0 g/cm³，R = 10 Ω，Δt = 20 ℃，g = 9.8 m/s² 时，2H₂O₂ 分解生成 H₂O 和 O₂↑，H₂SO₄ 与 NaOH 反应，生成 CO₂↑ 和 Cu(OH)₂↓，耗电 2 kW·h。'
    )
    expect(spoken).toContain('密度')
    expect(spoken).toContain('克每立方厘米')
    expect(spoken).toContain('欧姆')
    expect(spoken).toContain('变化量')
    expect(spoken).toContain('摄氏度')
    expect(spoken).toContain('米每二次方秒')
    expect(spoken).toContain('过氧化氢')
    expect(spoken).toContain('硫酸')
    expect(spoken).toContain('氢氧化钠')
    expect(spoken).toContain('二氧化碳气体')
    expect(spoken).toContain('氢氧化铜沉淀')
    expect(spoken).toContain('千瓦时')
  })

  it('DeskParkModal 切换到科学模式时展示物理/化学专属卡壳归因与占位提示', () => {
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskParkModal visible subject="科学" onClose={jest.fn()} onSubmit={jest.fn()} />
      )
    })
    expect(findByText(tree.root, '受力/电路/实验建模').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '公式换算/配平算错').length).toBeGreaterThan(0)
    act(() => tree.unmount())
  })

  it('DeskVerifyBanner 核对发现小偏差时支持一键平滑升级为启发提示', () => {
    const onAskHint = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskVerifyBanner
          verification={{
            verdict: 'minor_slip',
            feedback: '最后一步单位漏换算了',
            first_issue_line: '第3行单位',
            ts: 2001,
          }}
          hasDraftImage
          canRequestHint
          onRetryVerify={jest.fn()}
          onAskHint={onAskHint}
          onFinishSolved={jest.fn()}
          onDismiss={jest.fn()}
        />
      )
    })
    act(() => {
      findPressableWithText(tree.root, '💡 卡住了？给一句提示').props.onPress()
    })
    expect(onAskHint).toHaveBeenCalledTimes(1)
    act(() => tree.unmount())
  })

  it('DeskHistorySection 支持按数学/科学筛选历史并按所选科目导出纯净 A4 PDF', () => {
    const onExport = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskHistorySection
          isTablet
          logs={[
            {
              id: 1,
              study_date: '2026-12-23',
              experiment_mode: 'B_vision',
              subject: '数学',
              problem_label: '数学第 22 题',
              topic_tag: '相似三角形',
              duration_sec: 300,
              hints_count: 1,
              misread_count: 0,
              parked: 0,
              park_note: null,
              transfer_prompt: null,
              transfer_status: 'pending',
              saved_mistake_id: null,
              created_at: '2026-12-23T12:00:00Z',
            },
            {
              id: 2,
              study_date: '2026-12-23',
              experiment_mode: 'B_vision',
              subject: '科学',
              problem_label: '科学第 33 题',
              topic_tag: '欧姆定律',
              duration_sec: 420,
              hints_count: 1,
              misread_count: 0,
              parked: 1,
              park_note: null,
              transfer_prompt: null,
              transfer_status: 'pending',
              saved_mistake_id: null,
              created_at: '2026-12-23T12:10:00Z',
            },
          ]}
          stats={null}
          authToken="tok"
          weekendDrill={null}
          drillLoading={false}
          showStats={false}
          revealedDrillIdx={{}}
          formatDuration={(s) => `${Math.floor(s / 60)}:00`}
          onGenerateWeekendDrill={jest.fn()}
          onOpenDrillModal={jest.fn()}
          onCloseWeekendDrill={jest.fn()}
          onToggleRevealDrill={jest.fn()}
          onToggleStats={jest.fn()}
          onExportWorksheetPdf={onExport}
          onOpenImage={jest.fn()}
          onTransferUpdate={jest.fn()}
        />
      )
    })

    act(() => {
      findPressableWithText(tree.root, '🔬 科学').props.onPress()
    })
    expect(findByText(tree.root, '科学第 33 题').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '数学第 22 题').length).toBe(0)
    act(() => {
      findPressableWithText(tree.root, '🖨️ 导出科学纯净重做卷').props.onPress()
    })
    expect(onExport).toHaveBeenCalledWith('科学')
    act(() => tree.unmount())
  })

  it('DeskSplitRailPanel 独立隔离渲染并支持 Tab 切换清标点与远程变焦', () => {
    const onTab = jest.fn()
    const onFocus = jest.fn()
    const onSettings = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskSplitRailPanel
          problem={{
            problem_id: 'p1',
            label: '第 1 题',
            subject: '科学',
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
          }}
          session={{
            session_id: 's1',
            experiment_mode: 'B_vision',
            sleep_guard_enabled: true,
            sleep_guard_hour: 22,
            sleep_guard_active: false,
            pair_code: null,
            pair_code_expires_in: 0,
            camera_connected: true,
            camera_client: 'ios-app',
            camera_settings: { zoom: 1, rotation: 0, dim_screen: false },
            paused: false,
            occluded: false,
            ended: false,
            problem: null,
          }}
          railTab="clean"
          railFocusBox={{ x1: 0.1, y1: 0.1, x2: 0.5, y2: 0.5 }}
          cropBusy={false}
          hintLoading={false}
          remoteShutterBusy={false}
          hintsUsed={0}
          maxHints={2}
          onChangeRailTab={onTab}
          onChangeRailFocusBox={onFocus}
          onOpenLightbox={jest.fn()}
          onCropCleanProblem={jest.fn()}
          onRequestFocusedHint={jest.fn()}
          onCapturePreview={jest.fn()}
          onUpdateCameraSettings={onSettings}
        />
      )
    })
    act(() => {
      findPressableWithText(tree.root, '最新草稿').props.onPress()
      findPressableWithText(tree.root, '1.5×').props.onPress()
    })
    expect(onFocus).toHaveBeenCalledWith(null)
    expect(onTab).toHaveBeenCalledWith('draft')
    expect(onSettings).toHaveBeenCalledWith({ zoom: 1.5 }, true)
    act(() => tree.unmount())
  })
})
