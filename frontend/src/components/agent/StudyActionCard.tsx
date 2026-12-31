import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, type StudyActionCardData } from '../../api'

const ACTION_META: Record<string, { icon: string; cta: string }> = {
  generate_practice: { icon: '🏋️', cta: '生成巩固类题' },
  start_feynman: { icon: '🎓', cta: '去费曼讲题' },
  open_desk: { icon: '🖋️', cta: '进入下一笔' },
  export_weekend_sheet: { icon: '📄', cta: '查看周末重做卷' },
  navigate: { icon: '→', cta: '立即前往' },
}

export default function StudyActionCard({ card }: { card: StudyActionCardData }) {
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const [doneMsg, setDoneMsg] = useState('')
  const [err, setErr] = useState('')
  const meta = ACTION_META[card.action] || ACTION_META.navigate

  async function handleAction() {
    setErr('')
    if (card.action === 'generate_practice' && card.mistake_id) {
      setBusy(true)
      try {
        await api.generatePractice(card.mistake_id, 3)
        setDoneMsg('已加入巩固训练生成队列，点击前往查看！')
        navigate('/practice')
      } catch (e) {
        setErr(e instanceof Error ? e.message : '发起生成失败，请前往训练页重试')
      } finally {
        setBusy(false)
      }
      return
    }
    if (card.action === 'start_feynman') {
      navigate('/feynman/new')
      return
    }
    if (card.action === 'open_desk') {
      navigate('/desk')
      return
    }
    if (card.action === 'export_weekend_sheet') {
      setBusy(true)
      try {
        const qs = card.subject ? `?subject=${encodeURIComponent(card.subject)}` : ''
        const res = await fetch(`/api/desk/printable-worksheet.pdf${qs}`, {
          credentials: 'include',
        })
        if (!res.ok) {
          throw new Error(res.status === 401 ? '登录已过期，请重新登录后导出' : `导出失败 (HTTP ${res.status})`)
        }
        const blob = await res.blob()
        const url = URL.createObjectURL(blob)
        const opened = window.open(url, '_blank', 'noopener,noreferrer')
        if (!opened) {
          const link = document.createElement('a')
          link.href = url
          link.download = '周末纯净错题重做卷.pdf'
          document.body.appendChild(link)
          link.click()
          link.remove()
        }
        setTimeout(() => URL.revokeObjectURL(url), 60_000)
        setDoneMsg('已生成周末纯净重做卷 PDF')
      } catch (e) {
        setErr(e instanceof Error ? e.message : '导出 PDF 失败，请稍后重试')
      } finally {
        setBusy(false)
      }
      return
    }
    navigate(card.route || '/')
  }

  return (
    <div className="rounded-2xl border border-[#DCE5DE] bg-white p-3.5 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span>{meta.icon}</span>
            <span className="font-semibold text-slate-900 text-sm">{card.title}</span>
          </div>
          {card.summary && (
            <p className="mt-1 text-xs text-slate-600 leading-relaxed">{card.summary}</p>
          )}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {card.subject && (
              <span className="rounded-full bg-[#115738]/10 px-2 py-0.5 text-[11px] font-medium text-[#115738]">
                {card.subject}
              </span>
            )}
            {card.knowledge_point && (
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600">
                {card.knowledge_point}
              </span>
            )}
          </div>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleAction()}
          className="shrink-0 rounded-xl bg-[#115738] px-3 py-2 text-xs font-semibold text-white hover:bg-[#0D462D] disabled:opacity-50"
        >
          {busy ? '处理中…' : meta.cta}
        </button>
      </div>
      {doneMsg && <div className="mt-2 text-xs text-[#115738]">{doneMsg}</div>}
      {err && <div className="mt-2 text-xs text-red-600">{err}</div>}
    </div>
  )
}
