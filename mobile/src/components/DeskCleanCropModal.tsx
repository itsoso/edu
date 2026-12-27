import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  GestureResponderEvent,
  Image,
  ImageSourcePropType,
  LayoutChangeEvent,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import { expandBoxToProblemCrop, NormalizedBox } from '../lib/deskPacing'
import { MODAL_SUPPORTED_ORIENTATIONS, useSafeInsetsSafe } from '../lib/responsive'

const CROP_PRESETS = [
  { key: 'compact' as const, label: '紧凑', hw: 0.18, hh: 0.12, minW: 0.36, minH: 0.24 },
  { key: 'standard' as const, label: '标准', hw: 0.25, hh: 0.17, minW: 0.48, minH: 0.34 },
  { key: 'wide' as const, label: '大题含图', hw: 0.36, hh: 0.26, minW: 0.72, minH: 0.52 },
]
type CropPresetKey = (typeof CROP_PRESETS)[number]['key']

function buildBox(cx: number, cy: number, presetKey: CropPresetKey): NormalizedBox {
  const p = CROP_PRESETS.find((it) => it.key === presetKey) ?? CROP_PRESETS[1]
  return expandBoxToProblemCrop(
    {
      x1: Math.max(0, cx - p.hw),
      y1: Math.max(0, cy - p.hh),
      x2: Math.min(1, cx + p.hw),
      y2: Math.min(1, cy + p.hh),
    },
    p.minW,
    p.minH
  )
}

type Props = {
  visible: boolean
  source?: ImageSourcePropType
  cropBusy?: boolean
  rotateBusy?: boolean
  onConfirmCrop: (box: NormalizedBox) => void
  onRotateClean?: (degrees: 90 | 270) => void
  onClose: () => void
}

/**
 * 竖屏 iPad / iPhone 通用「一页多题 · 框选单题重识」弹窗：
 * 轻点已拍原题图上的目标题目 -> 出现荧光绿选框（支持紧凑/标准/大题含图三档调节）-> 一键裁出单题重跑 T0 识题与预解。
 */
const DeskCleanCropModal = React.memo(function DeskCleanCropModal({
  visible,
  source,
  cropBusy = false,
  rotateBusy = false,
  onConfirmCrop,
  onRotateClean,
  onClose,
}: Props) {
  const insets = useSafeInsetsSafe()
  const [boxSize, setBoxSize] = useState({ width: 0, height: 0 })
  const [natSize, setNatSize] = useState({ width: 0, height: 0 })
  const [tapCenter, setTapCenter] = useState<{ cx: number; cy: number } | null>(null)
  const [preset, setPreset] = useState<CropPresetKey>('standard')

  const sourceKey =
    typeof source === 'object' && source !== null && 'uri' in source
      ? String((source as { uri?: string }).uri || '')
      : String(source ?? '')

  useEffect(() => {
    setTapCenter(null)
  }, [sourceKey, visible])

  const cropBox = useMemo(
    () => (tapCenter ? buildBox(tapCenter.cx, tapCenter.cy, preset) : null),
    [tapCenter, preset]
  )

  const renderRect = useMemo(() => {
    const bw = boxSize.width
    const bh = boxSize.height
    if (!bw || !bh) return { offX: 0, offY: 0, renderW: 0, renderH: 0 }
    const nw = natSize.width
    const nh = natSize.height
    if (!nw || !nh) return { offX: 0, offY: 0, renderW: bw, renderH: bh }
    const imgAspect = nw / nh
    const boxAspect = bw / bh
    if (imgAspect > boxAspect) {
      const renderH = bw / imgAspect
      return { offX: 0, offY: (bh - renderH) / 2, renderW: bw, renderH }
    }
    const renderW = bh * imgAspect
    return { offX: (bw - renderW) / 2, offY: 0, renderW, renderH: bh }
  }, [boxSize, natSize])

  const handleStageLayout = useCallback((e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout
    if (width > 0 && height > 0) {
      setBoxSize((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height }
      )
    }
  }, [])

  const handleTapImage = useCallback(
    (e: GestureResponderEvent) => {
      const { offX, offY, renderW, renderH } = renderRect
      if (!renderW || !renderH) return
      const nx = Math.max(0, Math.min(1, (e.nativeEvent.locationX - offX) / renderW))
      const ny = Math.max(0, Math.min(1, (e.nativeEvent.locationY - offY) / renderH))
      setTapCenter({ cx: nx, cy: ny })
    },
    [renderRect]
  )

  if (!visible || !source) return null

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
            paddingTop: Math.max(insets.top, 10),
            paddingBottom: Math.max(insets.bottom, 12),
            paddingLeft: insets.left,
            paddingRight: insets.right,
          },
        ]}
      >
        <View style={styles.topBar}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={styles.title}>✂️ 框选单题重识</Text>
            <Text style={styles.subtitle}>
              一页多题容易串题？轻点目标题目中心即可自动框出这一题
            </Text>
          </View>
          <View style={styles.topActions}>
            {onRotateClean && (
              <Pressable
                disabled={rotateBusy || cropBusy}
                onPress={() => onRotateClean(90)}
                style={({ pressed }) => [
                  styles.topBtn,
                  (rotateBusy || cropBusy) && styles.disabled,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.topBtnText}>
                  {rotateBusy ? '旋转中…' : '🔄 旋转 90°'}
                </Text>
              </Pressable>
            )}
            <Pressable
              onPress={onClose}
              style={({ pressed }) => [styles.topBtn, pressed && styles.pressed]}
            >
              <Text style={styles.topBtnText}>✕ 关闭</Text>
            </Pressable>
          </View>
        </View>

        <View style={styles.stageWrap}>
          <Pressable
            onLayout={handleStageLayout}
            onPress={handleTapImage}
            style={styles.imageBox}
          >
            <Image
              source={source}
              style={styles.img}
              resizeMode="contain"
              onLoad={(e) => {
                const s = e.nativeEvent?.source
                if (s?.width && s?.height) {
                  setNatSize({ width: s.width, height: s.height })
                }
              }}
            />
            {cropBox && renderRect.renderW > 0 && renderRect.renderH > 0 && (
              <View
                pointerEvents="none"
                style={[
                  styles.cropOverlay,
                  {
                    left: renderRect.offX + cropBox.x1 * renderRect.renderW,
                    top: renderRect.offY + cropBox.y1 * renderRect.renderH,
                    width: (cropBox.x2 - cropBox.x1) * renderRect.renderW,
                    height: (cropBox.y2 - cropBox.y1) * renderRect.renderH,
                  },
                ]}
              />
            )}
          </Pressable>
        </View>

        <View style={styles.bottomBar}>
          <View style={styles.presetRow}>
            <Text style={styles.presetLabel}>框选大小:</Text>
            {CROP_PRESETS.map((p) => {
              const active = preset === p.key
              return (
                <Pressable
                  key={p.key}
                  onPress={() => setPreset(p.key)}
                  style={[styles.presetChip, active && styles.presetChipActive]}
                >
                  <Text style={[styles.presetChipText, active && styles.presetChipTextActive]}>
                    {p.label}
                  </Text>
                </Pressable>
              )
            })}
          </View>
          <View style={styles.confirmRow}>
            {cropBox ? (
              <>
                <Pressable
                  disabled={cropBusy}
                  onPress={() => onConfirmCrop(cropBox)}
                  style={({ pressed }) => [
                    styles.primaryBtn,
                    cropBusy && styles.disabled,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.primaryBtnText}>
                    {cropBusy ? '正在裁剪并重新识题…' : '✂️ 只裁出框中这题并重识'}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={cropBusy}
                  onPress={() => setTapCenter(null)}
                  style={({ pressed }) => [styles.topBtn, pressed && styles.pressed]}
                >
                  <Text style={styles.topBtnText}>重选</Text>
                </Pressable>
              </>
            ) : (
              <Text style={styles.hintText}>
                👆 直接轻点画面里你要做的那一道题（例如第 19 题）
              </Text>
            )}
          </View>
        </View>
      </View>
    </Modal>
  )
})

