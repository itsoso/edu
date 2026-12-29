import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  AppState,
  AppStateStatus,
  GestureResponderEvent,
  Image,
  ImageSourcePropType,
  LayoutChangeEvent,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import {
  api,
  DeskCameraSettings,
  deskImageSource,
} from '../lib/api'
import {
  DESK_EXPOSURE_LABELS,
  nextDeskExposure,
  normalizeDeskExposure,
} from '../lib/deskDeviceRole'
import { expandBoxToProblemCrop, NormalizedBox } from '../lib/deskPacing'
import {
  DeskLanMjpegView,
  DeskWebRtcViewerBridge,
  DeskWebRtcViewerHandle,
  toMobileLanMjpegUrl,
} from './DeskWebRtcBridge'
import DeskTranslatePanel, {
  DeskLastCheckSummary,
  MobileTranslateCropRequest,
} from './DeskTranslatePanel'

type Props = {
  sessionId: string
  authToken: string | null
  cameraConnected: boolean
  paused: boolean
  cameraSettings?: DeskCameraSettings
  lanPreviewUrl?: string | null
  previewRevision?: number
  remoteShutterBusy?: boolean
  compact?: boolean
  onToggleLiveView: (enabled: boolean) => void
  onUpdateCameraSettings: (
    patch: Partial<DeskCameraSettings>,
    triggerPreview?: boolean
  ) => void
  onCaptureClean?: () => void
  onCaptureCleanCropped?: (cropRegion: NormalizedBox) => void
  onCaptureDraft?: () => void
  onScanSheet?: () => void
  onRequestHdPreview?: () => Promise<void> | void
  onOpenLightbox?: (source: ImageSourcePropType, title: string, subtitle?: string) => void
  onOpenErrorBook?: () => void
  onMistakeSaved?: (mistakeId: number) => void
  onCheckCompleted?: (summary: DeskLastCheckSummary) => void
  onRedoMistake?: (mistakeId: number, subject?: string) => void
  onPracticeMistake?: (mistakeId: number) => void
  userId?: string | number | null
  externalPanelRequest?: MobileTranslateCropRequest | null
}

const CROP_PRESETS = [
  { key: 'compact' as const, label: '紧凑', hw: 0.17, hh: 0.11, minW: 0.36, minH: 0.24 },
  { key: 'standard' as const, label: '标准', hw: 0.22, hh: 0.16, minW: 0.48, minH: 0.34 },
  { key: 'wide' as const, label: '大题含图', hw: 0.35, hh: 0.25, minW: 0.72, minH: 0.52 },
]
type CropPresetKey = (typeof CROP_PRESETS)[number]['key']

function buildTapCropBox(cx: number, cy: number, presetKey: CropPresetKey): NormalizedBox {
  const preset = CROP_PRESETS.find((p) => p.key === presetKey) ?? CROP_PRESETS[1]
  return expandBoxToProblemCrop(
    {
      x1: Math.max(0, cx - preset.hw),
      y1: Math.max(0, cy - preset.hh),
      x2: Math.min(1, cx + preset.hw),
      y2: Math.min(1, cy + preset.hh),
    },
    preset.minW,
    preset.minH
  )
}

/**
 * 手机观测台 / 大屏侧栏通用「实时摄像头画面窗」：
 * - 双缓冲零闪烁：后台离屏槽加载完再原子切槽；
 * - 局域网 5fps 直连优先：硬件摄像头同 Wi-Fi 下自动直连 (~220ms 刷新、零公网流量)，不通时无缝回退云中继 (~2fps)，支持一键重试直连；
 * - 点图框单题：轻点实时画面任意一道题即可出现选框，支持紧凑/标准/大题含图三档速调，一键「✂️ 只定格框中这题」让后端直接高分裁出单题做 T0 识题；
 * - 专注隐屏 & 切后台 3 秒自动省电关流。
 */
