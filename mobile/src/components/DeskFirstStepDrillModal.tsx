import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Image,
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import Svg, { Path } from 'react-native-svg'
import {
  authedImageSource,
  DeskRealPhotoDrillCard,
  DeskWeekendDrillItem,
  DeskWeekendDrillResponse,
} from '../lib/api'
import { MODAL_SUPPORTED_ORIENTATIONS, useResponsive } from '../lib/responsive'
import MathText from './MathText'

type PenKind = 'condition' | 'aux'

type SketchStroke = {
  id: string
  pen: PenKind
  d: string
}

type UnifiedCard =
  | {
      key: string
      kind: 'photo'
      subject?: '数学' | '科学'
      title: string
      topicTag: string
      stuckReasonLabel: string
      questionText: string
      imageUrl: string
      firstStepGoal: string
      selfCheckClue: string
      mistakeId: number
      logId: number | null
    }
  | {
      key: string
      kind: 'variant'
      subject?: '数学' | '科学'
      title: string
      topicTag: string
      stuckReasonLabel: string
      questionText: string
      firstStepGoal: string
      selfCheckClue: string
    }

type Props = {
  visible: boolean
  drill: DeskWeekendDrillResponse | null
  authToken: string | null
  onClose: () => void
  onRedoMistake?: (mistakeId: number, logId: number | null) => void
}

const TARGET_SEC = 90

/**
 * 周末 5 分钟「第一步破题卡」工作台：
 * 优先加载带原图的真实高频卡壳母题，支持在 iPad 上用 Apple Pencil / 手指直接在原图上圈条件、试画虚线辅助线（纯内存，关闭即销毁），专练中考压轴题前 90 秒破题直觉。
 */
