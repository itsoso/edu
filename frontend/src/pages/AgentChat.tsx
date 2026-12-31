import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import {
  api,
  type AgentBootstrap,
  type AgentCard,
  type AgentConversation,
  type AgentMessage,
  type DevFeedbackItem,
} from '../api'
import { MarkdownMathContent } from '../components/MdViewer'
import DevFeedbackDraftCard from '../components/agent/DevFeedbackDraftCard'
import DevFeedbackCoCreationPanel from '../components/agent/DevFeedbackCoCreationPanel'
import StudyActionCard from '../components/agent/StudyActionCard'
import WriteIntentCard from '../components/agent/WriteIntentCard'
import { sanitizeRoute } from '../lib/devFeedbackContext'

type LocalMessage = {
  key: string
  role: 'user' | 'assistant'
  content: string
  cards: AgentCard[]
  streaming?: boolean
}

function makeTurnId(): string {
  return `wt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

export default function AgentChat() {
  const location = useLocation()
  const [bootstrap, setBootstrap] = useState<AgentBootstrap | null>(null)
  const [conversations, setConversations] = useState<AgentConversation[]>([])
  const [activeConvId, setActiveConvId] = useState<number | null>(null)
  const [messages, setMessages] = useState<LocalMessage[]>([])
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [stageLabel, setStageLabel] = useState('')
  const [error, setError] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const bottomRef = useRef<HTMLDivElement>(null)

  const loadSidebar = useCallback(async () => {
    try {
      const [boot, convs] = await Promise.all([
        api.agentBootstrap(),
        api.listAgentConversations(),
      ])
      setBootstrap(boot)
      setConversations(convs.items || [])
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载助手失败')
    }
  }, [])

  useEffect(() => {
    void loadSidebar()
    return () => {
      abortRef.current?.abort()
    }
  }, [loadSidebar])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages, stageLabel])

  async function selectConversation(cid: number) {
    abortRef.current?.abort()
    setSending(false)
    setStageLabel('')
    setError('')
    setActiveConvId(cid)
    setHistoryOpen(false)
    try {
      const res = await api.listAgentMessages(cid)
      setMessages(
        (res.messages || []).map((m: AgentMessage) => ({
          key: `db_${m.id}`,
          role: m.role,
          content: m.content || '',
          cards: m.cards || [],
        }))
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载历史对话失败')
    }
  }

  function startNewConversation() {
    abortRef.current?.abort()
    setSending(false)
    setStageLabel('')
    setError('')
    setActiveConvId(null)
    setMessages([])
    setHistoryOpen(false)
  }

  async function handleDeleteConversation(cid: number) {
    try {
      await api.deleteAgentConversation(cid)
      setConversations((prev) => prev.filter((c) => c.id !== cid))
      if (activeConvId === cid) {
        startNewConversation()
      }
    } catch {
      /* ignore */
    }
  }

  async function handleSend(textOverride?: string) {
    const text = (textOverride ?? input).trim()
    if (!text || sending) return
    setInput('')
    setError('')
    setSending(true)
    setStageLabel('小趋势正在思考…')

    const turnId = makeTurnId()
    const userKey = `u_${turnId}`
    const asstKey = `a_${turnId}`

    setMessages((prev) => [
      ...prev,
      { key: userKey, role: 'user', content: text, cards: [] },
      { key: asstKey, role: 'assistant', content: '', cards: [], streaming: true },
    ])

    const controller = new AbortController()
    abortRef.current = controller

    try {
      let resolvedCid = activeConvId
      await api.streamAgentChat(
        {
          conversation_id: activeConvId ?? undefined,
          client_turn_id: turnId,
          message: text,
          surface: 'web',
          current_route: sanitizeRoute(location.pathname) || '/agent',
        },
        (ev) => {
          if (ev.event === 'meta' && ev.data?.conversation_id) {
            resolvedCid = Number(ev.data.conversation_id)
            setActiveConvId(resolvedCid)
          } else if (ev.event === 'stage' && ev.data?.label) {
            setStageLabel(String(ev.data.label))
          } else if (ev.event === 'delta' && ev.data?.text) {
            setStageLabel('')
            const chunk = String(ev.data.text)
            setMessages((prev) =>
              prev.map((m) => (m.key === asstKey ? { ...m, content: m.content + chunk } : m))
            )
          } else if (ev.event === 'card' && ev.data?.card) {
            const card = ev.data.card as AgentCard
            setMessages((prev) =>
              prev.map((m) => (m.key === asstKey ? { ...m, cards: [...m.cards, card] } : m))
            )
          } else if (ev.event === 'done') {
            setStageLabel('')
            const finalText = typeof ev.data?.content === 'string' ? ev.data.content : undefined
            const finalCards = Array.isArray(ev.data?.cards) ? (ev.data.cards as AgentCard[]) : undefined
            setMessages((prev) =>
              prev.map((m) =>
                m.key === asstKey
                  ? {
                      ...m,
                      content: finalText !== undefined ? finalText : m.content,
                      cards: finalCards !== undefined ? finalCards : m.cards,
                      streaming: false,
                    }
                  : m
              )
            )
          } else if (ev.event === 'error') {
            setError(String(ev.data?.message || ev.data?.error || '对话失败'))
            setMessages((prev) =>
              prev.map((m) => (m.key === asstKey ? { ...m, streaming: false } : m))
            )
          }
        },
        controller.signal
      )
      // 刷新左侧会话列表
      const convs = await api.listAgentConversations().catch(() => null)
      if (convs) setConversations(convs.items || [])
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') {
        setError(e instanceof Error ? e.message : '发送失败，请重试')
      }
      setMessages((prev) =>
        prev.map((m) => (m.key === asstKey ? { ...m, streaming: false } : m))
      )
    } finally {
      setSending(false)
      setStageLabel('')
      abortRef.current = null
    }
  }

  function renderCard(card: AgentCard, idx: number, msgKey: string) {
    if (card.card_type === 'dev_feedback_draft') {
      return <DevFeedbackDraftCard key={`${msgKey}_dfb_${idx}`} draft={card} sourceEntry="agent_chat" />
    }
    if (card.card_type === 'study_action') {
      return <StudyActionCard key={`${msgKey}_sa_${idx}`} card={card} />
    }
    if (card.card_type === 'write_intent') {
      return <WriteIntentCard key={`${msgKey}_wi_${idx}`} card={card} />
    }
    if (card.card_type === 'dev_feedback_status_list' && Array.isArray(card.items)) {
      return (
        <div key={`${msgKey}_fblist_${idx}`} className="space-y-3">
          {card.items.map((item: DevFeedbackItem) => (
            <DevFeedbackCoCreationPanel key={item.id} item={item} />
          ))}
        </div>
      )
    }
    return null
  }

  const focus = bootstrap?.focus_summary

  return (
    <div className="mx-auto flex h-[calc(100vh-8rem)] max-w-6xl overflow-hidden rounded-3xl border border-[#E5E0D5] bg-[#F7F6F2] shadow-sm">
      {/* 桌面左侧会话列表 */}
      <aside className="hidden w-64 shrink-0 flex-col border-r border-[#E5E0D5] bg-white/80 lg:flex">
        <div className="flex items-center justify-between border-b border-[#EFECE4] px-4 py-3.5">
          <span className="text-sm font-bold text-[#115738]">✨ 问小趋势</span>
          <button
            type="button"
            onClick={startNewConversation}
            className="rounded-xl bg-[#115738] px-2.5 py-1 text-xs font-medium text-white hover:bg-[#0D462D]"
          >
            + 新对话
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {conversations.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-slate-400">暂无历史对话</div>
          ) : (
            conversations.map((c) => (
              <div
                key={c.id}
                className={`group flex items-center justify-between rounded-xl px-3 py-2 text-xs transition ${
                  activeConvId === c.id
                    ? 'bg-[#115738]/10 font-semibold text-[#115738]'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                <button
                  type="button"
                  onClick={() => void selectConversation(c.id)}
                  className="min-w-0 flex-1 truncate text-left"
                >
                  {c.title}
                </button>
                <button
                  type="button"
                  aria-label="删除对话"
                  onClick={() => void handleDeleteConversation(c.id)}
                  className="ml-1 hidden rounded px-1 text-slate-400 hover:text-red-600 group-hover:inline-block"
                >
                  ✕
                </button>
              </div>
            ))
          )}
        </div>
      </aside>

      {/* 主对话区域 */}
      <section className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between border-b border-[#E5E0D5] bg-white/90 px-4 py-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setHistoryOpen((v) => !v)}
              className="rounded-xl border border-[#DDD7CB] bg-white px-2.5 py-1 text-xs text-slate-700 lg:hidden"
            >
              历史 ({conversations.length})
            </button>
            <div>
              <div className="text-sm font-bold text-slate-900">小趋势学习助手</div>
              <div className="text-[11px] text-slate-500">
                查成绩错题 · 找学习方法 · 随时反馈界面 Bug 或功能改进
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleSend('我想反馈一个界面问题或功能改进建议')}
              disabled={sending}
              className="rounded-xl border border-[#D79358]/50 bg-[#FFFBF5] px-3 py-1.5 text-xs font-medium text-[#9A5D24] hover:bg-[#FFF3E3] disabled:opacity-50"
            >
              ✎ 反馈产品问题
            </button>
            <button
              type="button"
              onClick={startNewConversation}
              className="rounded-xl border border-[#DDD7CB] bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 lg:hidden"
            >
              + 新对话
            </button>
          </div>
        </header>

        {/* 移动端历史抽屉 */}
        {historyOpen && (
          <div className="border-b border-[#E5E0D5] bg-white p-3 lg:hidden">
            <div className="flex flex-wrap gap-1.5">
              {conversations.slice(0, 8).map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => void selectConversation(c.id)}
                  className={`rounded-full px-3 py-1 text-xs ${
                    activeConvId === c.id
                      ? 'bg-[#115738] text-white'
                      : 'border border-slate-200 bg-slate-50 text-slate-700'
                  }`}
                >
                  {c.title}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 消息流 */}
        <div className="flex-1 overflow-y-auto px-4 py-5 space-y-4">
          {messages.length === 0 ? (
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
                      onClick={() => void handleSend(chip.prompt)}
                      className="rounded-2xl border border-[#DFD8CA] bg-white px-4 py-3 text-left transition hover:border-[#115738] hover:shadow-sm"
                    >
                      <div className="text-sm font-semibold text-[#115738]">{chip.label}</div>
                      <div className="mt-1 line-clamp-2 text-xs text-slate-500">{chip.prompt}</div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="mx-auto max-w-3xl space-y-4">
              {messages.map((m) => (
                <div key={m.key} className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}>
                  {m.content && (
                    <div
                      className={`max-w-[88%] rounded-2xl px-4 py-3 text-sm leading-relaxed shadow-sm ${
                        m.role === 'user'
                          ? 'bg-[#115738] text-white'
                          : 'border border-[#E5E0D5] bg-white text-slate-800'
                      }`}
                    >
                      {m.role === 'user' ? (
                        <div className="whitespace-pre-wrap">{m.content}</div>
                      ) : (
                        <MarkdownMathContent content={m.content} />
                      )}
                    </div>
                  )}
                  {m.cards.length > 0 && (
                    <div className="mt-2.5 w-full max-w-[95%] space-y-2.5">
                      {m.cards.map((c, idx) => renderCard(c, idx, m.key))}
                    </div>
                  )}
                </div>
              ))}

              {stageLabel && (
                <div className="inline-flex items-center gap-2 rounded-full border border-[#DFD8CA] bg-white px-3.5 py-1.5 text-xs text-[#115738] shadow-sm">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-[#D79358]" />
                  {stageLabel}
                </div>
              )}
            </div>
          )}

          {error && (
            <div className="mx-auto max-w-3xl rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-700">
              {error}
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        {/* 底部输入框 */}
        <div className="border-t border-[#E5E0D5] bg-white/95 p-3">
          <div className="mx-auto flex max-w-3xl items-end gap-2">
            <textarea
              rows={1}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void handleSend()
                }
              }}
              placeholder="问成绩趋势、挑错题重练、查学习方法，或直接反馈界面 Bug / 功能想法…"
              className="max-h-32 flex-1 resize-none rounded-2xl border border-[#DDD7CB] bg-[#F7F6F2] px-4 py-2.5 text-sm text-slate-900 outline-none focus:border-[#115738] focus:bg-white"
            />
            {sending ? (
              <button
                type="button"
                onClick={() => abortRef.current?.abort()}
                className="rounded-2xl border border-red-200 bg-red-50 px-4 py-2.5 text-xs font-semibold text-red-600"
              >
                停止
              </button>
            ) : (
              <button
                type="button"
                disabled={!input.trim()}
                onClick={() => void handleSend()}
                className="rounded-2xl bg-[#115738] px-5 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-[#0D462D] disabled:opacity-40"
              >
                发送
              </button>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}
