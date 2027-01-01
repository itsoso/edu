import { useEffect, useRef, useState } from 'react'
import { api, type DevFeedbackItem } from '../../api'

const STAGE_STYLES: Record<string, { bg: string; text: string; dot: string }> = {
  queued: { bg: 'bg-amber-50 border-amber-200', text: 'text-amber-800', dot: 'bg-amber-500' },
  discussing: { bg: 'bg-sky-50 border-sky-200', text: 'text-sky-800', dot: 'bg-sky-500' },
  processing: { bg: 'bg-emerald-50 border-emerald-200', text: 'text-emerald-800', dot: 'bg-emerald-500' },
  shipped: { bg: 'bg-[#115738]/10 border-[#115738]/30', text: 'text-[#115738]', dot: 'bg-[#115738]' },
  archived: { bg: 'bg-slate-100 border-slate-200', text: 'text-slate-600', dot: 'bg-slate-400' },
}

const STEPS = [
  { key: 'queued', label: '已排队' },
  { key: 'discussing', label: '方案讨论' },
  { key: 'processing', label: '研发处理' },
  { key: 'shipped', label: '已上线' },
]

function stepRank(stage: string): number {
  if (stage === 'queued') return 0
  if (stage === 'discussing') return 1
  if (stage === 'processing') return 2
  if (stage === 'shipped') return 3
  return 0
}

