import type { AgentConversation } from '../../api'

interface Props {
  conversations: AgentConversation[]
  totalCount: number
  activeConvId: number | null
  convSearch: string
  onConvSearchChange: (value: string) => void
  renamingId: number | null
  renameText: string
  onRenameTextChange: (value: string) => void
  onStartRename: (conv: AgentConversation) => void
  onCommitRename: (cid: number) => void
  onCancelRename: () => void
  onSelect: (cid: number) => void
  onNew: () => void
  onDelete: (cid: number) => void
}

export default function AgentConversationSidebar({
  conversations,
  totalCount,
  activeConvId,
  convSearch,
  onConvSearchChange,
  renamingId,
  renameText,
  onRenameTextChange,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onSelect,
  onNew,
  onDelete,
}: Props) {
  return (
    <aside className="hidden w-64 shrink-0 flex-col border-r border-[#E5E0D5] bg-white/80 lg:flex">
      <div className="flex items-center justify-between border-b border-[#EFECE4] px-4 py-3.5">
        <span className="text-sm font-bold text-[#115738]">✨ 问小趋势</span>
        <button
          type="button"
          onClick={onNew}
          className="rounded-xl bg-[#115738] px-2.5 py-1 text-xs font-medium text-white hover:bg-[#0D462D]"
        >
          + 新对话
        </button>
      </div>
      <div className="flex-1 space-y-1 overflow-y-auto p-2">
        {totalCount > 4 && (
          <div className="px-1 pb-1.5">
            <input
              type="text"
              value={convSearch}
              onChange={(e) => onConvSearchChange(e.target.value)}
              placeholder="筛选历史对话…"
              className="w-full rounded-lg border border-[#E5E0D5] bg-[#F7F6F2] px-2.5 py-1 text-xs text-slate-700 outline-none focus:border-[#115738] focus:bg-white"
            />
          </div>
        )}
        {conversations.length === 0 ? (
          <div className="px-3 py-6 text-center text-xs text-slate-400">
            {totalCount === 0 ? '暂无历史对话' : '没有匹配的对话'}
          </div>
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
              {renamingId === c.id ? (
                <input
                  autoFocus
                  type="text"
                  maxLength={40}
                  value={renameText}
                  onChange={(e) => onRenameTextChange(e.target.value)}
                  onBlur={() => onCommitRename(c.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') onCommitRename(c.id)
                    if (e.key === 'Escape') onCancelRename()
                  }}
                  className="min-w-0 flex-1 rounded border border-[#115738] bg-white px-1.5 py-0.5 text-xs text-slate-800 outline-none"
                />
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => onSelect(c.id)}
                    className="min-w-0 flex-1 truncate text-left"
                  >
                    {c.title}
                  </button>
                  <button
                    type="button"
                    aria-label="重命名对话"
                    onClick={() => onStartRename(c)}
                    className="ml-1 hidden rounded px-1 text-slate-400 hover:text-[#115738] group-hover:inline-block"
                  >
                    ✎
                  </button>
                  <button
                    type="button"
                    aria-label="删除对话"
                    onClick={() => onDelete(c.id)}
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
  )
}
