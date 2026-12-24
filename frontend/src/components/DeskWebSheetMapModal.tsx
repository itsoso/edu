import React, { useMemo, useRef, useState } from 'react'
import type { DeskSheetItem } from '../api'

type CropPresetKey = 'compact' | 'standard' | 'wide'

const CROP_PRESETS: Array<{ key: CropPresetKey; label: string; hw: number; hh: number }> = [
  { key: 'compact', label: '紧凑', hw: 0.17, hh: 0.11 },
  { key: 'standard', label: '标准', hw: 0.24, hh: 0.17 },
  { key: 'wide', label: '大题含图', hw: 0.36, hh: 0.26 },
]

function buildSheetBox(
  cx: number,
  cy: number,
  presetKey: CropPresetKey
): [number, number, number, number] {
  const p = CROP_PRESETS.find((it) => it.key === presetKey) ?? CROP_PRESETS[1]
  const w = Math.min(0.96, p.hw * 2)
  const h = Math.min(0.96, p.hh * 2)
  let x1 = cx - w / 2
  let y1 = cy - h / 2
  if (x1 < 0) x1 = 0
  if (y1 < 0) y1 = 0
  if (x1 + w > 1) x1 = Math.max(0, 1 - w)
  if (y1 + h > 1) y1 = Math.max(0, 1 - h)
  return [
    Number(x1.toFixed(4)),
    Number(y1.toFixed(4)),
    Number(Math.min(1, x1 + w).toFixed(4)),
    Number(Math.min(1, y1 + h).toFixed(4)),
  ]
}

type Props = {
  visible: boolean
  sessionId: string
  sheetRevision: number
  items: DeskSheetItem[]
  busy?: boolean
  onClose: () => void
  onRescan: () => void
  onSelectItem: (item: DeskSheetItem) => void
  onSelectCustomBox: (bbox: [number, number, number, number]) => void
}

/**
 * Web 端整页自动切题地图弹窗：
 * - 展示整页俯拍图及 AI 自动检出的题号框（支持点框直接开题并自动裁切 T0 原题）；
 * - 支持在图片空白处轻点生成 3 档可调自定义框，一键「确认裁出这题」。
 */
