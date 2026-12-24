import { useEffect, useState } from 'react'
import { api, DeskParentWeeklySummary } from '../api'

type Props = {
  theme?: 'light' | 'dark'
  initialSummary?: DeskParentWeeklySummary | null
}

/**
 * 家长/学生共见的「零监控 3 句话温和周报 + 近晚轻复盘 + 跨年级前置根基」卡片：
 * 绝不展示草稿、原题或逐分钟轨迹。
 */
export default function DeskParentWeeklyCard({
  theme = 'light',
  initialSummary = null,
}: Props) {
  const [data, setData] = useState<DeskParentWeeklySummary | null>(initialSummary)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (initialSummary) {
      setFailed(false)
      setData(initialSummary)
      return
    }
    if (typeof api.getDeskParentWeeklySummary !== 'function') return
    let active = true
    void api
      .getDeskParentWeeklySummary()
      .then((res) => {
        if (!active) return
        setFailed(false)
        setData(res)
      })
      .catch(() => {
        if (active) setFailed(true)
      })
    return () => {
      active = false
    }
  }, [initialSummary])

  if (failed || !data || !Array.isArray(data.sentences) || data.sentences.length === 0) {
    return null
  }

  const isDark = theme === 'dark'

  return (
    <section
      className={`rounded-2xl border p-4 sm:p-5 space-y-3 text-left ${
        isDark
          ? 'border-[#2a5a4d] bg-[#112a24] text-[#dceee4]'
          : 'border-[#b7e2ce] bg-[#f5fbf8] text-slate-800'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className={`text-sm sm:text-base font-bold ${isDark ? 'text-[#e5f5ec]' : 'text-[#114335]'}`}>
          🌙 本周「下一笔」3 句话温和周报
        </h2>
        <span
          className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
            isDark ? 'bg-[#1b473b] text-[#8ee5c2]' : 'bg-[#daf1e5] text-[#17664f]'
          }`}
        >
          零监控
        </span>
      </div>

      {(data.avg_finish_time || data.transfer_pass_rate !== null || data.smart_stop_count > 0) && (
        <div className="flex flex-wrap gap-1.5 text-xs">
          {data.avg_finish_time && (
            <span
              className={`rounded-lg border px-2.5 py-1 font-semibold ${
                isDark
                  ? 'border-[#254e44] bg-[#0c201c] text-[#a7f3d0]'
                  : 'border-[#cde8db] bg-white text-[#1c5947]'
              }`}
            >
              平均收笔 {data.avg_finish_time}
              {data.finish_delta_min !== null && data.finish_delta_min >= 5
                ? `（提前 ${data.finish_delta_min} 分）`
                : ''}
            </span>
          )}
          {data.transfer_pass_rate !== null && (
            <span
              className={`rounded-lg border px-2.5 py-1 font-semibold ${
                isDark
                  ? 'border-[#254e44] bg-[#0c201c] text-[#a7f3d0]'
                  : 'border-[#cde8db] bg-white text-[#1c5947]'
              }`}
            >
              次日独立突破 {Math.round(data.transfer_pass_rate * 100)}%
            </span>
          )}
          {data.smart_stop_count > 0 && (
            <span
              className={`rounded-lg border px-2.5 py-1 font-semibold ${
                isDark
                  ? 'border-[#254e44] bg-[#0c201c] text-[#a7f3d0]'
                  : 'border-[#cde8db] bg-white text-[#1c5947]'
              }`}
            >
              主动止损 {data.smart_stop_count} 次
            </span>
          )}
        </div>
      )}

      <div className="space-y-2">
        {data.sentences.slice(0, 3).map((line, idx) => (
          <div key={idx} className="flex items-start gap-2 text-xs sm:text-sm leading-relaxed">
            <span
              className={`mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${
                isDark ? 'bg-[#2c7760] text-[#f2fbf5]' : 'bg-[#256c57] text-white'
              }`}
            >
              {idx + 1}
            </span>
            <span>{line}</span>
          </div>
        ))}
      </div>

      {/* 近晚 5 分钟轻复盘节奏 */}
      {data.recent_nights && data.recent_nights.length > 0 && (
        <div
          className={`space-y-1.5 border-t pt-2.5 text-xs ${
            isDark ? 'border-[#20493e]' : 'border-[#d3ebdf]'
          }`}
        >
          <div className={`font-semibold ${isDark ? 'text-[#b7e4d1]' : 'text-[#1c5947]'}`}>
            近晚轻复盘节奏
          </div>
          <div className="space-y-1">
            {data.recent_nights.slice(0, 3).map((n) => (
              <div
                key={n.study_date}
                className={`flex flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 ${
                  isDark ? 'bg-[#0d211d]' : 'bg-white/80 border border-[#dcefe5]'
                }`}
              >
                <span className="font-mono text-[11px]">{n.study_date.slice(5)}</span>
                <span>
                  {n.problems_count} 题
                  {n.finish_time ? ` · 收笔 ${n.finish_time}` : ''}
                  {n.longest_min > 0 ? ` · 最长 ${n.longest_min} 分` : ''}
                </span>
                <span className="flex items-center gap-1 text-[11px]">
                  {n.smart_stop_count > 0 && (
                    <span
                      className={`rounded px-1.5 py-0.5 ${
                        isDark ? 'bg-[#194238] text-[#a7f3d0]' : 'bg-[#e3f5ec] text-[#17664f]'
                      }`}
                    >
                      止损 {n.smart_stop_count}
                    </span>
                  )}
                  {n.sleep_guard_hit && (
                    <span
                      className={`rounded px-1.5 py-0.5 ${
                        isDark ? 'bg-amber-950/70 text-amber-200' : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      🌙 22:00 后
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 跨年级前置根基缺口 */}
      {data.top_prereq_gaps && data.top_prereq_gaps.length > 0 && (
        <div
          className={`space-y-1.5 border-t pt-2.5 text-xs ${
            isDark ? 'border-[#20493e]' : 'border-[#d3ebdf]'
          }`}
        >
          <div className={`font-semibold ${isDark ? 'text-[#fde68a]' : 'text-amber-800'}`}>
            周末可优先补强的前置根基
          </div>
          <div className="space-y-1.5">
            {data.top_prereq_gaps.slice(0, 2).map((g) => (
              <div
                key={g.node_id}
                className={`rounded-lg px-2.5 py-2 leading-relaxed ${
                  isDark
                    ? 'bg-amber-950/30 border border-amber-500/25 text-amber-100'
                    : 'bg-amber-50 border border-amber-200 text-amber-950'
                }`}
              >
                <div className="font-semibold">
                  🧩 {g.grade}·{g.name}
                </div>
                <div className={isDark ? 'text-[#e5d8b2]' : 'text-amber-900/80'}>
                  {g.remediation_tip}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <p className={`text-[11px] leading-relaxed ${isDark ? 'text-[#7fa496]' : 'text-slate-500'}`}>
        🔒 {data.privacy_note}
      </p>
    </section>
  )
}
