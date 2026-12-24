import { useEffect, useState } from 'react'
import type { DeskMicroBoard, DeskMicroBoardElement } from '../api'
import MathText from './MathText'

type Props = {
  board: DeskMicroBoard
  onSpeakCaption?: (caption: string) => void
}

function strokeForTone(tone?: 'base' | 'focus' | 'highlight'): string {
  if (tone === 'focus') return '#fcd34d'
  if (tone === 'highlight') return '#6ee7b7'
  return '#9ec2b2'
}

function fillForTone(tone?: 'base' | 'focus' | 'highlight'): string {
  if (tone === 'focus') return 'rgba(252, 211, 77, 0.16)'
  if (tone === 'highlight') return 'rgba(110, 231, 183, 0.18)'
  return 'rgba(158, 194, 178, 0.08)'
}

function renderSvgElement(el: DeskMicroBoardElement, key: string, activeStep: boolean) {
  const stroke = strokeForTone(el.tone)
  const opacity = activeStep ? 1 : 0.62
  const dash = el.dashed ? '5,4' : undefined
  const width = el.tone === 'focus' || el.tone === 'highlight' ? 2.4 : 1.7

  if (el.type === 'line') {
    return (
      <line
        key={key}
        x1={el.x1}
        y1={el.y1}
        x2={el.x2}
        y2={el.y2}
        stroke={stroke}
        strokeWidth={width}
        strokeDasharray={dash}
        strokeOpacity={opacity}
        strokeLinecap="round"
      />
    )
  }
  if (el.type === 'circle') {
    return (
      <circle
        key={key}
        cx={el.cx}
        cy={el.cy}
        r={el.r}
        stroke={stroke}
        strokeWidth={width}
        strokeDasharray={dash}
        strokeOpacity={opacity}
        fill={el.tone === 'highlight' ? fillForTone(el.tone) : 'none'}
      />
    )
  }
  if (el.type === 'polygon') {
    return (
      <polygon
        key={key}
        points={el.points}
        stroke={stroke}
        strokeWidth={width}
        strokeOpacity={opacity}
        fill={fillForTone(el.tone)}
      />
    )
  }
  if (el.type === 'curve') {
    return (
      <path
        key={key}
        d={el.d}
        stroke={stroke}
        strokeWidth={width}
        strokeDasharray={dash}
        strokeOpacity={opacity}
        fill="none"
        strokeLinecap="round"
      />
    )
  }
  if (el.type === 'point') {
    return (
      <g key={key}>
        <circle cx={el.cx} cy={el.cy} r={3.4} fill={stroke} fillOpacity={opacity} />
        {el.label ? (
          <text
            x={Math.min(228, el.cx + 6)}
            y={Math.max(14, el.cy - 6)}
            fill={stroke}
            fontSize={11}
            fontWeight={700}
          >
            {el.label}
          </text>
        ) : null}
      </g>
    )
  }
  return null
}

/**
 * Web 端动态示意微板书 — 仅渲染几何/函数辅助线方向的非剧透分步草图.
 */
export default function DeskWebMicroBoard({ board, onSpeakCaption }: Props) {
  const steps = board.steps || []
  const boardKey = `${board.title || ''}|${JSON.stringify(steps)}`
  const [stepIdx, setStepIdx] = useState(0)

  useEffect(() => {
    setStepIdx(0)
  }, [boardKey])

  if (steps.length === 0) return null

  const safeIdx = Math.min(stepIdx, steps.length - 1)
  const currentStep = steps[safeIdx]

  const handleStepTo = (nextIdx: number) => {
    setStepIdx(nextIdx)
    const cap = steps[nextIdx]?.caption
    if (cap && onSpeakCaption) onSpeakCaption(cap)
  }

  return (
    <div className="mx-auto mt-3 w-full max-w-md rounded-2xl border border-[#2c5d51] bg-[#0e241f] p-4 text-left space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-semibold text-[#e6f5ed]">
          📐 动态示意微板书 · {board.title}
        </span>
        <span className="rounded-md bg-[#183e35] px-2 py-0.5 text-[11px] text-[#9ecdb9]">
          第 {safeIdx + 1}/{steps.length} 步
        </span>
      </div>

      <div className="flex items-center justify-center rounded-xl border border-[#1f483e] bg-[#0a1b17] p-2">
        <svg
          viewBox={board.viewBox || '0 0 240 160'}
          className="h-auto w-full max-w-[340px]"
          role="img"
          aria-label={board.title}
        >
          {steps.slice(0, safeIdx + 1).map((st, sIdx) =>
            st.elements.map((el, eIdx) =>
              renderSvgElement(el, `s${sIdx}_e${eIdx}`, sIdx === safeIdx)
            )
          )}
        </svg>
      </div>

      <div className="text-sm leading-relaxed text-[#e9f5ee]">
        <MathText text={currentStep.caption} />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex flex-wrap gap-1.5">
          {steps.map((_, idx) => (
            <button
              key={idx}
              type="button"
              onClick={() => handleStepTo(idx)}
              className={`rounded-xl px-2.5 py-1 text-xs font-medium transition ${
                idx === safeIdx
                  ? 'bg-[#daf1ce] text-[#11392e]'
                  : 'border border-[#2b584d] text-[#a9cbbd] hover:bg-[#173c33]'
              }`}
            >
              第 {idx + 1} 步
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5">
          {onSpeakCaption && (
            <button
              type="button"
              onClick={() => onSpeakCaption(currentStep.caption)}
              className="rounded-xl border border-[#2f6255] px-2.5 py-1 text-xs text-[#c7e6d5] hover:bg-[#183f35]"
            >
              🔊 朗读本步
            </button>
          )}
          {steps.length > 1 && (
            <button
              type="button"
              onClick={() => handleStepTo((safeIdx + 1) % steps.length)}
              className="rounded-xl bg-[#215749] px-3 py-1 text-xs font-semibold text-[#eefbf3] hover:bg-[#2a6c5b]"
            >
              下一步 →
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
