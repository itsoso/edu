import React, { useMemo, useState } from 'react'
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
 * 沉浸式暗色原图查看器 — 用于放大核对几何图形、草稿字迹或错题原图，支持无剧透柔光定位框，关闭时零渲染开销.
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
  const sourceKey =
    typeof source === 'object' && source !== null && 'uri' in source
      ? String((source as { uri?: string }).uri || '')
      : String(source ?? '')
  const [naturalSize, setNaturalSize] = useState({ key: '', width: 0, height: 0 })
  const matchedNatural =
    naturalSize.key === sourceKey && naturalSize.width > 0 && naturalSize.height > 0

  const renderRect = useMemo(() => {
    const cw = boxSize.width
    const ch = boxSize.height
    if (!cw || !ch || !matchedNatural) return { offX: 0, offY: 0, renderW: 0, renderH: 0 }
    const nw = naturalSize.width
    const nh = naturalSize.height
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
  }, [boxSize, matchedNatural, naturalSize.width, naturalSize.height])

  const handleStageLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout
    setBoxSize({ width, height })
  }

  if (!visible || !source) return null

  const bbox = highlightRegion?.bbox
  const showHighlight = Boolean(
    isValidBbox(bbox) && renderRect.renderW > 0 && renderRect.renderH > 0
  )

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
          <Pressable
            onPress={onClose}
            style={({ pressed }) => [styles.closeBtn, pressed && styles.pressed]}
            accessibilityRole="button"
          >
            <Text style={styles.closeText}>✕ 关闭</Text>
          </Pressable>
        </View>

        <Pressable style={styles.imageStage} onPress={onClose}>
          <View style={styles.imageWrap} onLayout={handleStageLayout}>
            <Image
              source={source}
              style={styles.fullImg}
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
