import React, { useState } from 'react'
import { Image, Pressable, StyleSheet, Text, View } from 'react-native'
import {
  authedImageSource,
  DeskExperimentStats,
  DeskLogItem,
  DeskStuckReason,
  DeskSubject,
  DeskWeekendDrillResponse,
} from '../lib/api'
import MathText from './MathText'

type Props = {
  isTablet: boolean
  logs: DeskLogItem[]
  stats: DeskExperimentStats | null
  authToken: string | null
  weekendDrill: DeskWeekendDrillResponse | null
  drillLoading: boolean
  exportingPdf?: boolean
  showStats: boolean
  revealedDrillIdx: Record<number, boolean>
  formatDuration: (sec: number) => string
  onGenerateWeekendDrill: (reason?: DeskStuckReason | '', subject?: DeskSubject | '') => void
  onOpenDrillModal: () => void
  onCloseWeekendDrill: () => void
  onToggleRevealDrill: (idx: number) => void
  onToggleStats: () => void
  onExportWorksheetPdf?: (subject?: DeskSubject | '') => void
  onOpenImage: (url: string, title: string, subtitle?: string) => void
  onTransferUpdate: (logId: number, status: 'step1_ok' | 'full_ok' | 'skipped') => void
}

/**
 * 近 14 天陪练历史、错因统计、周末 5 分钟第一步破题卡 & A4 纯净重做卷 PDF 导出区。
 * 从 DeskScreen 独立拆出并 React.memo 隔离渲染。
 */
