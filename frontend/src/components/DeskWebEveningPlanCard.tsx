import { useEffect, useRef, useState } from 'react'
import type {
  DeskEveningPacing,
  DeskEveningPlan,
  DeskEveningPlanItem,
  DeskSubject,
} from '../api'

const TARGET_TIMES = ['21:30', '22:00', '22:30', '23:00'] as const
const EST_PRESETS = [10, 15, 25] as const

const DEFAULT_TEMPLATE_ITEMS: DeskEveningPlanItem[] = [
  { id: 'tpl_base', title: '常规基础作业 / 巩固题', kind: 'base', subject: '数学', est_min: 25, status: 'pending' },
  { id: 'tpl_hard1', title: '数学压轴 / 几何综合难题', kind: 'hard', subject: '数学', est_min: 12, status: 'pending' },
  { id: 'tpl_hard2', title: '科学力电 / 化学综合难题', kind: 'hard', subject: '科学', est_min: 12, status: 'pending' },
]

const KIND_LABEL: Record<DeskEveningPlanItem['kind'], string> = {
  base: '基础',
  hard: '难题',
  redo: '复盘',
}

type Props = {
  plan: DeskEveningPlan | null
  pacing: DeskEveningPacing | null
  defaultSubject?: DeskSubject
  busy?: boolean
  photoBusy?: boolean
  onSavePlan: (payload: {
    target_finish_time: string
    items: DeskEveningPlanItem[]
    sort_easy_first?: boolean
  }) => void
  onStartItemInDesk: (item: DeskEveningPlanItem) => void
  onParsePhoto?: (file: File) => void
}

/**
 * Web 观测台「今晚防熬夜节奏编排」卡片（对齐移动端 DeskEveningPlanCard）.
 */
