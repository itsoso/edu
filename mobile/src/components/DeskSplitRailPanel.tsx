import React, { useCallback, useMemo, useState } from 'react'
import {
  Image,
  ImageSourcePropType,
  LayoutChangeEvent,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import type {
  DeskCameraSettings,
  DeskProblemState,
  DeskRegion,
  DeskSessionState,
} from '../lib/api'
import {
  DESK_EXPOSURE_LABELS,
  nextDeskExposure,
  normalizeDeskExposure,
} from '../lib/deskDeviceRole'
import { isValidBbox } from '../lib/deskPacing'
import DeskLiveCameraView from './DeskLiveCameraView'
import {
  DeskLastCheckSummary,
  MobileTranslateCropRequest,
} from './DeskTranslatePanel'
import MathText from './MathText'

export type RailTabKey = 'clean' | 'draft' | 'preview' | 'extract'
export type RailFocusBox = { x1: number; y1: number; x2: number; y2: number }

type Props = {
  problem: DeskProblemState
  session: DeskSessionState
  authToken?: string | null
  railTab: RailTabKey
  cleanImgSource?: ImageSourcePropType
  draftImgSource?: ImageSourcePropType
  previewImgSource?: ImageSourcePropType
  cleanHighlight?: DeskRegion | null
  draftHighlight?: DeskRegion | null
  railFocusBox: RailFocusBox | null
  cropBusy: boolean
  rotateCleanBusy?: boolean
  hintLoading: boolean
  remoteShutterBusy: boolean
  hintsUsed: number
  maxHints: number
  onChangeRailTab: (tab: RailTabKey) => void
  onChangeRailFocusBox: (box: RailFocusBox | null) => void
  onOpenLightbox: (
    source: ImageSourcePropType,
    title: string,
    subtitle?: string,
    highlightRegion?: DeskRegion | null,
    highlightTone?: 'clean' | 'draft'
  ) => void
  onCropCleanProblem: () => void
  onRotateCleanProblem?: (degrees: 90 | 270) => void
  onRequestFocusedHint: (box: RailFocusBox) => void
  onCapturePreview: () => void
  onCaptureClean?: () => void
  onCaptureCleanCropped?: (box: RailFocusBox) => void
  onUpdateCameraSettings: (
    patch: Partial<DeskCameraSettings>,
    triggerPreview?: boolean
  ) => void
  onOpenErrorBook?: () => void
  onMistakeSaved?: (mistakeId: number) => void
  onCheckCompleted?: (summary: DeskLastCheckSummary) => void
  onRedoMistake?: (mistakeId: number, subject?: string) => void
  onPracticeMistake?: (mistakeId: number) => void
  userId?: string | number | null
  externalPanelRequest?: MobileTranslateCropRequest | null
}

/**
 * 右侧常驻参考与远程机位侧栏（iPad Pro 横屏 / iPhone Duo 展开态专属）。
 * 局部持有图片容器尺寸与自然宽高状态 + React.memo，图片加载/切换 Tab 绝不牵连主做题卡片重渲染。
 */
const DeskSplitRailPanel = React.memo(function DeskSplitRailPanel({
  problem,
  session,
  authToken = null,
  railTab,
  cleanImgSource,
  draftImgSource,
  previewImgSource,
  cleanHighlight = null,
  draftHighlight = null,
  railFocusBox,
  cropBusy,
  rotateCleanBusy = false,
  hintLoading,
  remoteShutterBusy,
  hintsUsed,
  maxHints,
  onChangeRailTab,
  onChangeRailFocusBox,
  onOpenLightbox,
  onCropCleanProblem,
  onRotateCleanProblem,
  onRequestFocusedHint,
  onCapturePreview,
  onCaptureClean,
  onCaptureCleanCropped,
  onUpdateCameraSettings,
  onOpenErrorBook,
  onMistakeSaved,
  onCheckCompleted,
  onRedoMistake,
  onPracticeMistake,
  userId = null,
  externalPanelRequest = null,
}: Props) {
  const exposure = normalizeDeskExposure(session.camera_settings?.exposure)
  const liveViewOn = Boolean(session.camera_settings?.live_view)
  const [cleanImgSize, setCleanImgSize] = useState({ width: 0, height: 0 })
  const [draftImgSize, setDraftImgSize] = useState({ width: 0, height: 0 })
  const [cleanNaturalSize, setCleanNaturalSize] = useState({ width: 0, height: 0 })
  const [draftNaturalSize, setDraftNaturalSize] = useState({ width: 0, height: 0 })

  const handleCleanImgLayout = useCallback((e: LayoutChangeEvent) => {
    const { width: w, height: h } = e.nativeEvent.layout
    if (w > 0 && h > 0) {
      setCleanImgSize((prev) =>
        prev.width === w && prev.height === h ? prev : { width: w, height: h }
      )
    }
  }, [])

  const handleDraftImgLayout = useCallback((e: LayoutChangeEvent) => {
    const { width: w, height: h } = e.nativeEvent.layout
    if (w > 0 && h > 0) {
      setDraftImgSize((prev) =>
        prev.width === w && prev.height === h ? prev : { width: w, height: h }
      )
    }
  }, [])

  const handleSelectTab = useCallback(
    (nextTab: RailTabKey) => {
      if (nextTab !== railTab) {
        onChangeRailFocusBox(null)
      }
      onChangeRailTab(nextTab)
    },
    [railTab, onChangeRailTab, onChangeRailFocusBox]
  )

  const activeBoxSize = railTab === 'draft' ? draftImgSize : cleanImgSize
  const activeNaturalSize = railTab === 'draft' ? draftNaturalSize : cleanNaturalSize
  const railRenderRect = useMemo(() => {
    const bw = activeBoxSize.width
    const bh = activeBoxSize.height
    if (!bw || !bh) return { offX: 0, offY: 0, renderW: 0, renderH: 0 }
    const nw = activeNaturalSize.width
    const nh = activeNaturalSize.height
    if (!nw || !nh) return { offX: 0, offY: 0, renderW: bw, renderH: bh }
    const imgAspect = nw / nh
    const boxAspect = bw / bh
    if (imgAspect > boxAspect) {
      const renderH = bw / imgAspect
      return { offX: 0, offY: (bh - renderH) / 2, renderW: bw, renderH }
    }
    const renderW = bh * imgAspect
    return { offX: (bw - renderW) / 2, offY: 0, renderW, renderH: bh }
  }, [activeBoxSize, activeNaturalSize])

  const handleTapRailImage = useCallback(
    (e: any) => {
      const { offX, offY, renderW, renderH } = railRenderRect
      if (!renderW || !renderH) return
      const cx = Math.max(0, Math.min(1, (e.nativeEvent.locationX - offX) / renderW))
      const cy = Math.max(0, Math.min(1, (e.nativeEvent.locationY - offY) / renderH))
      onChangeRailFocusBox({
        x1: Math.max(0, cx - 0.2),
        y1: Math.max(0, cy - 0.14),
        x2: Math.min(1, cx + 0.2),
        y2: Math.min(1, cy + 0.14),
      })
    },
    [railRenderRect, onChangeRailFocusBox]
  )

  return (
    <View style={[styles.sidePanel, { flex: 2 }]}>
      <View style={styles.calibHeader}>
        <Text style={styles.eyebrow}>点图问卡点 · 机位侧栏</Text>
        <View style={styles.modeBtns}>
          {(
            [
              ['clean', '干净原题'],
              ['draft', '最新草稿'],
              ['preview', '实时取景'],
              ['extract', '已识题干'],
            ] as const
          ).map(([tabKey, tabLabel]) => (
            <Pressable
              key={tabKey}
              onPress={() => handleSelectTab(tabKey)}
              style={({ pressed }) => [
                styles.miniTab,
                railTab === tabKey && styles.miniTabActive,
                pressed && styles.btnPressed,
              ]}
            >
              <Text style={styles.miniTabText}>{tabLabel}</Text>
            </Pressable>
          ))}
          {((railTab === 'clean' && cleanImgSource) ||
            (railTab === 'draft' && draftImgSource) ||
            (railTab === 'preview' && previewImgSource)) && (
            <Pressable
              onPress={() => {
                if (railTab === 'clean' && cleanImgSource) {
                  onOpenLightbox(
                    cleanImgSource,
                    '干净原题 (T0)',
                    cleanHighlight?.label
                      ? `已标出待核对条件：${cleanHighlight.label}`
                      : '仅核对题干与几何配图',
                    cleanHighlight,
                    'clean'
                  )
                } else if (railTab === 'draft' && draftImgSource) {
                  onOpenLightbox(
                    draftImgSource,
                    '最新纸面草稿 (Tn)',
                    draftHighlight?.label
                      ? `已标出草稿疑点行：${draftHighlight.label}`
                      : '当前已同步的纸面推演',
                    draftHighlight,
                    'draft'
                  )
                } else if (railTab === 'preview' && previewImgSource) {
                  onOpenLightbox(previewImgSource, '头顶 iPhone 实时取景', '远程机位构图校准图')
                }
              }}
              style={({ pressed }) => [styles.miniTab, pressed && styles.btnPressed]}
            >
              <Text style={styles.miniTabText}>🔍 放大</Text>
            </Pressable>
          )}
          {railTab === 'clean' && problem.has_clean_frame && !session.paused && onRotateCleanProblem && (
            <Pressable
              disabled={rotateCleanBusy}
              onPress={() => onRotateCleanProblem(90)}
              style={({ pressed }) => [
                styles.miniTab,
                rotateCleanBusy && { opacity: 0.5 },
                pressed && styles.btnPressed,
              ]}
            >
              <Text style={styles.miniTabText}>
                {rotateCleanBusy ? '旋转中…' : '🔄 旋转原题'}
              </Text>
            </Pressable>
          )}
        </View>
      </View>

      {/* 保活侧栏图像面板（display: none 切换，iPad Pro 切 Tab 0ms 零闪烁零重新下载） */}
      <View style={[styles.railPane, railTab !== 'clean' && styles.hiddenPane]}>
        {cleanImgSource ? (
          <Pressable
            onLayout={handleCleanImgLayout}
            onPress={handleTapRailImage}
            style={styles.railImageBox}
          >
            <Image
              source={cleanImgSource}
              style={styles.railImage}
              resizeMode="contain"
              onLoad={(e) => {
                const s = e.nativeEvent?.source
                if (s?.width && s?.height) {
                  setCleanNaturalSize({ width: s.width, height: s.height })
                }
              }}
            />
            {cleanHighlight && isValidBbox(cleanHighlight.bbox) && railRenderRect.renderW > 0 && (
              <View
                pointerEvents="none"
                style={[
                  styles.amberHighlightBox,
                  {
                    left: railRenderRect.offX + cleanHighlight.bbox[0] * railRenderRect.renderW,
                    top: railRenderRect.offY + cleanHighlight.bbox[1] * railRenderRect.renderH,
                    width: Math.max(
                      24,
                      (cleanHighlight.bbox[2] - cleanHighlight.bbox[0]) * railRenderRect.renderW
                    ),
                    height: Math.max(
                      18,
                      (cleanHighlight.bbox[3] - cleanHighlight.bbox[1]) * railRenderRect.renderH
                    ),
                  },
                ]}
              >
                {cleanHighlight.label ? (
                  <View
                    style={[
                      styles.railHighlightTag,
                      railRenderRect.offY + cleanHighlight.bbox[1] * railRenderRect.renderH < 24 && {
                        top: 4,
                      },
                    ]}
                  >
                    <Text style={styles.railHighlightTagText} numberOfLines={1}>
                      🎯 {cleanHighlight.label}
                    </Text>
                  </View>
                ) : null}
              </View>
            )}
            {railFocusBox && railRenderRect.renderW > 0 && (
              <View
                pointerEvents="none"
                style={[
                  styles.focusOverlay,
                  {
                    left: railRenderRect.offX + railFocusBox.x1 * railRenderRect.renderW,
                    top: railRenderRect.offY + railFocusBox.y1 * railRenderRect.renderH,
                    width: (railFocusBox.x2 - railFocusBox.x1) * railRenderRect.renderW,
                    height: (railFocusBox.y2 - railFocusBox.y1) * railRenderRect.renderH,
                  },
                ]}
              />
            )}
          </Pressable>
        ) : problem.problem_extract?.problem_text ? (
          <View style={styles.extractDrawer}>
            <Text style={styles.eyebrow}>📄 本次错题题干（无原图模式 · 直接在纸上写步骤）</Text>
            <MathText
              text={problem.problem_extract.problem_text}
              style={{ fontSize: 15, color: '#ecf4ee', lineHeight: 22 }}
            />
          </View>
        ) : (
          <View style={styles.railEmptyBox}>
            <Text style={styles.mutedSmall}>
              尚未定格干净原题（T0），点击下方「远程拍原题」后将常驻在此并支持轻点标卡点。
            </Text>
          </View>
        )}
      </View>

      <View style={[styles.railPane, railTab !== 'draft' && styles.hiddenPane]}>
        {draftImgSource ? (
          <Pressable
            onLayout={handleDraftImgLayout}
            onPress={handleTapRailImage}
            style={styles.railImageBox}
          >
            <Image
              source={draftImgSource}
              style={styles.railImage}
              resizeMode="contain"
              onLoad={(e) => {
                const s = e.nativeEvent?.source
                if (s?.width && s?.height) {
                  setDraftNaturalSize({ width: s.width, height: s.height })
                }
              }}
            />
            {draftHighlight && isValidBbox(draftHighlight.bbox) && railRenderRect.renderW > 0 && (
              <View
                pointerEvents="none"
                style={[
                  styles.draftHighlightBox,
                  {
                    left: railRenderRect.offX + draftHighlight.bbox[0] * railRenderRect.renderW,
                    top: railRenderRect.offY + draftHighlight.bbox[1] * railRenderRect.renderH,
                    width: Math.max(
                      24,
                      (draftHighlight.bbox[2] - draftHighlight.bbox[0]) * railRenderRect.renderW
                    ),
                    height: Math.max(
                      18,
                      (draftHighlight.bbox[3] - draftHighlight.bbox[1]) * railRenderRect.renderH
                    ),
                  },
                ]}
              >
                {draftHighlight.label ? (
                  <View
                    style={[
                      styles.railHighlightTag,
                      styles.railHighlightTagDraft,
                      railRenderRect.offY + draftHighlight.bbox[1] * railRenderRect.renderH < 24 && {
                        top: 4,
                      },
                    ]}
                  >
                    <Text style={styles.railHighlightTagText} numberOfLines={1}>
                      🎯 {draftHighlight.label}
                    </Text>
                  </View>
                ) : null}
              </View>
            )}
            {railFocusBox && railRenderRect.renderW > 0 && (
              <View
                pointerEvents="none"
                style={[
                  styles.focusOverlay,
                  {
                    left: railRenderRect.offX + railFocusBox.x1 * railRenderRect.renderW,
                    top: railRenderRect.offY + railFocusBox.y1 * railRenderRect.renderH,
                    width: (railFocusBox.x2 - railFocusBox.x1) * railRenderRect.renderW,
                    height: (railFocusBox.y2 - railFocusBox.y1) * railRenderRect.renderH,
                  },
                ]}
              />
            )}
          </Pressable>
        ) : (
          <View style={styles.railEmptyBox}>
            <Text style={styles.mutedSmall}>
              落笔停顿 2 秒或点「远程同步草稿」后将显示最新草稿，支持用手指/Apple Pencil 点哪里问哪里。
            </Text>
          </View>
        )}
      </View>

      {(railTab === 'clean' || railTab === 'draft') && (
        <View style={styles.zoomRow}>
          {railFocusBox ? (
            <>
              {railTab === 'clean' && problem.has_clean_frame && (
                <Pressable
                  disabled={cropBusy}
                  onPress={onCropCleanProblem}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    cropBusy && { opacity: 0.5 },
                    pressed && styles.btnPressed,
                  ]}
                >
                  <Text style={styles.secondaryBtnText}>
                    {cropBusy ? '裁剪重识中…' : '✂️ 裁出单题重识'}
                  </Text>
                </Pressable>
              )}
              {hintsUsed < maxHints && (
                <Pressable
                  disabled={hintLoading}
                  onPress={() => onRequestFocusedHint(railFocusBox)}
                  style={({ pressed }) => [
                    styles.primarySmallBtn,
                    hintLoading && { opacity: 0.5 },
                    pressed && styles.btnPressed,
                  ]}
                >
                  <Text style={styles.primarySmallBtnText}>📍 针对标出位置给提示</Text>
                </Pressable>
              )}
              <Pressable
                onPress={() => onChangeRailFocusBox(null)}
                style={({ pressed }) => [styles.outlineChip, pressed && styles.btnPressed]}
              >
                <Text style={styles.outlineChipText}>清除标点</Text>
              </Pressable>
            </>
          ) : (
            <Text style={styles.mutedSmall}>
              {railTab === 'clean'
                ? '💡 一页多题？轻点目标题目可「裁出单题重识」，或直接针对标点提问'
                : '💡 用手指或 Apple Pencil 轻点图上卡壳处，即可点哪里问哪里'}
            </Text>
          )}
        </View>
      )}

      <View style={[styles.railPane, railTab !== 'preview' && styles.hiddenPane]}>
        {session.camera_connected && !session.paused ? (
          <DeskLiveCameraView
            sessionId={session.session_id}
            authToken={authToken}
            cameraConnected={session.camera_connected}
            paused={session.paused}
            cameraSettings={session.camera_settings}
            lanPreviewUrl={session.camera_telemetry?.lan_preview_url}
            previewRevision={session.preview_revision ?? 0}
            remoteShutterBusy={remoteShutterBusy}
            compact
            onToggleLiveView={(enabled) => onUpdateCameraSettings({ live_view: enabled }, false)}
            onUpdateCameraSettings={onUpdateCameraSettings}
            onCaptureClean={onCaptureClean}
            onCaptureCleanCropped={onCaptureCleanCropped}
            onRequestHdPreview={onCapturePreview}
            onOpenLightbox={onOpenLightbox}
            onOpenErrorBook={onOpenErrorBook}
            onMistakeSaved={onMistakeSaved}
            onCheckCompleted={onCheckCompleted}
            onRedoMistake={onRedoMistake}
            onPracticeMistake={onPracticeMistake}
            userId={userId}
            externalPanelRequest={externalPanelRequest}
          />
        ) : null}
        {!liveViewOn && !session.paused && previewImgSource ? (
          <View style={styles.railImageBox}>
            <Image source={previewImgSource} style={styles.railImage} resizeMode="contain" />
          </View>
        ) : session.paused ? (
          <View style={styles.railEmptyBox}>
            <Text style={styles.mutedSmall}>
              会话已暂停，已清空临时画面；点「继续写」后即可恢复实时画面与取景校准。
            </Text>
          </View>
        ) : !session.camera_connected ? (
          <View style={styles.railEmptyBox}>
            <Text style={styles.mutedSmall}>
              连接观察眼或独立摄像头后，此处可直接查看实时画面与构图校准（零 AI 费用）。
            </Text>
          </View>
        ) : null}
      </View>

      <View style={[styles.extractDrawer, railTab !== 'extract' && styles.hiddenPane]}>
        {problem.problem_extract?.problem_text ? (
          <MathText
            text={problem.problem_extract.problem_text}
            style={{ fontSize: 15, color: '#ecf4ee', lineHeight: 22 }}
          />
        ) : (
          <Text style={styles.mutedSmall}>
            定格原题后，此处将显示不剧透的已识别题干供核对。
          </Text>
        )}
      </View>

      {session.camera_connected && !session.paused && (
        <View style={styles.calibControls}>
          <View style={styles.zoomRow}>
            <Pressable
              disabled={remoteShutterBusy}
              onPress={() => {
                handleSelectTab('preview')
                onCapturePreview()
              }}
              style={[styles.primarySmallBtn, remoteShutterBusy && { opacity: 0.5 }]}
            >
              <Text style={styles.primarySmallBtnText}>🔭 看一眼取景</Text>
            </Pressable>
            {([1, 1.5, 2] as const).map((z) => {
              const active = (session.camera_settings?.zoom ?? 1) === z
              return (
                <Pressable
                  key={z}
                  onPress={() => onUpdateCameraSettings({ zoom: z }, true)}
                  style={[styles.zoomChip, active && styles.zoomChipActive]}
                >
                  <Text style={[styles.zoomChipText, active && styles.zoomChipTextActive]}>
                    {z}×
                  </Text>
                </Pressable>
              )
            })}
          </View>
          <View style={styles.zoomRow}>
            <Pressable
              onPress={() => {
                const cur = session.camera_settings?.rotation ?? 0
                const next = (((cur + 270) % 360) as 0 | 90 | 180 | 270)
                onUpdateCameraSettings({ rotation: next }, !liveViewOn)
              }}
              style={styles.outlineChip}
            >
              <Text style={styles.outlineChipText}>↺ 左转</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                const cur = session.camera_settings?.rotation ?? 0
                const next = (((cur + 90) % 360) as 0 | 90 | 180 | 270)
                onUpdateCameraSettings({ rotation: next }, !liveViewOn)
              }}
              style={styles.outlineChip}
            >
              <Text style={styles.outlineChipText}>
                ↻ 右转 ({session.camera_settings?.rotation ?? 0}°)
              </Text>
            </Pressable>
            <Pressable
              onPress={() =>
                onUpdateCameraSettings({ exposure: nextDeskExposure(exposure) }, !liveViewOn)
              }
              style={styles.outlineChip}
            >
              <Text style={styles.outlineChipText}>{DESK_EXPOSURE_LABELS[exposure]}</Text>
            </Pressable>
            <Pressable
              onPress={() =>
                onUpdateCameraSettings(
                  { dim_screen: !session.camera_settings?.dim_screen },
                  false
                )
              }
              style={styles.outlineChip}
            >
              <Text style={styles.outlineChipText}>
                {session.camera_settings?.dim_screen ? '☀️ 亮起采集屏' : '🌙 熄暗采集屏'}
              </Text>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  )
})