export default function DeskWebSheetMapModal({
  visible,
  sessionId,
  sheetRevision,
  items,
  busy = false,
  onClose,
  onRescan,
  onSelectItem,
  onSelectCustomBox,
}: Props) {
  const imgRef = useRef<HTMLImageElement | null>(null)
  const [natSize, setNatSize] = useState({ width: 0, height: 0 })
  const [vpSize, setVpSize] = useState({ width: 0, height: 0 })
  const [tapCenter, setTapCenter] = useState<{ cx: number; cy: number } | null>(null)
  const [cropPreset, setCropPreset] = useState<CropPresetKey>('standard')

  const renderRect = useMemo(() => {
    const cw = vpSize.width
    const ch = vpSize.height
    const nw = natSize.width
    const nh = natSize.height
    if (cw <= 0 || ch <= 0 || nw <= 0 || nh <= 0) {
      return { left: 0, top: 0, width: cw, height: ch }
    }
    const scale = Math.min(cw / nw, ch / nh)
    const width = nw * scale
    const height = nh * scale
    return {
      left: (cw - width) / 2,
      top: (ch - height) / 2,
      width,
      height,
    }
  }, [vpSize, natSize])

  const customBox = useMemo(
    () => (tapCenter ? buildSheetBox(tapCenter.cx, tapCenter.cy, cropPreset) : null),
    [tapCenter, cropPreset]
  )

  if (!visible) return null

  const handleImageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (busy || natSize.width <= 0 || natSize.height <= 0 || renderRect.width <= 0 || renderRect.height <= 0) {
      return
    }
    const rect = e.currentTarget.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const cx = Math.max(0, Math.min(1, (e.clientX - rect.left - renderRect.left) / renderRect.width))
    const cy = Math.max(0, Math.min(1, (e.clientY - rect.top - renderRect.top) / renderRect.height))
    setTapCenter({ cx, cy })
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="整页自动切题地图"
    >
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-3xl border border-[#2c5e52] bg-[#102621] text-[#f3f5ec]">
        {/* 顶栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1f453c] px-5 py-3.5">
          <div>
            <h3 className="text-base font-semibold text-[#eef7f1]">
              📑 整页作业自动切题（已检出 {items.length} 题）
            </h3>
            <p className="text-xs text-[#8cb5a4]">
              点题号框或右侧卡片直接开题并自动裁切 T0 原题；也可轻点任意位置自定义框选。
            </p>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <button
              type="button"
              disabled={busy}
              onClick={onRescan}
              className="rounded-xl border border-[#2f6255] px-3 py-1.5 text-[#cde8da] hover:bg-[#194037] disabled:opacity-50"
            >
              {busy ? '识题中…' : '🔄 重新切题'}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[#2c544b] px-3 py-1.5 text-[#b5d0c4] hover:bg-[#173932]"
            >
              关闭
            </button>
          </div>
        </div>

        {/* 主体: 左侧交互整页图 + 右侧题目切换列表 */}
        <div className="grid flex-1 gap-4 overflow-y-auto p-5 lg:grid-cols-5">
          <div className="space-y-3 lg:col-span-3">
            <div
              onClick={handleImageClick}
              className="relative mx-auto flex min-h-[260px] cursor-crosshair items-center justify-center overflow-hidden rounded-2xl border border-[#2a544b] bg-black/50"
            >
              <img
                ref={imgRef}
                src={`/api/desk/sessions/${sessionId}/sheet-frame?rev=${sheetRevision}`}
                alt="整页试卷俯拍"
                className="max-h-[60vh] w-full object-contain select-none"
                onLoad={(e) => {
                  const el = e.currentTarget
                  setNatSize({ width: el.naturalWidth || 0, height: el.naturalHeight || 0 })
                  const r = el.getBoundingClientRect()
                  setVpSize({ width: r.width, height: r.height })
                }}
              />

              {/* AI 检出的题号框 */}
              {renderRect.width > 0 &&
                items.map((it, idx) => {
                  const b = it.sheet_bbox
                  if (!b || b.length !== 4) return null
                  const done = it.status === 'done'
                  const parked = it.status === 'parked'
                  return (
                    <button
                      key={it.id}
                      type="button"
                      disabled={busy}
                      onClick={(e) => {
                        e.stopPropagation()
                        onSelectItem(it)
                      }}
                      style={{
                        left: `${renderRect.left + b[0] * renderRect.width}px`,
                        top: `${renderRect.top + b[1] * renderRect.height}px`,
                        width: `${Math.max(24, (b[2] - b[0]) * renderRect.width)}px`,
                        height: `${Math.max(22, (b[3] - b[1]) * renderRect.height)}px`,
                      }}
                      className={`absolute rounded-lg border-2 text-left transition ${
                        done
                          ? 'border-slate-400/70 bg-slate-500/15'
                          : parked
                            ? 'border-amber-400 bg-amber-300/15'
                            : 'border-emerald-300 bg-emerald-300/15 hover:bg-emerald-300/25'
                      }`}
                    >
                      <span
                        className={`inline-block rounded-br-md px-1.5 py-0.5 text-[10px] font-bold ${
                          done
                            ? 'bg-slate-600 text-slate-100'
                            : parked
                              ? 'bg-amber-400 text-[#1c1a0e]'
                              : 'bg-[#daf1ce] text-[#11392e]'
                        }`}
                      >
                        {done ? '✓ ' : ''}
                        {it.label || `题${idx + 1}`}
                      </span>
                    </button>
                  )
                })}

              {/* 自定义轻点裁切框 */}
              {customBox && renderRect.width > 0 && (
                <div
                  style={{
                    left: `${renderRect.left + customBox[0] * renderRect.width}px`,
                    top: `${renderRect.top + customBox[1] * renderRect.height}px`,
                    width: `${(customBox[2] - customBox[0]) * renderRect.width}px`,
                    height: `${(customBox[3] - customBox[1]) * renderRect.height}px`,
                  }}
                  className="pointer-events-none absolute rounded-lg border-2 border-dashed border-[#a7f3d0] bg-[#a7f3d0]/15"
                />
              )}
            </div>

            {customBox && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#2f6255] bg-[#13322b] px-3.5 py-2.5 text-xs">
                <div className="flex items-center gap-1.5">
                  <span className="text-[#9dc2b3]">框大小：</span>
                  {CROP_PRESETS.map((p) => (
                    <button
                      key={p.key}
                      type="button"
                      onClick={() => setCropPreset(p.key)}
                      className={`rounded-lg px-2.5 py-1 transition ${
                        cropPreset === p.key
                          ? 'bg-[#daf1ce] font-semibold text-[#11392e]'
                          : 'border border-[#2f6255] text-[#cde6d8]'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setTapCenter(null)}
                    className="rounded-lg px-2 py-1 text-[#9ec2b2] hover:underline"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onSelectCustomBox(customBox)}
                    className="rounded-xl bg-[#daf1ce] px-3.5 py-1.5 font-semibold text-[#11392e] disabled:opacity-50"
                  >
                    确认裁出这题
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* 右侧题目列表 */}
          <div className="space-y-2.5 lg:col-span-2">
            <div className="text-xs font-semibold text-[#9ecdb9]">本页题目清单</div>
            {items.length === 0 ? (
              <div className="rounded-2xl border border-[#244a41] bg-[#0d211d] p-4 text-xs text-[#9cbcb0] leading-relaxed">
                暂未自动检出题号框，你可以点击左侧图片任意题目位置，手动框选并点击「确认裁出这题」。
              </div>
            ) : (
              <div className="space-y-2">
                {items.map((it) => {
                  const done = it.status === 'done'
                  const parked = it.status === 'parked'
                  return (
                    <button
                      key={it.id}
                      type="button"
                      disabled={busy}
                      onClick={() => onSelectItem(it)}
                      className="flex w-full items-start justify-between gap-2 rounded-2xl border border-[#244f44] bg-[#0d211d] p-3 text-left transition hover:border-[#4d937e] hover:bg-[#13322b] disabled:opacity-50"
                    >
                      <div className="space-y-0.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          <span className="font-semibold text-[#eef7f1]">{it.label}</span>
                          {it.subject === '科学' && (
                            <span className="rounded bg-[#1a435a] px-1.5 py-0.5 text-[10px] text-[#c7e6f5]">
                              科学
                            </span>
                          )}
                          {it.topic_tag && (
                            <span className="rounded bg-[#193f36] px-1.5 py-0.5 text-[10px] text-[#a9d1be]">
                              {it.topic_tag}
                            </span>
                          )}
                        </div>
                        <div className="truncate text-xs text-[#a5c5b8]">{it.title}</div>
                      </div>
                      <span
                        className={`shrink-0 rounded-lg px-2 py-0.5 text-[10px] font-semibold ${
                          done
                            ? 'bg-slate-700 text-slate-200'
                            : parked
                              ? 'bg-amber-950/70 text-amber-200'
                              : 'bg-[#1b4a3d] text-[#c5f0d8]'
                        }`}
                      >
                        {done ? '已完成' : parked ? '已留记号' : '去做 →'}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
