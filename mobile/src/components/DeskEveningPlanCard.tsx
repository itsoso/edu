import React, { useEffect, useState } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type {
  DeskEveningPacing,
  DeskEveningPlan,
  DeskEveningPlanItem,
  DeskSubject,
} from '../lib/api'

const TARGET_TIMES = ['21:30', '22:00', '22:30', '23:00'] as const
const EST_PRESETS = [10, 15, 25] as const

const DEFAULT_TEMPLATE_ITEMS: DeskEveningPlanItem[] = [
  { id: 'tpl_base', title: '常规基础作业 / 巩固题', kind: 'base', subject: '数学', est_min: 25, status: 'pending' },
  { id: 'tpl_hard1', title: '数学压轴 / 几何综合难题', kind: 'hard', subject: '数学', est_min: 12, status: 'pending' },
  { id: 'tpl_hard2', title: '科学力电 / 化学综合难题', kind: 'hard', subject: '科学', est_min: 12, status: 'pending' },
]

type Props = {
  plan: DeskEveningPlan | null
  pacing: DeskEveningPacing | null
  defaultSubject?: DeskSubject
  busy?: boolean
  photoBusy?: boolean
  sheetBusy?: boolean
  hasSheetFrame?: boolean
  cameraConnected?: boolean
  loadError?: string | null
  onRetryLoad?: () => void
  onSavePlan: (payload: {
    target_finish_time: string
    items: DeskEveningPlanItem[]
    sort_easy_first?: boolean
  }) => void
  onParsePhoto: () => void
  onScanSheet?: () => void
  onOpenSheetMap?: () => void
  onStartItemInDesk: (item: DeskEveningPlanItem) => void
}

const KIND_LABEL: Record<DeskEveningPlanItem['kind'], string> = {
  base: '基础',
  hard: '难题',
  redo: '复盘',
}

/**
 * 今晚作业防熬夜编排卡片（React.memo + 局部输入态，零拖慢 iPad Pro）：
 * - 开写前 15 秒定今晚目标收笔时间（默认 22:30）与题单；
 * - 实时用柔和文案告知「按当前节奏预计几点收笔」，绝不放焦虑红色倒计时；
 * - 支持一键「按先易后难排好」、难题直开灯杆陪练、写完自动联动勾选。
 */
