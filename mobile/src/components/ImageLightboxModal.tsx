import React, { useEffect, useMemo, useState } from 'react'
import {
  Image,
  ImageSourcePropType,
  LayoutChangeEvent,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import type { DeskRegion } from '../lib/api'
import { isValidBbox } from '../lib/deskPacing'
import { MODAL_SUPPORTED_ORIENTATIONS, useSafeInsetsSafe } from '../lib/responsive'

type ViewRotationDeg = 0 | 90 | 180 | 270

function rotateNormalizedBbox(
  bbox: [number, number, number, number],
  deg: ViewRotationDeg
): [number, number, number, number] {
  const [x1, y1, x2, y2] = bbox
  if (deg === 90) return [1 - y2, x1, 1 - y1, x2]
  if (deg === 180) return [1 - x2, 1 - y2, 1 - x1, 1 - y1]
  if (deg === 270) return [y1, 1 - x2, y2, 1 - x1]
  return bbox
}

type Props = {
  visible: boolean
  source?: ImageSourcePropType
  title?: string
  subtitle?: string
  highlightRegion?: DeskRegion | null
  highlightTone?: 'clean' | 'draft'
  onClose: () => void
}

/**
 * 沉浸式暗色原图查看器 — 用于放大核对几何图形、草稿字迹或错题原图，支持本地左/右 90° 旋转与无剧透柔光定位框，关闭时零渲染开销.
 */
const ImageLightboxModal = React.memo(function ImageLightboxModal({
  visible,
  source,
  title,
  subtitle,
  highlightRegion = null,
  highlightTone = 'clean',
  onClose,
}: Props) {
  const insets = useSafeInsetsSafe()
  const [boxSize, setBoxSize] = useState({ width: 0, height: 0 })
  const [viewRotation, setViewRotation] = useState<ViewRotationDeg>(0)
  const sourceKey =
    typeof source === 'object' && source !== null && 'uri' in source
      ? String((source as { uri?: string }).uri || '')
      : String(source ?? '')
  const [naturalSize, setNaturalSize] = useState({ key: '', width: 0, height: 0 })
  const matchedNatural =
    naturalSize.key === sourceKey && naturalSize.width > 0 && naturalSize.height > 0

  useEffect(() => {
    setViewRotation(0)
  }, [sourceKey, visible])

  const swapped = viewRotation === 90 || viewRotation === 270

  const renderRect = useMemo(() => {
    const cw = boxSize.width
    const ch = boxSize.height
    if (!cw || !ch || !matchedNatural) return { offX: 0, offY: 0, renderW: 0, renderH: 0 }
    const nw = swapped ? naturalSize.height : naturalSize.width
    const nh = swapped ? naturalSize.width : naturalSize.height
    const containerRatio = cw / ch
    const imgRatio = nw / nh
    if (imgRatio > containerRatio) {
      const renderW = cw
      const renderH = cw / imgRatio
      return { offX: 0, offY: (ch - renderH) / 2, renderW, renderH }
    }
    const renderH = ch
    const renderW = ch * imgRatio
    return { offX: (cw - renderW) / 2, offY: 0, renderW, renderH }
  }, [boxSize, matchedNatural, naturalSize.width, naturalSize.height, swapped])

  const handleStageLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout
    setBoxSize({ width, height })
  }

  const rotateBy = (delta: 90 | 270) => {
    setViewRotation((prev) => (((prev + delta) % 360) as ViewRotationDeg))
  }

  if (!visible || !source) return null

  const rawBbox = highlightRegion?.bbox
  const bbox = isValidBbox(rawBbox) ? rotateNormalizedBbox(rawBbox, viewRotation) : null
  const showHighlight = Boolean(bbox && renderRect.renderW > 0 && renderRect.renderH > 0)

  const rotatedImageStyle =
    viewRotation !== 0 && boxSize.width > 0 && boxSize.height > 0
      ? swapped
        ? {
            position: 'absolute' as const,
            width: boxSize.height,
            height: boxSize.width,
            left: (boxSize.width - boxSize.height) / 2,
            top: (boxSize.height - boxSize.width) / 2,
            transform: [{ rotate: `${viewRotation}deg` }],
          }
        : {
            width: '100%' as const,
            height: '100%' as const,
            transform: [{ rotate: `${viewRotation}deg` }],
          }
      : styles.fullImg

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={onClose}
    >
      <View
        style={[
          styles.backdrop,
          {
            paddingTop: Math.max(insets.top, 8),
            paddingBottom: Math.max(insets.bottom, 8),
            paddingLeft: insets.left,
            paddingRight: insets.right,
          },
        ]}
      >
        <View style={styles.topBar}>
          <View style={{ flex: 1, gap: 2 }}>
            {title ? <Text style={styles.title}>{title}</Text> : null}
            {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
          </View>
          <View style={styles.topActions}>
            <Pressable
              onPress={() => rotateBy(270)}
              style={({ pressed }) => [styles.rotateBtn, pressed && styles.pressed]}
              accessibilityRole="button"
              accessibilityLabel="向左旋转90度"
            >
              <Text style={styles.rotateText}>↺ 左转</Text>
            </Pressable>
            <Pressable
              onPress={() => rotateBy(90)}
              style={({ pressed }) => [
                styles.rotateBtn,
                viewRotation !== 0 && styles.rotateBtnActive,
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel="向右旋转90度"
            >
              <Text style={styles.rotateText}>
                ↻ 右转{viewRotation !== 0 ? ` ${viewRotation}°` : ''}
              </Text>
            </Pressable>
            <Pressable
              onPress={onClose}
              style={({ pressed }) => [styles.closeBtn, pressed && styles.pressed]}
              accessibilityRole="button"
            >
              <Text style={styles.closeText}>✕ 关闭</Text>
            </Pressable>
          </View>
        </View>

        <Pressable style={styles.imageStage} onPress={onClose}>
          <View style={styles.imageWrap} onLayout={handleStageLayout}>
            <Image
              source={source}
              style={rotatedImageStyle}
              resizeMode="contain"
              onLoad={(e) => {
                const s = e.nativeEvent?.source
                if (s?.width && s?.height) {
                  setNaturalSize({ key: sourceKey, width: s.width, height: s.height })
                }
              }}
            />
            {showHighlight && bbox && (
              <View
                pointerEvents="none"
                style={[
                  styles.focusBox,
                  highlightTone === 'draft' ? styles.focusBoxDraft : styles.focusBoxClean,
                  {
                    left: renderRect.offX + bbox[0] * renderRect.renderW,
                    top: renderRect.offY + bbox[1] * renderRect.renderH,
                    width: Math.max(24, (bbox[2] - bbox[0]) * renderRect.renderW),
                    height: Math.max(20, (bbox[3] - bbox[1]) * renderRect.renderH),
                  },
                ]}
              >
                {highlightRegion?.label ? (
                  <View
                    style={[
                      styles.focusTag,
                      highlightTone === 'draft' ? styles.focusTagDraft : styles.focusTagClean,
                      renderRect.offY + bbox[1] * renderRect.renderH < 28 && { top: 4 },
                    ]}
                  >
                    <Text style={styles.focusTagText} numberOfLines={1}>
                      🎯 {highlightRegion.label}
                    </Text>
                  </View>
                ) : null}
              </View>
            )}
          </View>
        </Pressable>

        <Text style={styles.footerTip}>
          {showHighlight
            ? '柔光框仅标出待核对的条件或草稿行，绝不剧透答案 · 轻点返回'
            : '轻点任意空白处返回'}
        </Text>
      </View>
    </Modal>
  )
})

export default ImageLightboxModal

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(5, 14, 12, 0.94)',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 12,
    gap: 12,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(60, 116, 101, 0.35)',
  },
  title: {
    color: '#f3f7f2',
    fontSize: 16,
    fontWeight: '700',
  },
  subtitle: {
    color: '#93b9a9',
    fontSize: 12,
  },
  topActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  rotateBtn: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#2f6556',
    backgroundColor: '#123029',
    paddingHorizontal: 11,
    paddingVertical: 8,
  },
  rotateBtnActive: {
    borderColor: '#6ee7b7',
    backgroundColor: '#19473b',
  },
  rotateText: {
    color: '#d8f3e5',
    fontSize: 13,
    fontWeight: '600',
  },
  closeBtn: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#37685b',
    backgroundColor: '#14322b',
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  closeText: {
    color: '#e6f5ed',
    fontSize: 13,
    fontWeight: '700',
  },
  imageStage: {
    flex: 1,
    padding: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  imageWrap: {
    width: '100%',
    height: '100%',
  },
  fullImg: {
    width: '100%',
    height: '100%',
  },
  focusBox: {
    position: 'absolute',
    borderRadius: 10,
    borderWidth: 2.5,
  },
  focusBoxClean: {
    borderColor: '#fcd34d',
    backgroundColor: 'rgba(252, 211, 77, 0.16)',
  },
  focusBoxDraft: {
    borderColor: '#fb923c',
    backgroundColor: 'rgba(251, 146, 60, 0.18)',
  },
  focusTag: {
    position: 'absolute',
    top: -24,
    left: 0,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    maxWidth: 220,
  },
  focusTagClean: {
    backgroundColor: 'rgba(180, 83, 9, 0.92)',
  },
  focusTagDraft: {
    backgroundColor: 'rgba(194, 65, 12, 0.92)',
  },
  focusTagText: {
    color: '#fef3c7',
    fontSize: 11,
    fontWeight: '700',
  },
  footerTip: {
    color: '#7da394',
    fontSize: 12,
    textAlign: 'center',
    paddingBottom: 14,
  },
  pressed: {
    opacity: 0.72,
    transform: [{ scale: 0.97 }],
  },
})
