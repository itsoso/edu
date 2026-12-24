import React, { useEffect, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import Svg, { Circle, Line, Path, Polygon, Text as SvgText } from 'react-native-svg'
import type { DeskMicroBoard, DeskMicroBoardElement } from '../lib/api'
import { useResponsive } from '../lib/responsive'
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
      <Line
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
      <Circle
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
      <Polygon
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
      <Path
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
      <React.Fragment key={key}>
        <Circle cx={el.cx} cy={el.cy} r={3.4} fill={stroke} fillOpacity={opacity} />
        {el.label ? (
          <SvgText
            x={Math.min(228, el.cx + 6)}
            y={Math.max(14, el.cy - 6)}
            fill={stroke}
            fontSize={11}
            fontWeight="700"
          >
            {el.label}
          </SvgText>
        ) : null}
      </React.Fragment>
    )
  }
  return null
}

/**
 * SVG 动态分步微板书（React.memo）— 仅渲染几何/函数辅助线方向的非剧透分步草图，支持逐步叠加与轻语音同步。
 */
const DeskMicroBoardCard = React.memo(function DeskMicroBoardCard({
  board,
  onSpeakCaption,
}: Props) {
  const { usableWidth } = useResponsive()
  const steps = board.steps || []
  const boardKey = `${board.title || ''}|${steps.map((s) => s.caption).join('|')}`
  const [stepIdx, setStepIdx] = useState(0)

  useEffect(() => {
    setStepIdx(0)
  }, [boardKey])

  if (steps.length === 0) return null

  const safeIdx = Math.min(stepIdx, steps.length - 1)
  const currentStep = steps[safeIdx]
  const svgW = Math.max(220, Math.min(360, Math.round(usableWidth - 76)))
  const svgH = Math.round((svgW * 160) / 240)

  const handleStepTo = (nextIdx: number) => {
    setStepIdx(nextIdx)
    const cap = steps[nextIdx]?.caption
    if (cap && onSpeakCaption) {
      onSpeakCaption(cap)
    }
  }

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <Text style={styles.title}>📐 动态示意微板书 · {board.title}</Text>
        <Text style={styles.badge}>
          第 {safeIdx + 1}/{steps.length} 步
        </Text>
      </View>

      <View style={styles.canvasWrap}>
        <Svg width={svgW} height={svgH} viewBox={board.viewBox || '0 0 240 160'}>
          {steps.slice(0, safeIdx + 1).map((st, sIdx) =>
            st.elements.map((el, eIdx) =>
              renderSvgElement(el, `s${sIdx}_e${eIdx}`, sIdx === safeIdx)
            )
          )}
        </Svg>
      </View>

      <MathText text={currentStep.caption} style={styles.caption} />

      <View style={styles.controls}>
        <View style={styles.stepTabs}>
          {steps.map((_, idx) => (
            <Pressable
              key={idx}
              onPress={() => handleStepTo(idx)}
              style={({ pressed }) => [
                styles.stepChip,
                idx === safeIdx && styles.stepChipActive,
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
            >
              <Text style={[styles.stepChipText, idx === safeIdx && styles.stepChipTextActive]}>
                第 {idx + 1} 步
              </Text>
            </Pressable>
          ))}
        </View>
        {steps.length > 1 && (
          <Pressable
            onPress={() => handleStepTo((safeIdx + 1) % steps.length)}
            style={({ pressed }) => [styles.nextBtn, pressed && styles.pressed]}
            accessibilityRole="button"
          >
            <Text style={styles.nextBtnText}>
              {safeIdx + 1 >= steps.length ? '↺ 重看第 1 步' : '▶ 看下一步'}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  )
})

export default DeskMicroBoardCard

const styles = StyleSheet.create({
  card: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: '#0b1d19',
    borderColor: '#2d5c4e',
    borderWidth: 1,
    borderRadius: 16,
    padding: 12,
    gap: 8,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  title: {
    color: '#d9f2e4',
    fontSize: 12,
    fontWeight: '700',
    flex: 1,
  },
  badge: {
    color: '#fcd34d',
    fontSize: 11,
    fontWeight: '700',
    backgroundColor: 'rgba(180, 122, 31, 0.25)',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 8,
  },
  canvasWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#071411',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#1a3a32',
    paddingVertical: 6,
  },
  caption: {
    color: '#eef8f2',
    fontSize: 13,
    lineHeight: 19,
    textAlign: 'center',
  },
  controls: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  stepTabs: {
    flexDirection: 'row',
    gap: 6,
  },
  stepChip: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#264d43',
    backgroundColor: '#112923',
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  stepChipActive: {
    backgroundColor: '#245b4b',
    borderColor: '#58b396',
  },
  stepChipText: {
    color: '#8db2a4',
    fontSize: 11,
    fontWeight: '600',
  },
  stepChipTextActive: {
    color: '#eefaf3',
  },
  nextBtn: {
    backgroundColor: '#daf1ce',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  nextBtnText: {
    color: '#10372c',
    fontSize: 11,
    fontWeight: '700',
  },
  pressed: {
    opacity: 0.72,
    transform: [{ scale: 0.98 }],
  },
})
