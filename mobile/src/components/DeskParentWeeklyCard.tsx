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
})
