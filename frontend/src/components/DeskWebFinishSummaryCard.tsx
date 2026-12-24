import type { DeskFinishResponse } from '../api'
import MathText from './MathText'

type Props = {
  summary: DeskFinishResponse
  formatDuration: (sec: number) => string
  nextPlanTitle?: string | null
  startingNext?: boolean
  onStartNextProblem?: () => void
  onDismiss: () => void
}

/**
 * Web 观测台上一题收笔小结卡（含 FIRe 隐式巩固减负、前置根基溯源及 1 键直达下一题）.
 */
export default function DeskWebFinishSummaryCard({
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
    <section className="rounded-2xl border border-emerald-400/35 bg-[#103a30]/60 p-4 sm:p-5 space-y-2 text-left">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-bold text-[#e8fbf1]">
          {summary.summary.parked
            ? `🔖 已体面收笔：${subj}${summary.summary.problem_label}`
            : `🎉 收笔利落：${subj}${summary.summary.problem_label}`}
        </h3>
        <button
          type="button"
          onClick={onDismiss}
          className="text-xs text-[#8db2a2] hover:underline"
        >
          收起
        </button>
      </div>

      <p className="text-xs text-[#9fc5b6]">
        用时 {formatDuration(summary.summary.duration_sec)} · 用了 {summary.summary.hints_count}{' '}
        条启发线索
        {summary.knowledge_node
          ? ` · 考点：${summary.knowledge_node.name}（${summary.knowledge_node.grade}）`
          : ''}
      </p>

      {summary.summary.park_note && (
        <div className="text-xs text-[#d6eee2]">
          <MathText text={summary.summary.park_note} />
        </div>
      )}

      {credited.length > 0 && (
        <p className="text-xs font-semibold text-emerald-300 leading-relaxed">
          ✨ FIRe 隐式巩固了前置知识：
          {credited
            .slice(0, 3)
            .map((p) => `${p.grade}·${p.name}`)
            .join('、')}
          {compressed > 0 ? `（已为复盘减负 ${compressed} 道旧题）` : ''}
        </p>
      )}

      {summary.summary.parked && prereqs.length > 0 && (
        <p className="text-xs text-amber-200 leading-relaxed">
          🔍 关联前置根基：
          {prereqs
            .slice(0, 2)
            .map((p) => `${p.grade}·${p.name}`)
            .join(' + ')}
          （已加入周末 5 分钟破题溯源）
        </p>
      )}

      {onStartNextProblem && (
        <div className="pt-1">
          <button
            type="button"
            disabled={startingNext}
            onClick={onStartNextProblem}
            className="rounded-xl bg-[#daf1ce] px-4 py-2 text-xs font-bold text-[#11392e] hover:bg-[#c8e8ba] disabled:opacity-50"
          >
            {startingNext
              ? '准备下一题…'
              : nextPlanTitle
                ? `➡️ 继续下一项：${nextPlanTitle}`
                : '➡️ 立刻开始下一题'}
          </button>
        </div>
      )}
    </section>
  )
}
