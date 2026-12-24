import React, { useEffect, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { api, DeskParentWeeklySummary } from '../lib/api'
import { colors } from '../lib/theme'

type Props = {
  theme?: 'light' | 'dark'
  refreshKey?: number
  initialSummary?: DeskParentWeeklySummary | null
}

/**
 * 家长端「零监控 3 句话温和周报」卡片：
 * 绝不展示草稿、原题或逐分钟轨迹，仅汇总晚间收笔节奏与独立破题进步，减少晚间亲子催促摩擦。
 */
const DeskParentWeeklyCard = React.memo(function DeskParentWeeklyCard({
  theme = 'light',
  refreshKey = 0,
  initialSummary = null,
}: Props) {
  const [data, setData] = useState<DeskParentWeeklySummary | null>(initialSummary)
  const [loadFailed, setLoadFailed] = useState(false)

  useEffect(() => {
    if (initialSummary && refreshKey === 0) {
      setLoadFailed(false)
      setData(initialSummary)
      return
    }
    if (typeof api.getDeskParentWeeklySummary !== 'function') return
    let active = true
    void api
      .getDeskParentWeeklySummary()
      .then((res) => {
        if (!active) return
        setLoadFailed(false)
        setData(res)
      })
      .catch(() => {
        if (active) setLoadFailed(true)
      })
    return () => {
      active = false
    }
  }, [refreshKey, initialSummary])

  if (loadFailed || !data || !Array.isArray(data.sentences) || data.sentences.length === 0) {
    return null
  }

  const isDark = theme === 'dark'

  return (
    <View style={[styles.card, isDark && styles.cardDark]}>
      <View style={styles.headerRow}>
        <Text style={[styles.title, isDark && styles.titleDark]}>
          🌙 本周「下一笔」3 句话温和周报
        </Text>
        <View style={[styles.badge, isDark && styles.badgeDark]}>
          <Text style={[styles.badgeText, isDark && styles.badgeTextDark]}>零监控</Text>
        </View>
      </View>

      {(data.avg_finish_time || data.transfer_pass_rate !== null || data.smart_stop_count > 0) && (
        <View style={styles.metricsRow}>
          {data.avg_finish_time ? (
            <View style={[styles.metricChip, isDark && styles.metricChipDark]}>
              <Text style={[styles.metricText, isDark && styles.metricTextDark]}>
                平均收笔 {data.avg_finish_time}
                {data.finish_delta_min !== null && data.finish_delta_min >= 5
                  ? `（提前 ${data.finish_delta_min} 分）`
                  : ''}
              </Text>
            </View>
          ) : null}
          {data.transfer_pass_rate !== null ? (
            <View style={[styles.metricChip, isDark && styles.metricChipDark]}>
              <Text style={[styles.metricText, isDark && styles.metricTextDark]}>
                次日独立突破 {Math.round(data.transfer_pass_rate * 100)}%
              </Text>
            </View>
          ) : null}
          {data.smart_stop_count > 0 ? (
            <View style={[styles.metricChip, isDark && styles.metricChipDark]}>
              <Text style={[styles.metricText, isDark && styles.metricTextDark]}>
                主动止损 {data.smart_stop_count} 次
              </Text>
            </View>
          ) : null}
        </View>
      )}

      <View style={styles.sentences}>
        {data.sentences.slice(0, 3).map((line, idx) => (
          <View key={idx} style={styles.sentenceRow}>
            <View style={[styles.numPill, isDark && styles.numPillDark]}>
              <Text style={[styles.numText, isDark && styles.numTextDark]}>{idx + 1}</Text>
            </View>
            <Text style={[styles.sentenceText, isDark && styles.sentenceTextDark]}>{line}</Text>
          </View>
        ))}
      </View>

      {Array.isArray(data.recent_nights) && data.recent_nights.length > 0 && (
        <View style={[styles.sectionBlock, isDark && styles.sectionBlockDark]}>
          <Text style={[styles.sectionTitle, isDark && styles.sectionTitleDark]}>
            近晚轻复盘节奏
          </Text>
          {data.recent_nights.slice(0, 3).map((n) => (
            <View key={n.study_date} style={[styles.nightRow, isDark && styles.nightRowDark]}>
              <Text style={[styles.nightDate, isDark && styles.nightDateDark]}>
                {n.study_date.slice(5)}
              </Text>
              <Text style={[styles.nightMeta, isDark && styles.nightMetaDark]}>
                {n.problems_count} 题
                {n.finish_time ? ` · 收笔 ${n.finish_time}` : ''}
                {n.longest_min > 0 ? ` · 最长 ${n.longest_min} 分` : ''}
              </Text>
              <View style={styles.nightTags}>
                {n.smart_stop_count > 0 && (
                  <Text style={[styles.nightTagOk, isDark && styles.nightTagOkDark]}>
                    止损 {n.smart_stop_count}
                  </Text>
                )}
                {n.sleep_guard_hit && (
                  <Text style={[styles.nightTagWarn, isDark && styles.nightTagWarnDark]}>
                    🌙 22:00 后
                  </Text>
                )}
              </View>
            </View>
          ))}
        </View>
      )}

      {Array.isArray(data.top_prereq_gaps) && data.top_prereq_gaps.length > 0 && (
        <View style={[styles.sectionBlock, isDark && styles.sectionBlockDark]}>
          <Text style={[styles.gapSectionTitle, isDark && styles.gapSectionTitleDark]}>
            周末可优先补强的前置根基
          </Text>
          {data.top_prereq_gaps.slice(0, 2).map((g) => (
            <View key={g.node_id} style={[styles.gapCard, isDark && styles.gapCardDark]}>
              <Text style={[styles.gapTitle, isDark && styles.gapTitleDark]}>
                🧩 {g.grade}·{g.name}
              </Text>
              <Text style={[styles.gapTip, isDark && styles.gapTipDark]}>
                {g.remediation_tip}
              </Text>
            </View>
          ))}
        </View>
      )}

      <Text style={[styles.privacyFoot, isDark && styles.privacyFootDark]}>
        🔒 {data.privacy_note}
      </Text>
    </View>
  )
})

export default DeskParentWeeklyCard

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#f5fbf8',
    borderWidth: 1,
    borderColor: '#b7e2ce',
    borderRadius: 14,
    padding: 16,
    gap: 10,
  },
  cardDark: {
    width: '100%',
    maxWidth: 520,
    backgroundColor: '#112a24',
    borderColor: '#2a5a4d',
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  title: {
    fontSize: 15,
    fontWeight: '700',
    color: '#114335',
    flex: 1,
  },
  titleDark: {
    color: '#e5f5ec',
  },
  badge: {
    backgroundColor: '#daf1e5',
    borderRadius: 99,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  badgeDark: {
    backgroundColor: '#1b473b',
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#17664f',
  },
  badgeTextDark: {
    color: '#8ee5c2',
  },
  metricsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  metricChip: {
    backgroundColor: '#ffffff',
    borderWidth: 1,
    borderColor: '#cde8db',
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  metricChipDark: {
    backgroundColor: '#0c201c',
    borderColor: '#254e44',
  },
  metricText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#1c5947',
  },
  metricTextDark: {
    color: '#a7f3d0',
  },
  sentences: {
    gap: 8,
  },
  sentenceRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  numPill: {
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: '#256c57',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 1,
  },
  numPillDark: {
    backgroundColor: '#2c7760',
  },
  numText: {
    color: '#fff',
    fontSize: 11,
    fontWeight: '700',
  },
  numTextDark: {
    color: '#f2fbf5',
  },
  sentenceText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 20,
    color: colors.slate800,
  },
  sentenceTextDark: {
    color: '#dceee4',
  },
  privacyFoot: {
    fontSize: 11,
    color: colors.slate500,
    lineHeight: 16,
    marginTop: 2,
  },
  privacyFootDark: {
    color: '#7fa496',
  },
  sectionBlock: {
    borderTopWidth: 1,
    borderTopColor: '#d3ebdf',
    paddingTop: 8,
    gap: 6,
  },
  sectionBlockDark: {
    borderTopColor: '#20493e',
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: '#1c5947',
  },
  sectionTitleDark: {
    color: '#b7e4d1',
  },
  nightRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    backgroundColor: '#ffffff',
    borderWidth: 1,
    borderColor: '#dcefe5',
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  nightRowDark: {
    backgroundColor: '#0d211d',
    borderColor: '#1f453c',
  },
  nightDate: { fontSize: 11, fontWeight: '700', color: '#1c5947' },
  nightDateDark: { color: '#9ed7be' },
  nightMeta: { fontSize: 11, color: colors.slate700, flex: 1 },
  nightMetaDark: { color: '#d7ece1' },
  nightTags: { flexDirection: 'row', gap: 4 },
  nightTagOk: {
    fontSize: 10,
    fontWeight: '600',
    color: '#17664f',
    backgroundColor: '#e3f5ec',
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  nightTagOkDark: { color: '#a7f3d0', backgroundColor: '#194238' },
  nightTagWarn: {
    fontSize: 10,
    fontWeight: '600',
    color: '#92400e',
    backgroundColor: '#fef3c7',
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  nightTagWarnDark: { color: '#fde68a', backgroundColor: '#452c0c' },
  gapSectionTitle: { fontSize: 12, fontWeight: '700', color: '#92400e' },
  gapSectionTitleDark: { color: '#fde68a' },
  gapCard: {
    backgroundColor: '#fffbeb',
    borderWidth: 1,
    borderColor: '#fde68a',
    borderRadius: 8,
    padding: 8,
    gap: 2,
  },
  gapCardDark: {
    backgroundColor: 'rgba(120, 53, 15, 0.25)',
    borderColor: 'rgba(245, 158, 11, 0.3)',
  },
  gapTitle: { fontSize: 12, fontWeight: '700', color: '#78350f' },
  gapTitleDark: { color: '#fef3c7' },
  gapTip: { fontSize: 11, lineHeight: 16, color: '#92400e' },
  gapTipDark: { color: '#e5d8b2' },
})
