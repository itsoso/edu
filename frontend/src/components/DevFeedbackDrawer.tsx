import { useCallback, useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { api, type DevFeedbackDraftCardData, type DevFeedbackItem } from '../api'
import { useAuth } from '../auth'
import { sanitizeRoute } from '../lib/devFeedbackContext'
import DevFeedbackDraftCard from './agent/DevFeedbackDraftCard'
import DevFeedbackCoCreationPanel from './agent/DevFeedbackCoCreationPanel'

export default function DevFeedbackDrawer({
  open,
  onClose,
}: {
  open: boolean
  onClose: () => void
}) {
  const { user } = useAuth()
  const location = useLocation()
  const [tab, setTab] = useState<'new' | 'mine'>('new')
  const [items, setItems] = useState<DevFeedbackItem[]>([])
  const [loading, setLoading] = useState(false)
  const [loadErr, setLoadErr] = useState('')
  const [allowAdmin, setAllowAdmin] = useState(false)
  const [draftNonce, setDraftNonce] = useState(() => Date.now())

  const loadMine = useCallback(async () => {
    setLoading(true)
    setLoadErr('')
    try {
      const [mineRes, bootRes] = await Promise.all([
        api.listMyDevFeedback(25),
        api.agentBootstrap().catch(() => null),
      ])
      const list = mineRes.items || []
      setItems(list)
      const discussingCount = list.filter((x) => x.stage === 'discussing').length
      try {
        window.dispatchEvent(new CustomEvent('edu:feedback-attention', { detail: { count: discussingCount } }))
      } catch {
        /* ignore */
      }
      if (discussingCount > 0) {
        setTab('mine')
      }
      if (bootRes) {
        setAllowAdmin(Boolean(bootRes.capabilities?.allow_antigravity_remote))
      }
    } catch (e) {
      setLoadErr(e instanceof Error ? e.message : '加载反馈记录失败，请稍后重试')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open) {
      setDraftNonce(Date.now())
      void loadMine()
    }
  }, [open, loadMine])

  if (!open) return null

  const allowRichContext = user?.role === 'student'
  const draft: DevFeedbackDraftCardData = {
    card_type: 'dev_feedback_draft',
    draft_id: `dfb_drawer_${draftNonce}`,
    category: 'bug',
    surface: 'web',
    route: sanitizeRoute(location.pathname),
    description: '',
    repro_steps: '',
    expected_behavior: '',
    actual_behavior: '',
    target_mode: 'issue',
    allow_antigravity_remote: allowAdmin,
    allow_screenshot: allowRichContext,
    allow_diagnostics: allowRichContext,
    status: 'draft',
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/35 backdrop-blur-[1px]">
      <div className="flex h-full w-full max-w-lg flex-col bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-base font-bold text-slate-900">产品反馈与改进进度</h2>
            <p className="text-xs text-slate-500">随时上报界面 Bug、交互卡点或功能点想法</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭反馈抽屉"
            className="rounded-full p-2 text-slate-500 hover:bg-slate-100"
          >
            ✕
          </button>
        </div>

        <div className="flex border-b border-slate-200 px-5 pt-2">
          <button
            type="button"
            onClick={() => setTab('new')}
            className={`border-b-2 px-4 py-2 text-sm font-medium transition ${
              tab === 'new'
                ? 'border-[#115738] text-[#115738]'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            提交新反馈
          </button>
          <button
            type="button"
            onClick={() => setTab('mine')}
            className={`border-b-2 px-4 py-2 text-sm font-medium transition ${
              tab === 'mine'
                ? 'border-[#115738] text-[#115738]'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            我的记录 ({items.length})
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {tab === 'new' ? (
            <DevFeedbackDraftCard
              key={draft.draft_id}
              draft={draft}
              sourceEntry="drawer"
              onSubmitted={(created) => {
                setItems((prev) => [created, ...prev.filter((x) => x.id !== created.id)])
              }}
            />
          ) : loading ? (
            <div className="py-12 text-center text-sm text-slate-400">加载反馈记录中…</div>
          ) : loadErr ? (
            <div className="rounded-2xl border border-red-200 bg-red-50 p-5 text-center text-sm text-red-700 space-y-3">
              <div>加载反馈记录失败：{loadErr}</div>
              <button
                type="button"
                onClick={() => void loadMine()}
                className="rounded-xl bg-[#115738] px-4 py-1.5 text-xs font-semibold text-white"
              >
                重试
              </button>
            </div>
          ) : items.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-200 p-8 text-center text-sm text-slate-500">
              还没有提交过反馈。发现界面问题或有好点子，随时在这里或「问小趋势」对话里说一声就行。
            </div>
          ) : (
            items.map((item) => (
              <DevFeedbackCoCreationPanel
                key={item.id}
                item={item}
                onUpdated={(updated) =>
                  setItems((prev) => {
                    const next = prev.map((x) => (x.id === updated.id ? updated : x))
                    const discussingCount = next.filter((x) => x.stage === 'discussing').length
                    try {
                      window.dispatchEvent(
                        new CustomEvent('edu:feedback-attention', { detail: { count: discussingCount } })
                      )
                    } catch {
                      /* ignore */
                    }
                    return next
                  })
                }
              />
            ))
          )}
        </div>
      </div>
    </div>
  )
}
