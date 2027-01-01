import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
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
  imagePreview?: string
  cards: AgentCard[]
  streaming?: boolean
}

const MAX_CHAT_IMAGE_BYTES = 4 * 1024 * 1024

function makeTurnId(): string {
  return `wt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

export default function AgentChat() {
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const [bootstrap, setBootstrap] = useState<AgentBootstrap | null>(null)
  const [conversations, setConversations] = useState<AgentConversation[]>([])
  const [convSearch, setConvSearch] = useState('')
  const [renamingId, setRenamingId] = useState<number | null>(null)
  const [renameText, setRenameText] = useState('')
  const [activeConvId, setActiveConvId] = useState<number | null>(null)
  const [messages, setMessages] = useState<LocalMessage[]>([])
  const [followups, setFollowups] = useState<string[]>([])
  const [input, setInput] = useState('')
  const [attachedImage, setAttachedImage] = useState<{ dataUrl: string; name: string } | null>(null)
  const [sending, setSending] = useState(false)
  const [stageLabel, setStageLabel] = useState('')
  const [error, setError] = useState('')
  const [lastAttempt, setLastAttempt] = useState<{
    text: string
    image?: string
    userKey: string
    asstKey: string
  } | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [attentionExpanded, setAttentionExpanded] = useState(false)
  const [attentionItems, setAttentionItems] = useState<DevFeedbackItem[]>([])
  const abortRef = useRef<AbortController | null>(null)
  const turnGenRef = useRef(0)
  const sourceRouteRef = useRef(sanitizeRoute(searchParams.get('route') || '') || '/agent')
  const consumedQueryPromptRef = useRef(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)

  const loadSidebar = useCallback(async () => {
    try {
      const [boot, convs] = await Promise.all([
        api.agentBootstrap(),
        api.listAgentConversations(),
      ])
      setBootstrap(boot)
      setAttentionItems(boot.feedback_attention?.items_needing_reply || [])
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
  }, [messages, stageLabel, followups])

  // 消费来自错题本/成绩趋势/首页的深链 ?prompt=...&route=...&autosend=1
  useEffect(() => {
    if (consumedQueryPromptRef.current) return
    const qRoute = sanitizeRoute(searchParams.get('route') || '')
    if (qRoute) sourceRouteRef.current = qRoute
    const qPrompt = (searchParams.get('prompt') || '').trim()
    const autoSend = searchParams.get('autosend') === '1'
    if (!qPrompt) return
    consumedQueryPromptRef.current = true
    setSearchParams({}, { replace: true })
    if (autoSend) {
      void handleSend(qPrompt)
    } else {
      setInput(qPrompt)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams])

  const filteredConversations = useMemo(() => {
    const q = convSearch.trim().toLowerCase()
    if (!q) return conversations
    return conversations.filter((c) => c.title.toLowerCase().includes(q))
  }, [conversations, convSearch])

  async function commitRename(cid: number) {
    const nextTitle = renameText.trim().slice(0, 40)
    if (!nextTitle) {
      setRenamingId(null)
      return
    }
    try {
      const updated = await api.renameAgentConversation(cid, nextTitle)
      setConversations((prev) => prev.map((c) => (c.id === cid ? { ...c, title: updated.title } : c)))
      setRenamingId(null)
    } catch (e) {
      setError(e instanceof Error ? `重命名失败：${e.message}` : '重命名失败，请重试')
    }
  }

  async function selectConversation(cid: number) {
    turnGenRef.current += 1
    const gen = turnGenRef.current
    abortRef.current?.abort()
    setSending(false)
    setStageLabel('')
    setError('')
    setLastAttempt(null)
    setFollowups([])
    setActiveConvId(cid)
    setHistoryOpen(false)
    try {
      const res = await api.listAgentMessages(cid)
      if (gen !== turnGenRef.current) return
      setMessages(
        (res.messages || []).map((m: AgentMessage) => ({
          key: `db_${m.id}`,
          role: m.role,
          content: m.content || '',
          cards: m.cards || [],
        }))
      )
    } catch (e) {
      if (gen !== turnGenRef.current) return
      setError(e instanceof Error ? e.message : '加载历史对话失败')
    }
  }

  function startNewConversation() {
    turnGenRef.current += 1
    abortRef.current?.abort()
    setSending(false)
    setStageLabel('')
    setError('')
    setLastAttempt(null)
    setAttachedImage(null)
    setFollowups([])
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

  const allowImageUpload = bootstrap?.capabilities?.allow_image_upload !== false && !bootstrap?.capabilities?.is_parent

  function handleSelectImageFile(file: File | null | undefined) {
    if (!file || !allowImageUpload) return
    setError('')
    if (!file.type.startsWith('image/')) {
      setError('仅支持 PNG / JPG / WebP 图片')
      return
    }
    if (file.size > MAX_CHAT_IMAGE_BYTES) {
      setError('单张图片请不超过 4MB')
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : ''
      if (dataUrl) {
        setAttachedImage({ dataUrl, name: file.name || '题目照片' })
      }
    }
    reader.readAsDataURL(file)
  }

  function handleComposerPaste(e: React.ClipboardEvent) {
    if (!allowImageUpload) return
    const items = e.clipboardData?.items
    if (!items) return
    for (const it of Array.from(items)) {
      if (it.type.startsWith('image/')) {
        const f = it.getAsFile()
        if (f) {
          e.preventDefault()
          handleSelectImageFile(f)
          break
        }
      }
    }
  }

  async function handleCopyText(key: string, content: string) {
    try {
      await navigator.clipboard.writeText(content)
      setCopiedKey(key)
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800)
    } catch {
      /* ignore clipboard denied */
    }
  }

  async function handleSend(
    textOverride?: string,
    imageOverride?: string,
    replaceKeys?: [string, string]
  ) {
    const text = (textOverride ?? input).trim()
    const imgDataUrl = imageOverride !== undefined ? imageOverride : attachedImage?.dataUrl
    if ((!text && !imgDataUrl) || sending) return
    turnGenRef.current += 1
    const gen = turnGenRef.current
    const turnId = makeTurnId()
    const userKey = `u_${turnId}`
    const asstKey = `a_${turnId}`

    setInput('')
    setAttachedImage(null)
    setError('')
    setFollowups([])
    setLastAttempt({ text, image: imgDataUrl, userKey, asstKey })
    setSending(true)
    setStageLabel(imgDataUrl ? '正在看图分析…' : '小趋势正在思考…')

    setMessages((prev) => {
      const base = replaceKeys
        ? prev.filter((m) => m.key !== replaceKeys[0] && m.key !== replaceKeys[1])
        : prev
      return [
        ...base,
        {
          key: userKey,
          role: 'user',
          content: text || '请帮我看看这道题',
          imagePreview: imgDataUrl,
          cards: [],
        },
        { key: asstKey, role: 'assistant', content: '', cards: [], streaming: true },
      ]
    })

    const controller = new AbortController()
    abortRef.current = controller

    try {
      let resolvedCid = activeConvId
      await api.streamAgentChat(
        {
          conversation_id: activeConvId ?? undefined,
          client_turn_id: turnId,
          message: text,
          image_base64: imgDataUrl || undefined,
          surface: 'web',
          current_route: sourceRouteRef.current || sanitizeRoute(location.pathname) || '/agent',
        },
        (ev) => {
          if (gen !== turnGenRef.current) return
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
            setLastAttempt(null)
            if (Array.isArray(ev.data?.followups)) {
              setFollowups(ev.data.followups.filter((x: unknown): x is string => typeof x === 'string'))
            }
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
      if (gen !== turnGenRef.current) return
      const convs = await api.listAgentConversations().catch(() => null)
      if (convs && gen === turnGenRef.current) setConversations(convs.items || [])
    } catch (e) {
      if (gen !== turnGenRef.current) return
      if ((e as Error)?.name !== 'AbortError') {
        setError(e instanceof Error ? e.message : '发送失败，请重试')
      }
      setMessages((prev) =>
        prev.map((m) => (m.key === asstKey ? { ...m, streaming: false } : m))
      )
    } finally {
      if (gen === turnGenRef.current) {
        setSending(false)
        setStageLabel('')
        abortRef.current = null
      }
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
          {conversations.length > 4 && (
            <div className="px-1 pb-1.5">
              <input
                type="text"
                value={convSearch}
                onChange={(e) => setConvSearch(e.target.value)}
                placeholder="筛选历史对话…"
                className="w-full rounded-lg border border-[#E5E0D5] bg-[#F7F6F2] px-2.5 py-1 text-xs text-slate-700 outline-none focus:border-[#115738] focus:bg-white"
              />
            </div>
          )}
          {filteredConversations.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-slate-400">
              {conversations.length === 0 ? '暂无历史对话' : '没有匹配的对话'}
            </div>
          ) : (
            filteredConversations.map((c) => (
              <div
                key={c.id}
                className={`group flex items-center justify-between rounded-xl px-3 py-2 text-xs transition ${
                  activeConvId === c.id
                    ? 'bg-[#115738]/10 font-semibold text-[#115738]'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                {renamingId === c.id ? (
                  <input
                    autoFocus
                    type="text"
                    maxLength={40}
                    value={renameText}
                    onChange={(e) => setRenameText(e.target.value)}
                    onBlur={() => void commitRename(c.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void commitRename(c.id)
                      if (e.key === 'Escape') setRenamingId(null)
                    }}
                    className="min-w-0 flex-1 rounded border border-[#115738] bg-white px-1.5 py-0.5 text-xs text-slate-800 outline-none"
                  />
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void selectConversation(c.id)}
                      className="min-w-0 flex-1 truncate text-left"
                    >
                      {c.title}
                    </button>
                    <button
                      type="button"
                      aria-label="重命名对话"
                      onClick={() => {
                        setRenamingId(c.id)
                        setRenameText(c.title)
                      }}
                      className="ml-1 hidden rounded px-1 text-slate-400 hover:text-[#115738] group-hover:inline-block"
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      aria-label="删除对话"
                      onClick={() => void handleDeleteConversation(c.id)}
                      className="ml-0.5 hidden rounded px-1 text-slate-400 hover:text-red-600 group-hover:inline-block"
                    >
                      ✕
                    </button>
                  </>
                )}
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
                查成绩错题 · 拍题分步启发 · 随时反馈界面 Bug 或功能改进
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleSend('我想反馈一个界面问题或功能改进建议')}
              disabled={sending}
              className="relative rounded-xl border border-[#D79358]/50 bg-[#FFFBF5] px-3 py-1.5 text-xs font-medium text-[#9A5D24] hover:bg-[#FFF3E3] disabled:opacity-50"
            >
              ✎ 反馈产品问题
              {attentionItems.length > 0 && (
                <span className="ml-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[#D79358] px-1 text-[10px] font-bold text-white">
                  {attentionItems.length}
                </span>
              )}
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

        {/* 共创方案待确认主动横幅 */}
        {attentionItems.length > 0 && (
          <div className="border-b border-[#E8CBA8] bg-[#FFFBF5] px-4 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold text-[#9A5D24]">
                💬 有 {attentionItems.length} 条产品反馈已出改进方案，等你确认推进
              </div>
              <button
                type="button"
                onClick={() => setAttentionExpanded((v) => !v)}
                className="rounded-lg bg-[#D79358] px-2.5 py-1 text-[11px] font-semibold text-white"
              >
                {attentionExpanded ? '收起' : '立即查看'}
              </button>
            </div>
            {attentionExpanded && (
              <div className="mt-3 space-y-2.5 max-h-80 overflow-y-auto">
                {attentionItems.map((it) => (
                  <DevFeedbackCoCreationPanel
                    key={it.id}
                    item={it}
                    onUpdated={(updated) => {
                      setAttentionItems((prev) =>
                        updated.stage === 'discussing'
                          ? prev.map((x) => (x.id === updated.id ? updated : x))
                          : prev.filter((x) => x.id !== updated.id)
                      )
                    }}
                  />
                ))}
              </div>
            )}
          </div>
        )}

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
                  {m.imagePreview && (
                    <img
                      src={m.imagePreview}
                      alt="附带图片"
                      className="mb-1.5 max-h-44 rounded-2xl border border-[#DDD7CB] object-contain shadow-sm"
                    />
                  )}
                  {m.content && (
                    <div
                      className={`group relative max-w-[88%] rounded-2xl px-4 py-3 text-sm leading-relaxed shadow-sm ${
                        m.role === 'user'
                          ? 'bg-[#115738] text-white'
                          : 'border border-[#E5E0D5] bg-white text-slate-800'
                      }`}
                    >
                      {m.role === 'user' ? (
                        <div className="whitespace-pre-wrap">{m.content}</div>
                      ) : (
                        <>
                          <MarkdownMathContent content={m.content} />
                          {!m.streaming && (
                            <div className="mt-1.5 flex justify-end">
                              <button
                                type="button"
                                onClick={() => void handleCopyText(m.key, m.content)}
                                className="rounded-md px-2 py-0.5 text-[11px] text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
                              >
                                {copiedKey === m.key ? '已复制 ✓' : '复制'}
                              </button>
                            </div>
                          )}
                        </>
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

              {!sending && followups.length > 0 && (
                <div className="flex flex-wrap gap-2 pt-1">
                  {followups.map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => void handleSend(q)}
                      className="rounded-full border border-[#115738]/25 bg-white px-3.5 py-1.5 text-xs font-medium text-[#115738] shadow-sm transition hover:border-[#115738] hover:bg-[#115738]/5"
                    >
                      ✨ {q}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {error && (
            <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-700">
              <span>{error}</span>
              {lastAttempt && !sending && (
                <button
                  type="button"
                  onClick={() =>
                    void handleSend(lastAttempt.text, lastAttempt.image, [
                      lastAttempt.userKey,
                      lastAttempt.asstKey,
                    ])
                  }
                  className="shrink-0 rounded-lg bg-red-600 px-2.5 py-1 font-semibold text-white hover:bg-red-700"
                >
                  重试
                </button>
              )}
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        {/* 底部输入框 (支持图片上传/粘贴) */}
        <div className="border-t border-[#E5E0D5] bg-white/95 p-3">
          {attachedImage && (
            <div className="mx-auto mb-2 flex max-w-3xl items-center gap-2">
              <div className="relative h-14 w-14 overflow-hidden rounded-xl border border-[#DDD7CB] bg-[#F7F6F2]">
                <img src={attachedImage.dataUrl} alt={attachedImage.name} className="h-full w-full object-cover" />
                <button
                  type="button"
                  aria-label="移除图片"
                  onClick={() => setAttachedImage(null)}
                  className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-slate-900/70 text-[9px] text-white"
                >
                  ✕
                </button>
              </div>
              <span className="text-xs text-slate-500">已附带题目/截图（仅当前轮识图，不落盘存储）</span>
            </div>
          )}
          <div className="mx-auto flex max-w-3xl items-end gap-2">
            {allowImageUpload && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="hidden"
                  onChange={(e) => {
                    handleSelectImageFile(e.target.files?.[0])
                    e.target.value = ''
                  }}
                />
                <button
                  type="button"
                  disabled={sending}
                  title="上传或粘贴题目照片/截图"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-[#DDD7CB] bg-[#F7F6F2] text-base text-slate-700 hover:border-[#115738] disabled:opacity-40"
                >
                  📷
                </button>
              </>
            )}
            <textarea
              rows={1}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onPaste={handleComposerPaste}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void handleSend()
                }
              }}
              placeholder={
                allowImageUpload
                  ? '问成绩错题、发/粘贴题目照片找思路，或直接反馈界面 Bug / 功能想法…'
                  : '问成绩趋势、查学习方法，或直接反馈界面 Bug / 功能想法…'
              }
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
                disabled={!input.trim() && !attachedImage}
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
