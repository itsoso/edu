import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, AgentSuggestion } from '../api'

type Props = {
  suggestion: AgentSuggestion
  onResolved: () => void
}

function formatEvidenceLines(ev: any): string[] {
  if (!ev) return []
  if (Array.isArray(ev)) {
    return ev
      .slice(0, 5)
      .map((it) => (typeof it === 'string' ? it : ''))
      .filter(Boolean)
  }
  if (typeof ev !== 'object') return [String(ev)]
  const lines: string[] = []
  if (ev.subject) lines.push(`涉及学科：${ev.subject}`)
  if (ev.knowledge_point) lines.push(`知识点：${ev.knowledge_point}`)
  if (ev.pattern_description) lines.push(`反复卡点：${ev.pattern_description}`)
  if (typeof ev.occurrences === 'number') lines.push(`近期出现：${ev.occurrences} 次`)
  if (typeof ev.age_days === 'number') lines.push(`距上次复习：${ev.age_days} 天`)
  const m = typeof ev.mastery === 'number' ? ev.mastery : typeof ev.avg_mastery === 'number' ? ev.avg_mastery : null
  if (m !== null) lines.push(`当前掌握度：约 ${Math.round(m * 100)}%`)
  if (ev.goal_text) lines.push(`本周目标：${ev.goal_text}`)
  return lines
}

function webPathForTarget(target?: string): string | null {
  if (!target) return null
  if (target.startsWith('/') && !target.startsWith('//')) {
    return target
  }
  switch (target) {
    case 'Mistakes':
      return '/mistakes'
    case 'Practice':
      return '/practice'
    case 'Plan':
      return '/plan'
    case 'Desk':
      return '/desk'
    case 'Feynman':
      return '/feynman'
    case 'Insights':
      return '/insights'
    default:
      return null
  }
}

export default function TutorCard({ suggestion, onResolved }: Props) {
  const nav = useNavigate()
  const [menuOpen, setMenuOpen] = useState(false)
  const [whyOpen, setWhyOpen] = useState(false)
  const [busy, setBusy] = useState<'accept' | 'dismiss' | 'snooze' | null>(null)
  const [err, setErr] = useState('')

  async function accept() {
    if (busy) return
    setBusy('accept')
    setErr('')
    try {
      const r = await api.acceptSuggestion(suggestion.id)
      onResolved()
      handleAcceptResult(r.action, r.result)
    } catch (e: any) {
      setErr(e.message || '操作失败')
    } finally {
      setBusy(null)
    }
  }

  function handleAcceptResult(action: any, result: any) {
    const t = action?.type || suggestion.accept_action?.type
    const navTarget: string | undefined =
      action?.navigate_to ||
      action?.target ||
      result?.navigate_to ||
      suggestion.accept_action?.navigate_to ||
      suggestion.accept_action?.target
    if (t === 'generate_practice') {
      const pid = result?.practice_set_id
      nav(pid ? `/practice?set=${pid}` : '/practice')
      return
    }
    const path = webPathForTarget(navTarget)
    if (path) {
      nav(path)
    }
  }

  async function dismiss(reason?: string) {
    if (busy) return
    setBusy('dismiss')
    setErr('')
    try {
      await api.dismissSuggestion(suggestion.id, reason)
      onResolved()
    } catch (e: any) {
      setErr(e.message || '操作失败')
    } finally {
      setBusy(null)
    }
  }

  async function snooze(days: number) {
    if (busy) return
    setBusy('snooze')
    setMenuOpen(false)
    setErr('')
    try {
      await api.snoozeAgent(days)
      onResolved()
    } catch (e: any) {
      setErr(e.message || '操作失败')
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="bg-gradient-to-br from-indigo-50 to-blue-50 border border-indigo-200 rounded-lg p-5 relative">
      <div className="flex items-start justify-between mb-3">
        <div className="text-sm text-indigo-700 font-medium">🤖 给你一个建议</div>
        <div className="relative">
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            className="text-slate-400 hover:text-slate-600 px-2 py-0.5 rounded"
            aria-label="更多"
          >
            ⋯
          </button>
          {menuOpen && (
            <div className="absolute right-0 mt-1 w-44 bg-white border border-slate-200 rounded shadow-md text-sm z-10">
              <button
                onClick={() => snooze(7)}
                className="block w-full text-left px-3 py-2 hover:bg-slate-50"
              >
                暂停 7 天
              </button>
              <button
                onClick={() => snooze(14)}
                className="block w-full text-left px-3 py-2 hover:bg-slate-50"
              >
                暂停 14 天
              </button>
              <button
                onClick={() => {
                  setMenuOpen(false)
                  dismiss('not_interested')
                }}
                className="block w-full text-left px-3 py-2 hover:bg-slate-50 text-slate-600 border-t border-slate-100"
              >
                这条不再建议
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="text-lg text-slate-800 leading-relaxed mb-4">
        {suggestion.wording}
      </div>

      <details
        className="mb-4 text-sm text-slate-600"
        open={whyOpen}
        onToggle={(e) => setWhyOpen((e.target as HTMLDetailsElement).open)}
      >
        <summary className="cursor-pointer text-indigo-600 select-none">
          为什么是这条? →
        </summary>
        <div className="mt-2 space-y-1.5">
          {(() => {
            const lines = formatEvidenceLines(suggestion.evidence_refs)
            if (lines.length > 0) {
              return (
                <ul className="space-y-1 rounded bg-white/70 border border-indigo-100 p-2.5 text-xs text-slate-700">
                  {lines.map((line, idx) => (
                    <li key={idx}>· {line}</li>
                  ))}
                </ul>
              )
            }
            return (
              <div className="text-slate-700 leading-relaxed">{suggestion.rationale}</div>
            )
          })()}
        </div>
      </details>

      {err && <div className="text-sm text-red-600 mb-2">{err}</div>}

      <div className="flex gap-2">
        <button
          onClick={accept}
          disabled={busy !== null}
          className="px-4 py-2 text-sm bg-indigo-600 text-white rounded hover:bg-indigo-700 disabled:opacity-50"
        >
          {busy === 'accept' ? '处理中...' : '好, 我试试'}
        </button>
        <button
          onClick={() => dismiss()}
          disabled={busy !== null}
          className="px-4 py-2 text-sm border border-slate-300 bg-white text-slate-700 rounded hover:bg-slate-50 disabled:opacity-50"
        >
          这次跳过
        </button>
      </div>
    </div>
  )
}