const DeskHistorySection = React.memo(function DeskHistorySection({
  isTablet,
  logs,
  stats,
  authToken,
  weekendDrill,
  drillLoading,
  exportingPdf = false,
  showStats,
  revealedDrillIdx,
  formatDuration,
  onGenerateWeekendDrill,
  onOpenDrillModal,
  onCloseWeekendDrill,
  onToggleRevealDrill,
  onToggleStats,
  onExportWorksheetPdf,
  onOpenImage,
  onTransferUpdate,
}: Props) {
  const [subjectFilter, setSubjectFilter] = useState<'' | DeskSubject>('')

  if (logs.length === 0 && !weekendDrill && !(stats && stats.overall.count > 0)) return null

  const hasScienceLogs = logs.some((it) => it.subject === '科学')
  const effectiveSubjectFilter: '' | DeskSubject = hasScienceLogs ? subjectFilter : ''
  const visibleLogs = effectiveSubjectFilter
    ? logs.filter((it) => (it.subject || '数学') === effectiveSubjectFilter)
    : logs

  return (
    <View style={styles.historyPanel}>
      <View style={styles.calibHeader}>
        <View>
          <Text style={styles.historyTitle}>近 14 天陪练、错因与周末微练</Text>
          <Text style={styles.mutedSmall}>次日盖住旧稿检验第一步 · 周末专攻高频卡壳点</Text>
        </View>
        <View style={[styles.modeBtns, { flexWrap: 'wrap' }]}>
          <Pressable
            disabled={drillLoading}
            onPress={() => onGenerateWeekendDrill('', effectiveSubjectFilter)}
            style={[styles.primarySmallBtn, drillLoading && { opacity: 0.5 }]}
          >
            <Text style={styles.primarySmallBtnText}>
              {drillLoading
                ? '组卡中…'
                : effectiveSubjectFilter
                  ? `⚡ ${effectiveSubjectFilter}第一步破题卡`
                  : '⚡ 5 分钟第一步破题卡'}
            </Text>
          </Pressable>
          {onExportWorksheetPdf && (
            <Pressable
              disabled={exportingPdf}
              onPress={() => onExportWorksheetPdf(effectiveSubjectFilter)}
              style={[styles.outlineChip, exportingPdf && { opacity: 0.5 }]}
            >
              <Text style={styles.outlineChipText}>
                {exportingPdf
                  ? '排版 PDF 中…'
                  : effectiveSubjectFilter
                    ? `🖨️ 导出${effectiveSubjectFilter}纯净重做卷`
                    : '🖨️ 导出本周纯净重做卷'}
              </Text>
            </Pressable>
          )}
          {weekendDrill &&
            (weekendDrill.real_photo_cards?.length || 0) + weekendDrill.drills.length > 0 && (
              <Pressable onPress={onOpenDrillModal} style={styles.outlineChip}>
                <Text style={styles.outlineChipText}>打开破题卡</Text>
              </Pressable>
            )}
          {stats && stats.overall.count > 0 && (
            <Pressable onPress={onToggleStats} style={styles.outlineChip}>
              <Text style={styles.outlineChipText}>
                {showStats ? '收起 A/B 对照' : '两周 A/B 对照'}
              </Text>
            </Pressable>
          )}
        </View>
      </View>

      {hasScienceLogs && (
        <View style={styles.zoomRow}>
          <Text style={styles.mutedSmall}>按科目筛选/导卷：</Text>
          {(
            [
              ['', '全部'],
              ['数学', '📐 数学'],
              ['科学', '🔬 科学'],
            ] as const
          ).map(([key, label]) => {
            const active = subjectFilter === key
            return (
              <Pressable
                key={key || 'all'}
                onPress={() => setSubjectFilter(key)}
                style={[styles.miniTab, active && styles.miniTabActive]}
              >
                <Text style={styles.miniTabText}>{label}</Text>
              </Pressable>
            )
          })}
        </View>
      )}

      {stats?.stuck_breakdown && stats.stuck_breakdown.length > 0 && (
        <View style={styles.zoomRow}>
          <Text style={styles.mutedSmall}>高频卡壳点：</Text>
          {stats.stuck_breakdown.map((b) => (
            <Pressable
              key={b.reason}
              onPress={() => onGenerateWeekendDrill(b.reason as DeskStuckReason, effectiveSubjectFilter)}
              style={styles.miniTab}
            >
              <Text style={styles.miniTabText}>
                {b.label} ({b.count})
              </Text>
            </Pressable>
          ))}
        </View>
      )}

      {weekendDrill && weekendDrill.drills.length > 0 && (
        <View style={styles.drillWrap}>
          <View style={styles.calibHeader}>
            <Text style={styles.calibOkTitle}>
              🎯 周末第一步突破微练 · 专攻「{weekendDrill.focus_label}」
            </Text>
            <Pressable onPress={onCloseWeekendDrill}>
              <Text style={styles.linkText}>收起</Text>
            </Pressable>
          </View>
          {weekendDrill.drills.map((d, idx) => (
            <View key={`${d.title}_${idx}`} style={styles.drillCard}>
              <Text style={styles.statTitle}>
                {idx + 1}. {d.title}（{d.topic_tag}）
              </Text>
              <MathText
                text={d.problem_text}
                style={{ fontSize: 14, color: '#ecf4ee', lineHeight: 22 }}
              />
              <MathText text={`目标：${d.first_step_goal}`} style={styles.amberSmall} />
              <Pressable onPress={() => onToggleRevealDrill(idx)} style={styles.outlineChip}>
                <Text style={styles.outlineChipText}>
                  {revealedDrillIdx[idx] ? '收起核对线索' : '写完第一步后点此核对线索'}
                </Text>
              </Pressable>
              {revealedDrillIdx[idx] && (
                <MathText text={`线索：${d.self_check_clue}`} style={styles.emeraldText} />
              )}
            </View>
          ))}
        </View>
      )}

      {showStats && stats && (
        <View style={[styles.statsGrid, isTablet && { flexDirection: 'row' }]}>
          {[
            { title: 'A 组 · 固定时间轻提醒', bucket: stats.A_timer },
            { title: 'B 组 · 纸面进度感知', bucket: stats.B_vision },
          ].map(({ title, bucket }) => (
            <View key={title} style={styles.statCard}>
              <Text style={styles.statTitle}>{title}</Text>
              {bucket.count === 0 ? (
                <Text style={styles.mutedSmall}>暂无记录</Text>
              ) : (
                <Text style={styles.statLine}>
                  题数 {bucket.count} · 均耗 {formatDuration(bucket.avg_duration_sec)} · 最长{' '}
                  {formatDuration(bucket.max_duration_sec)} · 均提示 {bucket.avg_hints} · 次日通过{' '}
                  {bucket.transfer_pass_rate !== null
                    ? `${Math.round(bucket.transfer_pass_rate * 100)}%`
                    : '待测'}
                </Text>
              )}
            </View>
          ))}
        </View>
      )}

      {visibleLogs.slice(0, 10).map((item) => (
        <View key={item.id} style={styles.logItem}>
          {item.clean_image_url ? (
            <Pressable
              onPress={() =>
                onOpenImage(
                  item.clean_image_url!,
                  `${item.problem_label}${item.topic_tag ? ` · ${item.topic_tag}` : ''}`,
                  `${item.study_date} 收入错题本的原题图`
                )
              }
              style={({ pressed }) => [styles.logThumbWrap, pressed && styles.btnPressed]}
            >
              {authToken ? (
                <Image
                  source={authedImageSource(item.clean_image_url, authToken)}
                  style={styles.logThumbImg}
                  resizeMode="cover"
                />
              ) : (
                <View style={styles.logThumbImg} />
              )}
              <View style={styles.logThumbBadge}>
                <Text style={styles.logThumbBadgeText}>原图</Text>
              </View>
            </Pressable>
          ) : null}
          <View style={{ flex: 1, gap: 3 }}>
            <Text style={styles.logTitle}>
              {item.subject === '科学' ? '🔬 ' : ''}
              {item.problem_label}
              {item.topic_tag ? ` · ${item.topic_tag}` : ''}
              {item.stuck_reason_label ? ` · [${item.stuck_reason_label}]` : ''}
            </Text>
            <Text style={styles.mutedSmall}>
              {item.study_date} · {item.experiment_mode === 'B_vision' ? 'B 纸面' : 'A 计时'} ·{' '}
              {formatDuration(item.duration_sec)} · {item.hints_count} 条提示
            </Text>
            {item.park_note ? (
              <MathText text={item.park_note} style={styles.logNote} />
            ) : null}
            {item.transfer_prompt ? (
              <MathText text={item.transfer_prompt} style={styles.amberSmall} />
            ) : null}
          </View>

          <View style={styles.logActions}>
            {item.transfer_status === 'pending' ? (
              <>
                <Pressable
                  onPress={() => onTransferUpdate(item.id, 'step1_ok')}
                  style={styles.outlineChip}
                >
                  <Text style={styles.outlineChipText}>第一步独立 ✓</Text>
                </Pressable>
                <Pressable
                  onPress={() => onTransferUpdate(item.id, 'full_ok')}
                  style={styles.primarySmallBtn}
                >
                  <Text style={styles.primarySmallBtnText}>整题做对 ✓</Text>
                </Pressable>
              </>
            ) : (
              <Text style={styles.emeraldText}>
                {item.transfer_status === 'full_ok'
                  ? '次日整题通过 ✓'
                  : item.transfer_status === 'step1_ok'
                    ? '次日第一步通过 ✓'
                    : '已跳过'}
              </Text>
            )}
          </View>
        </View>
      ))}
    </View>
  )
})

