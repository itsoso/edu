import React from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { AgentBootstrap } from '../../lib/api'

interface Props {
  bootstrap: AgentBootstrap | null
  onNavigate: (routeName: string) => void
  onSelectPrompt: (prompt: string) => void
}

export default function AgentEmptyState({ bootstrap, onNavigate, onSelectPrompt }: Props) {
  const focus = bootstrap?.focus_summary

  return (
    <View style={styles.emptyWrap}>
      <View style={styles.heroCard}>
        <Text style={styles.heroEyebrow}>✨ 问小趋势</Text>
        <Text style={styles.heroGreeting}>
          {bootstrap?.greeting || '查成绩走势、拍题找思路、挑错题重练，或随手反馈界面 Bug 与功能想法。'}
        </Text>
        {focus && (
          <View style={styles.metricsGrid}>
            <View style={styles.metricItem}>
              <Text style={styles.metricLabel}>未掌握错题</Text>
              <Text style={[styles.metricValue, { color: '#115738' }]}>
                {focus.unmastered_mistakes}
              </Text>
            </View>
            <View style={styles.metricItem}>
              <Text style={styles.metricLabel}>今日打卡</Text>
              <Text style={styles.metricValue}>
                {focus.today_tasks_done}/{focus.today_tasks_total}
              </Text>
            </View>
            <View style={styles.metricItem}>
              <Text style={styles.metricLabel}>待办任务</Text>
              <Text style={[styles.metricValue, { color: '#D79358' }]}>
                {focus.pending_assignments}
              </Text>
            </View>
            <View style={styles.metricItem}>
              <Text style={styles.metricLabel}>连打天数</Text>
              <Text style={styles.metricValue}>{focus.streak_days}天</Text>
            </View>
          </View>
        )}

        {/* 高频快捷直达胶囊 */}
        <View style={styles.quickNavRow}>
          {!bootstrap?.capabilities?.is_parent && (
            <Pressable onPress={() => onNavigate('Desk')} style={styles.quickNavPill}>
              <Text style={styles.quickNavText}>🖋️ 下一笔</Text>
            </Pressable>
          )}
          <Pressable onPress={() => onNavigate('Essays')} style={styles.quickNavPill}>
            <Text style={styles.quickNavText}>✍️ 作文</Text>
          </Pressable>
          <Pressable onPress={() => onNavigate('Trends')} style={styles.quickNavPill}>
            <Text style={styles.quickNavText}>📈 成绩趋势</Text>
          </Pressable>
          <Pressable onPress={() => onNavigate('DevFeedback')} style={styles.quickNavPill}>
            <Text style={styles.quickNavText}>💬 反馈进度</Text>
          </Pressable>
        </View>
      </View>

      {bootstrap?.starter_chips && bootstrap.starter_chips.length > 0 && (
        <View style={styles.chipsWrap}>
          {bootstrap.starter_chips.map((chip) => (
            <Pressable
              key={chip.label}
              onPress={() => onSelectPrompt(chip.prompt)}
              style={({ pressed }) => [styles.starterChip, pressed && { opacity: 0.78 }]}
            >
              <Text style={styles.starterTitle}>{chip.label}</Text>
              <Text style={styles.starterPrompt} numberOfLines={2}>
                {chip.prompt}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  emptyWrap: { gap: 14 },
  heroCard: {
    backgroundColor: '#FFFFFF',
    borderColor: '#DFD8CA',
    borderWidth: 1,
    borderRadius: 20,
    padding: 16,
  },
  heroEyebrow: {
    fontSize: 12,
    fontWeight: '700',
    color: '#115738',
    marginBottom: 6,
  },
  heroGreeting: { fontSize: 15, lineHeight: 22, color: '#0F172A', fontWeight: '500' },
  metricsGrid: { flexDirection: 'row', gap: 8, marginTop: 14 },
  metricItem: {
    flex: 1,
    backgroundColor: '#F7F6F2',
    borderRadius: 12,
    paddingVertical: 9,
    paddingHorizontal: 6,
    alignItems: 'center',
  },
  metricLabel: { fontSize: 10.5, color: '#64748B' },
  metricValue: { fontSize: 15, fontWeight: '700', color: '#0F172A', marginTop: 2 },
  quickNavRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 12,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: '#F1EFE9',
  },
  quickNavPill: {
    backgroundColor: '#F7F6F2',
    borderColor: '#E2DDD1',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 5,
  },
  quickNavText: { fontSize: 12, color: '#334155', fontWeight: '500' },
  chipsWrap: { gap: 10 },
  starterChip: {
    backgroundColor: '#FFFFFF',
    borderColor: '#DFD8CA',
    borderWidth: 1,
    borderRadius: 14,
    padding: 13,
  },
  starterTitle: { fontSize: 13.5, fontWeight: '700', color: '#115738' },
  starterPrompt: { fontSize: 12, color: '#64748B', marginTop: 3, lineHeight: 17 },
})