const DeskLiveCameraView = React.memo(function DeskLiveCameraView({
  sessionId,
  authToken,
  cameraConnected,
  paused,
  cameraSettings,
  lanPreviewUrl = null,
  previewRevision = 0,
  remoteShutterBusy = false,
  compact = false,
  onToggleLiveView,
  onUpdateCameraSettings,
  onCaptureClean,
  onCaptureCleanCropped,
  onCaptureDraft,
  onScanSheet,
  onRequestHdPreview,
  onOpenLightbox,
  onOpenErrorBook,
  onMistakeSaved,
  onCheckCompleted,
  onRedoMistake,
  onPracticeMistake,
  userId = null,
  externalPanelRequest = null,
}: Props) {
  const liveViewOn = Boolean(cameraSettings?.live_view)
  const exposure = normalizeDeskExposure(cameraSettings?.exposure)
  const zoom = cameraSettings?.zoom ?? 1
  const rotation = cameraSettings?.rotation ?? 0
  const [autoRotating, setAutoRotating] = useState(false)
  const [autoRotateTip, setAutoRotateTip] = useState<string | null>(null)
  const [showCamTune, setShowCamTune] = useState(false)
  const autoRotateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const autoRotateGenRef = useRef(0)
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const lastExtReqIdRef = useRef(0)
  const mountedLiveRef = useRef(true)
  useEffect(() => {
    mountedLiveRef.current = true
    return () => {
      mountedLiveRef.current = false
      autoRotateGenRef.current += 1
      if (autoRotateTimerRef.current) {
        clearTimeout(autoRotateTimerRef.current)
        autoRotateTimerRef.current = null
      }
    }
  }, [])
  useEffect(() => {
    autoRotateGenRef.current += 1
    setAutoRotating(false)
    setAutoRotateTip(null)
  }, [sessionId])

  const [slots, setSlots] = useState<[number, number]>([0, 0])
  const [slotRots, setSlotRots] = useState<[number, number]>([rotation, rotation])
  const [frontSlot, setFrontSlot] = useState<0 | 1>(0)
  const [liveReady, setLiveReady] = useState(false)
  const [liveError, setLiveError] = useState<string | null>(null)
  const [shownRev, setShownRev] = useState(0)
  const [useLanDirect, setUseLanDirect] = useState<boolean>(Boolean(lanPreviewUrl))
  const [useLanMjpeg, setUseLanMjpeg] = useState<boolean>(Boolean(toMobileLanMjpegUrl(lanPreviewUrl)))
  const [lanConfirmed, setLanConfirmed] = useState(false)
  const [rtcEnabled, setRtcEnabled] = useState<boolean>(!lanPreviewUrl)
  const [rtcConnectedMode, setRtcConnectedMode] = useState<'video' | 'datachannel' | null>(null)
  const [rtcAttemptKey, setRtcAttemptKey] = useState(0)
  const [tapCenter, setTapCenter] = useState<{ cx: number; cy: number } | null>(null)
  const [cropPreset, setCropPreset] = useState<CropPresetKey>('standard')
  const [vpSize, setVpSize] = useState({ width: 0, height: 0 })
  const [natSize, setNatSize] = useState({ width: 0, height: 0 })
  const [expandedView, setExpandedView] = useState(false)
  const [translateOpen, setTranslateOpen] = useState(false)
  const [translateCropReq, setTranslateCropReq] = useState<MobileTranslateCropRequest | null>(null)
  const translateCropSeqRef = useRef(0)

  const lanMjpegUrl = useMemo(() => toMobileLanMjpegUrl(lanPreviewUrl), [lanPreviewUrl])
  const lanMjpegActive = Boolean(lanPreviewUrl && useLanDirect && useLanMjpeg && lanMjpegUrl)
  const rtcBridgeMounted = Boolean(
    liveViewOn && cameraConnected && !paused && sessionId && rtcEnabled && !lanMjpegActive && !(lanPreviewUrl && useLanDirect)
  )
  const rtcLiveActive = Boolean(rtcBridgeMounted && rtcConnectedMode)
  const effectiveLiveReady = liveReady || rtcLiveActive || (lanMjpegActive && lanConfirmed)

  const tapBox = useMemo(
    () => (tapCenter ? buildTapCropBox(tapCenter.cx, tapCenter.cy, cropPreset) : null),
    [tapCenter, cropPreset]
  )

  const latestRevRef = useRef(0)
  const rtcViewerRef = useRef<DeskWebRtcViewerHandle | null>(null)
  const slotsRef = useRef<[number, number]>([0, 0])
  const frontSlotRef = useRef<0 | 1>(0)
  const rotationRef = useRef(rotation)
  const lanFailCountRef = useRef(0)
  const appActiveRef = useRef(AppState.currentState !== 'background')
  const liveViewOnRef = useRef(liveViewOn)
  const onToggleLiveViewRef = useRef(onToggleLiveView)
  const bgSleepTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  slotsRef.current = slots
  frontSlotRef.current = frontSlot
  rotationRef.current = rotation
  liveViewOnRef.current = liveViewOn
  onToggleLiveViewRef.current = onToggleLiveView

  // 旋转角度变更时清除旧的点击框选，避免选区坐标与新画面方向错位
  useEffect(() => {
    setTapCenter(null)
  }, [rotation])

  // lanPreviewUrl 变更时重新尝试局域网 15fps MJPEG 直连（无 LAN 地址时启用 WebRTC 接收桥）
  useEffect(() => {
    lanFailCountRef.current = 0
    setLanConfirmed(false)
    setUseLanDirect(Boolean(lanPreviewUrl))
    setUseLanMjpeg(Boolean(toMobileLanMjpegUrl(lanPreviewUrl)))
    setRtcConnectedMode(null)
    setRtcEnabled(!lanPreviewUrl)
  }, [lanPreviewUrl, sessionId])

  useEffect(() => {
    let unmounted = false
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      const active = next !== 'background'
      appActiveRef.current = active
      if (!active) {
        if (liveViewOnRef.current && !bgSleepTimerRef.current) {
          bgSleepTimerRef.current = setTimeout(() => {
            bgSleepTimerRef.current = null
            if (!unmounted && !appActiveRef.current && liveViewOnRef.current) {
              onToggleLiveViewRef.current(false)
            }
          }, 3000)
        }
      } else if (bgSleepTimerRef.current) {
        clearTimeout(bgSleepTimerRef.current)
        bgSleepTimerRef.current = null
      }
    })
    return () => {
      unmounted = true
      sub.remove()
      if (bgSleepTimerRef.current) {
        clearTimeout(bgSleepTimerRef.current)
        bgSleepTimerRef.current = null
      }
    }
  }, [])

  // sessionId 切换时无条件清零
  useEffect(() => {
    latestRevRef.current = 0
    slotsRef.current = [0, 0]
    setSlots([0, 0])
    setSlotRots([rotationRef.current, rotationRef.current])
    setFrontSlot(0)
    setShownRev(0)
    setLiveReady(false)
    setLiveError(null)
    setTapCenter(null)
    setRtcConnectedMode(null)
  }, [sessionId])

  // 关闭实时画面、断开相机或暂停时清理缓冲槽与选框
  useEffect(() => {
    if (!liveViewOn || !cameraConnected || paused) {
      latestRevRef.current = 0
      slotsRef.current = [0, 0]
      setSlots([0, 0])
      setSlotRots([rotationRef.current, rotationRef.current])
      setShownRev(0)
      setLiveReady(false)
      setLiveError(null)
      setTapCenter(null)
      setRtcConnectedMode(null)
    }
  }, [liveViewOn, cameraConnected, paused])

  // 局域网单帧 5fps 兜底驱动（仅在 MJPEG 持续流不可用时回退 /frame.jpg 轮询）
  useEffect(() => {
    if (
      !liveViewOn ||
      !cameraConnected ||
      paused ||
      !sessionId ||
      !lanPreviewUrl ||
      !useLanDirect ||
      lanMjpegActive
    ) {
      return
    }
    let cancelled = false
    let seq = 0
    const timer = setInterval(() => {
      if (cancelled || !appActiveRef.current) return
      seq += 1
      const backSlot: 0 | 1 = frontSlotRef.current === 0 ? 1 : 0
      setSlots((prev) => (backSlot === 0 ? [seq, prev[1]] : [prev[0], seq]))
    }, 220)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [sessionId, liveViewOn, cameraConnected, paused, lanPreviewUrl, useLanDirect, lanMjpegActive])

  // 云中继 2fps 驱动（局域网 MJPEG 或 WebRTC 直连激活时自动静默，断流即无缝接管）
  useEffect(() => {
    if (!liveViewOn || !cameraConnected || paused || !sessionId) return
    if ((lanPreviewUrl && useLanDirect) || rtcLiveActive) return
    let cancelled = false
    let inFlight = false
    let failCount = 0
    let emptyTicks = 0
    let timerId: ReturnType<typeof setTimeout> | null = null

    const tick = async () => {
      if (cancelled) return
      let nextDelayMs = emptyTicks >= 16 ? 2000 : 500
      if (!inFlight && appActiveRef.current) {
        inFlight = true
        try {
          const meta = await api.getDeskLiveFrameMeta(sessionId)
          if (cancelled) return
          failCount = 0
          if (meta?.ended || meta?.paused) {
            setLiveReady(false)
            setLiveError(null)
            return
          }
          if (meta?.has_live_frame && meta.live_revision > latestRevRef.current) {
            emptyTicks = 0
            setLiveError(null)
            latestRevRef.current = meta.live_revision
            const backSlot: 0 | 1 = frontSlotRef.current === 0 ? 1 : 0
            const frameRot =
              typeof meta.rotation === 'number'
                ? ((meta.rotation % 360) + 360) % 360
                : rotationRef.current
            setSlots((prev) =>
              backSlot === 0 ? [meta.live_revision, prev[1]] : [prev[0], meta.live_revision]
            )
            setSlotRots((prev) =>
              backSlot === 0 ? [frameRot, prev[1]] : [prev[0], frameRot]
            )
            nextDelayMs = 500
          } else if (meta?.has_live_frame) {
            emptyTicks = 0
            setLiveError(null)
            nextDelayMs = 500
          } else {
            emptyTicks += 1
            if (emptyTicks >= 16) {
              nextDelayMs = 2000
              setLiveError('等待灯杆摄像头画面推流…可点「🔭 看一眼取景」或检查摄像头端提示')
            } else {
              setLiveError(null)
            }
          }
        } catch (err: any) {
          if (cancelled) return
          const status = Number(err?.status || 0)
          if (status === 401 || status === 403 || status === 404) {
            setLiveReady(false)
            setLiveError('会话已结束或权限失效，已停止实时拉流')
            return
          }
          failCount += 1
          nextDelayMs = Math.min(5000, 500 * Math.pow(2, Math.min(failCount, 3)))
          if (failCount >= 2) {
            setLiveError('网络波动，正在自动重连…')
          }
        } finally {
          inFlight = false
        }
      }
      if (!cancelled) {
        timerId = setTimeout(() => {
          void tick()
        }, nextDelayMs)
      }
    }

    void tick()
    return () => {
      cancelled = true
      if (timerId) clearTimeout(timerId)
    }
  }, [sessionId, liveViewOn, cameraConnected, paused, lanPreviewUrl, useLanDirect, rtcLiveActive])

  const makeSlotSource = useCallback(
    (rev: number): ImageSourcePropType | undefined => {
      if (rev <= 0) return undefined
      if (lanPreviewUrl && useLanDirect && lanPreviewUrl.startsWith('http://')) {
        const sep = lanPreviewUrl.includes('?') ? '&' : '?'
        return { uri: `${lanPreviewUrl}${sep}t=${rev}` }
      }
      return deskImageSource(sessionId, 'live-frame', rev, authToken)
    },
    [sessionId, authToken, lanPreviewUrl, useLanDirect]
  )

  const slot0Source = useMemo(() => makeSlotSource(slots[0]), [makeSlotSource, slots])
  const slot1Source = useMemo(() => makeSlotSource(slots[1]), [makeSlotSource, slots])
  const activeSource =
    (frontSlot === 0 ? slot0Source ?? slot1Source : slot1Source ?? slot0Source) ??
    (lanMjpegActive && lanPreviewUrl ? { uri: lanPreviewUrl } : undefined)

  const stepRotation = useCallback(
    (delta: 90 | 270) => {
      const next = (((rotation + delta) % 360) as 0 | 90 | 180 | 270)
      onUpdateCameraSettings({ rotation: next }, false)
    },
    [rotation, onUpdateCameraSettings]
  )

  const handleAutoRotate = useCallback(async () => {
    if (paused || autoRotating) return
    const sid = sessionId
    const gen = ++autoRotateGenRef.current
    setAutoRotating(true)
    setAutoRotateTip(null)
    try {
      let b64: string | null = null
      if (rtcLiveActive) {
        b64 = await rtcViewerRef.current?.captureFrameB64().catch(() => null) ?? null
      }
      if (!mountedLiveRef.current || gen !== autoRotateGenRef.current || sid !== sessionIdRef.current) return
      const res = await api.autoRotateDeskCamera(sid, b64)
      if (!mountedLiveRef.current || gen !== autoRotateGenRef.current || sid !== sessionIdRef.current) return
      if (res?.ok) {
        if (res.applied_delta && res.applied_delta !== 0) {
          onUpdateCameraSettings({ rotation: res.rotation }, false)
          setAutoRotateTip(`🧭 已自动摆正（旋转 ${res.applied_delta}° → ${res.rotation}°）`)
        } else {
          setAutoRotateTip(res.reason ? `🧭 ${res.reason}` : '🧭 当前画面已正向，无需旋转')
        }
        if (autoRotateTimerRef.current) clearTimeout(autoRotateTimerRef.current)
        autoRotateTimerRef.current = setTimeout(() => {
          if (mountedLiveRef.current) setAutoRotateTip(null)
        }, 3200)
      }
    } catch {
      if (mountedLiveRef.current && gen === autoRotateGenRef.current && sid === sessionIdRef.current) {
        setAutoRotateTip('⚠️ 自动摆正暂不可用，可手动旋转')
      }
    } finally {
      if (mountedLiveRef.current && gen === autoRotateGenRef.current) setAutoRotating(false)
    }
  }, [paused, autoRotating, rtcLiveActive, sessionId, onUpdateCameraSettings])

  useEffect(() => {
    if (!externalPanelRequest || externalPanelRequest.id === lastExtReqIdRef.current) return
    lastExtReqIdRef.current = externalPanelRequest.id
    setTranslateOpen(true)
    setTranslateCropReq(externalPanelRequest)
    if (!liveViewOnRef.current) {
      onToggleLiveViewRef.current(true)
    }
  }, [externalPanelRequest])

  // 0ms 即时视觉预旋转：点击旋转后，在新一帧真实旋转字节到达前先顺滑预转显示，到达后零闪烁无缝归零
  const visualDelta = useMemo(() => {
    if (!effectiveLiveReady || rtcLiveActive || (lanPreviewUrl && useLanDirect)) return 0
    const shownRot = slotRots[frontSlot] ?? rotation
    return (((rotation - shownRot) % 360) + 360) % 360
  }, [effectiveLiveReady, rtcLiveActive, lanPreviewUrl, useLanDirect, slotRots, frontSlot, rotation])

  const visualSwapped = visualDelta === 90 || visualDelta === 270
  const isPortraitFrame = Boolean(
    effectiveLiveReady &&
      natSize.width > 0 &&
      natSize.height > 0 &&
      (visualSwapped ? natSize.width > natSize.height : natSize.height > natSize.width)
  )
  const adaptiveViewportHeight = expandedView
    ? vpSize.width >= 560
      ? 500
      : 390
    : isPortraitFrame
      ? compact
        ? 300
        : vpSize.width >= 560
          ? 400
          : 320
      : compact
        ? 200
        : vpSize.width >= 560
          ? 285
          : 225

  const renderRect = useMemo(() => {
    const bw = vpSize.width
    const bh = vpSize.height
    if (!bw || !bh) return { offX: 0, offY: 0, renderW: 0, renderH: 0 }
    const nw = visualSwapped ? natSize.height : natSize.width
    const nh = visualSwapped ? natSize.width : natSize.height
    if (!nw || !nh) return { offX: 0, offY: 0, renderW: bw, renderH: bh }
    const imgAspect = nw / nh
    const boxAspect = bw / bh
    if (imgAspect > boxAspect) {
      const renderH = bw / imgAspect
      return { offX: 0, offY: (bh - renderH) / 2, renderW: bw, renderH }
    }
    const renderW = bh * imgAspect
    return { offX: (bw - renderW) / 2, offY: 0, renderW, renderH: bh }
  }, [vpSize, natSize, visualSwapped])

  const slotVisualStyle = useCallback(
    (slotIdx: 0 | 1) => {
      const delta =
        !liveReady || (lanPreviewUrl && useLanDirect)
          ? 0
          : (((rotation - (slotRots[slotIdx] ?? rotation)) % 360) + 360) % 360
      if (delta === 0) return styles.liveImg
      if ((delta === 90 || delta === 270) && vpSize.width > 0 && vpSize.height > 0) {
        return {
          position: 'absolute' as const,
          width: vpSize.height,
          height: vpSize.width,
          left: (vpSize.width - vpSize.height) / 2,
          top: (vpSize.height - vpSize.width) / 2,
          transform: [{ rotate: `${delta}deg` }],
        }
      }
      return [styles.liveImg, { transform: [{ rotate: `${delta}deg` }] }]
    },
    [liveReady, lanPreviewUrl, useLanDirect, rotation, slotRots, vpSize.width, vpSize.height]
  )

  const handleViewportLayout = useCallback((e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout
    if (width > 0 && height > 0) {
      setVpSize((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height }
      )
    }
  }, [])

  const handleTapViewport = useCallback(
    (e: GestureResponderEvent) => {
      if (paused || !effectiveLiveReady) return
      const { offX, offY, renderW, renderH } = renderRect
      if (!renderW || !renderH) return
      const nx = Math.max(0, Math.min(1, (e.nativeEvent.locationX - offX) / renderW))
      const ny = Math.max(0, Math.min(1, (e.nativeEvent.locationY - offY) / renderH))
      setTapCenter({ cx: nx, cy: ny })
    },
    [paused, effectiveLiveReady, renderRect]
  )

  const handleRetryLanDirect = useCallback(() => {
    if (!lanPreviewUrl) return
    // 手动重试直连时先试 15fps MJPEG，失败再回退单帧与云中继
    lanFailCountRef.current = 1
    latestRevRef.current = 0
    setLanConfirmed(false)
    setLiveError(null)
    setUseLanMjpeg(Boolean(toMobileLanMjpegUrl(lanPreviewUrl)))
    setUseLanDirect(true)
  }, [lanPreviewUrl])

  const handleSlotImageError = useCallback(() => {
    if (lanPreviewUrl && useLanDirect) {
      lanFailCountRef.current += 1
      if (lanFailCountRef.current >= 2) {
        // 离开家庭 Wi-Fi 或局域网不可达 -> 无感回退云中继
        setUseLanDirect(false)
        setUseLanMjpeg(false)
        setLanConfirmed(false)
        latestRevRef.current = 0
        slotsRef.current = [0, 0]
        setSlots([0, 0])
      }
    }
  }, [lanPreviewUrl, useLanDirect])

  if (!cameraConnected) {
    return null
  }

  if (!liveViewOn) {
    return (
      <View style={styles.collapsedBar}>
        <View style={styles.collapsedMeta}>
          <Text style={styles.collapsedTitle}>🌿 专注隐屏中（摄像头后台静默守护）</Text>
          <Text style={styles.collapsedSub}>展开即可实时看图、点哪题定格哪题或调焦曝光</Text>
        </View>
        <View style={styles.collapsedBtns}>
          <Pressable
            disabled={paused}
            onPress={() => {
              setTranslateOpen(true)
              translateCropSeqRef.current += 1
              setTranslateCropReq({ id: translateCropSeqRef.current, kind: 'check', box: null })
              onToggleLiveView(true)
            }}
            style={({ pressed }) => [
              styles.hideBtn,
              styles.rotateHeaderBtnActive,
              paused && { opacity: 0.45 },
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.hideBtnText}>✅ 核对作答</Text>
          </Pressable>
          <Pressable
            disabled={paused}
            onPress={() => {
              setTranslateOpen(true)
              onToggleLiveView(true)
            }}
            style={({ pressed }) => [
              styles.hideBtn,
              paused && { opacity: 0.45 },
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.hideBtnText}>📖 实时翻译</Text>
          </Pressable>
          <Pressable
            disabled={paused}
            onPress={() => onToggleLiveView(true)}
            style={({ pressed }) => [
              styles.expandBtn,
              paused && { opacity: 0.45 },
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.expandBtnText}>📺 实时画面</Text>
          </Pressable>
        </View>
      </View>
    )
  }

  return (
    <View style={[styles.card, compact && styles.cardCompact]}>
      <View style={styles.headerRow}>
        <View style={styles.liveBadge}>
          <View style={[styles.liveDot, effectiveLiveReady && styles.liveDotOn]} />
          <Text style={styles.liveBadgeText}>
            {paused
              ? '已暂停'
              : liveError && !rtcLiveActive
                ? liveError
                : effectiveLiveReady
                  ? lanMjpegActive && lanConfirmed
                    ? '⚡ 局域网 MJPEG · 15fps'
                    : rtcLiveActive
                      ? rtcConnectedMode === 'video'
                        ? '⚡ WebRTC 局域网直连 · 20fps'
                        : '⚡ WebRTC 局域网直连 · 15fps'
                      : lanConfirmed && useLanDirect
                        ? '⚡ 局域网直连 · 5fps'
                        : `实时画面${shownRev > 0 ? ` · #${shownRev}` : ''}`
                  : '连接实时画面中…'}
          </Text>
        </View>
        <View style={styles.headerActions}>
          {lanPreviewUrl && !useLanDirect && !paused && (
            <Pressable
              onPress={handleRetryLanDirect}
              style={({ pressed }) => [styles.miniChip, pressed && styles.pressed]}
            >
              <Text style={styles.miniChipText}>⚡ 试直连</Text>
            </Pressable>
          )}
          {!lanPreviewUrl && !rtcEnabled && !paused && (
            <Pressable
              onPress={() => {
                setRtcConnectedMode(null)
                setRtcEnabled(true)
                setRtcAttemptKey((k) => k + 1)
              }}
              style={({ pressed }) => [styles.miniChip, pressed && styles.pressed]}
            >
              <Text style={styles.miniChipText}>⚡ 试 WebRTC</Text>
            </Pressable>
          )}
          {!paused && (
            <Pressable
              onPress={() => {
                setTranslateOpen(true)
                translateCropSeqRef.current += 1
                setTranslateCropReq({ id: translateCropSeqRef.current, kind: 'check', box: null })
              }}
              style={({ pressed }) => [
                styles.rotateHeaderBtn,
                styles.rotateHeaderBtnActive,
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel="立即核对作答"
            >
              <Text style={styles.rotateHeaderText}>✅ 核对作答</Text>
            </Pressable>
          )}
          {!paused && (
            <Pressable
              onPress={() =>
                setTranslateOpen((v) => {
                  if (v) setTranslateCropReq(null)
                  return !v
                })
              }
              style={({ pressed }) => [
                styles.rotateHeaderBtn,
                translateOpen && styles.translateBtnActive,
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel="开启实时翻译"
            >
              <Text style={[styles.rotateHeaderText, translateOpen && styles.translateBtnTextActive]}>
                📖 实时翻译
              </Text>
            </Pressable>
          )}
          {!paused && (
            <Pressable
              onPress={() => stepRotation(90)}
              style={({ pressed }) => [
                styles.rotateHeaderBtn,
                rotation !== 0 && styles.rotateHeaderBtnActive,
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel="旋转画面90度"
            >
              <Text style={styles.rotateHeaderText}>
                🔄 旋转{rotation !== 0 ? ` ${rotation}°` : ''}
              </Text>
            </Pressable>
          )}
          {!paused && (
            <Pressable
              disabled={autoRotating}
              onPress={() => void handleAutoRotate()}
              style={({ pressed }) => [
                styles.rotateHeaderBtn,
                autoRotating && { opacity: 0.45 },
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel="AI自动摆正画面"
            >
              <Text style={styles.rotateHeaderText}>
                {autoRotating ? '🧭 摆正中…' : '🧭 自动摆正'}
              </Text>
            </Pressable>
          )}
          {!paused && (
            <Pressable
              onPress={() => setExpandedView((v) => !v)}
              style={({ pressed }) => [
                styles.miniChip,
                expandedView && styles.rotateHeaderBtnActive,
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel={expandedView ? '收小画面' : '放大画面'}
            >
              <Text style={styles.miniChipText}>{expandedView ? '⤡ 收小' : '⤢ 大窗'}</Text>
            </Pressable>
          )}
          {activeSource && onOpenLightbox && (
            <Pressable
              onPress={() =>
                onOpenLightbox(
                  activeSource,
                  '摄像头实时输入画面',
                  `${zoom}× · ${rotation}° · ${DESK_EXPOSURE_LABELS[exposure]}`
                )
              }
              style={({ pressed }) => [styles.miniChip, pressed && styles.pressed]}
            >
              <Text style={styles.miniChipText}>🔍 全屏</Text>
            </Pressable>
          )}
          <Pressable
            onPress={() => onToggleLiveView(false)}
            style={({ pressed }) => [styles.hideBtn, pressed && styles.pressed]}
          >
            <Text style={styles.hideBtnText}>🌿 专注隐屏</Text>
          </Pressable>
        </View>
      </View>

      <Pressable
        onLayout={handleViewportLayout}
        onPress={handleTapViewport}
        style={[styles.viewport, { height: adaptiveViewportHeight }]}
      >
        {lanMjpegActive && lanMjpegUrl ? (
          <DeskLanMjpegView
            mjpegUrl={lanMjpegUrl}
            onFrameReady={(w, h) => {
              setNatSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }))
              setLiveReady(true)
              setLanConfirmed(true)
              setLiveError(null)
              lanFailCountRef.current = 0
            }}
            onError={(reason) => {
              setUseLanMjpeg(false)
              setLanConfirmed(false)
              if (reason === 'timeout') {
                setUseLanDirect(false)
                latestRevRef.current = 0
                slotsRef.current = [0, 0]
                setSlots([0, 0])
              }
            }}
          />
        ) : (
          <>
            {slot0Source && !rtcLiveActive && (
              <Image
                source={slot0Source}
                style={[slotVisualStyle(0), frontSlot === 0 ? styles.slotFront : styles.slotBack]}
                resizeMode="contain"
                fadeDuration={0}
                onLoad={(e) => {
                  const s = e.nativeEvent?.source
                  if (s?.width && s?.height) {
                    setNatSize((prev) =>
                      prev.width === s.width && prev.height === s.height
                        ? prev
                        : { width: s.width, height: s.height }
                    )
                  }
                  setLiveReady(true)
                  if (useLanDirect && lanPreviewUrl) {
                    lanFailCountRef.current = 0
                    setLanConfirmed(true)
                  }
                  const [r0, r1] = slotsRef.current
                  if (r0 > r1) {
                    setFrontSlot(0)
                    setShownRev(r0)
                  }
                }}
                onError={handleSlotImageError}
              />
            )}
            {slot1Source && !rtcLiveActive && (
              <Image
                source={slot1Source}
                style={[slotVisualStyle(1), frontSlot === 1 ? styles.slotFront : styles.slotBack]}
                resizeMode="contain"
                fadeDuration={0}
                onLoad={(e) => {
                  const s = e.nativeEvent?.source
                  if (s?.width && s?.height) {
                    setNatSize((prev) =>
                      prev.width === s.width && prev.height === s.height
                        ? prev
                        : { width: s.width, height: s.height }
                    )
                  }
                  setLiveReady(true)
                  if (useLanDirect && lanPreviewUrl) {
                    lanFailCountRef.current = 0
                    setLanConfirmed(true)
                  }
                  const [r0, r1] = slotsRef.current
                  if (r1 > r0) {
                    setFrontSlot(1)
                    setShownRev(r1)
                  }
                }}
                onError={handleSlotImageError}
              />
            )}
            {rtcBridgeMounted && (
              <View
                pointerEvents="none"
                style={[StyleSheet.absoluteFill, rtcLiveActive ? styles.slotFront : styles.slotBack]}
              >
                <DeskWebRtcViewerBridge
                  ref={rtcViewerRef}
                  key={`${sessionId}:${rtcAttemptKey}`}
                  sessionId={sessionId}
                  onConnected={(mode) => {
                    setRtcConnectedMode(mode)
                    setLiveReady(true)
                    setLiveError(null)
                  }}
                  onDimensions={(w, h) => {
                    setNatSize((prev) =>
                      prev.width === w && prev.height === h ? prev : { width: w, height: h }
                    )
                  }}
                  onFallback={() => {
                    setRtcConnectedMode(null)
                    setRtcEnabled(false)
                  }}
                />
              </View>
            )}
          </>
        )}
        {tapBox && renderRect.renderW > 0 && (
          <View
            pointerEvents="none"
            style={[
              styles.tapCropBox,
              {
                left: renderRect.offX + tapBox.x1 * renderRect.renderW,
                top: renderRect.offY + tapBox.y1 * renderRect.renderH,
                width: (tapBox.x2 - tapBox.x1) * renderRect.renderW,
                height: (tapBox.y2 - tapBox.y1) * renderRect.renderH,
              },
            ]}
          />
        )}
        {!effectiveLiveReady && (
          <View style={styles.loadingOverlay}>
            <ActivityIndicator color="#daf1ce" size="small" />
            <Text style={styles.loadingText}>正在等待摄像头回传实时帧…</Text>
          </View>
        )}
      </Pressable>

      {tapBox ? (
        <View style={styles.cropConfirmRow}>
          {onCaptureCleanCropped && (
            <Pressable
              disabled={remoteShutterBusy || paused}
              onPress={() => {
                const chosen = tapBox
                setTapCenter(null)
                onCaptureCleanCropped(chosen)
              }}
              style={({ pressed }) => [
                styles.captureBtn,
                (remoteShutterBusy || paused) && { opacity: 0.45 },
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.captureBtnText}>✂️ 只定格框中这题</Text>
            </Pressable>
          )}
          <Pressable
            disabled={paused}
            onPress={() => {
              const chosen = tapBox
              setTapCenter(null)
              setTranslateOpen(true)
              translateCropSeqRef.current += 1
              setTranslateCropReq({ id: translateCropSeqRef.current, kind: 'check', box: chosen })
            }}
            style={({ pressed }) => [
              styles.rotateHeaderBtn,
              styles.rotateHeaderBtnActive,
              paused && { opacity: 0.45 },
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.rotateHeaderText}>✅ 校验框中这题</Text>
          </Pressable>
          <Pressable
            disabled={paused}
            onPress={() => {
              const chosen = tapBox
              setTapCenter(null)
              setTranslateOpen(true)
              translateCropSeqRef.current += 1
              setTranslateCropReq({ id: translateCropSeqRef.current, kind: 'translate', box: chosen })
            }}
            style={({ pressed }) => [
              styles.rotateHeaderBtn,
              paused && { opacity: 0.45 },
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.rotateHeaderText}>📖 翻译框中这段</Text>
          </Pressable>
          {CROP_PRESETS.map((p) => {
            const active = cropPreset === p.key
            return (
              <Pressable
                key={p.key}
                onPress={() => setCropPreset(p.key)}
                style={[styles.zoomChip, active && styles.zoomChipActive]}
              >
                <Text style={[styles.zoomChipText, active && styles.zoomChipTextActive]}>
                  {p.label}
                </Text>
              </Pressable>
            )
          })}
          <Pressable
            onPress={() => setTapCenter(null)}
            style={({ pressed }) => [styles.miniChip, pressed && styles.pressed]}
          >
            <Text style={styles.miniChipText}>✕ 取消</Text>
          </Pressable>
        </View>
      ) : effectiveLiveReady ? (
        <Text style={styles.tapHint}>💡 轻点画面任意题目或英文段落，可「只定格这题」或「📖 翻译框中这段」</Text>
      ) : null}

      <View style={styles.controlsRow}>
        <View style={styles.ctrlGroup}>
          <Pressable
            onPress={() => setShowCamTune((v) => !v)}
            style={({ pressed }) => [
              styles.miniChip,
              showCamTune && styles.rotateChipActive,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.miniChipText}>
              {showCamTune ? '⚙️ 收起微调' : `⚙️ 机位微调 (${zoom}×·${rotation}°)`}
            </Text>
          </Pressable>
          {showCamTune && (
            <>
              {([1, 1.5, 2] as const).map((z) => {
                const active = zoom === z
                return (
                  <Pressable
                    key={z}
                    onPress={() => onUpdateCameraSettings({ zoom: z }, false)}
                    style={[styles.zoomChip, active && styles.zoomChipActive]}
                  >
                    <Text style={[styles.zoomChipText, active && styles.zoomChipTextActive]}>
                      {z}×
                    </Text>
                  </Pressable>
                )
              })}
              <Pressable
                onPress={() => stepRotation(270)}
                style={({ pressed }) => [styles.miniChip, pressed && styles.pressed]}
                accessibilityRole="button"
                accessibilityLabel="向左旋转画面90度"
              >
                <Text style={styles.miniChipText}>↺ 左转</Text>
              </Pressable>
              <Pressable
                onPress={() => stepRotation(90)}
                style={({ pressed }) => [
                  styles.miniChip,
                  rotation !== 0 && styles.rotateChipActive,
                  pressed && styles.pressed,
                ]}
                accessibilityRole="button"
                accessibilityLabel="向右旋转画面90度"
              >
                <Text style={styles.miniChipText}>↻ 右转 {rotation}°</Text>
              </Pressable>
              <Pressable
                onPress={() => onUpdateCameraSettings({ exposure: nextDeskExposure(exposure) }, false)}
                style={styles.miniChip}
              >
                <Text style={styles.miniChipText}>{DESK_EXPOSURE_LABELS[exposure]}</Text>
              </Pressable>
            </>
          )}
        </View>

        <View style={styles.ctrlGroup}>
          {onCaptureClean && (
            <Pressable
              disabled={remoteShutterBusy || paused}
              onPress={onCaptureClean}
              style={({ pressed }) => [
                styles.captureBtn,
                (remoteShutterBusy || paused) && { opacity: 0.45 },
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.captureBtnText}>📸 定格原题</Text>
            </Pressable>
          )}
          {onCaptureDraft && (
            <Pressable
              disabled={remoteShutterBusy || paused}
              onPress={onCaptureDraft}
              style={({ pressed }) => [
                styles.miniChip,
                (remoteShutterBusy || paused) && { opacity: 0.45 },
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.miniChipText}>📝 同步草稿</Text>
            </Pressable>
          )}
          {onScanSheet && (
            <Pressable
              disabled={remoteShutterBusy || paused}
              onPress={onScanSheet}
              style={({ pressed }) => [
                styles.miniChip,
                (remoteShutterBusy || paused) && { opacity: 0.45 },
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.miniChipText}>📄 整页切题</Text>
            </Pressable>
          )}
        </View>
      </View>

      {!!autoRotateTip && (
        <Text style={styles.tapHint}>{autoRotateTip}</Text>
      )}
      {translateOpen && (
        <DeskTranslatePanel
          sessionId={sessionId}
          cameraConnected={cameraConnected}
          paused={paused}
          lanPreviewUrl={lanPreviewUrl}
          captureRtcFrameB64={
            rtcLiveActive
              ? () => rtcViewerRef.current?.captureFrameB64() ?? Promise.resolve(null)
              : undefined
          }
          previewRevision={previewRevision}
          onRequestHdPreview={onRequestHdPreview}
          onRotate90={() => stepRotation(90)}
          onAutoRotate={() => void handleAutoRotate()}
          onOpenErrorBook={onOpenErrorBook}
          onMistakeSaved={onMistakeSaved}
          onCheckCompleted={onCheckCompleted}
          onRedoMistake={onRedoMistake}
          onPracticeMistake={onPracticeMistake}
          userId={userId}
          pendingCropRequest={translateCropReq}
          onClose={() => {
            setTranslateOpen(false)
            setTranslateCropReq(null)
          }}
        />
      )}
    </View>
  )
})

export default DeskLiveCameraView

const styles = StyleSheet.create({
  collapsedBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#255246',
    backgroundColor: '#0e2520',
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  collapsedMeta: { flex: 1, gap: 2 },
  collapsedBtns: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  translateBtnActive: { backgroundColor: '#daf1ce', borderColor: '#daf1ce' },
  translateBtnTextActive: { color: '#11392e' },
  collapsedTitle: { color: '#cde8da', fontSize: 13, fontWeight: '700' },
  collapsedSub: { color: '#7fa798', fontSize: 11 },
  expandBtn: {
    borderRadius: 12,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  expandBtnText: { color: '#11392e', fontSize: 12, fontWeight: '700' },
  card: {
    borderRadius: 20,
    borderWidth: 1,
    borderColor: 'rgba(110,231,183,0.34)',
    backgroundColor: '#0d221e',
    padding: 12,
    gap: 10,
  },
  cardCompact: { padding: 10, gap: 8 },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  liveBadge: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  liveDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#f59e0b' },
  liveDotOn: { backgroundColor: '#34d399' },
  liveBadgeText: { color: '#d7f4e5', fontSize: 12, fontWeight: '700' },
  headerActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  rotateHeaderBtn: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#367563',
    backgroundColor: '#14382f',
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  rotateHeaderBtnActive: {
    borderColor: '#6ee7b7',
    backgroundColor: '#1b4d3f',
  },
  rotateHeaderText: { color: '#daf1ce', fontSize: 11, fontWeight: '700' },
  hideBtn: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#316a5a',
    backgroundColor: '#163930',
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  hideBtnText: { color: '#bde8d3', fontSize: 11, fontWeight: '600' },
  viewport: {
    width: '100%',
    height: 220,
    borderRadius: 14,
    overflow: 'hidden',
    backgroundColor: '#050b09',
    borderWidth: 1,
    borderColor: '#1e4239',
    justifyContent: 'center',
    alignItems: 'center',
  },
  viewportTablet: { height: 270 },
  viewportCompact: { height: 185 },
  liveImg: {
    ...StyleSheet.absoluteFillObject,
    width: '100%',
    height: '100%',
  },
  slotFront: { zIndex: 2, opacity: 1 },
  slotBack: { zIndex: 1, opacity: 0.01 },
  tapCropBox: {
    position: 'absolute',
    zIndex: 4,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: '#6ee7b7',
    backgroundColor: 'rgba(110,231,183,0.18)',
  },
  cropConfirmRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  tapHint: {
    color: '#7da898',
    fontSize: 11,
  },
  loadingOverlay: {
    zIndex: 3,
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
  loadingText: { color: '#8bb3a4', fontSize: 12 },
  controlsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  ctrlGroup: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  zoomChip: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#2b584d',
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  zoomChipActive: { backgroundColor: '#daf1ce', borderColor: '#daf1ce' },
  zoomChipText: { color: '#c0ddd0', fontSize: 11, fontWeight: '600' },
  zoomChipTextActive: { color: '#11392e' },
  miniChip: {
    borderRadius: 9,
    borderWidth: 1,
    borderColor: '#2a544b',
    backgroundColor: '#112a24',
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  rotateChipActive: {
    borderColor: '#6ee7b7',
    backgroundColor: '#174237',
  },
  miniChipText: { color: '#d0e6dc', fontSize: 11, fontWeight: '600' },
  captureBtn: {
    borderRadius: 10,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  captureBtnText: { color: '#11392e', fontSize: 12, fontWeight: '700' },
  pressed: { opacity: 0.72 },
})
