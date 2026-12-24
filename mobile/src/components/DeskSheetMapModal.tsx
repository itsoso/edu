import React, { useMemo, useState } from 'react'
import {
  GestureResponderEvent,
  Image,
  ImageSourcePropType,
  LayoutChangeEvent,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import type { DeskSheetItem } from '../lib/api'
import { expandBoxToProblemCrop, isValidBbox } from '../lib/deskPacing'
import { MODAL_SUPPORTED_ORIENTATIONS, useSafeInsetsSafe } from '../lib/responsive'

type Props = {
  visible: boolean
  imageSource?: ImageSourcePropType
  items: DeskSheetItem[]
  busy?: boolean
  onClose: () => void
  onSelectItem: (item: DeskSheetItem) => void
  onSelectCustomBox: (bbox: [number, number, number, number]) => void
}

const SHEET_CROP_PRESETS = [
  { key: 'compact' as const, label: '紧凑', minW: 0.42, minH: 0.22 },
  { key: 'standard' as const, label: '标准', minW: 0.56, minH: 0.28 },
  { key: 'wide' as const, label: '大题含图', minW: 0.82, minH: 0.46 },
]
type SheetCropPresetKey = (typeof SHEET_CROP_PRESETS)[number]['key']

/**
 * 整页试卷可视题框地图（React.memo + 适配 iPhone Duo / iPad Pro 四边非对称安全区）：
 * - 在四点拉直后的 2200px 整页试卷上叠加可点击的编号题框；
 * - 轻点任意题框直接自动裁剪该题为 T0 干净原题并启动后台预解；
 * - 若有遗漏题目，切到「手动点选任意题」轻点纸面对应位置即可实时预览荧光绿选框，支持紧凑/标准/大题含图三档速调再确认裁剪。
 */
const DeskSheetMapModal = React.memo(function DeskSheetMapModal({
  visible,
  imageSource,
  items,
  busy = false,
  onClose,
  onSelectItem,
  onSelectCustomBox,
}: Props) {
  const insets = useSafeInsetsSafe()
  const [manualTapMode, setManualTapMode] = useState(false)
  const [manualCenter, setManualCenter] = useState<{ nx: number; ny: number } | null>(null)
  const [cropPreset, setCropPreset] = useState<SheetCropPresetKey>('standard')
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 })
  const sourceKey =
    typeof imageSource === 'object' && imageSource !== null && 'uri' in imageSource
      ? String((imageSource as { uri?: string }).uri || '')
      : String(imageSource ?? '')
  const [naturalSize, setNaturalSize] = useState({ key: '', width: 0, height: 0 })
  const matchedNatural =
    naturalSize.key === sourceKey && naturalSize.width > 0 && naturalSize.height > 0

  const renderRect = useMemo(() => {
    const cw = stageSize.width
    const ch = stageSize.height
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
  }, [stageSize, matchedNatural, naturalSize.width, naturalSize.height])

  const manualPreviewBox = useMemo(() => {
    if (!manualTapMode || !manualCenter) return null
    const p = SHEET_CROP_PRESETS.find((it) => it.key === cropPreset) ?? SHEET_CROP_PRESETS[1]
    return expandBoxToProblemCrop(
      {
        x1: Math.max(0, manualCenter.nx - 0.12),
        y1: Math.max(0, manualCenter.ny - 0.08),
        x2: Math.min(1, manualCenter.nx + 0.12),
        y2: Math.min(1, manualCenter.ny + 0.08),
      },
      p.minW,
      p.minH
    )
  }, [manualTapMode, manualCenter, cropPreset])

  if (!visible) return null

  const handleStageLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout
    setStageSize({ width, height })
  }

  const handleManualTap = (e: GestureResponderEvent) => {
    if (!manualTapMode || busy || renderRect.renderW <= 0 || renderRect.renderH <= 0) return
    const { locationX, locationY } = e.nativeEvent
    const nx = (locationX - renderRect.offX) / renderRect.renderW
    const ny = (locationY - renderRect.offY) / renderRect.renderH
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return
    setManualCenter({ nx, ny })
  }

  const handleConfirmManualCrop = () => {
    if (!manualPreviewBox || busy) return
    const chosen: [number, number, number, number] = [
      manualPreviewBox.x1,
      manualPreviewBox.y1,
      manualPreviewBox.x2,
      manualPreviewBox.y2,
    ]
    setManualCenter(null)
    setManualTapMode(false)
    onSelectCustomBox(chosen)
  }

  return (
    <Modal
      visible
      animationType="slide"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={onClose}
    >
      <View
        style={[
          styles.root,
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
            <Text style={styles.title}>🗺️ 整页试卷题框地图（点哪题切哪题）</Text>
            <Text style={styles.sub}>
              {!matchedNatural
                ? '正在加载高清整页底图，请稍候…'
                : manualTapMode
                  ? '轻点试卷上任意未标出的题目中心，自动扩框裁成原题'
                  : `已识别 ${items.length} 道题框 · 轻点题框即可免重拍自动裁出高清原题`}
            </Text>
          </View>
          <Pressable
            disabled={!matchedNatural}
            onPress={() => {
              setManualTapMode((v) => {
                if (v) setManualCenter(null)
                return !v
              })
            }}
            style={({ pressed }) => [
              styles.modeBtn,
              manualTapMode && styles.modeBtnActive,
              !matchedNatural && { opacity: 0.45 },
              pressed && styles.pressed,
            ]}
          >
            <Text style={[styles.modeBtnText, manualTapMode && styles.modeBtnTextActive]}>
              {manualTapMode ? '✓ 正在手动点选' : '👆 点选遗漏题'}
            </Text>
          </Pressable>
          <Pressable
            onPress={onClose}
            style={({ pressed }) => [styles.closeBtn, pressed && styles.pressed]}
            accessibilityRole="button"
          >
            <Text style={styles.closeBtnText}>收起</Text>
          </Pressable>
        </View>

        <View style={styles.stageWrap}>
          {imageSource ? (
            <Pressable
              style={styles.stageInner}
              onLayout={handleStageLayout}
              onPress={handleManualTap}
            >
              <Image
                source={imageSource}
                style={styles.sheetImg}
                resizeMode="contain"
                onLoad={(e) => {
                  const s = e.nativeEvent?.source
                  if (s?.width && s?.height) {
                    setNaturalSize({ key: sourceKey, width: s.width, height: s.height })
                  }
                }}
              />
              {manualPreviewBox && renderRect.renderW > 0 && renderRect.renderH > 0 && (
                <View
                  pointerEvents="none"
                  style={[
                    styles.manualCropBox,
                    {
                      left: renderRect.offX + manualPreviewBox.x1 * renderRect.renderW,
                      top: renderRect.offY + manualPreviewBox.y1 * renderRect.renderH,
                      width: (manualPreviewBox.x2 - manualPreviewBox.x1) * renderRect.renderW,
                      height: (manualPreviewBox.y2 - manualPreviewBox.y1) * renderRect.renderH,
                    },
                  ]}
                />
              )}
              {!manualTapMode &&
                renderRect.renderW > 0 &&
                renderRect.renderH > 0 &&
                items.map((it) => {
                  if (!isValidBbox(it.sheet_bbox)) return null
                  const [x1, y1, x2, y2] = it.sheet_bbox
                  const isDone = it.status === 'done'
                  const isParked = it.status === 'parked'
                  const isHard = it.kind === 'hard'
                  return (
                    <Pressable
                      key={it.id}
                      disabled={busy}
                      onPress={() => onSelectItem(it)}
                      style={({ pressed }) => [
                        styles.bboxOverlay,
                        isDone
                          ? styles.bboxDone
                          : isParked
                            ? styles.bboxParked
                            : isHard
                              ? styles.bboxHard
                              : styles.bboxBase,
                        {
                          left: renderRect.offX + x1 * renderRect.renderW,
                          top: renderRect.offY + y1 * renderRect.renderH,
                          width: Math.max(44, (x2 - x1) * renderRect.renderW),
                          height: Math.max(30, (y2 - y1) * renderRect.renderH),
                        },
                        pressed && { opacity: 0.72 },
                      ]}
                    >
                      <View
                        style={[
                          styles.bboxTag,
                          isDone
                            ? styles.bboxTagDone
                            : isHard
                              ? styles.bboxTagHard
                              : styles.bboxTagBase,
                        ]}
                      >
                        <Text style={styles.bboxTagText} numberOfLines={1}>
                          {isDone ? '✓ ' : isParked ? '🔖 ' : it.subject === '科学' ? '🔬 ' : ''}
                          {it.label}
                        </Text>
                      </View>
                    </Pressable>
                  )
                })}
            </Pressable>
          ) : (
            <View style={styles.emptyWrap}>
              <Text style={styles.emptyText}>整页底图加载中或已清理，请重新俯拍整页。</Text>
            </View>
          )}
        </View>

        {/* 手动点选预览确认条（支持三档尺寸速调后再裁剪，避免切掉配图） */}
        {manualPreviewBox && (
          <View style={styles.manualConfirmBar}>
            <Pressable
              disabled={busy}
              onPress={handleConfirmManualCrop}
              style={({ pressed }) => [
                styles.confirmCropBtn,
                busy && { opacity: 0.45 },
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.confirmCropBtnText}>✂️ 确认裁出这题</Text>
            </Pressable>
            {SHEET_CROP_PRESETS.map((p) => {
              const active = cropPreset === p.key
              return (
                <Pressable
                  key={p.key}
                  onPress={() => setCropPreset(p.key)}
                  style={[styles.presetChip, active && styles.presetChipActive]}
                >
                  <Text style={[styles.presetChipText, active && styles.presetChipTextActive]}>
                    {p.label}
                  </Text>
                </Pressable>
              )
            })}
            <Pressable
              onPress={() => setManualCenter(null)}
              style={({ pressed }) => [styles.cancelChip, pressed && styles.pressed]}
            >
              <Text style={styles.cancelChipText}>✕ 重选</Text>
            </Pressable>
          </View>
        )}

        {/* 底部快捷题号条（小屏或折叠外屏单手也能秒点切题） */}
        {items.length > 0 && (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.chipStrip}
            contentContainerStyle={styles.chipStripInner}
          >
            {items.map((it) => {
              const isDone = it.status === 'done'
              const isParked = it.status === 'parked'
              return (
                <Pressable
                  key={it.id}
                  disabled={busy}
                  onPress={() => onSelectItem(it)}
                  style={({ pressed }) => [
                    styles.itemChip,
                    it.kind === 'hard' && styles.itemChipHard,
                    (isDone || isParked) && styles.itemChipDone,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.itemChipText}>
                    {isDone ? '✓ ' : isParked ? '🔖 ' : ''}
                    {it.label} · {it.est_min}m
                  </Text>
                </Pressable>
              )
            })}
          </ScrollView>
        )}
      </View>
    </Modal>
  )
})

export default DeskSheetMapModal

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#071512',
  },
  topBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#1a3a32',
  },
  title: {
    color: '#eff9f2',
    fontSize: 15,
    fontWeight: '700',
  },
  sub: {
    color: '#8db2a4',
    fontSize: 12,
  },
  modeBtn: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#367563',
    backgroundColor: '#12322a',
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  modeBtnActive: {
    backgroundColor: '#daf1ce',
    borderColor: '#b7e5af',
  },
  modeBtnText: {
    color: '#d9f2e4',
    fontSize: 12,
    fontWeight: '700',
  },
  modeBtnTextActive: {
    color: '#10372c',
  },
  closeBtn: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#2d574c',
    backgroundColor: '#102822',
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  closeBtnText: {
    color: '#cce4d8',
    fontSize: 12,
    fontWeight: '600',
  },
  stageWrap: {
    flex: 1,
    padding: 12,
  },
  stageInner: {
    flex: 1,
    width: '100%',
    height: '100%',
    backgroundColor: '#040d0b',
    borderRadius: 14,
    overflow: 'hidden',
  },
  sheetImg: {
    width: '100%',
    height: '100%',
  },
  bboxOverlay: {
    position: 'absolute',
    borderRadius: 10,
    borderWidth: 2,
    padding: 4,
    justifyContent: 'flex-start',
    alignItems: 'flex-start',
  },
  bboxHard: {
    borderColor: '#fbbf24',
    backgroundColor: 'rgba(251, 191, 36, 0.14)',
  },
  bboxBase: {
    borderColor: '#34d399',
    backgroundColor: 'rgba(52, 211, 153, 0.14)',
  },
  bboxDone: {
    borderColor: '#6ee7b7',
    backgroundColor: 'rgba(16, 185, 129, 0.24)',
    opacity: 0.72,
  },
  bboxParked: {
    borderColor: '#f59e0b',
    backgroundColor: 'rgba(180, 83, 9, 0.22)',
    opacity: 0.78,
  },
  bboxTag: {
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    maxWidth: '100%',
  },
  bboxTagHard: {
    backgroundColor: 'rgba(180, 83, 9, 0.92)',
  },
  bboxTagBase: {
    backgroundColor: 'rgba(16, 98, 74, 0.92)',
  },
  bboxTagDone: {
    backgroundColor: 'rgba(6, 78, 59, 0.92)',
  },
  bboxTagText: {
    color: '#f8fafc',
    fontSize: 11,
    fontWeight: '700',
  },
  emptyWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  emptyText: {
    color: '#88aa9c',
    fontSize: 13,
    textAlign: 'center',
  },
  chipStrip: {
    flexGrow: 0,
    borderTopWidth: 1,
    borderTopColor: '#1a3a32',
    backgroundColor: '#0c1f1b',
  },
  chipStripInner: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
  },
  itemChip: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#2d6656',
    backgroundColor: '#13352c',
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  itemChipHard: {
    borderColor: '#b47a1f',
    backgroundColor: '#3a2811',
  },
  itemChipDone: {
    opacity: 0.6,
  },
  itemChipText: {
    color: '#eef9f2',
    fontSize: 12,
    fontWeight: '700',
  },
  manualCropBox: {
    position: 'absolute',
    zIndex: 5,
    borderRadius: 12,
    borderWidth: 2,
    borderColor: '#6ee7b7',
    backgroundColor: 'rgba(110, 231, 183, 0.2)',
  },
  manualConfirmBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: '#255a4c',
    backgroundColor: '#0e2822',
  },
  confirmCropBtn: {
    borderRadius: 10,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 13,
    paddingVertical: 8,
  },
  confirmCropBtnText: {
    color: '#11392e',
    fontSize: 12,
    fontWeight: '800',
  },
  presetChip: {
    borderRadius: 9,
    borderWidth: 1,
    borderColor: '#2c5f52',
    backgroundColor: '#12312a',
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  presetChipActive: {
    borderColor: '#daf1ce',
    backgroundColor: '#daf1ce',
  },
  presetChipText: {
    color: '#c7e3d6',
    fontSize: 12,
    fontWeight: '600',
  },
  presetChipTextActive: {
    color: '#11392e',
    fontWeight: '700',
  },
  cancelChip: {
    borderRadius: 9,
    borderWidth: 1,
    borderColor: '#2a544b',
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  cancelChipText: {
    color: '#a8c6ba',
    fontSize: 12,
    fontWeight: '600',
  },
  pressed: {
    opacity: 0.72,
    transform: [{ scale: 0.98 }],
  },
})
