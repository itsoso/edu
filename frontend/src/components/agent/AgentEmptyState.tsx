import type { AgentBootstrap } from '../../api'

interface Props {
  bootstrap: AgentBootstrap | null
  onSelectPrompt: (prompt: string) => void
}

export default function AgentEmptyState({ bootstrap, onSelectPrompt }: Props) {
  const focus = bootstrap?.focus_summary

  return (
    <div className="mx-auto max-w-2xl space-y-5 py-4">
      <div className="rounded-3xl border border-[#DFD8CA] bg-white p-6 shadow-sm">
        <div className="inline-flex items-center gap-1.5 rounded-full bg-[#115738]/10 px-3 py-1 text-xs font-semibold text-[#115738]">
          ✨ 小趋势 · 智能伴学与共创
        </div>
        <p className="mt-3 text-base font-medium leading-relaxed text-slate-900">
          {bootstrap?.greeting || '你好！直接问我学习数据、错题方法，或者随手反馈界面问题与功能建议。'}
        </p>

        {focus && (
          <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <div className="rounded-2xl bg-[#F7F6F2] p-3">
              <div className="text-[11px] text-slate-500">未掌握错题</div>
              <div className="mt-0.5 text-lg font-bold text-[#115738]">{focus.unmastered_mistakes}</div>
            </div>
            <div className="rounded-2xl bg-[#F7F6F2] p-3">
              <div className="text-[11px] text-slate-500">今日打卡</div>
              <div className="mt-0.5 text-lg font-bold text-slate-800">
                {focus.today_tasks_done}/{focus.today_tasks_total}
              </div>
            </div>
            <div className="rounded-2xl bg-[#F7F6F2] p-3">
              <div className="text-[11px] text-slate-500">待办任务</div>
              <div className="mt-0.5 text-lg font-bold text-[#D79358]">{focus.pending_assignments}</div>
            </div>
            <div className="rounded-2xl bg-[#F7F6F2] p-3">
              <div className="text-[11px] text-slate-500">连续打卡</div>
              <div className="mt-0.5 text-lg font-bold text-slate-800">{focus.streak_days} 天</div>
            </div>
          </div>
        )}
      </div>

      {bootstrap?.starter_chips && bootstrap.starter_chips.length > 0 && (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {bootstrap.starter_chips.map((chip) => (
            <button
              key={chip.label}
              type="button"
              onClick={() => onSelectPrompt(chip.prompt)}
              className="rounded-2xl border border-[#DFD8CA] bg-white px-4 py-3 text-left transition hover:border-[#115738] hover:shadow-sm"
            >
              <div className="text-sm font-semibold text-[#115738]">{chip.label}</div>
              <div className="mt-1 line-clamp-2 text-xs text-slate-500">{chip.prompt}</div>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
