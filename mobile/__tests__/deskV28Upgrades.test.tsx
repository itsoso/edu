import { describe, expect, it, jest } from '@jest/globals'
import React from 'react'
import renderer, { act } from 'react-test-renderer'
import { Image, Modal, Pressable, StyleSheet, Text, View } from 'react-native'
import { SafeAreaInsetsContext } from 'react-native-safe-area-context'
import DeskMicroBoardCard from '../src/components/DeskMicroBoardCard'
import DeskYesterdayReviewCard from '../src/components/DeskYesterdayReviewCard'
import DeskEveningPlanCard from '../src/components/DeskEveningPlanCard'
import DeskFirstStepDrillModal from '../src/components/DeskFirstStepDrillModal'
import DeskSheetMapModal from '../src/components/DeskSheetMapModal'
import { isDeskSessionVisuallyEqual } from '../src/lib/deskPacing'
import { MODAL_SUPPORTED_ORIENTATIONS } from '../src/lib/responsive'
import type { DeskMicroBoard, DeskSessionState } from '../src/lib/api'

function allText(root: renderer.ReactTestInstance): string {
  return root
    .findAllByType(Text)
    .map((n) => (Array.isArray(n.props.children) ? n.props.children.join('') : String(n.props.children ?? '')))
    .join(' ')
}

