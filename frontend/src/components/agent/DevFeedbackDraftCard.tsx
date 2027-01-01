import { useEffect, useRef, useState } from 'react'
import { api, type DevFeedbackDraftCardData, type DevFeedbackItem } from '../../api'
import {
  collectDevFeedbackContext,
  getSubmittedFeedbackId,
  saveSubmittedFeedbackId,
} from '../../lib/devFeedbackContext'
import DevFeedbackCoCreationPanel from './DevFeedbackCoCreationPanel'

const CATEGORIES: { value: 'bug' | 'ui' | 'ux' | 'idea'; label: string }[] = [
  { value: 'bug', label: '🐛 Bug' },
  { value: 'ui', label: '🎨 界面错位' },
  { value: 'ux', label: '✨ 体验优化' },
  { value: 'idea', label: '💡 功能想法' },
]

const MAX_IMAGES = 3
const MAX_IMAGE_BYTES = 2 * 1024 * 1024

export default function DevFeedbackDraftCard({
  draft,
  sourceEntry = 'agent_chat',
  onSubmitted,
}: {
  draft: DevFeedbackDraftCardData
  sourceEntry?: 'agent_chat' | 'drawer' | 'settings'
  onSubmitted?: (item: DevFeedbackItem) => void
}) {
  const [category, setCategory] = useState<'bug' | 'ui' | 'ux' | 'idea'>(draft.category || 'bug')
  const [route, setRoute] = useState(draft.route || '')
  const [description, setDescription] = useState(draft.description || '')
  const [reproSteps, setReproSteps] = useState(draft.repro_steps || '')
  const [expectedBehavior, setExpectedBehavior] = useState(draft.expected_behavior || '')
  const [actualBehavior, setActualBehavior] = useState(draft.actual_behavior || '')
  const [showDetails, setShowDetails] = useState(
    Boolean(draft.repro_steps || draft.expected_behavior || draft.actual_behavior)
  )
  const [includeDiagnostics, setIncludeDiagnostics] = useState(draft.allow_diagnostics !== false)
  const [targetMode, setTargetMode] = useState<'issue' | 'idea' | 'antigravity'>(
    draft.allow_antigravity_remote && draft.target_mode === 'antigravity'
      ? 'antigravity'
      : draft.target_mode === 'idea'
        ? 'idea'
        : 'issue'
  )
  const [slashCmd, setSlashCmd] = useState(draft.antigravity_remote?.slash_command || '')
  const [workspaceMode, setWorkspaceMode] = useState<'worktree' | 'main' | 'sandbox'>(
    draft.antigravity_remote?.workspace_mode || 'worktree'
  )
  const [images, setImages] = useState<{ dataUrl: string; name: string }[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [submittedItem, setSubmittedItem] = useState<DevFeedbackItem | null>(
    draft.submitted_item ?? null
  )
  const fileInputRef = useRef<HTMLInputElement>(null)

  // 优先使用服务端跨端水合的 submitted_item；否则兜底查本地 draft_id 缓存
  useEffect(() => {
    if (draft.submitted_item) {
      setSubmittedItem(draft.submitted_item)
      return
    }
    const existingId = getSubmittedFeedbackId(draft.draft_id)
    if (!existingId) return
    let active = true
    void api
      .listMyDevFeedback(20)
      .then((res) => {
        if (!active) return
        const found = res.items.find((x) => x.id === existingId || x.draft_id === draft.draft_id)
        if (found) setSubmittedItem(found)
      })
      .catch(() => {
        /* ignore */
      })
    return () => {
      active = false
    }
  }, [draft.draft_id, draft.submitted_item])

  function handleAddFiles(fileList: FileList | null) {
    if (!fileList || !draft.allow_screenshot) return
    setError('')
    const remaining = MAX_IMAGES - images.length
    const selected = Array.from(fileList).slice(0, remaining)
    for (const file of selected) {
      if (!file.type.startsWith('image/')) {
        setError('仅支持 PNG / JPG / WebP 图片')
        continue
      }
      if (file.size > MAX_IMAGE_BYTES) {
        setError('单张截图不能超过 2MB')
        continue
      }
      const reader = new FileReader()
      reader.onload = () => {
        const res = typeof reader.result === 'string' ? reader.result : ''
        if (res) {
          setImages((prev) => (prev.length < MAX_IMAGES ? [...prev, { dataUrl: res, name: file.name }] : prev))
        }
      }
      reader.readAsDataURL(file)
    }
  }

  function handlePaste(e: React.ClipboardEvent) {
    if (!draft.allow_screenshot) return
    const items = e.clipboardData?.items
    if (!items) return
    for (const it of Array.from(items)) {
      if (it.type.startsWith('image/')) {
        const file = it.getAsFile()
        if (file) {
          const dt = new DataTransfer()
          dt.items.add(file)
          handleAddFiles(dt.files)
        }
      }
    }
  }

  async function handleSubmit() {
    const cleanDesc = description.trim()
    if (cleanDesc.length < 3) {
      setError('请至少输入 3 个字的问题描述或建议')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      const ctx = collectDevFeedbackContext(route || undefined)
      const [firstImg, ...restImgs] = images
      const payload = {
        category,
        surface: 'web' as const,
        route: route || ctx.route,
        description: cleanDesc,
        repro_steps: reproSteps.trim() || undefined,
        expected_behavior: expectedBehavior.trim() || undefined,
        actual_behavior: actualBehavior.trim() || undefined,
        target_mode: targetMode,
        antigravity_remote:
          draft.allow_antigravity_remote && targetMode === 'antigravity'
            ? {
                slash_command: slashCmd.trim() || undefined,
                workspace_mode: workspaceMode,
              }
            : undefined,
        screenshot_base64: draft.allow_screenshot && firstImg ? firstImg.dataUrl : undefined,
        extra_images: draft.allow_screenshot ? restImgs.map((x) => x.dataUrl) : [],
        app_diagnostics: includeDiagnostics ? ctx.app_diagnostics : { appVersion: ctx.app_diagnostics.appVersion, platform: 'web' },
        network_breadcrumbs: includeDiagnostics && draft.allow_diagnostics ? ctx.network_breadcrumbs : [],
        error_breadcrumbs: includeDiagnostics && draft.allow_diagnostics ? ctx.error_breadcrumbs : [],
        extra_context: {
          source_entry: sourceEntry,
          draft_id: draft.draft_id,
          target_mode: targetMode,
        },
      }
      const created = await api.submitDevFeedback(payload)
      saveSubmittedFeedbackId(draft.draft_id, created.id)
      setSubmittedItem(created)
      onSubmitted?.(created)
    } catch (e) {
      setError(e instanceof Error ? e.message : '提交失败，请重试')
    } finally {
      setSubmitting(false)
    }
  }

  if (submittedItem) {
    return (
      <DevFeedbackCoCreationPanel
        item={submittedItem}
        onUpdated={(next) => setSubmittedItem(next)}
      />
    )
  }

  return (
    <div
      onPaste={handlePaste}
      className="rounded-2xl border border-[#DFD8CA] bg-[#F7F6F2] p-4 text-sm shadow-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="inline-flex h-6 w-6 items-center justify-center rounded-lg bg-[#115738] text-xs text-white">
            ✎
          </span>
          <div>
            <div className="font-semibold text-slate-900">产品反馈确认卡（尚未提交）</div>
            <div className="text-[11px] text-slate-500">请核对或补充细节，点击「确认提交」后进入小趋势改进队列</div>
          </div>
        </div>
        {route && (
          <span className="rounded-full border border-[#DDD7CB] bg-white px-2.5 py-0.5 text-[11px] font-mono text-slate-600">
            {route}
          </span>
        )}
      </div>

      {/* 分类切换 */}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {CATEGORIES.map((c) => (
          <button
            key={c.value}
            type="button"
            onClick={() => setCategory(c.value)}
            className={`rounded-full px-3 py-1 text-xs font-medium transition ${
              category === c.value
                ? 'bg-[#115738] text-white shadow-sm'
                : 'border border-[#DDD7CB] bg-white text-slate-600 hover:bg-slate-50'
            }`}
          >
            {c.label}
          </button>
        ))}
      </div>

      {/* 管理员目标模式切换 */}
      {draft.allow_antigravity_remote && (
        <div className="mt-3 rounded-xl border border-[#D79358]/40 bg-[#FFFBF5] p-2.5">
          <div className="text-[11px] font-semibold text-[#A16228] mb-1.5">提交目标（管理员模式）</div>
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                ['issue', '常规问题反馈'],
                ['idea', '产品功能想法'],
                ['antigravity', '🚀 Antigravity 远程指令'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setTargetMode(val)}
                className={`rounded-lg px-2.5 py-1 text-xs font-medium ${
                  targetMode === val
                    ? 'bg-[#D79358] text-white'
                    : 'border border-[#E5D3BF] bg-white text-slate-700'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {targetMode === 'antigravity' && (
            <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                type="text"
                value={slashCmd}
                onChange={(e) => setSlashCmd(e.target.value)}
                placeholder="可选指令，如 /plan 或 /boost"
                className="rounded-lg border border-[#E5D3BF] bg-white px-2.5 py-1.5 text-xs outline-none focus:border-[#D79358]"
              />
              <select
                value={workspaceMode}
                onChange={(e) => setWorkspaceMode(e.target.value as 'worktree' | 'main' | 'sandbox')}
                className="rounded-lg border border-[#E5D3BF] bg-white px-2.5 py-1.5 text-xs outline-none"
              >
                <option value="worktree">隔离 Worktree（推荐）</option>
                <option value="sandbox">沙盒评估</option>
                <option value="main">主分支</option>
              </select>
            </div>
          )}
        </div>
      )}

      {/* 描述编辑 */}
      <div className="mt-3">
        <textarea
          rows={3}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="描述你遇到的界面问题、操作卡点或希望新增的功能…"
          className="w-full rounded-xl border border-[#DDD7CB] bg-white p-3 text-sm text-slate-800 outline-none focus:border-[#115738]"
        />
      </div>

      {/* 可选复现细节 */}
      <div className="mt-2">
        <button
          type="button"
          onClick={() => setShowDetails((v) => !v)}
          className="text-xs font-medium text-[#115738] hover:underline"
        >
          {showDetails ? '收起页面/复现细节 ▲' : '补充页面路径、复现步骤与预期表现 ▼'}
        </button>
        {showDetails && (
          <div className="mt-2 space-y-2 rounded-xl border border-[#E5E0D5] bg-white/80 p-3">
            <input
              type="text"
              value={route}
              onChange={(e) => setRoute(e.target.value)}
              placeholder="所在页面路径，如 /mistakes 或 /trends"
              className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
            />
            <input
              type="text"
              value={reproSteps}
              onChange={(e) => setReproSteps(e.target.value)}
              placeholder="复现步骤（可选）"
              className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                type="text"
                value={expectedBehavior}
                onChange={(e) => setExpectedBehavior(e.target.value)}
                placeholder="期望表现（可选）"
                className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
              />
              <input
                type="text"
                value={actualBehavior}
                onChange={(e) => setActualBehavior(e.target.value)}
                placeholder="实际表现（可选）"
                className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
              />
            </div>
          </div>
        )}
      </div>

      {/* 截图与诊断开关 */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3">
          {draft.allow_screenshot ? (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                multiple
                className="hidden"
                onChange={(e) => handleAddFiles(e.target.files)}
              />
              <button
                type="button"
                disabled={images.length >= MAX_IMAGES}
                onClick={() => fileInputRef.current?.click()}
                className="rounded-xl border border-[#DDD7CB] bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
              >
                📷 添加截图 ({images.length}/{MAX_IMAGES})
              </button>
            </>
          ) : (
            <span className="text-[11px] text-slate-500">家长反馈仅提交文字（保护孩子页面隐私）</span>
          )}

          {draft.allow_diagnostics && (
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer">
              <input
                type="checkbox"
                checked={includeDiagnostics}
                onChange={(e) => setIncludeDiagnostics(e.target.checked)}
                className="rounded border-slate-300 text-[#115738]"
              />
              附带脱敏版本与报错轨迹
            </label>
          )}
        </div>
      </div>

      {images.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-2">
          {images.map((img, idx) => (
            <div key={idx} className="relative h-16 w-16 overflow-hidden rounded-xl border border-slate-200 bg-white">
              <img src={img.dataUrl} alt={img.name} className="h-full w-full object-cover" />
              <button
                type="button"
                aria-label="移除截图"
                onClick={() => setImages((prev) => prev.filter((_, i) => i !== idx))}
                className="absolute right-0.5 top-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-slate-900/70 text-[10px] text-white"
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}

      {error && <div className="mt-2 text-xs text-red-600">{error}</div>}

      <div className="mt-3 flex items-center justify-end gap-2">
        <button
          type="button"
          disabled={submitting}
          onClick={() => void handleSubmit()}
          className="rounded-xl bg-[#115738] px-4 py-2 text-xs font-semibold text-white shadow-sm hover:bg-[#0D462D] disabled:opacity-50"
        >
          {submitting ? '正在提交…' : '确认提交反馈'}
        </button>
      </div>
    </div>
  )
}