export default function DevFeedbackCoCreationPanel({
  item,
  onUpdated,
}: {
  item: DevFeedbackItem
  onUpdated?: (updated: DevFeedbackItem) => void
}) {
  const [liveItem, setLiveItem] = useState<DevFeedbackItem>(item)
  const [replyText, setReplyText] = useState('')
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [err, setErr] = useState('')
  const reqGenRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setLiveItem(item)
  }, [item])

  const style = STAGE_STYLES[liveItem.stage] || STAGE_STYLES.queued
  const curRank = stepRank(liveItem.stage)
  const quickOptions = liveItem.pending_interaction?.quick_options || []

  async function refreshStatus() {
    if (refreshing || busy || typeof api.getMyDevFeedback !== 'function') return
    const gen = ++reqGenRef.current
    setRefreshing(true)
    setErr('')
    try {
      const fresh = await api.getMyDevFeedback(liveItem.id)
      if (!mountedRef.current || gen !== reqGenRef.current) return
      setLiveItem(fresh)
      onUpdated?.(fresh)
    } catch (e) {
      if (!mountedRef.current || gen !== reqGenRef.current) return
      setErr(e instanceof Error ? e.message : '刷新进度失败，请稍后重试')
    } finally {
      if (mountedRef.current && gen === reqGenRef.current) setRefreshing(false)
    }
  }

  async function sendAction(action: 'reply' | 'confirm_plan' | 'reopen', textOverride?: string) {
    const text = (textOverride ?? replyText).trim()
    if (action === 'reply' && !text) return
    const gen = ++reqGenRef.current
    setBusy(true)
    setRefreshing(false)
    setErr('')
    try {
      const updated = await api.replyDevFeedback(liveItem.id, { action, text })
      if (!mountedRef.current || gen !== reqGenRef.current) return
      setReplyText('')
      setLiveItem(updated)
      onUpdated?.(updated)
    } catch (e) {
      if (!mountedRef.current || gen !== reqGenRef.current) return
      setErr(e instanceof Error ? e.message : '发送失败，请稍后重试')
    } finally {
      if (mountedRef.current && gen === reqGenRef.current) setBusy(false)
    }
  }

  return (
    <div className="rounded-2xl border border-[#E5E0D5] bg-[#F7F6F2] p-4 text-sm shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${style.bg} ${style.text}`}>
            <span className={`h-1.5 w-1.5 rounded-full ${style.dot}`} />
            {liveItem.stage_label || liveItem.stage}
          </span>
          <span className="text-xs text-slate-500">
            #{liveItem.id}
            {liveItem.hub_request_id ? ` · ${liveItem.hub_request_id}` : ''}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {liveItem.route && (
            <span className="rounded-full bg-white px-2 py-0.5 text-[11px] font-mono text-slate-500 border border-slate-200">
              {liveItem.route}
            </span>
          )}
          <button
            type="button"
            disabled={refreshing || busy}
            onClick={() => void refreshStatus()}
            className="rounded-full border border-[#DDD7CB] bg-white px-2 py-0.5 text-[11px] text-slate-600 hover:border-[#115738] hover:text-[#115738] disabled:opacity-50"
          >
            {refreshing ? '刷新中…' : '↻ 刷新'}
          </button>
        </div>
      </div>

      {/* 进度条 */}
      {liveItem.stage !== 'archived' && (
        <div className="mt-3 grid grid-cols-4 gap-1.5">
          {STEPS.map((st, idx) => {
            const active = idx <= curRank
            return (
              <div key={st.key} className="flex flex-col gap-1">
                <div className={`h-1.5 rounded-full ${active ? 'bg-[#115738]' : 'bg-[#E5E0D5]'}`} />
                <span className={`text-[11px] ${active ? 'font-medium text-[#115738]' : 'text-slate-400'}`}>
                  {st.label}
                </span>
              </div>
            )
          })}
        </div>
      )}

      <p className="mt-3 whitespace-pre-wrap text-slate-800 leading-relaxed">{liveItem.description}</p>

      {liveItem.release_ref && (
        <div className="mt-2 rounded-xl bg-white/80 px-3 py-1.5 text-xs text-[#115738] border border-[#115738]/20">
          发布版本 / 变更：{liveItem.release_ref}
        </div>
      )}

      {/* 共创讨论线程 */}
      {liveItem.cocreation_thread && liveItem.cocreation_thread.length > 0 && (
        <div className="mt-3 space-y-2 border-t border-[#E5E0D5] pt-3">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">共创进度与讨论</div>
          {liveItem.cocreation_thread.map((turn, idx) => (
            <div
              key={`${turn.created_at || idx}-${idx}`}
              className={`rounded-xl px-3 py-2 text-xs leading-relaxed ${
                turn.role === 'system'
                  ? 'bg-white border border-slate-200 text-slate-700'
                  : 'bg-[#115738] text-white ml-6'
              }`}
            >
              <div className={`mb-0.5 text-[10px] ${turn.role === 'system' ? 'text-slate-400' : 'text-emerald-100'}`}>
                {turn.role === 'system' ? '小趋势研发助手' : '你的回复'}
              </div>
              <div className="whitespace-pre-wrap">{turn.text}</div>
            </div>
          ))}
        </div>
      )}

      {/* 快捷选项 */}
      {quickOptions.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {quickOptions.map((opt) => (
            <button
              key={opt}
              type="button"
              disabled={busy}
              onClick={() => void sendAction('reply', opt)}
              className="rounded-full border border-[#115738]/30 bg-white px-3 py-1 text-xs font-medium text-[#115738] hover:bg-[#115738]/5 disabled:opacity-50"
            >
              {opt}
            </button>
          ))}
        </div>
      )}

      {err && <div className="mt-2 text-xs text-red-600">{err}</div>}

      {/* 回复与操作区 */}
      <div className="mt-3 flex flex-col gap-2 border-t border-[#E5E0D5] pt-3">
        <div className="flex gap-2">
          <input
            type="text"
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void sendAction('reply')
              }
            }}
            placeholder="补充细节、回答方案问题或提出调整意见…"
            className="flex-1 rounded-xl border border-[#DDD7CB] bg-white px-3 py-2 text-xs text-slate-800 outline-none focus:border-[#115738]"
          />
          <button
            type="button"
            disabled={busy || !replyText.trim()}
            onClick={() => void sendAction('reply')}
            className="rounded-xl bg-[#115738] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#0D462D] disabled:opacity-40"
          >
            回复
          </button>
        </div>
        <div className="flex flex-wrap gap-2">
          {liveItem.stage === 'discussing' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void sendAction('confirm_plan')}
              className="rounded-xl bg-[#D79358] px-3 py-1.5 text-xs font-semibold text-white hover:opacity-95 disabled:opacity-50"
            >
              ✓ 确认方案并推进实现
            </button>
          )}
          {(liveItem.stage === 'shipped' || liveItem.stage === 'archived') && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void sendAction('reopen')}
              className="rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              重新打开
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
