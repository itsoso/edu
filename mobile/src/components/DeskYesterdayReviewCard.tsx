import React, { useState } from 'react'
import { Image, Pressable, StyleSheet, Text, View } from 'react-native'
import {
  authedImageSource,
  type DeskErrorbookSuggestion,
  type DeskPrereqGap,
  type DeskYesterdayReviewItem,
} from '../lib/api'
import MathText from './MathText'

type Props = {
  items: DeskYesterdayReviewItem[]
  totalPending: number
  fireCompressedCount?: number
  topPrereqGaps?: DeskPrereqGap[]
  errorbookSuggestions?: DeskErrorbookSuggestion[]
  busyId?: number | null
  authToken?: string | null
  onMarkTransfer: (logId: number, status: 'step1_ok' | 'full_ok' | 'skipped') => void
  onRedo?: (item: DeskYesterdayReviewItem, mode: 'fading_1' | 'solo_0') => void
  onRedoErrorbook?: (mistakeId: number, mode: 'fading_1' | 'solo_0') => void
  onOpenImage?: (url: string, title: string, subtitle?: string) => void
}

const DeskYesterdayReviewCard = React.memo(function DeskYesterdayReviewCard({
  items,
  totalPending,
  fireCompressedCount = 0,
  topPrereqGaps = [],
  errorbookSuggestions = [],
  busyId = null,
  authToken = null,
  onMarkTransfer,
  onRedo,
  onRedoErrorbook,
  onOpenImage,
}: Props) {
  const [collapsed, setCollapsed] = useState(false)

  const hasYesterday = Boolean(items && items.length > 0)
  const hasErrorbook = Boolean(errorbookSuggestions && errorbookSuggestions.length > 0)
  if (!hasYesterday && !hasErrorbook) return null

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={styles.title}>
            {hasYesterday
              ? `🌙 昨晚 2 分钟微复盘（待巩固 ${Math.max(totalPending, items.length)} 题）`
              : `🔥 错题本待攻克（${errorbookSuggestions.length} 题可一键上灯杆重做）`}
          </Text>
          <Text style={styles.sub}>
            {hasYesterday
              ? '盖住旧草稿，先花 2 分钟试着独立写出第一步（不看答案），再开始今晚作业。'
              : '从已有未掌握错题挑一题开练，独立做对后系统会自动打卡掌握。'}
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
          {(fireCompressedCount > 0 || topPrereqGaps.length > 0) && (
            <View style={styles.insightStrip}>
              {fireCompressedCount > 0 && (
                <Text style={styles.fireText}>
                  ✨ FIRe 隐式复习已为你自动减负 {fireCompressedCount} 道底层旧题，每日复盘始终 ≤3 题
                </Text>
              )}
              {topPrereqGaps.length > 0 && (
                <Text style={styles.gapText}>
                  🔍 前驱溯源：{topPrereqGaps
                    .map((g) => `${g.grade}·${g.name}`)
                    .join(' / ')}
                  （{topPrereqGaps[0].remediation_tip}）
                </Text>
              )}
            </View>
          )}
          {items.map((item) => {
            const isBusy = busyId === item.id
            return (
              <View key={item.id} style={styles.row}>
                <View style={styles.metaRow}>
                  <Text style={styles.label}>
                    {item.subject === '科学' ? '🔬 ' : ''}
                    {item.problem_label}
                  </Text>
                  {item.subject === '科学' ? (
                    <View style={styles.chip}>
                      <Text style={styles.chipText}>科学</Text>
                    </View>
                  ) : null}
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

                <View style={styles.contentRow}>
                  {item.clean_image_url ? (
                    <Pressable
                      onPress={() => {
                        if (!authToken) return
                        onOpenImage?.(
                          item.clean_image_url!,
                          `${item.problem_label}${item.topic_tag ? ` · ${item.topic_tag}` : ''}`,
                          '昨晚错题原图 · 盖住旧稿独立写出第一步'
                        )
                      }}
                      style={({ pressed }) => [styles.thumbWrap, pressed && styles.pressed]}
                    >
                      {authToken ? (
                        <Image
                          source={authedImageSource(item.clean_image_url, authToken)}
                          style={styles.thumbImg}
                          resizeMode="cover"
                        />
                      ) : (
                        <View style={styles.thumbImg} />
                      )}
                      <View style={styles.thumbBadge}>
                        <Text style={styles.thumbBadgeText}>🔍 原题图</Text>
                      </View>
                    </Pressable>
                  ) : null}
                  <View style={{ flex: 1, gap: 6 }}>
                    <MathText text={item.transfer_prompt} style={styles.promptText} />
                    {item.park_note ? (
                      <MathText
                        text={`昨晚记号：${item.park_note}`}
                        style={styles.noteText}
                      />
                    ) : null}
                    {item.prereq_nodes && item.prereq_nodes.length > 0 ? (
                      <Text style={styles.prereqText} numberOfLines={1}>
                        🧩 前置根基：{item.prereq_nodes.map((p) => `${p.grade}·${p.name}`).join(' + ')}
                      </Text>
                    ) : null}
                  </View>
                </View>

                <View style={styles.actions}>
                  {onRedo ? (
                    <>
                      <Pressable
                        disabled={isBusy}
                        onPress={() => onRedo(item, 'fading_1')}
                        style={({ pressed }) => [
                          styles.redoChip,
                          isBusy && styles.disabled,
                          pressed && styles.pressed,
                        ]}
                      >
                        <Text style={styles.redoChipText}>🔁 上灯杆重做 (限1线索)</Text>
                      </Pressable>
                      <Pressable
                        disabled={isBusy}
                        onPress={() => onRedo(item, 'solo_0')}
                        style={({ pressed }) => [
                          styles.soloChip,
                          isBusy && styles.disabled,
                          pressed && styles.pressed,
                        ]}
                      >
                        <Text style={styles.soloChipText}>🏆 零提示挑战</Text>
                      </Pressable>
                    </>
                  ) : null}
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
          {hasErrorbook && onRedoErrorbook ? (
            <View style={styles.errbookWrap}>
              {hasYesterday ? (
                <Text style={styles.errbookHeading}>🔥 错题本待攻克（独立做对自动标掌握）</Text>
              ) : null}
              {errorbookSuggestions.map((m) => (
                <View key={`eb_${m.mistake_id}`} style={styles.row}>
                  <View style={styles.metaRow}>
                    <Text style={styles.label}>
                      {m.subject === '科学' ? '🔬 ' : '📐 '}
                      {m.title}
                    </Text>
                    <View style={styles.chip}>
                      <Text style={styles.chipText}>{m.subject}</Text>
                    </View>
                    {m.reason ? (
                      <View style={styles.warnChip}>
                        <Text style={styles.warnChipText}>{m.reason}</Text>
                      </View>
                    ) : null}
                  </View>
                  <View style={styles.actions}>
                    <Pressable
                      onPress={() => onRedoErrorbook(m.mistake_id, 'fading_1')}
                      style={({ pressed }) => [styles.redoChip, pressed && styles.pressed]}
                    >
                      <Text style={styles.redoChipText}>🔁 上灯杆重做 (限1线索)</Text>
                    </Pressable>
                    <Pressable
                      onPress={() => onRedoErrorbook(m.mistake_id, 'solo_0')}
                      style={({ pressed }) => [styles.soloChip, pressed && styles.pressed]}
                    >
                      <Text style={styles.soloChipText}>🏆 零提示挑战</Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          ) : null}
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
  errbookWrap: {
    gap: 8,
  },
  errbookHeading: {
    color: '#fcd34d',
    fontSize: 12,
    fontWeight: '700',
    marginTop: 4,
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
  insightStrip: {
    backgroundColor: 'rgba(20, 62, 52, 0.55)',
    borderColor: 'rgba(110, 231, 183, 0.3)',
    borderWidth: 1,
    borderRadius: 11,
    paddingHorizontal: 11,
    paddingVertical: 8,
    gap: 4,
  },
  fireText: {
    color: '#9ee6c5',
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
  },
  gapText: {
    color: '#fde68a',
    fontSize: 11,
    lineHeight: 16,
  },
  prereqText: {
    color: '#8ec5b2',
    fontSize: 11,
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
  contentRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  thumbWrap: {
    width: 96,
    height: 72,
    borderRadius: 10,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#2d5c4d',
    backgroundColor: '#071411',
  },
  thumbImg: {
    width: '100%',
    height: '100%',
  },
  thumbBadge: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: 'rgba(8, 22, 18, 0.78)',
    paddingVertical: 2,
    alignItems: 'center',
  },
  thumbBadgeText: {
    color: '#c9f0db',
    fontSize: 10,
    fontWeight: '600',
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
  redoChip: {
    backgroundColor: '#1f5e4b',
    borderColor: '#48a889',
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
  },
  redoChipText: {
    color: '#e8fbf1',
    fontSize: 12,
    fontWeight: '700',
  },
  soloChip: {
    backgroundColor: '#463212',
    borderColor: '#b47a1f',
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 8,
  },
  soloChipText: {
    color: '#fde68a',
    fontSize: 12,
    fontWeight: '700',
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
