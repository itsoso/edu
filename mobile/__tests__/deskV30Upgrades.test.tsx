import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import React from 'react'
import renderer, { act } from 'react-test-renderer'
import Share from 'react-native-share'
import DeskStartCard from '../src/components/DeskStartCard'
import DeskVerifyBanner from '../src/components/DeskVerifyBanner'
import DeskFinishSummaryCard from '../src/components/DeskFinishSummaryCard'
import DeskCameraPairingPanel from '../src/components/DeskCameraPairingPanel'
import DeskHistorySection from '../src/components/DeskHistorySection'
import { api, DeskSessionState } from '../src/lib/api'
import { deskCameraNative } from '../src/lib/deskCameraNative'
import { isDeskSessionVisuallyEqual } from '../src/lib/deskPacing'
import { exportPrintableWorksheetPdf } from '../src/lib/deskWorksheetExport'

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

describe('Build 30 下一笔模块化与全科/核对/PDF/硬件遥测升级', () => {
  beforeEach(() => {
    jest.restoreAllMocks()
  })

  it('DeskStartCard 支持切换 📐 数学 ↔ 🔬 科学 并动态更新引导文案', () => {
    const onChangeSubject = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskStartCard
          isTablet
          subject="数学"
          rhythmKey="standard"
          experimentMode="B_vision"
          sleepGuard
          sleepGuardHour={22}
          onChangeSubject={onChangeSubject}
          onChangeRhythm={jest.fn()}
          onChangeExperimentMode={jest.fn()}
          onChangeSleepGuard={jest.fn()}
          onChangeSleepGuardHour={jest.fn()}
          onStartProblem={jest.fn()}
        />
      )
    })
    expect(findByText(tree.root, '挑一道想认真啃的数学题').length).toBeGreaterThan(0)
    act(() => {
      findPressableWithText(tree.root, '🔬 科学').props.onPress()
    })
    expect(onChangeSubject).toHaveBeenCalledWith('科学')

    act(() => {
      tree.update(
        <DeskStartCard
          isTablet
          subject="科学"
          rhythmKey="standard"
          experimentMode="B_vision"
          sleepGuard
          sleepGuardHour={22}
          onChangeSubject={onChangeSubject}
          onChangeRhythm={jest.fn()}
          onChangeExperimentMode={jest.fn()}
          onChangeSleepGuard={jest.fn()}
          onChangeSleepGuardHour={jest.fn()}
          onStartProblem={jest.fn()}
        />
      )
    })
    expect(findByText(tree.root, '挑一道想啃透的初三科学题').length).toBeGreaterThan(0)
    act(() => tree.unmount())
  })

  it('DeskVerifyBanner 正确渲染 correct 与 minor_slip（含草稿定位按钮与不扣提示标注）', () => {
    const onInspect = jest.fn()
    const onRetry = jest.fn()
    const onFinish = jest.fn()
    const onDismiss = jest.fn()
    const region = { label: '第3行移项', bbox: [0.1, 0.4, 0.8, 0.6] as [number, number, number, number] }

    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskVerifyBanner
          verification={{
            verdict: 'minor_slip',
            feedback: '思路完全对了，请核对倒数第二行的符号变化。',
            first_issue_line: '第3行移项符号',
            draft_region: region,
            ts: 1001,
          }}
          hasDraftImage
          onInspectRegion={onInspect}
          onRetryVerify={onRetry}
          onFinishSolved={onFinish}
          onDismiss={onDismiss}
        />
      )
    })

    expect(findByText(tree.root, '不扣提示次数 · 无剧透').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '第3行移项符号').length).toBeGreaterThan(0)
    act(() => {
      findPressableWithText(tree.root, '🎯 看草稿该行').props.onPress()
      findPressableWithText(tree.root, '改完再核对一次').props.onPress()
      findPressableWithText(tree.root, '收起').props.onPress()
    })
    expect(onInspect).toHaveBeenCalledWith(region)
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(onDismiss).toHaveBeenCalledTimes(1)

    act(() => {
      tree.update(
        <DeskVerifyBanner
          verification={{
            verdict: 'correct',
            feedback: '推导严密，结论完全正确！',
            first_issue_line: '',
            draft_region: null,
            ts: 1002,
          }}
          hasDraftImage
          onInspectRegion={onInspect}
          onRetryVerify={onRetry}
          onFinishSolved={onFinish}
          onDismiss={onDismiss}
        />
      )
    })
    act(() => {
      findPressableWithText(tree.root, '直接点「写完了」🎉').props.onPress()
    })
    expect(onFinish).toHaveBeenCalledTimes(1)
    act(() => tree.unmount())
  })

  it('DeskFinishSummaryCard 与 DeskHistorySection 展示科学标识、FIRe 减负并触发 PDF 导出', () => {
    const onExport = jest.fn()
    const onDismiss = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <>
          <DeskFinishSummaryCard
            summary={{
              ok: true,
              log_id: 9,
              saved_mistake_id: null,
              knowledge_node: {
                id: 'sci_g9_mech_elec_combo',
                name: '力电热综合计算',
                grade: '初三',
                category: '综合',
                prereqs: [],
              },
              fire_outcome: {
                node_id: 'sci_g9_mech_elec_combo',
                node_name: '力电热综合计算',
                credited_prereqs: [
                  { id: 'sci_g8_ohm', name: '欧姆定律', grade: '初二', credit: 0.5, interval_days: 3 },
                ],
                compressed_review_count: 2,
              },
              summary: {
                problem_label: '科学压轴第 34 题',
                subject: '科学',
                topic_tag: '力电热综合',
                duration_sec: 420,
                hints_count: 0,
                misread_count: 0,
                parked: false,
                park_note: '',
                transfer_prompt: '',
              },
            }}
            formatDuration={(s) => `${Math.floor(s / 60)}:00`}
            onDismiss={onDismiss}
          />
          <DeskHistorySection
            isTablet
            logs={[
              {
                id: 9,
                study_date: '2026-12-23',
                experiment_mode: 'B_vision',
                subject: '科学',
                problem_label: '科学第 34 题',
                topic_tag: '欧姆定律',
                duration_sec: 420,
                hints_count: 1,
                misread_count: 0,
                parked: 0,
                park_note: null,
                transfer_prompt: null,
                transfer_status: 'pending',
                saved_mistake_id: null,
                created_at: '2026-12-23T12:00:00Z',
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
        </>
      )
    })

    expect(findByText(tree.root, '🔬 科学 · 科学压轴第 34 题').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '已为复盘减负 2 道旧题').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '🖨️ 导出本周纯净重做卷').length).toBeGreaterThan(0)
    act(() => {
      findPressableWithText(tree.root, '🖨️ 导出本周纯净重做卷').props.onPress()
    })
    expect(onExport).toHaveBeenCalledTimes(1)
    act(() => tree.unmount())
  })

  it('DeskCameraPairingPanel 展示灯杆手机低电量与温控保护告警', () => {
    const sess: DeskSessionState = {
      session_id: 's_tel',
      experiment_mode: 'B_vision',
      default_subject: '数学',
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: null,
      pair_code_expires_in: 0,
      camera_connected: true,
      camera_client: 'ios-app',
      camera_telemetry: { battery_pct: 15, charging: false, thermal: 'serious' },
      paused: false,
      occluded: false,
      ended: false,
      problem: null,
    }
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskCameraPairingPanel
          isTablet
          session={sess}
          config={null}
          pairUrl=""
          trustedCameras={[]}
          remoteShutterBusy={false}
          onOpenSession={jest.fn()}
          onCapturePreview={jest.fn()}
          onUpdateCameraSettings={jest.fn()}
          onRefreshPairCode={jest.fn()}
          onRevokeTrustedCamera={jest.fn()}
        />
      )
    })
    expect(findByText(tree.root, '灯杆电量 15%').length).toBeGreaterThan(0)
    expect(findByText(tree.root, '机身略热').length).toBeGreaterThan(0)
    act(() => tree.unmount())
  })

  it('isDeskSessionVisuallyEqual 精准感知遥测电量/温控、学科与核对结果变化', () => {
    const base: DeskSessionState = {
      session_id: 's1',
      experiment_mode: 'B_vision',
      default_subject: '数学',
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      pair_code: null,
      pair_code_expires_in: 0,
      camera_connected: true,
      camera_client: 'ios-app',
      camera_telemetry: { battery_pct: 80, charging: false, thermal: 'nominal' },
      paused: false,
      occluded: false,
      ended: false,
      problem: {
        problem_id: 'p1',
        label: '第 1 题',
        subject: '数学',
        preset: 'standard',
        early_min: 4,
        late_min: 10,
        effective_late_min: 10,
        elapsed_sec: 12,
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
        last_verification: null,
        late_reminded: false,
      },
    }
    expect(isDeskSessionVisuallyEqual(base, { ...base })).toBe(true)
    expect(
      isDeskSessionVisuallyEqual(base, {
        ...base,
        camera_telemetry: { battery_pct: 18, charging: false, thermal: 'nominal' },
      })
    ).toBe(false)
    expect(
      isDeskSessionVisuallyEqual(base, {
        ...base,
        problem: {
          ...base.problem!,
          last_verification: {
            verdict: 'correct',
            feedback: 'ok',
            first_issue_line: '',
            ts: 999,
          },
        },
      })
    ).toBe(false)
  })

  it('exportPrintableWorksheetPdf 下载 base64 PDF、写入临时文件并调起系统 Share/AirPrint', async () => {
    jest.spyOn(deskCameraNative, 'supportsSaveTempFile').mockReturnValue(true)
    const saveSpy = jest.spyOn(deskCameraNative, 'saveBase64TempFile').mockResolvedValue({
      uri: 'file:///tmp/edu_desk_ws_test.pdf',
      bytes: 2048,
    })
    jest.spyOn(api, 'downloadDeskPrintableWorksheetBase64').mockResolvedValue({
      ok: true,
      filename: 'next-stroke-worksheet-2026-12-23.pdf',
      title: '下一笔 · 周末纯净重做卷',
      count: 3,
      pages: 2,
      pdf_base64: 'JVBERi0xLjQK',
    })
    const shareOpen = Share.open as jest.Mock
    shareOpen.mockClear()
    shareOpen.mockResolvedValue({ success: true } as never)

    const res = await exportPrintableWorksheetPdf({ days: 14, subject: '科学' })
    expect(res).toEqual({
      ok: true,
      count: 3,
      pages: 2,
      filename: 'next-stroke-worksheet-2026-12-23.pdf',
    })
    expect(saveSpy).toHaveBeenCalledWith('JVBERi0xLjQK', 'next-stroke-worksheet-2026-12-23.pdf')
    expect(shareOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'file:///tmp/edu_desk_ws_test.pdf',
        type: 'application/pdf',
      })
    )
  })
})