const DeskFirstStepDrillModal = React.memo(function DeskFirstStepDrillModal({
  visible,
  drill,
  authToken,
  onClose,
  onRedoMistake,
}: Props) {
  const { insets, usableHeight } = useResponsive()
  const canvasHeight = Math.max(220, Math.min(380, Math.round(usableHeight * 0.42)))
  const cards = useMemo<UnifiedCard[]>(() => {
    if (!drill) return []
    const out: UnifiedCard[] = []
    const photos: DeskRealPhotoDrillCard[] = drill.real_photo_cards || []
    for (const p of photos) {
      out.push({
        key: `photo_${p.mistake_id}`,
        kind: 'photo',
        subject: p.subject,
        title: p.title,
        topicTag: p.topic_tag,
        stuckReasonLabel: p.stuck_reason_label,
        questionText: p.question_text,
        imageUrl: p.image_url,
        firstStepGoal: p.first_step_goal,
        selfCheckClue: p.self_check_clue,
        mistakeId: p.mistake_id,
        logId: p.log_id,
      })
    }
    const variants: DeskWeekendDrillItem[] = drill.drills || []
    for (let i = 0; i < variants.length; i += 1) {
      const v = variants[i]
      out.push({
        key: `var_${i}`,
        kind: 'variant',
        subject: v.subject,
        title: v.title,
        topicTag: v.topic_tag,
        stuckReasonLabel: v.stuck_reason_label,
        questionText: v.problem_text,
        firstStepGoal: v.first_step_goal,
        selfCheckClue: v.self_check_clue,
      })
    }
    return out
  }, [drill])

  const [cardIdx, setCardIdx] = useState(0)
  const [clueVisible, setClueVisible] = useState(false)
  const [passedCount, setPassedCount] = useState(0)
  const [finishedDeck, setFinishedDeck] = useState(false)
  const [elapsedSec, setElapsedSec] = useState(0)
  const [pen, setPen] = useState<PenKind>('condition')
  const [strokes, setStrokes] = useState<SketchStroke[]>([])
  const [drawingScrollLocked, setDrawingScrollLocked] = useState(false)

  const penRef = useRef<PenKind>('condition')
  penRef.current = pen
  const activeStrokeIdRef = useRef<string | null>(null)
  const activePointsRef = useRef<string[]>([])

  // 每次打开模态框重置卡组进度（仅随 visible 变化，避免弹窗内意外丢失进度）
  useEffect(() => {
    if (!visible) return
    setCardIdx(0)
    setClueVisible(false)
    setPassedCount(0)
    setFinishedDeck(false)
    setElapsedSec(0)
    setStrokes([])
  }, [visible])

  // 切换卡片时清空临时草线并重置 90 秒柔和节奏条
  useEffect(() => {
    if (!visible || finishedDeck) return
    setClueVisible(false)
    setElapsedSec(0)
    setStrokes([])
    const id = setInterval(() => {
      setElapsedSec((prev) => (prev >= TARGET_SEC ? TARGET_SEC : prev + 1))
    }, 1000)
    return () => clearInterval(id)
  }, [visible, cardIdx, finishedDeck])

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: (evt) => {
          activeStrokeIdRef.current = null
          activePointsRef.current = []
          setDrawingScrollLocked(true)
          const { locationX, locationY } = evt.nativeEvent
          const x = Math.round(locationX * 10) / 10
          const y = Math.round(locationY * 10) / 10
          const strokeId = `s_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
          activeStrokeIdRef.current = strokeId
          activePointsRef.current = [`M ${x} ${y}`]
          const curPen = penRef.current
          setStrokes((prev) => [
            ...prev.slice(-39),
            { id: strokeId, pen: curPen, d: `M ${x} ${y} L ${x + 0.1} ${y + 0.1}` },
          ])
        },
        onPanResponderMove: (evt) => {
          const sid = activeStrokeIdRef.current
          if (!sid) return
          const { locationX, locationY } = evt.nativeEvent
          const x = Math.round(locationX * 10) / 10
          const y = Math.round(locationY * 10) / 10
          activePointsRef.current.push(`L ${x} ${y}`)
          const pathD = activePointsRef.current.join(' ')
          setStrokes((prev) =>
            prev.map((st) => (st.id === sid ? { ...st, d: pathD } : st))
          )
        },
        onPanResponderRelease: () => {
          activeStrokeIdRef.current = null
          activePointsRef.current = []
          setDrawingScrollLocked(false)
        },
        onPanResponderTerminate: () => {
          activeStrokeIdRef.current = null
          activePointsRef.current = []
          setDrawingScrollLocked(false)
        },
      }),
    []
  )

  if (!visible || !drill || cards.length === 0) return null

  const current = cards[Math.min(cardIdx, cards.length - 1)]
  const progressPct = Math.min(100, Math.round((elapsedSec / TARGET_SEC) * 100))

  const handleNextCard = (countedPass: boolean) => {
    if (countedPass) {
      setPassedCount((c) => c + 1)
    }
    if (cardIdx + 1 >= cards.length) {
      setFinishedDeck(true)
    } else {
      setCardIdx((idx) => idx + 1)
    }
  }

  return (
    <Modal
      visible
      animationType="slide"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={onClose}
    >
      <View
        style={[
          styles.root,
          {
            paddingTop: Math.max(insets.top, 8),
            paddingBottom: insets.bottom,
            paddingLeft: insets.left,
            paddingRight: insets.right,
          },
        ]}
      >
        <View style={styles.topBar}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={styles.topTitle}>
              ⚡ 5 分钟第一步破题卡 · 聚焦「{drill.focus_label}」
            </Text>
            <Text style={styles.topSub}>
              {finishedDeck
                ? `已完成本轮 ${cards.length} 张破题卡`
                : `第 ${cardIdx + 1} / ${cards.length} 卡 · ${
                    current.kind === 'photo' ? '真实错题原图母题' : '同类变式巩固'
                  }`}
            </Text>
          </View>
          <Pressable
            onPress={onClose}
            style={({ pressed }) => [styles.closeBtn, pressed && styles.pressed]}
            accessibilityRole="button"
          >
            <Text style={styles.closeBtnText}>收起</Text>
          </Pressable>
        </View>

        {finishedDeck ? (
          <View style={styles.doneStage}>
            <Text style={{ fontSize: 44 }}>🎯</Text>
            <Text style={styles.doneTitle}>本轮破题直觉训练完成！</Text>
            <Text style={styles.doneDesc}>
              共完成 {cards.length} 张破题卡（{passedCount} 张第一步已打通）。
              考场压轴题最值钱的就是前 90 秒破题直觉，做得真稳！
            </Text>
            <Pressable
              onPress={onClose}
              style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
            >
              <Text style={styles.primaryBtnText}>返回伴学主页</Text>
            </Pressable>
          </View>
        ) : (
          <ScrollView
            scrollEnabled={!drawingScrollLocked}
            contentContainerStyle={styles.body}
          >
            {/* 跨年级前驱漏洞溯源条（打通 1 个前置漏洞，救活一串初三综合题） */}
            {drill.top_prereq_gaps && drill.top_prereq_gaps.length > 0 && (
              <View style={styles.prereqBanner}>
                <Text style={styles.prereqTitle}>
                  🔍 跨年级根因溯源：优先补强「{drill.top_prereq_gaps[0].grade} · {drill.top_prereq_gaps[0].name}」
                </Text>
                <Text style={styles.prereqTip}>{drill.top_prereq_gaps[0].remediation_tip}</Text>
              </View>
            )}

            {/* 90 秒柔和节奏指示条 */}
            <View style={styles.rhythmBox}>
              <View style={styles.rhythmHeader}>
                <Text style={styles.rhythmLabel}>
                  {elapsedSec >= TARGET_SEC
                    ? '🌿 90 秒破题体验到点，核对一下第一步思路吧'
                    : `🌿 前 90 秒破题直觉训练（已思考 ${elapsedSec} 秒）`}
                </Text>
                <Text style={styles.rhythmTag}>无需算完</Text>
              </View>
              <View style={styles.progressTrack}>
                <View
                  style={[
                    styles.progressFill,
                    elapsedSec >= TARGET_SEC && styles.progressFillDone,
                    { width: `${progressPct}%` },
                  ]}
                />
              </View>
            </View>

            {/* 卡片题头 */}
            <View style={styles.metaRow}>
              <Text style={styles.cardTitle}>
                {current.subject === '科学' ? '🔬 ' : ''}
                {current.title}
              </Text>
              <View style={styles.chip}>
                <Text style={styles.chipText}>{current.topicTag}</Text>
              </View>
              <View style={styles.warnChip}>
                <Text style={styles.warnChipText}>{current.stuckReasonLabel}</Text>
              </View>
            </View>

            {/* 带原图卡片：支持 Apple Pencil / 手指直接在原图上圈条件、试画辅助线 */}
            {current.kind === 'photo' && (
              <View style={styles.canvasCard}>
                <View style={styles.penBar}>
                  <Pressable
                    onPress={() => setPen('condition')}
                    style={[styles.penChip, pen === 'condition' && styles.penChipCondition]}
                  >
                    <Text style={styles.penChipText}>🟡 圈已知条件</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => setPen('aux')}
                    style={[styles.penChip, pen === 'aux' && styles.penChipAux]}
                  >
                    <Text style={styles.penChipText}>
                      {current.subject === '科学' ? '🩵 试画受力/电路' : '🩵 试画辅助线'}
                    </Text>
                  </Pressable>
                  <Pressable
                    disabled={strokes.length === 0}
                    onPress={() => setStrokes((prev) => prev.slice(0, -1))}
                    style={[styles.penGhost, strokes.length === 0 && styles.disabled]}
                  >
                    <Text style={styles.penGhostText}>↩️ 撤销</Text>
                  </Pressable>
                  <Pressable
                    disabled={strokes.length === 0}
                    onPress={() => setStrokes([])}
                    style={[styles.penGhost, strokes.length === 0 && styles.disabled]}
                  >
                    <Text style={styles.penGhostText}>🧹 清空</Text>
                  </Pressable>
                </View>

                <View
                  style={[styles.canvasStage, { height: canvasHeight }]}
                  {...panResponder.panHandlers}
                >
                  {authToken ? (
                    <Image
                      source={authedImageSource(current.imageUrl, authToken)}
                      style={styles.canvasImage}
                      resizeMode="contain"
                    />
                  ) : (
                    <View style={styles.canvasImage} />
                  )}
                  <Svg style={StyleSheet.absoluteFill} pointerEvents="none">
                    {strokes.map((st) => (
                      <Path
                        key={st.id}
                        d={st.d}
                        stroke={st.pen === 'condition' ? '#fcd34d' : '#5eead4'}
                        strokeWidth={st.pen === 'condition' ? 3.2 : 2.6}
                        strokeDasharray={st.pen === 'aux' ? '7 5' : undefined}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        fill="none"
                      />
                    ))}
                  </Svg>
                </View>
                <Text style={styles.canvasTip}>
                  可直接用 Apple Pencil 或手指在图上试画草线（仅本地临时预览，退出即清）
                </Text>
              </View>
            )}

            {/* 题干与第一步目标 */}
            <View style={styles.promptCard}>
              {current.questionText ? (
                <MathText text={current.questionText} style={styles.questionText} />
              ) : null}
              <View style={styles.goalBox}>
                <MathText
                  text={`🎯 本卡目标：${current.firstStepGoal}`}
                  style={styles.goalText}
                />
              </View>

              <Pressable
                onPress={() => setClueVisible((v) => !v)}
                style={({ pressed }) => [styles.clueToggle, pressed && styles.pressed]}
              >
                <Text style={styles.clueToggleText}>
                  {clueVisible ? '收起自检点' : '👀 核对第一步自检点（不含答案）'}
                </Text>
              </Pressable>
              {clueVisible && (
                <View style={styles.clueBox}>
                  <MathText text={current.selfCheckClue} style={styles.clueText} />
                </View>
              )}
            </View>

            {/* 底部操作 */}
            <View style={styles.footerActions}>
              <Pressable
                onPress={() => handleNextCard(true)}
                style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
              >
                <Text style={styles.primaryBtnText}>
                  {cardIdx + 1 >= cards.length ? '✓ 第一步通了 · 完成本轮' : '✓ 第一步通了 → 下一卡'}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => handleNextCard(false)}
                style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
              >
                <Text style={styles.secondaryBtnText}>先跳过看下一张</Text>
              </Pressable>
              {current.kind === 'photo' && onRedoMistake && (
                <Pressable
                  onPress={() => {
                    onClose()
                    onRedoMistake(current.mistakeId, current.logId)
                  }}
                  style={({ pressed }) => [styles.redoBtn, pressed && styles.pressed]}
                >
                  <Text style={styles.redoBtnText}>🔁 上灯杆完整重做这题</Text>
                </Pressable>
              )}
            </View>
          </ScrollView>
        )}
      </View>
    </Modal>
  )
})

export default DeskFirstStepDrillModal

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#0b1e1a',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#1d4038',
    gap: 10,
  },
  topTitle: {
    color: '#eff8f2',
    fontSize: 16,
    fontWeight: '700',
  },
  topSub: {
    color: '#8cb3a4',
    fontSize: 12,
  },
  closeBtn: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#2d5c4e',
    backgroundColor: '#13312b',
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  closeBtnText: {
    color: '#dff3e8',
    fontSize: 13,
    fontWeight: '700',
  },
  body: {
    padding: 16,
    paddingBottom: 42,
    gap: 14,
    maxWidth: 820,
    width: '100%',
    alignSelf: 'center',
  },
  rhythmBox: {
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#21483f',
    backgroundColor: '#102621',
    padding: 12,
    gap: 8,
  },
  prereqBanner: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(251, 191, 36, 0.42)',
    backgroundColor: 'rgba(92, 56, 16, 0.35)',
    padding: 11,
    gap: 4,
  },
  prereqTitle: {
    color: '#fde68a',
    fontSize: 12,
    fontWeight: '700',
  },
  prereqTip: {
    color: '#e5e7eb',
    fontSize: 12,
    lineHeight: 17,
  },
  rhythmHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  rhythmLabel: {
    color: '#cce9db',
    fontSize: 12,
    fontWeight: '600',
    flex: 1,
  },
  rhythmTag: {
    color: '#8ee5c2',
    fontSize: 11,
    fontWeight: '700',
  },
  progressTrack: {
    height: 6,
    borderRadius: 99,
    backgroundColor: 'rgba(255,255,255,0.1)',
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 99,
    backgroundColor: '#5eead4',
  },
  progressFillDone: {
    backgroundColor: '#fcd34d',
  },
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  cardTitle: {
    color: '#f5f8f2',
    fontSize: 18,
    fontWeight: '700',
  },
  chip: {
    backgroundColor: '#193c33',
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  chipText: {
    color: '#9ee6c5',
    fontSize: 11,
    fontWeight: '600',
  },
  warnChip: {
    backgroundColor: '#3a2b15',
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  warnChipText: {
    color: '#f5c77e',
    fontSize: 11,
    fontWeight: '600',
  },
  canvasCard: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#28574b',
    backgroundColor: '#0e231f',
    overflow: 'hidden',
  },
  penBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    backgroundColor: '#122e28',
    borderBottomWidth: 1,
    borderBottomColor: '#21483f',
  },
  penChip: {
    borderRadius: 9,
    borderWidth: 1,
    borderColor: '#2c5b4e',
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  penChipCondition: {
    borderColor: '#fcd34d',
    backgroundColor: 'rgba(180, 83, 9, 0.35)',
  },
  penChipAux: {
    borderColor: '#5eead4',
    backgroundColor: 'rgba(15, 118, 110, 0.35)',
  },
  penChipText: {
    color: '#ecf8f1',
    fontSize: 12,
    fontWeight: '700',
  },
  penGhost: {
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 5,
    marginLeft: 2,
  },
  penGhostText: {
    color: '#9ec0b2',
    fontSize: 12,
    fontWeight: '600',
  },
  canvasStage: {
    width: '100%',
    height: 300,
    backgroundColor: '#06110e',
  },
  canvasImage: {
    width: '100%',
    height: '100%',
  },
  canvasTip: {
    color: '#7da394',
    fontSize: 11,
    textAlign: 'center',
    paddingVertical: 7,
  },
  promptCard: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#21473f',
    backgroundColor: '#122b26',
    padding: 16,
    gap: 12,
  },
  questionText: {
    color: '#eff6f0',
    fontSize: 15,
    lineHeight: 23,
  },
  goalBox: {
    borderRadius: 10,
    backgroundColor: 'rgba(16, 70, 56, 0.4)',
    borderWidth: 1,
    borderColor: 'rgba(110, 231, 183, 0.3)',
    padding: 10,
  },
  goalText: {
    color: '#b6f2d4',
    fontSize: 13,
    fontWeight: '700',
    lineHeight: 19,
  },
  clueToggle: {
    alignSelf: 'flex-start',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#316456',
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  clueToggleText: {
    color: '#d4ece1',
    fontSize: 12,
    fontWeight: '600',
  },
  clueBox: {
    borderRadius: 10,
    backgroundColor: 'rgba(92, 58, 16, 0.35)',
    borderWidth: 1,
    borderColor: 'rgba(251, 191, 36, 0.35)',
    padding: 11,
  },
  clueText: {
    color: '#fde68a',
    fontSize: 13,
    lineHeight: 20,
  },
  footerActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    alignItems: 'center',
  },
  primaryBtn: {
    backgroundColor: '#daf1ce',
    borderRadius: 14,
    paddingHorizontal: 18,
    paddingVertical: 13,
  },
  primaryBtnText: {
    color: '#10372c',
    fontSize: 14,
    fontWeight: '700',
  },
  secondaryBtn: {
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#2d5c4e',
    backgroundColor: '#13312b',
    paddingHorizontal: 15,
    paddingVertical: 12,
  },
  secondaryBtnText: {
    color: '#cde7db',
    fontSize: 13,
    fontWeight: '600',
  },
  redoBtn: {
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#4da389',
    backgroundColor: '#19493b',
    paddingHorizontal: 15,
    paddingVertical: 12,
  },
  redoBtnText: {
    color: '#e8fbf1',
    fontSize: 13,
    fontWeight: '700',
  },
  doneStage: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
    gap: 14,
  },
  doneTitle: {
    color: '#f3f8f2',
    fontSize: 22,
    fontWeight: '700',
    textAlign: 'center',
  },
  doneDesc: {
    color: '#9fc1b3',
    fontSize: 14,
    lineHeight: 22,
    textAlign: 'center',
    maxWidth: 420,
  },
  disabled: {
    opacity: 0.4,
  },
  pressed: {
    opacity: 0.75,
    transform: [{ scale: 0.985 }],
  },
})
