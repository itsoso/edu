import React, { useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { DeskYesterdayReviewItem } from '../lib/api'

type Props = {
  items: DeskYesterdayReviewItem[]
  totalPending: number
  busyId?: number | null
  onMarkTransfer: (logId: number, status: 'step1_ok' | 'full_ok' | 'skipped') => void
}

const DeskYesterdayReviewCard = React.memo(function DeskYesterdayReviewCard({
  items,
  totalPending,
  busyId = null,
  onMarkTransfer,
}: Props) {
  const [collapsed, setCollapsed] = useState(false)

  if (!items || items.length === 0) return null

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={styles.title}>
            🌙 昨晚 2 分钟微复盘（待巩固 {Math.max(totalPending, items.length)} 题）
          </Text>
          <Text style={styles.sub}>
            盖住旧草稿，先花 2 分钟试着独立写出第一步（不看答案），再开始今晚作业。
          </Text>
        </View>
        <Pressable
          onPress={() => setCollapsed((v) => !v)}
          style={({ pressed }) => [styles.toggleBtn, pressed && styles.pressed]}
          accessibilityRole="button"
        >
          <Text style={styles.toggleText}>{collapsed ? '展开' : '暂不复盘'}</Text>
        </Pressable>
      </View>

      {!collapsed && (
        <View style={styles.list}>
          {items.map((item) => {
            const isBusy = busyId === item.id
            return (
              <View key={item.id} style={styles.row}>
                <View style={styles.metaRow}>
                  <Text style={styles.label}>{item.problem_label}</Text>
                  {item.topic_tag ? (
                    <View style={styles.chip}>
                      <Text style={styles.chipText}>{item.topic_tag}</Text>
                    </View>
                  ) : null}
                  {item.stuck_reason_label ? (
                    <View style={styles.warnChip}>
                      <Text style={styles.warnChipText}>{item.stuck_reason_label}</Text>
                    </View>
                  ) : null}
                  <Text style={styles.dateText}>{item.study_date}</Text>
                </View>

                <Text style={styles.promptText}>{item.transfer_prompt}</Text>
                {item.park_note ? (
                  <Text style={styles.noteText} numberOfLines={2}>
                    昨晚记号：{item.park_note}
                  </Text>
                ) : null}

                <View style={styles.actions}>
                  <Pressable
                    disabled={isBusy}
                    onPress={() => onMarkTransfer(item.id, 'step1_ok')}
                    style={({ pressed }) => [
                      styles.primaryChip,
                      isBusy && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text style={styles.primaryChipText}>✓ 写出第一步了</Text>
                  </Pressable>
                  <Pressable
                    disabled={isBusy}
                    onPress={() => onMarkTransfer(item.id, 'full_ok')}
                    style={({ pressed }) => [
                      styles.secondaryChip,
                      isBusy && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text style={styles.secondaryChipText}>独立全做对</Text>
                  </Pressable>
                  <Pressable
                    disabled={isBusy}
                    onPress={() => onMarkTransfer(item.id, 'skipped')}
                    style={({ pressed }) => [
                      styles.ghostChip,
                      isBusy && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text style={styles.ghostChipText}>留到周末</Text>
                  </Pressable>
                </View>
              </View>
            )
          })}
        </View>
      )}
    </View>
  )
})

export default DeskYesterdayReviewCard

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#132722',
    borderColor: '#2d5c4d',
    borderWidth: 1,
    borderRadius: 16,
    padding: 16,
    gap: 12,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
  },
  title: {
    color: '#daf1ce',
    fontSize: 15,
    fontWeight: '700',
  },
  sub: {
    color: '#8fb4a4',
    fontSize: 12,
    lineHeight: 18,
  },
  toggleBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#2b5246',
  },
  toggleText: {
    color: '#9fc0b2',
    fontSize: 12,
    fontWeight: '600',
  },
  list: {
    gap: 10,
  },
  row: {
    backgroundColor: '#0e1e1a',
    borderColor: '#22453b',
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 8,
  },
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  label: {
    color: '#ecf4ee',
    fontSize: 14,
    fontWeight: '700',
  },
  chip: {
    backgroundColor: '#193b31',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
  },
  chipText: {
    color: '#9ee6c5',
    fontSize: 11,
    fontWeight: '600',
  },
  warnChip: {
    backgroundColor: '#362a16',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
  },
  warnChipText: {
    color: '#f5c77e',
    fontSize: 11,
    fontWeight: '600',
  },
  dateText: {
    color: '#6b8e80',
    fontSize: 11,
    marginLeft: 'auto',
  },
  promptText: {
    color: '#d9ece2',
    fontSize: 13,
    lineHeight: 19,
  },
  noteText: {
    color: '#88aa9c',
    fontSize: 12,
    lineHeight: 17,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 2,
  },
  primaryChip: {
    backgroundColor: '#2d7a5f',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
  },
  primaryChipText: {
    color: '#f2fbf5',
    fontSize: 12,
    fontWeight: '700',
  },
  secondaryChip: {
    backgroundColor: '#1c3e34',
    borderColor: '#336a58',
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
  },
  secondaryChipText: {
    color: '#c9e8d8',
    fontSize: 12,
    fontWeight: '600',
  },
  ghostChip: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
  },
  ghostChipText: {
    color: '#86a99b',
    fontSize: 12,
  },
  disabled: {
    opacity: 0.5,
  },
  pressed: {
    opacity: 0.72,
    transform: [{ scale: 0.98 }],
  },
})