describe('Build 28 combined industry upgrades UI & state contracts', () => {
  it('DeskMicroBoardCard renders stepped SVG cues and invokes TTS callback on step advance', () => {
    const onSpeak = jest.fn()
    const board: DeskMicroBoard = {
      title: '圆周角与直径',
      viewBox: '0 0 240 160',
      steps: [
        {
          caption: '先观察给定圆与直径 AB',
          elements: [
            { type: 'circle', cx: 120, cy: 80, r: 48, tone: 'base' },
            { type: 'line', x1: 72, y1: 80, x2: 168, y2: 80, tone: 'focus' },
            { type: 'point', cx: 72, cy: 80, label: 'A', tone: 'focus' },
          ],
        },
        {
          caption: '看直径两端与圆上点形成的角',
          elements: [
            { type: 'line', x1: 72, y1: 80, x2: 120, y2: 32, dashed: true, tone: 'highlight' },
            { type: 'line', x1: 168, y1: 80, x2: 120, y2: 32, dashed: true, tone: 'highlight' },
          ],
        },
      ],
    }

    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(<DeskMicroBoardCard board={board} onSpeakCaption={onSpeak} />)
    })

    expect(allText(tree.root)).toContain('圆周角与直径')
    expect(allText(tree.root)).toContain('先观察给定圆与直径 AB')

    const nextBtn = tree.root
      .findAllByType(Pressable)
      .find((p) => allText(p).includes('看下一步'))
    expect(nextBtn).toBeDefined()

    act(() => {
      nextBtn!.props.onPress()
    })

    expect(allText(tree.root)).toContain('看直径两端与圆上点形成的角')
    expect(onSpeak).toHaveBeenCalledWith('看直径两端与圆上点形成的角')

    // 模拟轮询传入内容相同但引用全新的 board 对象：不得把当前步骤重置回第 1 步
    const clonedBoard: DeskMicroBoard = JSON.parse(JSON.stringify(board))
    act(() => {
      tree.update(<DeskMicroBoardCard board={clonedBoard} onSpeakCaption={onSpeak} />)
    })
    expect(allText(tree.root)).toContain('看直径两端与圆上点形成的角')

    act(() => {
      tree.unmount()
    })
  })

  it('DeskYesterdayReviewCard surfaces FIRe compression savings and cross-grade prerequisite gaps', () => {
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskYesterdayReviewCard
          totalPending={1}
          fireCompressedCount={2}
          topPrereqGaps={[
            {
              node_id: 'geo_pythagoras',
              name: '勾股定理与直角三角形',
              grade: '初二',
              category: '几何',
              impact_score: 4.5,
              affected_topics: ['圆综合', '二次函数动点'],
              remediation_tip: '直角斜边中线等于斜边一半',
            },
          ]}
          items={[
            {
              id: 7,
              study_date: '2026-12-22',
              problem_label: '第23题',
              topic_tag: '圆与相似综合',
              duration_sec: 540,
              hints_count: 1,
              parked: 1,
              park_note: '辅助线没想到',
              transfer_prompt: '先标出同弧圆周角',
              transfer_status: 'pending',
              prereq_nodes: [
                {
                  id: 'geo_similarity_basic',
                  name: '相似三角形（A字型 / 8字型）',
                  grade: '初三',
                  category: '几何',
                  remediation_tip: '先找平行线里的 A/8 字型',
                },
              ],
            },
          ]}
          onMarkTransfer={jest.fn()}
        />
      )
    })

    const txt = allText(tree.root)
    expect(txt).toContain('FIRe 隐式复习已为你自动减负 2 道底层旧题')
    expect(txt).toContain('初二·勾股定理与直角三角形')
    expect(txt).toContain('前置根基')

    act(() => {
      tree.unmount()
    })
  })

  it('DeskEveningPlanCard exposes whole-page sheet scan and auto-crop start label', () => {
    const onScanSheet = jest.fn()
    const onStartItem = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskEveningPlanCard
          cameraConnected
          plan={{
            study_date: '2026-12-23',
            target_finish_time: '22:30',
            items: [
              {
                id: 'sh_1',
                title: '第24题 · 二次函数最值',
                kind: 'hard',
                est_min: 14,
                status: 'pending',
                sheet_bbox: [0.05, 0.5, 0.95, 0.92],
              },
            ],
          }}
          pacing={{
            total_count: 1,
            done_count: 0,
            parked_count: 0,
            remaining_count: 1,
            remaining_est_min: 14,
            remaining_hard_count: 1,
            remaining_base_count: 0,
            target_finish_time: '22:30',
            projected_finish_time: '21:14',
            buffer_min: 76,
            recommended_hard_budget_min: 12,
            needs_easy_first_sort: false,
            tone: 'ahead',
            message: '按当前节奏预计 21:14 收笔',
          }}
          onSavePlan={jest.fn()}
          onParsePhoto={jest.fn()}
          onScanSheet={onScanSheet}
          onStartItemInDesk={onStartItem}
        />
      )
    })

    const txt = allText(tree.root)
    expect(txt).toContain('已定题框')
    expect(txt).toContain('切这题')

    const scanBtn = tree.root
      .findAllByType(Pressable)
      .find((p) => allText(p).includes('整页切题'))
    expect(scanBtn).toBeDefined()
    act(() => {
      scanBtn!.props.onPress()
    })
    expect(onScanSheet).toHaveBeenCalledTimes(1)

    act(() => {
      tree.unmount()
    })
  })

  it('DeskFirstStepDrillModal displays cross-grade prerequisite root-cause banner', () => {
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <DeskFirstStepDrillModal
          visible
          authToken="tok"
          onClose={jest.fn()}
          drill={{
            focus_reason: 'aux_line',
            focus_label: '辅助线/模型卡壳',
            source_count: 2,
            top_prereq_gaps: [
              {
                node_id: 'geo_midline',
                name: '三角形中位线与中点构造',
                grade: '初二',
                category: '几何',
                impact_score: 3.5,
                affected_topics: ['四边形综合'],
                remediation_tip: '见双中点直奔中位线平行且一半',
              },
            ],
            real_photo_cards: [],
            drills: [
              {
                title: '中点辅助线微练',
                topic_tag: '中位线',
                stuck_reason_label: '辅助线/模型卡壳',
                problem_text: '已知点 D、E 分别为 AB、AC 中点',
                first_step_goal: '连结中点并标出平行关系',
                self_check_clue: '检查是否用上双中点条件',
              },
            ],
          }}
        />
      )
    })

    const txt = allText(tree.root)
    expect(txt).toContain('跨年级根因溯源')
    expect(txt).toContain('初二 · 三角形中位线与中点构造')

    act(() => {
      tree.unmount()
    })
  })

  it('isDeskSessionVisuallyEqual detects slip_alert and sheet_revision updates', () => {
    const base: DeskSessionState = {
      session_id: 'desk_1',
      experiment_mode: 'B_vision',
      sleep_guard_enabled: true,
      sleep_guard_hour: 22,
      sleep_guard_active: false,
      slip_sentinel_enabled: true,
      pair_code: null,
      pair_code_expires_in: 0,
      camera_connected: true,
      camera_client: 'ios-app',
      has_sheet_frame: false,
      sheet_revision: 0,
      paused: false,
      occluded: false,
      ended: false,
      problem: {
        problem_id: 'p_1',
        label: '第1题',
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
        slip_alert: null,
        late_reminded: false,
      },
    }

    const withSlip: DeskSessionState = {
      ...base,
      problem: {
        ...base.problem!,
        slip_alert: {
          id: 'slip_1',
          line_ref: '第3行',
          message: '轻复核：第3行去括号变号',
          focus_bbox: [0.1, 0.4, 0.8, 0.5],
          revision: 1,
          created_at: 123456,
        },
      },
    }

    expect(isDeskSessionVisuallyEqual(base, withSlip)).toBe(false)
    expect(isDeskSessionVisuallyEqual(base, { ...base, sheet_revision: 1 })).toBe(false)
    expect(isDeskSessionVisuallyEqual(base, { ...base, slip_sentinel_enabled: false })).toBe(false)
  })

  it('DeskSheetMapModal renders clickable boxes, asymmetric Duo insets, and manual tap crop', () => {
    const onSelectItem = jest.fn()
    const onSelectCustomBox = jest.fn()
    let tree!: renderer.ReactTestRenderer
    act(() => {
      tree = renderer.create(
        <SafeAreaInsetsContext.Provider value={{ top: 20, right: 8, bottom: 20, left: 96 }}>
          <DeskSheetMapModal
            visible
            imageSource={{ uri: 'https://edu.executor.life/api/desk/sessions/desk_1/sheet-frame' }}
            items={[
              {
                id: 'sh_22',
                label: '第22题',
                title: '第22题 · 圆综合',
                kind: 'hard',
                est_min: 12,
                sheet_bbox: [0.05, 0.2, 0.95, 0.6],
                status: 'pending',
              },
            ]}
            onClose={jest.fn()}
            onSelectItem={onSelectItem}
            onSelectCustomBox={onSelectCustomBox}
          />
        </SafeAreaInsetsContext.Provider>
      )
    })

    expect(tree.root.findByType(Modal).props.supportedOrientations).toEqual(
      MODAL_SUPPORTED_ORIENTATIONS
    )
    const rootWithInsets = tree.root.findAllByType(View).find((v) => {
      const s = StyleSheet.flatten(v.props.style)
      return s?.paddingLeft === 96 && s?.paddingRight === 8
    })
    expect(rootWithInsets).toBeDefined()

    // 触发底部快捷题号切题
    const chip = tree.root
      .findAllByType(Pressable)
      .find((p) => allText(p).includes('第22题 · 12m'))
    expect(chip).toBeDefined()
    act(() => {
      chip!.props.onPress()
    })
    expect(onSelectItem).toHaveBeenCalledWith(expect.objectContaining({ id: 'sh_22' }))

    // 模拟图片加载与布局后切到手动点选模式点击纸面中心
    const img = tree.root.findByType(Image)
    act(() => {
      img.props.onLoad({ nativeEvent: { source: { width: 1000, height: 1000 } } })
    })
    const stagePressable = tree.root
      .findAllByType(Pressable)
      .find((p) => typeof p.props.onLayout === 'function')
    expect(stagePressable).toBeDefined()
    act(() => {
      stagePressable!.props.onLayout({ nativeEvent: { layout: { width: 400, height: 400 } } })
    })
    const modeBtn = tree.root
      .findAllByType(Pressable)
      .find((p) => allText(p).includes('点选遗漏题'))
    act(() => {
      modeBtn!.props.onPress()
    })
    act(() => {
      stagePressable!.props.onPress({ nativeEvent: { locationX: 200, locationY: 200 } })
    })
    const confirmBtn = tree.root
      .findAllByType(Pressable)
      .find((p) => allText(p).includes('确认裁出这题'))
    expect(confirmBtn).toBeDefined()
    act(() => {
      confirmBtn!.props.onPress()
    })
    expect(onSelectCustomBox).toHaveBeenCalledTimes(1)
    const [bx1, by1, bx2, by2] = onSelectCustomBox.mock.calls[0][0] as number[]
    expect(bx2 - bx1).toBeGreaterThanOrEqual(0.5)
    expect(by2 - by1).toBeGreaterThanOrEqual(0.25)

    act(() => {
      tree.unmount()
    })
  })
})