export default DeskHistorySection

const styles = StyleSheet.create({
  historyPanel: {
    borderRadius: 24,
    borderWidth: 1,
    borderColor: '#1d3e37',
    backgroundColor: '#102621',
    padding: 18,
    gap: 12,
  },
  historyTitle: { color: '#e6f0e9', fontSize: 16, fontWeight: '700' },
  calibHeader: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  calibOkTitle: { color: '#a7f3d0', fontSize: 14, fontWeight: '700' },
  modeBtns: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  primarySmallBtn: {
    borderRadius: 10,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 11,
    paddingVertical: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primarySmallBtnText: { color: '#11392e', fontSize: 12, fontWeight: '700' },
  outlineChip: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#2a544b',
    paddingHorizontal: 11,
    paddingVertical: 7,
  },
  outlineChipText: { color: '#cde2d7', fontSize: 12 },
  mutedSmall: { color: '#8db2a2', fontSize: 12 },
  zoomRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  miniTab: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#254a41',
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  miniTabActive: { backgroundColor: '#225849', borderColor: '#4c8f7b' },
  miniTabText: { color: '#e6f3ec', fontSize: 12 },
  drillWrap: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(16,185,129,0.3)',
    backgroundColor: 'rgba(6,78,59,0.22)',
    padding: 14,
    gap: 10,
  },
  drillCard: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#244d42',
    backgroundColor: '#0f2621',
    padding: 12,
    gap: 8,
  },
  linkText: { color: '#8fd4b6', fontSize: 12, textDecorationLine: 'underline' },
  statsGrid: { gap: 10 },
  statCard: {
    flex: 1,
    borderRadius: 14,
    backgroundColor: '#122b26',
    borderWidth: 1,
    borderColor: '#1f443c',
    padding: 12,
    gap: 4,
  },
  statTitle: { color: '#dceee3', fontSize: 13, fontWeight: '700' },
  statLine: { color: '#a5c5b8', fontSize: 12, lineHeight: 18 },
  logItem: {
    borderTopWidth: 1,
    borderTopColor: '#1b3a33',
    paddingTop: 10,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  logTitle: { color: '#eef4ec', fontSize: 14, fontWeight: '600' },
  logNote: { color: '#b5d0c4', fontSize: 12 },
  logActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  logThumbWrap: {
    width: 72,
    height: 54,
    borderRadius: 10,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#2a5649',
    backgroundColor: '#071411',
  },
  logThumbImg: { width: '100%', height: '100%' },
  logThumbBadge: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: 'rgba(6, 18, 15, 0.76)',
    alignItems: 'center',
    paddingVertical: 1,
  },
  logThumbBadgeText: { color: '#bdebd4', fontSize: 9, fontWeight: '600' },
  amberSmall: { color: '#fcd34d', fontSize: 12 },
  emeraldText: { color: '#6ee7b7', fontSize: 12, fontWeight: '600' },
  btnPressed: { opacity: 0.72, transform: [{ scale: 0.98 }] },
})
