import React from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { DeskFinishResponse } from '../lib/api'

type Props = {
  summary: DeskFinishResponse
  formatDuration: (sec: number) => string
  nextPlanTitle?: string | null
  startingNext?: boolean
  onStartNextProblem?: () => void
  onDismiss: () => void
}

/**
 * 上一题收笔小结卡片（展示用时、考点、FIRe 隐式前置巩固减负、体面止损溯源及一键开下一题）。
 */
const DeskFinishSummaryCard = React.memo(function DeskFinishSummaryCard({
  summary,
  formatDuration,
  nextPlanTitle = null,
  startingNext = false,
  onStartNextProblem,
  onDismiss,
}: Props) {
  const subj = summary.summary.subject === '科学' ? '🔬 科学 · ' : ''
  const credited = summary.fire_outcome?.credited_prereqs ?? []
  const compressed = summary.fire_outcome?.compressed_review_count ?? 0
  const prereqs = summary.knowledge_node?.prereqs ?? []

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <Text style={styles.title}>
          {summary.summary.parked
            ? `🔖 已体面收笔：${subj}${summary.summary.problem_label}`
            : `🎉 收笔利落：${subj}${summary.summary.problem_label}`}
        </Text>
        <Pressable onPress={onDismiss} hitSlop={8}>
          <Text style={styles.dismiss}>收起</Text>
        </Pressable>
      </View>
      <Text style={styles.meta}>
        用时 {formatDuration(summary.summary.duration_sec)} · 用了{' '}
        {summary.summary.hints_count} 条启发线索
        {summary.knowledge_node
          ? ` · 考点：${summary.knowledge_node.name}（${summary.knowledge_node.grade}）`
          : ''}
      </Text>
      {credited.length > 0 && (
        <Text style={styles.fireLine}>
          ✨ FIRe 隐式巩固了前置知识：
          {credited
            .slice(0, 3)
            .map((p) => `${p.grade}·${p.name}`)
            .join('、')}
          {compressed > 0 ? `（已为复盘减负 ${compressed} 道旧题）` : ''}
        </Text>
      )}
      {summary.summary.parked && prereqs.length > 0 && (
        <Text style={styles.prereqLine}>
          🔍 关联前置根基：
          {prereqs
            .slice(0, 2)
            .map((p) => `${p.grade}·${p.name}`)
            .join(' + ')}
          （已加入周末 5 分钟破题溯源）
        </Text>
      )}
      {onStartNextProblem && (
        <View style={styles.nextRow}>
          <Pressable
            disabled={startingNext}
            onPress={onStartNextProblem}
            style={({ pressed }) => [
              styles.nextBtn,
              startingNext && { opacity: 0.5 },
              pressed && { opacity: 0.8 },
            ]}
          >
            <Text style={styles.nextBtnText} numberOfLines={1}>
              {startingNext
                ? '准备下一题…'
                : nextPlanTitle
                  ? `➡️ 继续下一项：${nextPlanTitle}`
                  : '➡️ 立刻开始下一题'}
            </Text>
          </Pressable>
        </View>
      )}
    </View>
  )
})

export default DeskFinishSummaryCard

const styles = StyleSheet.create({
  card: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(110, 231, 183, 0.35)',
    backgroundColor: 'rgba(16, 58, 48, 0.55)',
    padding: 14,
    gap: 6,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  title: { color: '#e8fbf1', fontSize: 14, fontWeight: '700', flex: 1 },
  dismiss: { color: '#8db2a2', fontSize: 12 },
  meta: { color: '#9fc5b6', fontSize: 12 },
  fireLine: { color: '#6ee7b7', fontSize: 12, fontWeight: '600', lineHeight: 18 },
  prereqLine: { color: '#fde68a', fontSize: 12, lineHeight: 18 },
  nextRow: { flexDirection: 'row', marginTop: 4 },
  nextBtn: {
    borderRadius: 12,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 14,
    paddingVertical: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  nextBtnText: { color: '#11392e', fontSize: 13, fontWeight: '800' },
})