export default function DeskWebEveningPlanCard({
  plan,
  pacing,
  defaultSubject = '数学',
  busy = false,
  photoBusy = false,
  onSavePlan,
  onStartItemInDesk,
  onParsePhoto,
}: Props) {
  const initialHasItems = Boolean(plan && (plan.items || []).length > 0)
  const [collapsed, setCollapsed] = useState(!initialHasItems)
  const prevHasItemsRef = useRef(initialHasItems)
  const [draftTitle, setDraftTitle] = useState('')
  const [draftKind, setDraftKind] = useState<'base' | 'hard'>('hard')
  const [draftSubject, setDraftSubject] = useState<DeskSubject>(defaultSubject)
  const [draftMin, setDraftMin] = useState<number>(15)
  const photoInputRef = useRef<HTMLInputElement | null>(null)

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
    if (busy || item.status === 'parked') return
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

  const toneClass =
    pacing?.tone === 'tight'
      ? 'border-amber-400/45 bg-amber-950/35 text-amber-100'
      : pacing?.tone === 'done' || pacing?.tone === 'ahead'
        ? 'border-emerald-400/40 bg-emerald-950/35 text-emerald-100'
        : 'border-[#2c5d51] bg-[#0f2923] text-[#dcf2e6]'

  return (
    <section className="rounded-3xl border border-[#245247] bg-[#102823] p-5 sm:p-6 space-y-4 text-left">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-base font-semibold text-[#eaf5ee]">
            🌙 今晚防熬夜节奏编排
            {totalCount > 0 ? `（已完成 ${finishedCount}/${totalCount}）` : ''}
          </h2>
          <p className="text-xs text-[#8cb5a4]">
            先扫基础题，压轴题按预算止损，稳稳守住 {targetTime} 收笔睡觉。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {onParsePhoto && (
            <>
              <input
                ref={photoInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                className="hidden"
                data-testid="evening-plan-photo-input"
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  e.target.value = ''
                  if (file) onParsePhoto(file)
                }}
              />
              <button
                type="button"
                disabled={busy || photoBusy}
                onClick={() => photoInputRef.current?.click()}
                className="rounded-xl border border-[#34695c] bg-[#163930] px-3 py-1 text-xs font-medium text-[#d9f3e3] hover:bg-[#1e4c40] disabled:opacity-50"
              >
                {photoBusy ? '识别作业清单中…' : '📸 拍作业清单'}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            className="rounded-xl border border-[#2c584d] px-3 py-1 text-xs text-[#b7d8c9] hover:bg-[#173c33]"
          >
            {collapsed ? '展开编排' : '收起'}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="space-y-3.5">
          {/* 目标收笔时间 */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-[#9ec2b2]">今晚目标收笔：</span>
            {TARGET_TIMES.map((t) => (
              <button
                key={t}
                type="button"
                disabled={busy}
                onClick={() => handleSelectTarget(t)}
                className={`rounded-xl px-2.5 py-1 font-mono transition disabled:opacity-50 ${
                  targetTime === t
                    ? 'bg-[#daf1ce] font-semibold text-[#11392e]'
                    : 'border border-[#2b584d] text-[#c2e0d2] hover:bg-[#183f35]'
                }`}
              >
                {t}
              </button>
            ))}
          </div>

          {/* 柔和收笔预估条 */}
          {pacing && totalCount > 0 && (
            <div className={`rounded-2xl border p-3.5 space-y-2 text-xs ${toneClass}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium leading-relaxed">{pacing.message}</span>
                {pacing.needs_easy_first_sort && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleSortEasyFirst}
                    className="rounded-xl bg-[#daf1ce] px-2.5 py-1 font-semibold text-[#11392e] disabled:opacity-50"
                  >
                    ✨ 先易后难排好
                  </button>
                )}
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/35">
                <div
                  className="h-full rounded-full bg-emerald-300 transition-all"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              <div className="text-[11px] opacity-85">
                预计收笔 {pacing.projected_finish_time} · 剩余约 {pacing.remaining_est_min} 分钟 · 难题建议止损{' '}
                {pacing.recommended_hard_budget_min} 分钟/道
              </div>
            </div>
          )}

          {/* 空态一键模板 */}
          {items.length === 0 ? (
            <button
              type="button"
              disabled={busy}
              onClick={handleUseTemplate}
              className="w-full rounded-2xl border border-dashed border-[#387061] bg-[#0e231f] px-4 py-3 text-xs sm:text-sm font-medium text-[#d3eee0] hover:bg-[#15362f] disabled:opacity-50"
            >
              ⚡ 一键用常规晚自习模板（基础 + 2道难题）
            </button>
          ) : (
            <div className="space-y-2">
              {items.map((it) => {
                const done = it.status === 'done'
                const parked = it.status === 'parked'
                return (
                  <div
                    key={it.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#214a40] bg-[#0d211d] px-3.5 py-2.5 text-xs"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={done}
                        disabled={busy || parked}
                        title={parked ? '已留记号的题可通过「上灯杆」重做' : undefined}
                        onChange={() => handleToggleItemDone(it)}
                        className="h-4 w-4 accent-emerald-400 disabled:opacity-50"
                      />
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`truncate font-medium ${
                              done ? 'line-through text-[#6e9183]' : 'text-[#eef6f0]'
                            }`}
                          >
                            {it.title}
                          </span>
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                              it.kind === 'hard'
                                ? 'bg-amber-950/70 text-amber-200'
                                : it.kind === 'redo'
                                  ? 'bg-[#1a435a] text-[#c7e6f5]'
                                  : 'bg-[#193f36] text-[#a9d1be]'
                            }`}
                          >
                            {KIND_LABEL[it.kind]}
                          </span>
                          {it.subject === '科学' && (
                            <span className="rounded bg-[#1a435a] px-1.5 py-0.5 text-[10px] text-[#c7e6f5]">
                              科学
                            </span>
                          )}
                          <span className="text-[11px] text-[#7ea395]">{it.est_min}分</span>
                          {parked && (
                            <span className="rounded bg-amber-950/60 px-1.5 py-0.5 text-[10px] text-amber-200">
                              已留记号
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                      {!done && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onStartItemInDesk(it)}
                          className="rounded-xl bg-[#215749] px-2.5 py-1 font-semibold text-[#eefbf3] hover:bg-[#2b6f5d] disabled:opacity-50"
                        >
                          上灯杆
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleRemoveItem(it.id)}
                        className="rounded-lg px-2 py-1 text-[#7ea395] hover:text-rose-200"
                        aria-label={`删除 ${it.title}`}
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {/* 快速添加行 */}
          <div className="flex flex-wrap items-center gap-2 border-t border-[#1e423a] pt-3 text-xs">
            <input
              type="text"
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleAddItem()
              }}
              maxLength={48}
              placeholder="新增今晚任务，例如：第 24 题动点压轴"
              className="min-h-9 flex-1 min-w-[180px] rounded-xl border border-[#2a544b] bg-[#0b1d19] px-3 text-[#f3f5ec] placeholder-[#5f8276] focus:border-[#78b89b] focus:outline-none"
            />
            <div className="flex items-center gap-1">
              {(['base', 'hard'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setDraftKind(k)}
                  className={`rounded-lg px-2 py-1 ${
                    draftKind === k
                      ? 'bg-[#215749] text-[#eaf7ef]'
                      : 'border border-[#2a544b] text-[#9ec2b2]'
                  }`}
                >
                  {k === 'hard' ? '难题' : '基础'}
                </button>
              ))}
              {(['数学', '科学'] as const).map((sub) => (
                <button
                  key={sub}
                  type="button"
                  onClick={() => setDraftSubject(sub)}
                  className={`rounded-lg px-2 py-1 ${
                    draftSubject === sub
                      ? 'bg-[#215749] text-[#eaf7ef]'
                      : 'border border-[#2a544b] text-[#9ec2b2]'
                  }`}
                >
                  {sub}
                </button>
              ))}
              {EST_PRESETS.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setDraftMin(m)}
                  className={`rounded-lg px-2 py-1 font-mono ${
                    draftMin === m
                      ? 'bg-[#daf1ce] font-semibold text-[#11392e]'
                      : 'border border-[#2a544b] text-[#9ec2b2]'
                  }`}
                >
                  {m}m
                </button>
              ))}
              <button
                type="button"
                disabled={busy || !draftTitle.trim()}
                onClick={handleAddItem}
                className="rounded-xl bg-[#daf1ce] px-3 py-1.5 font-semibold text-[#11392e] disabled:opacity-40"
              >
                添加
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