const DeskEveningPlanCard = React.memo(function DeskEveningPlanCard({
  plan,
  pacing,
  defaultSubject = '数学',
  busy = false,
  photoBusy = false,
  sheetBusy = false,
  hasSheetFrame = false,
  cameraConnected = false,
  loadError = null,
  onRetryLoad,
  onSavePlan,
  onParsePhoto,
  onScanSheet,
  onOpenSheetMap,
  onStartItemInDesk,
}: Props) {
  const initialHasItems = Boolean(plan && (plan.items || []).length > 0)
  const [collapsed, setCollapsed] = useState(!initialHasItems)
  const prevHasItemsRef = React.useRef(initialHasItems)
  const [draftTitle, setDraftTitle] = useState('')
  const [draftKind, setDraftKind] = useState<'base' | 'hard'>('hard')
  const [draftSubject, setDraftSubject] = useState<DeskSubject>(defaultSubject)
  const [draftMin, setDraftMin] = useState<number>(15)

  useEffect(() => {
    setDraftSubject(defaultSubject)
  }, [defaultSubject])

  useEffect(() => {
    const hasItems = Boolean(plan && (plan.items || []).length > 0)
    if (hasItems && !prevHasItemsRef.current) {
      setCollapsed(false)
    }
    prevHasItemsRef.current = hasItems
  }, [plan])

  const targetTime = plan?.target_finish_time || pacing?.target_finish_time || '22:30'
  const items = plan?.items || []
  const totalCount = pacing?.total_count ?? items.length
  const finishedCount = (pacing?.done_count ?? 0) + (pacing?.parked_count ?? 0)
  const progressPct = totalCount > 0 ? Math.min(100, Math.round((finishedCount / totalCount) * 100)) : 0

  const handleSelectTarget = (nextTime: string) => {
    if (busy || nextTime === targetTime) return
    onSavePlan({ target_finish_time: nextTime, items })
  }

  const handleUseTemplate = () => {
    if (busy) return
    const stamped = DEFAULT_TEMPLATE_ITEMS.map((it, idx) => ({
      ...it,
      id: `it_${Date.now()}_${idx}`,
    }))
    onSavePlan({ target_finish_time: targetTime, items: stamped })
  }

  const handleSortEasyFirst = () => {
    if (busy || items.length < 2) return
    onSavePlan({ target_finish_time: targetTime, items, sort_easy_first: true })
  }

  const handleToggleItemDone = (item: DeskEveningPlanItem) => {
    if (busy) return
    const nextStatus: DeskEveningPlanItem['status'] = item.status === 'done' ? 'pending' : 'done'
    const nextItems = items.map((it) => (it.id === item.id ? { ...it, status: nextStatus } : it))
    onSavePlan({ target_finish_time: targetTime, items: nextItems })
  }

  const handleRemoveItem = (id: string) => {
    if (busy) return
    onSavePlan({
      target_finish_time: targetTime,
      items: items.filter((it) => it.id !== id),
    })
  }

  const handleAddItem = () => {
    const clean = draftTitle.trim()
    if (!clean || busy) return
    const nextItem: DeskEveningPlanItem = {
      id: `it_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: clean.slice(0, 48),
      kind: draftKind,
      subject: draftSubject,
      est_min: draftMin,
      status: 'pending',
    }
    setDraftTitle('')
    onSavePlan({
      target_finish_time: targetTime,
      items: [...items, nextItem],
    })
  }

  const bannerToneStyle =
    pacing?.tone === 'tight'
      ? styles.bannerTight
      : pacing?.tone === 'done' || pacing?.tone === 'ahead'
        ? styles.bannerAhead
        : styles.bannerOnTrack

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={styles.title}>
            🌙 今晚防熬夜节奏编排
            {totalCount > 0 ? `（已完成 ${finishedCount}/${totalCount}）` : ''}
          </Text>
          <Text style={styles.sub}>
            先扫基础题，压轴题按预算止损，稳稳守住 {targetTime} 收笔睡觉。
          </Text>
        </View>
        <Pressable
          onPress={() => setCollapsed((v) => !v)}
          style={({ pressed }) => [styles.toggleBtn, pressed && styles.pressed]}
          accessibilityRole="button"
        >
          <Text style={styles.toggleText}>{collapsed ? '展开编排' : '收起'}</Text>
        </Pressable>
      </View>

      {!collapsed && loadError && !plan ? (
        <View style={styles.emptyActions}>
          <Text style={styles.sub}>📡 {loadError}</Text>
          {onRetryLoad ? (
            <Pressable
              onPress={onRetryLoad}
              style={({ pressed }) => [styles.photoBtn, pressed && styles.pressed]}
            >
              <Text style={styles.photoBtnText}>重新加载今晚清单</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {!collapsed && (!loadError || Boolean(plan)) && (
        <View style={styles.body}>
          {/* 目标收笔时间行 */}
          <View style={styles.targetRow}>
            <Text style={styles.smallLabel}>今晚目标收笔：</Text>
            <View style={styles.chipRow}>
              {TARGET_TIMES.map((t) => {
                const active = targetTime === t
                return (
                  <Pressable
                    key={t}
                    disabled={busy}
                    onPress={() => handleSelectTarget(t)}
                    style={({ pressed }) => [
                      styles.timeChip,
                      active && styles.timeChipActive,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text style={[styles.timeChipText, active && styles.timeChipTextActive]}>
                      {t}
                    </Text>
                  </Pressable>
                )
              })}
            </View>
          </View>

          {/* 柔和收笔预估条（绝无焦虑红色倒计时） */}
          {pacing && totalCount > 0 && (
            <View style={[styles.banner, bannerToneStyle]}>
              <View style={styles.bannerTop}>
                <Text style={styles.bannerMsg}>{pacing.message}</Text>
                {pacing.needs_easy_first_sort && (
                  <Pressable
                    disabled={busy}
                    onPress={handleSortEasyFirst}
                    style={({ pressed }) => [styles.sortBtn, pressed && styles.pressed]}
                  >
                    <Text style={styles.sortBtnText}>✨ 先易后难排好</Text>
                  </Pressable>
                )}
              </View>
              <View style={styles.progressTrack}>
                <View style={[styles.progressFill, { width: `${progressPct}%` }]} />
              </View>
              <Text style={styles.bannerMeta}>
                预计收笔 {pacing.projected_finish_time} · 剩余约 {pacing.remaining_est_min} 分钟 ·
                难题建议止损 {pacing.recommended_hard_budget_min} 分钟/道
              </Text>
            </View>
          )}

          {/* 空态：3 秒快速建今晚清单 */}
          {items.length === 0 ? (
            <View style={styles.emptyActions}>
              <Pressable
                disabled={busy}
                onPress={handleUseTemplate}
                style={({ pressed }) => [
                  styles.quickBtn,
                  busy && styles.disabled,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.quickBtnText}>⚡ 一键用常规晚自习模板（基础 + 2道难题）</Text>
              </Pressable>
              <Pressable
                disabled={busy || photoBusy}
                onPress={onParsePhoto}
                style={({ pressed }) => [
                  styles.photoBtn,
                  (busy || photoBusy) && styles.disabled,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.photoBtnText}>
                  {photoBusy ? '识别清单中…' : '📷 拍作业清单自动拆'}
                </Text>
              </Pressable>
              {onScanSheet && (
                <Pressable
                  disabled={busy || sheetBusy}
                  onPress={onScanSheet}
                  style={({ pressed }) => [
                    styles.sheetBtn,
                    (busy || sheetBusy) && styles.disabled,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.sheetBtnText}>
                    {sheetBusy
                      ? '整页分诊切题中…'
                      : cameraConnected
                        ? '📄 灯杆俯拍整页切题'
                        : '📄 拍整页试卷切题'}
                  </Text>
                </Pressable>
              )}
            </View>
          ) : (
            <View style={styles.list}>
              {items.map((item) => {
                const isDone = item.status === 'done'
                const isParked = item.status === 'parked'
                return (
                  <View
                    key={item.id}
                    style={[styles.itemRow, (isDone || isParked) && styles.itemRowFinished]}
                  >
                    <Pressable
                      disabled={busy}
                      onPress={() => handleToggleItemDone(item)}
                      style={({ pressed }) => [
                        styles.checkBox,
                        isDone && styles.checkBoxDone,
                        isParked && styles.checkBoxParked,
                        pressed && styles.pressed,
                      ]}
                      accessibilityRole="button"
                    >
                      <Text style={styles.checkText}>
                        {isDone ? '✓' : isParked ? '🔖' : ''}
                      </Text>
                    </Pressable>

                    <View style={{ flex: 1, gap: 3 }}>
                      <Text
                        style={[
                          styles.itemTitle,
                          isDone && styles.itemTitleDone,
                        ]}
                        numberOfLines={1}
                      >
                        {item.subject === '科学' ? '🔬 ' : ''}
                        {item.title}
                      </Text>
                      <View style={styles.itemMetaRow}>
                        <View
                          style={[
                            styles.kindBadge,
                            item.kind === 'hard' && styles.kindBadgeHard,
                            item.kind === 'redo' && styles.kindBadgeRedo,
                          ]}
                        >
                          <Text
                            style={[
                              styles.kindBadgeText,
                              item.kind === 'hard' && styles.kindBadgeTextHard,
                            ]}
                          >
                            {KIND_LABEL[item.kind]}
                          </Text>
                        </View>
                        <Text style={styles.itemMin}>
                          {isParked ? '已留记号明晚复盘' : `预估 ${item.est_min} 分钟`}
                        </Text>
                        {item.sheet_bbox && (
                          <View style={styles.sheetTag}>
                            <Text style={styles.sheetTagText}>📄 已定题框</Text>
                          </View>
                        )}
                      </View>
                    </View>

                    {item.status === 'pending' && (
                      <Pressable
                        disabled={busy}
                        onPress={() => onStartItemInDesk(item)}
                        style={({ pressed }) => [
                          styles.startItemBtn,
                          item.kind === 'hard' && styles.startItemBtnHard,
                          pressed && styles.pressed,
                        ]}
                      >
                        <Text style={styles.startItemBtnText}>
                          {item.sheet_bbox ? '▶ 切这题' : '▶ 开陪练'}
                        </Text>
                      </Pressable>
                    )}

                    <Pressable
                      disabled={busy}
                      onPress={() => handleRemoveItem(item.id)}
                      hitSlop={8}
                      style={({ pressed }) => [styles.removeBtn, pressed && styles.pressed]}
                    >
                      <Text style={styles.removeBtnText}>✕</Text>
                    </Pressable>
                  </View>
                )
              })}
            </View>
          )}

          {/* 轻量单行添加栏 */}
          <View style={styles.addRow}>
            <TextInput
              value={draftTitle}
              onChangeText={setDraftTitle}
              placeholder="添一项，如：压轴第 24 题 / 基础卷 1-15"
              placeholderTextColor="#5c8276"
              maxLength={48}
              onSubmitEditing={handleAddItem}
              style={styles.addInput}
            />
            <View style={styles.addControls}>
              <Pressable
                onPress={() => setDraftSubject((s) => (s === '数学' ? '科学' : '数学'))}
                style={({ pressed }) => [
                  styles.kindToggle,
                  draftSubject === '科学' && styles.kindToggleScience,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.kindToggleText}>
                  {draftSubject === '科学' ? '🔬 科学' : '📐 数学'}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => setDraftKind((k) => (k === 'base' ? 'hard' : 'base'))}
                style={({ pressed }) => [
                  styles.kindToggle,
                  draftKind === 'hard' && styles.kindToggleHard,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.kindToggleText}>
                  {draftKind === 'hard' ? '难题' : '基础'}
                </Text>
              </Pressable>
              {EST_PRESETS.map((m) => (
                <Pressable
                  key={m}
                  onPress={() => setDraftMin(m)}
                  style={[styles.minChip, draftMin === m && styles.minChipActive]}
                >
                  <Text style={[styles.minChipText, draftMin === m && styles.minChipTextActive]}>
                    {m}m
                  </Text>
                </Pressable>
              ))}
              <Pressable
                disabled={busy || !draftTitle.trim()}
                onPress={handleAddItem}
                style={({ pressed }) => [
                  styles.addBtn,
                  (busy || !draftTitle.trim()) && styles.disabled,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.addBtnText}>+ 添加</Text>
              </Pressable>
              {items.length > 0 && (
                <>
                  {hasSheetFrame && onOpenSheetMap && (
                    <Pressable
                      disabled={busy}
                      onPress={onOpenSheetMap}
                      style={({ pressed }) => [
                        styles.sheetMiniBtn,
                        busy && styles.disabled,
                        pressed && styles.pressed,
                      ]}
                    >
                      <Text style={styles.sheetMiniText}>🗺️ 题框地图</Text>
                    </Pressable>
                  )}
                  {onScanSheet && (
                    <Pressable
                      disabled={busy || sheetBusy}
                      onPress={onScanSheet}
                      style={({ pressed }) => [
                        styles.sheetMiniBtn,
                        (busy || sheetBusy) && styles.disabled,
                        pressed && styles.pressed,
                      ]}
                    >
                      <Text style={styles.sheetMiniText}>
                        {sheetBusy ? '切题中…' : '📄 整页切题'}
                      </Text>
                    </Pressable>
                  )}
                  <Pressable
                    disabled={busy || photoBusy}
                    onPress={onParsePhoto}
                    style={({ pressed }) => [
                      styles.photoMiniBtn,
                      (busy || photoBusy) && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text style={styles.photoMiniText}>{photoBusy ? '识别中…' : '📷'}</Text>
                  </Pressable>
                </>
              )}
            </View>
          </View>
        </View>
      )}
    </View>
  )
})

export default DeskEveningPlanCard

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#102622',
    borderColor: '#254e45',
    borderWidth: 1,
    borderRadius: 18,
    padding: 16,
    gap: 12,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
  },
  title: {
    color: '#e5f5ea',
    fontSize: 15,
    fontWeight: '700',
  },
  sub: {
    color: '#88aea0',
    fontSize: 12,
    lineHeight: 17,
  },
  toggleBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#2a554a',
  },
  toggleText: {
    color: '#9dc2b3',
    fontSize: 12,
    fontWeight: '600',
  },
  body: {
    gap: 10,
  },
  targetRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  smallLabel: {
    color: '#9bc0b1',
    fontSize: 12,
    fontWeight: '600',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  timeChip: {
    borderRadius: 9,
    borderWidth: 1,
    borderColor: '#274f46',
    backgroundColor: '#0c1e1a',
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  timeChipActive: {
    backgroundColor: '#daf1ce',
    borderColor: '#b7e5af',
  },
  timeChipText: {
    color: '#b2d1c4',
    fontSize: 12,
    fontWeight: '600',
  },
  timeChipTextActive: {
    color: '#10372c',
  },
  banner: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  bannerAhead: {
    backgroundColor: 'rgba(16, 70, 56, 0.45)',
    borderColor: 'rgba(110, 231, 183, 0.35)',
  },
  bannerOnTrack: {
    backgroundColor: 'rgba(20, 62, 58, 0.45)',
    borderColor: 'rgba(94, 234, 212, 0.3)',
  },
  bannerTight: {
    backgroundColor: 'rgba(92, 56, 16, 0.36)',
    borderColor: 'rgba(251, 191, 36, 0.42)',
  },
  bannerTop: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  bannerMsg: {
    flex: 1,
    color: '#eef8f2',
    fontSize: 13,
    fontWeight: '600',
    lineHeight: 19,
  },
  sortBtn: {
    backgroundColor: '#265c4d',
    borderColor: '#4da389',
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  sortBtnText: {
    color: '#e8fbf1',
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
    backgroundColor: '#6ee7b7',
  },
  bannerMeta: {
    color: '#9cc0b2',
    fontSize: 11,
  },
  emptyActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  quickBtn: {
    backgroundColor: '#1d4d40',
    borderColor: '#397c69',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  quickBtnText: {
    color: '#e7f9ef',
    fontSize: 12,
    fontWeight: '700',
  },
  photoBtn: {
    backgroundColor: '#13312b',
    borderColor: '#2f6154',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  photoBtnText: {
    color: '#cde7db',
    fontSize: 12,
    fontWeight: '600',
  },
  list: {
    gap: 8,
  },
  itemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: '#0c1f1b',
    borderColor: '#1f443c',
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 9,
  },
  itemRowFinished: {
    opacity: 0.65,
  },
  checkBox: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 1.5,
    borderColor: '#487f6f',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#0a1916',
  },
  checkBoxDone: {
    backgroundColor: '#2d7a5f',
    borderColor: '#6ee7b7',
  },
  checkBoxParked: {
    backgroundColor: '#4d3616',
    borderColor: '#f5c77e',
  },
  checkText: {
    color: '#f2fbf5',
    fontSize: 12,
    fontWeight: '700',
  },
  itemTitle: {
    color: '#edf5ef',
    fontSize: 13,
    fontWeight: '600',
  },
  itemTitleDone: {
    textDecorationLine: 'line-through',
    color: '#7da194',
  },
  itemMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  kindBadge: {
    backgroundColor: '#173a32',
    borderRadius: 5,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  kindBadgeHard: {
    backgroundColor: '#412e14',
  },
  kindBadgeRedo: {
    backgroundColor: '#1c3b4c',
  },
  kindBadgeText: {
    color: '#9ee6c5',
    fontSize: 10,
    fontWeight: '700',
  },
  kindBadgeTextHard: {
    color: '#fcd34d',
  },
  itemMin: {
    color: '#7da294',
    fontSize: 11,
  },
  startItemBtn: {
    backgroundColor: '#1a453a',
    borderColor: '#367563',
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  startItemBtnHard: {
    backgroundColor: '#255a4a',
    borderColor: '#58b396',
  },
  startItemBtnText: {
    color: '#eafaf1',
    fontSize: 11,
    fontWeight: '700',
  },
  removeBtn: {
    paddingHorizontal: 4,
    paddingVertical: 4,
  },
  removeBtnText: {
    color: '#6b9082',
    fontSize: 12,
  },
  addRow: {
    gap: 8,
    paddingTop: 4,
  },
  addInput: {
    minHeight: 40,
    borderRadius: 11,
    borderWidth: 1,
    borderColor: '#254e45',
    backgroundColor: '#0c1e1a',
    paddingHorizontal: 11,
    color: '#f1f7f2',
    fontSize: 13,
  },
  addControls: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  kindToggle: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#2d5c4e',
    backgroundColor: '#13312a',
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  kindToggleHard: {
    borderColor: '#b47a1f',
    backgroundColor: '#3f2c12',
  },
  kindToggleScience: {
    borderColor: '#3d8f7d',
    backgroundColor: '#133d38',
  },
  kindToggleText: {
    color: '#e5f5ec',
    fontSize: 11,
    fontWeight: '700',
  },
  minChip: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#244a41',
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  minChipActive: {
    backgroundColor: '#225849',
    borderColor: '#4c8f7b',
  },
  minChipText: {
    color: '#93b6a8',
    fontSize: 11,
    fontWeight: '600',
  },
  minChipTextActive: {
    color: '#effaf3',
  },
  addBtn: {
    backgroundColor: '#daf1ce',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    marginLeft: 'auto',
  },
  addBtnText: {
    color: '#10372c',
    fontSize: 12,
    fontWeight: '700',
  },
  photoMiniBtn: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#2d5c4e',
    backgroundColor: '#13312a',
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  photoMiniText: {
    color: '#d8f0e4',
    fontSize: 12,
  },
  sheetBtn: {
    backgroundColor: '#1a424d',
    borderColor: '#3f8ea3',
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  sheetBtnText: {
    color: '#dff6fc',
    fontSize: 12,
    fontWeight: '700',
  },
  sheetMiniBtn: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#3f8ea3',
    backgroundColor: '#163842',
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  sheetMiniText: {
    color: '#d8f3fa',
    fontSize: 11,
    fontWeight: '700',
  },
  sheetTag: {
    backgroundColor: '#163a44',
    borderRadius: 5,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  sheetTagText: {
    color: '#7dd3fc',
    fontSize: 10,
    fontWeight: '700',
  },
  disabled: {
    opacity: 0.45,
  },
  pressed: {
    opacity: 0.72,
    transform: [{ scale: 0.98 }],
  },
})
