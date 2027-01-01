import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { api, Mistake, PracticeSet } from '../api'
import { useAuth } from '../auth'
import { useToast } from '../components/Toast'
import EmptyState from '../components/EmptyState'
import ReflectionPrompt from '../components/ReflectionPrompt'
import MathText from '../components/MathText'
import SolutionSteps from '../components/SolutionSteps'
import PrintPanel, { type PrintPanelOptions } from '../components/PrintPanel'
import ScanSolveModal from '../components/ScanSolveModal'
import { buildPrintablePayload, openPrintWindow } from '../print/printable'
import signals from '../lib/signals'

const SUBJECTS = ['数学', '科学', '英语', '语文', '社会', '物理', '化学', '生物', '综合']
const REASONS = ['计算错', '审题漏', '不会做', '步骤乱', '知识遗忘', '其他']

type Form = {
  subject: string
  exam_name: string
  question_text: string
  wrong_answer: string
  correct_answer: string
  reason: string
  knowledge_point: string
}

const empty: Form = {
  subject: '数学',
  exam_name: '',
  question_text: '',
  wrong_answer: '',
  correct_answer: '',
  reason: '计算错',
  knowledge_point: '',
}

const PAGE_SIZE = 50

export default function ErrorBook() {
  const { user } = useAuth()
  const isStudent = user?.role === 'student'
  const nav = useNavigate()
  const [searchParams] = useSearchParams()
  const toast = useToast()
  const initStatus = searchParams.get('status')
  const initSubject = searchParams.get('subject') || ''
  const focusMistakeId = Number.parseInt(searchParams.get('focus') || '', 10) || null
  const [mistakes, setMistakes] = useState<Mistake[]>([])
  const [total, setTotal] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState('')
  const [stats, setStats] = useState<{ by_reason: any[]; by_subject: any[] }>({ by_reason: [], by_subject: [] })
  const [filterSubject, setFilterSubject] = useState<string>(initSubject)
  const [filterStatus, setFilterStatus] = useState<'' | '0' | '1'>(
    initStatus === '0' || initStatus === '1' ? initStatus : ''
  )
  const [searchQuery, setSearchQuery] = useState('')
  const searchQueryRef = useRef('')
  searchQueryRef.current = searchQuery
  const searchTimerRef = useRef<number | null>(null)
  const focusCardRefs = useRef<Record<number, HTMLDivElement | null>>({})
  const scrolledFocusRef = useRef<number | null>(null)
  const [showAdd, setShowAdd] = useState(false)
  const [form, setForm] = useState<Form>({ ...empty })
  const [generatingId, setGeneratingId] = useState<number | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [practiceSummaries, setPracticeSummaries] = useState<PracticeSet[]>([])
  const [printOpen, setPrintOpen] = useState(false)
  const [printing, setPrinting] = useState(false)
  const [scanOpen, setScanOpen] = useState(false)
  const reqIdRef = useRef(0)

  async function reload(qOverride?: string) {
    const reqId = ++reqIdRef.current
    const effectiveQ = (qOverride !== undefined ? qOverride : searchQueryRef.current).trim()
    setLoading(true)
    setErr('')
    try {
      const [pageResult, st, practiceResult] = await Promise.all([
        api.listMistakesPaged({
          subject: filterSubject || undefined,
          mastered: filterStatus === '' ? undefined : (Number(filterStatus) as 0 | 1),
          q: effectiveQ || undefined,
          limit: PAGE_SIZE,
          offset: 0,
        }),
        api.mistakeStats(),
        api.listPracticeSets().catch(() => [] as PracticeSet[]),
      ])
      if (reqId !== reqIdRef.current) return
      setMistakes(pageResult.items)
      setTotal(pageResult.total)
      setStats(st)
      setPracticeSummaries(practiceResult)
      setSelectedIds(new Set())
    } catch (e: any) {
      if (reqId !== reqIdRef.current) return
      setErr(e.message || String(e))
    } finally {
      if (reqId === reqIdRef.current) setLoading(false)
    }
  }

  async function loadMore() {
    if (loading || loadingMore || searchTimerRef.current !== null) return
    const reqId = reqIdRef.current
    const effectiveQ = searchQueryRef.current.trim()
    setLoadingMore(true)
    try {
      const result = await api.listMistakesPaged({
        subject: filterSubject || undefined,
        mastered: filterStatus === '' ? undefined : (Number(filterStatus) as 0 | 1),
        q: effectiveQ || undefined,
        limit: PAGE_SIZE,
        offset: mistakes.length,
      })
      if (reqId !== reqIdRef.current) return
      setMistakes((prev) => [...prev, ...result.items])
      setTotal(result.total)
    } finally {
      if (reqId === reqIdRef.current) setLoadingMore(false)
    }
  }

  useEffect(() => {
    const st = searchParams.get('status')
    if (st === '0' || st === '1') {
      setFilterStatus(st)
    }
    const subj = searchParams.get('subject')
    if (subj !== null) {
      setFilterSubject(subj)
    }
  }, [searchParams])

  useEffect(() => {
    reload()
  }, [filterSubject, filterStatus])

  useEffect(() => {
    return () => {
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current)
        searchTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!focusMistakeId || scrolledFocusRef.current === focusMistakeId) return
    const el = focusCardRefs.current[focusMistakeId]
    if (el) {
      scrolledFocusRef.current = focusMistakeId
      el.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    }
  }, [focusMistakeId, mistakes])

  const totalReason = stats.by_reason.reduce((s, r) => s + r.n, 0)

  async function submit() {
    if (!form.question_text && !form.knowledge_point) {
      alert('题目或知识点至少填一个')
      return
    }
    const created = await api.createMistake(form)
    signals.track('mistake.create', {
      related_table: 'mistakes',
      related_id: created?.id,
      payload: { subject: form.subject, reason: form.reason, source: 'manual' },
    })
    setForm({ ...empty })
    setShowAdd(false)
    reload()
  }

  async function toggleMastered(m: Mistake) {
    const next = m.mastered ? 0 : 1
    await api.updateMistake(m.id, { mastered: next })
    if (next === 1) {
      const days = Math.max(
        0,
        Math.floor((Date.now() - new Date(m.created_at).getTime()) / 86_400_000),
      )
      signals.track('mistake.mark_mastered', {
        related_table: 'mistakes',
        related_id: m.id,
        payload: { days_since_create: days },
      })
    }
    reload()
  }

  async function remove(id: number) {
    if (!confirm('删除？')) return
    await api.deleteMistake(id)
    reload()
  }

  async function generatePractice(id: number) {
    setGeneratingId(id)
    try {
      await api.generatePractice(id, 3)
      toast.info('AI 正在出题, 约 15-25 秒')
      nav('/practice')
    } catch (e: any) {
      toast.error('生成失败: ' + (e.message || e))
    } finally {
      setGeneratingId(null)
    }
  }

  function toggleSelected(id: number) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function handlePrint(options: PrintPanelOptions) {
    const selectedMistakes =
      options.scope === 'selected'
        ? mistakes.filter((m) => selectedIds.has(m.id))
        : mistakes

    if (selectedMistakes.length === 0) {
      toast.error('请先勾选要打印的题目')
      return
    }

    setPrinting(true)
    try {
      let linkedPracticeSets: PracticeSet[] = []
      if (options.includeLinkedPractice) {
        const ids = new Set(selectedMistakes.map((m) => m.id))
        const linked = practiceSummaries.filter(
          (set) => set.source_mistake_id && ids.has(set.source_mistake_id) && set.status === 'done'
        )
        linkedPracticeSets = await Promise.all(linked.map((set) => api.getPracticeSet(set.id)))
      }

      const payload = buildPrintablePayload({
        title: '错题与举一反三打印',
        mode: options.mode,
        includeSolutions: options.includeSolutions,
        mistakes: selectedMistakes,
        practiceSets: linkedPracticeSets,
      })
      openPrintWindow(payload)
      setPrintOpen(false)
    } catch (e: any) {
      toast.error(e.message || String(e))
    } finally {
      setPrinting(false)
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold">错题本</h1>
          <p className="text-slate-500 mt-1 text-sm">记录 → 归因 → 重做 → 标记掌握</p>
        </div>
        <div className="flex gap-2 flex-wrap">
          <button
            onClick={() => setPrintOpen(true)}
            className="px-4 py-2 border border-slate-300 rounded hover:bg-slate-50 text-sm"
          >
            🖨️ 打印
          </button>
          <button
            onClick={() => setScanOpen(true)}
            className="px-4 py-2 bg-emerald-600 text-white rounded hover:bg-emerald-700 text-sm"
          >
            📷 拍照解题
          </button>
          <Link
            to="/scan"
            className="px-4 py-2 bg-purple-600 text-white rounded hover:bg-purple-700 text-sm"
          >
            📸 扫描试卷
          </Link>
          <button
            onClick={() => setShowAdd((v) => !v)}
            className="px-4 py-2 bg-brand-600 text-white rounded hover:bg-brand-700 text-sm"
          >
            {showAdd ? '取消' : '+ 手动添加'}
          </button>
        </div>
      </div>

      {err && <div className="text-sm text-red-600">{err}</div>}

      {/* 统计 */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="font-semibold mb-3">失分归因分布</div>
          {stats.by_reason.length === 0 ? (
            <p className="text-sm text-slate-400">暂无数据</p>
          ) : (
            <ul className="space-y-2">
              {stats.by_reason.map((r) => {
                const pct = totalReason ? (r.n / totalReason) * 100 : 0
                return (
                  <li key={r.reason}>
                    <div className="flex justify-between text-xs mb-0.5">
                      <span className="font-medium">{r.reason}</span>
                      <span className="text-slate-500">
                        {r.n} · {pct.toFixed(0)}%
                      </span>
                    </div>
                    <div className="bg-slate-100 h-2 rounded">
                      <div className="bg-brand-600 h-2 rounded" style={{ width: `${pct}%` }} />
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="font-semibold mb-3">各科错题数</div>
          {stats.by_subject.length === 0 ? (
            <p className="text-sm text-slate-400">暂无数据</p>
          ) : (
            <ul className="space-y-2 text-sm">
              {stats.by_subject.map((s) => (
                <li key={s.subject} className="flex justify-between">
                  <span>{s.subject}</span>
                  <span className="text-slate-500">
                    {s.n} 道 · 已掌握 {s.mastered_n}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* 添加表单 */}
      {showAdd && (
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
            <select
              className="border border-slate-300 rounded px-3 py-2 text-sm"
              value={form.subject}
              onChange={(e) => setForm({ ...form, subject: e.target.value })}
            >
              {SUBJECTS.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            <select
              className="border border-slate-300 rounded px-3 py-2 text-sm"
              value={form.reason}
              onChange={(e) => setForm({ ...form, reason: e.target.value })}
            >
              {REASONS.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
            <input
              className="border border-slate-300 rounded px-3 py-2 text-sm"
              placeholder="来源(如: 5月月考)"
              value={form.exam_name}
              onChange={(e) => setForm({ ...form, exam_name: e.target.value })}
            />
          </div>
          <textarea
            className="w-full border border-slate-300 rounded px-3 py-2 text-sm"
            rows={2}
            placeholder="题目描述 / 简述"
            value={form.question_text}
            onChange={(e) => setForm({ ...form, question_text: e.target.value })}
          />
          <div className="grid grid-cols-2 gap-3">
            <input
              className="border border-slate-300 rounded px-3 py-2 text-sm"
              placeholder="我的错答"
              value={form.wrong_answer}
              onChange={(e) => setForm({ ...form, wrong_answer: e.target.value })}
            />
            <input
              className="border border-slate-300 rounded px-3 py-2 text-sm"
              placeholder="正确答案"
              value={form.correct_answer}
              onChange={(e) => setForm({ ...form, correct_answer: e.target.value })}
            />
          </div>
          <input
            className="w-full border border-slate-300 rounded px-3 py-2 text-sm"
            placeholder="涉及知识点"
            value={form.knowledge_point}
            onChange={(e) => setForm({ ...form, knowledge_point: e.target.value })}
          />
          <button
            onClick={submit}
            className="px-4 py-2 bg-brand-600 text-white rounded hover:bg-brand-700"
          >
            保存
          </button>
        </div>
      )}

      {/* 过滤与关键词秒搜 */}
      <div className="flex flex-wrap gap-2 items-center text-sm">
        <span className="text-slate-500">过滤:</span>
        <select
          className="border border-slate-300 rounded px-2 py-1"
          value={filterSubject}
          onChange={(e) => setFilterSubject(e.target.value)}
        >
          <option value="">全部科目</option>
          {Array.from(
            new Set([
              ...SUBJECTS,
              ...(stats.by_subject || []).map((s) => String(s?.subject || '')).filter(Boolean),
            ])
          ).map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <select
          className="border border-slate-300 rounded px-2 py-1"
          value={filterStatus}
          onChange={(e) => setFilterStatus(e.target.value as any)}
        >
          <option value="">全部状态</option>
          <option value="0">未掌握</option>
          <option value="1">已掌握</option>
        </select>
        <div className="relative flex-1 min-w-[200px] max-w-sm">
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => {
              const val = e.target.value
              setSearchQuery(val)
              searchQueryRef.current = val
              if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current)
              searchTimerRef.current = window.setTimeout(() => {
                searchTimerRef.current = null
                void reload(val)
              }, 260)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                if (searchTimerRef.current !== null) {
                  window.clearTimeout(searchTimerRef.current)
                  searchTimerRef.current = null
                }
                void reload(searchQueryRef.current)
              }
            }}
            placeholder="🔍 搜索题干、知识点、错因…"
            className="w-full border border-slate-300 rounded px-2.5 py-1 pr-7 text-sm focus:border-brand-500 focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => {
                setSearchQuery('')
                searchQueryRef.current = ''
                if (searchTimerRef.current !== null) {
                  window.clearTimeout(searchTimerRef.current)
                  searchTimerRef.current = null
                }
                void reload('')
              }}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-slate-400 hover:text-slate-700"
            >
              ✕
            </button>
          )}
        </div>
      </div>

      {/* 列表 */}
      <div className="space-y-3">
        {total > 0 && (
          <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
            <span>共 {total} 道错题 · 当前显示 {mistakes.length}</span>
            <button
              onClick={() => setSelectedIds(new Set(mistakes.map((m) => m.id)))}
              className="text-brand-600"
            >
              全选当前页
            </button>
            <button onClick={() => setSelectedIds(new Set())} className="text-slate-500">
              清空勾选
            </button>
            <span>已勾选 {selectedIds.size} 题</span>
          </div>
        )}
        {loading ? (
          <div className="bg-white border border-slate-200 rounded-lg p-6 text-sm text-slate-500">
            正在加载错题本...
          </div>
        ) : mistakes.length === 0 ? (
          <EmptyState
            icon="📓"
            title="还没有错题记录"
            description={
              <>
                从扫描试卷开始, 或者手动添加一道. 每道错题都是一次
                <b className="text-slate-700">学会某件事的机会</b>。
              </>
            }
            ctaLabel="📸 扫描试卷"
            ctaTo="/scan"
          />
        ) : (
          mistakes.map((m) => {
            const isFocused = focusMistakeId === m.id
            return (
            <div
              key={m.id}
              ref={(el) => {
                focusCardRefs.current[m.id] = el
              }}
              className={`bg-white border rounded-lg p-4 transition ${
                isFocused
                  ? 'border-rose-400 ring-2 ring-rose-300/80 bg-rose-50/40'
                  : m.mastered
                    ? 'border-green-200 bg-green-50'
                    : 'border-slate-200'
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <label className="mt-1 flex items-center">
                  <input
                    type="checkbox"
                    checked={selectedIds.has(m.id)}
                    onChange={() => toggleSelected(m.id)}
                    className="h-4 w-4"
                  />
                </label>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-2 flex-wrap">
                    {isFocused && (
                      <span className="text-xs px-2 py-0.5 bg-rose-600 text-white font-semibold rounded">
                        🎯 控制台定位
                      </span>
                    )}
                    <span className="text-xs px-1.5 py-0.5 bg-brand-100 text-brand-700 rounded">
                      {m.subject}
                    </span>
                    <span className="text-xs px-1.5 py-0.5 bg-red-100 text-red-700 rounded">
                      {m.reason}
                    </span>
                    {m.exam_name && <span className="text-xs text-slate-500">来自: {m.exam_name}</span>}
                    {m.mastered ? (
                      <span className="text-xs text-green-600">✓ 已掌握</span>
                    ) : null}
                  </div>
                  {m.image_url && (
                    <img
                      src={m.image_url}
                      alt="错题原图"
                      loading="lazy"
                      className="mb-2 max-h-44 rounded border border-slate-200 bg-slate-50 object-contain"
                    />
                  )}
                  {m.question_text && (
                    <p className="text-sm mb-1">
                      <MathText text={m.question_text} />
                    </p>
                  )}
                  {m.knowledge_point && (
                    <p className="text-xs text-slate-500">知识点: {m.knowledge_point}</p>
                  )}
                  {(m.wrong_answer || m.correct_answer) && (
                    <div className="text-xs text-slate-600 mt-2 space-y-0.5">
                      {m.wrong_answer && (
                        <div>
                          错: <span className="text-red-500"><MathText text={m.wrong_answer} /></span>
                        </div>
                      )}
                      {m.correct_answer && (
                        <AnswerReveal label="对" answer={m.correct_answer} />
                      )}
                    </div>
                  )}
                  {/* 解题过程 (可折叠) */}
                  {m.solution_steps && (
                    <details
                      className="mt-2 text-sm"
                      onToggle={(e) => {
                        if ((e.target as HTMLDetailsElement).open) {
                          signals.track('mistake.view_detail', {
                            related_table: 'mistakes',
                            related_id: m.id,
                            payload: { subject: m.subject },
                          })
                        }
                      }}
                    >
                      <summary className="cursor-pointer text-purple-600 hover:text-purple-800 text-xs font-medium">
                        ▶ 参考思路 (点击展开完整解题过程)
                      </summary>
                      <div className="mt-2 bg-slate-50 border border-slate-200 rounded p-3">
                        <SolutionSteps steps={m.solution_steps} />
                      </div>
                    </details>
                  )}
                  {/* 她说 — 永远不喂给 AI. P4: Reflector 抛一个反思问题 */}
                  <ReflectionPrompt
                    sourceTable="mistakes"
                    sourceId={m.id}
                    storeKind="mistake_note"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Link
                    to={`/agent?route=/mistakes&autosend=1&prompt=${encodeURIComponent(
                      `帮我分析一下我的${m.subject}错题（#${m.id}${m.knowledge_point ? `，${m.knowledge_point}` : ''}），讲清核心思路并告诉我怎么避免再错`
                    )}`}
                    className="text-xs px-2 py-1 border border-[#DFD8CA] bg-[#F7F6F2] text-[#115738] font-medium rounded hover:border-[#115738] whitespace-nowrap text-center"
                  >
                    ✨ 问小趋势
                  </Link>
                  {isStudent && (m.subject === '数学' || m.subject === '科学') && (
                    <Link
                      to={`/desk?redo_mistake=${m.id}&redo_mode=fading_1`}
                      className="text-xs px-2 py-1 bg-emerald-700 text-white rounded hover:bg-emerald-800 whitespace-nowrap text-center"
                    >
                      🖋️ 上灯杆重做
                    </Link>
                  )}
                  <button
                    onClick={() => generatePractice(m.id)}
                    disabled={generatingId === m.id}
                    className="text-xs px-2 py-1 bg-purple-600 text-white rounded hover:bg-purple-700 disabled:opacity-50 whitespace-nowrap"
                  >
                    {generatingId === m.id ? '出题中...' : '🏋️ 生成类题'}
                  </button>
                  <button
                    onClick={() => toggleMastered(m)}
                    className="text-xs px-2 py-1 border border-slate-300 rounded hover:bg-slate-50 whitespace-nowrap"
                  >
                    {m.mastered ? '标记未掌握' : '标记掌握'}
                  </button>
                  <Link
                    to={`/feynman?source_table=mistakes&source_id=${m.id}`}
                    className="text-xs px-2 py-1 border border-purple-200 bg-purple-50 text-purple-700 rounded hover:bg-purple-100 whitespace-nowrap text-center"
                  >
                    🎓 教教我?
                  </Link>
                  <button
                    onClick={() => remove(m.id)}
                    className="text-xs text-red-500 hover:text-red-700"
                  >
                    删除
                  </button>
                </div>
              </div>
            </div>
            )
          })
        )}
        {mistakes.length < total && (
          <button
            onClick={loadMore}
            disabled={loadingMore}
            className="w-full py-2 border border-slate-200 rounded text-sm text-slate-600 hover:bg-slate-50 disabled:opacity-50"
          >
            {loadingMore ? '加载中...' : `加载更多 (还有 ${total - mistakes.length} 道)`}
          </button>
        )}
      </div>
      {printOpen && (
        <PrintPanel
          title="打印错题"
          selectedCount={selectedIds.size}
          totalCount={mistakes.length}
          allowLinkedPractice
          busy={printing}
          onClose={() => setPrintOpen(false)}
          onConfirm={handlePrint}
        />
      )}
      {scanOpen && (
        <ScanSolveModal
          onClose={() => setScanOpen(false)}
          onSaved={() => reload()}
        />
      )}
    </div>
  )
}

/** 答案默认隐藏, 点击才显示. 设计理由: 让她先自己想, 再看答案 — 预测错误是学习的原料. */
function AnswerReveal({ label, answer }: { label: string; answer: string }) {
  const [revealed, setRevealed] = useState(false)
  return (
    <div className="flex items-center gap-1">
      <span>{label}:</span>
      {revealed ? (
        <span className="text-green-600">
          <MathText text={answer} />
        </span>
      ) : (
        <button
          onClick={() => setRevealed(true)}
          className="px-2 py-0.5 bg-slate-100 text-slate-500 rounded hover:bg-slate-200 text-[11px]"
        >
          点击查看答案
        </button>
      )}
    </div>
  )
}