export default DeskCleanCropModal

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(5, 14, 12, 0.96)',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 10,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(60, 116, 101, 0.35)',
  },
  title: { color: '#f3f7f2', fontSize: 16, fontWeight: '700' },
  subtitle: { color: '#93b9a9', fontSize: 12 },
  topActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  topBtn: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#37685b',
    backgroundColor: '#14322b',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  topBtnText: { color: '#e6f5ed', fontSize: 13, fontWeight: '600' },
  stageWrap: {
    flex: 1,
    padding: 14,
  },
  imageBox: {
    flex: 1,
    width: '100%',
    height: '100%',
    borderRadius: 16,
    overflow: 'hidden',
    backgroundColor: '#030807',
    borderWidth: 1,
    borderColor: '#244d42',
  },
  img: { width: '100%', height: '100%' },
  cropOverlay: {
    position: 'absolute',
    borderRadius: 10,
    borderWidth: 2.5,
    borderColor: '#6ee7b7',
    backgroundColor: 'rgba(110, 231, 183, 0.2)',
  },
  bottomBar: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 6,
    gap: 10,
    borderTopWidth: 1,
    borderTopColor: 'rgba(60, 116, 101, 0.35)',
  },
  presetRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  presetLabel: { color: '#8db2a2', fontSize: 12 },
  presetChip: {
    borderRadius: 9,
    borderWidth: 1,
    borderColor: '#2d5c50',
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  presetChipActive: {
    backgroundColor: '#daf1ce',
    borderColor: '#daf1ce',
  },
  presetChipText: { color: '#c4dfd2', fontSize: 12, fontWeight: '600' },
  presetChipTextActive: { color: '#11392e' },
  confirmRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  primaryBtn: {
    flex: 1,
    minHeight: 46,
    borderRadius: 14,
    backgroundColor: '#daf1ce',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  primaryBtnText: { color: '#11392e', fontSize: 14, fontWeight: '700' },
  hintText: { color: '#9fc5b5', fontSize: 13, textAlign: 'center', flex: 1, paddingVertical: 8 },
  disabled: { opacity: 0.45 },
  pressed: { opacity: 0.72 },
})