export default DeskSplitRailPanel

const styles = StyleSheet.create({
  sidePanel: {
    borderRadius: 24,
    borderWidth: 1,
    borderColor: '#21473f',
    backgroundColor: '#102823',
    padding: 20,
    gap: 14,
  },
  calibHeader: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  eyebrow: { color: '#89b5a2', fontSize: 11, letterSpacing: 1.4, fontWeight: '600' },
  modeBtns: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  miniTab: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#254a41',
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  miniTabActive: { backgroundColor: '#225849', borderColor: '#4c8f7b' },
  miniTabText: { color: '#e6f3ec', fontSize: 12 },
  railPane: { gap: 10 },
  hiddenPane: { display: 'none' },
  railImageBox: {
    width: '100%',
    height: 260,
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#2c5d51',
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  railImage: { width: '100%', height: '100%' },
  railEmptyBox: {
    minHeight: 160,
    borderRadius: 14,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: '#29564b',
    backgroundColor: '#0e231f',
    padding: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  mutedSmall: { color: '#8db2a2', fontSize: 12 },
  amberHighlightBox: {
    position: 'absolute',
    borderRadius: 8,
    borderWidth: 2,
    borderColor: '#fcd34d',
    backgroundColor: 'rgba(252,211,77,0.18)',
  },
  draftHighlightBox: {
    position: 'absolute',
    borderRadius: 10,
    borderWidth: 2,
    borderColor: '#fb923c',
    backgroundColor: 'rgba(251,146,60,0.2)',
  },
  railHighlightTag: {
    position: 'absolute',
    top: -20,
    left: 0,
    backgroundColor: 'rgba(180,83,9,0.92)',
    borderRadius: 5,
    paddingHorizontal: 6,
    paddingVertical: 1,
    maxWidth: 160,
  },
  railHighlightTagDraft: { backgroundColor: 'rgba(194,65,12,0.92)' },
  railHighlightTagText: { color: '#fef3c7', fontSize: 10, fontWeight: '700' },
  focusOverlay: {
    position: 'absolute',
    borderRadius: 8,
    borderWidth: 2,
    borderColor: '#6ee7b7',
    backgroundColor: 'rgba(110,231,183,0.18)',
  },
  zoomRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  secondaryBtn: {
    minHeight: 46,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#3c7465',
    backgroundColor: '#18443a',
    paddingHorizontal: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryBtnText: { color: '#eaf5ed', fontSize: 14, fontWeight: '600' },
  primarySmallBtn: {
    borderRadius: 10,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 11,
    paddingVertical: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primarySmallBtnText: { color: '#11392e', fontSize: 12, fontWeight: '700' },
  outlineChip: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#2a544b',
    paddingHorizontal: 11,
    paddingVertical: 7,
  },
  outlineChipText: { color: '#cde2d7', fontSize: 12 },
  extractDrawer: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#285449',
    backgroundColor: '#0e231f',
    padding: 14,
    gap: 10,
  },
  calibControls: {
    borderTopWidth: 1,
    borderTopColor: 'rgba(16,185,129,0.2)',
    paddingTop: 10,
    gap: 8,
  },
  zoomChip: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#2b584d',
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  zoomChipActive: { backgroundColor: '#daf1ce', borderColor: '#daf1ce' },
  zoomChipText: { color: '#c0ddd0', fontSize: 12, fontWeight: '600' },
  zoomChipTextActive: { color: '#11392e' },
  btnPressed: { opacity: 0.72, transform: [{ scale: 0.98 }] },
})
