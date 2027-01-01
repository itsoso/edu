import { useState } from 'react'
import { api, type WriteIntentCardData } from '../../api'

const ACTION_LABELS: Record<string, string> = {
  checkin_task: '任务打卡确认',
  mark_mistake_mastered: '标记错题掌握',
  create_assignment: '新增我的待办',
  set_weekly_goal: '设定本周学习目标',
  skip_or_replace_task: '调整本周任务',
  add_mistake: '收入错题本确认',
}

export default function WriteIntentCard({ card }: { card: WriteIntentCardData }) {
  const [status, setStatus] = useState(card.status || 'pending')
  const [receiptMsg, setReceiptMsg] = useState<string>(card.receipt?.message || '')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function handleConfirm() {
    setBusy(true)
    setErr('')
    try {
      const res = await api.confirmWriteIntent(card.intent_id)
      setStatus(res.status)
      setReceiptMsg(res.receipt?.message || '已执行并保存')
    } catch (e) {
      setErr(e instanceof Error ? e.message : '确认失败，请稍后重试')
    } finally {
      setBusy(false)
    }
  }

  async function handleCancel() {
    setBusy(true)
    setErr('')
    try {
      await api.cancelWriteIntent(card.intent_id)
      setStatus('cancelled')
    } catch (e) {
      setErr(e instanceof Error ? e.message : '取消失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="rounded-2xl border border-[#D79358]/40 bg-[#FFFBF5] p-4 text-sm shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <div className="font-semibold text-slate-900">
          ✓ {ACTION_LABELS[card.action_type] || '学习操作确认'}
        </div>
        <span
          className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
            status === 'confirmed'
              ? 'bg-[#115738]/10 text-[#115738]'
              : status === 'cancelled' || status === 'expired'
                ? 'bg-slate-100 text-slate-500'
                : 'bg-amber-100 text-amber-800'
          }`}
        >
          {status === 'confirmed'
            ? '已确认执行'
            : status === 'cancelled'
              ? '已取消'
              : status === 'expired'
                ? '已过期'
                : '待你确认'}
        </span>
      </div>

      <p className="mt-2 text-slate-700 leading-relaxed">{card.summary}</p>

      {receiptMsg && status === 'confirmed' && (
        <div className="mt-2 rounded-xl bg-white/80 px-3 py-1.5 text-xs font-medium text-[#115738] border border-[#115738]/20">
          回执：{receiptMsg}
        </div>
      )}

      {err && <div className="mt-2 text-xs text-red-600">{err}</div>}

      {status === 'pending' && (
        <div className="mt-3 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleCancel()}
            className="rounded-xl border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleConfirm()}
            className="rounded-xl bg-[#115738] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#0D462D] disabled:opacity-50"
          >
            {busy ? '执行中…' : '确认执行'}
          </button>
        </div>
      )}
    </div>
  )
}
