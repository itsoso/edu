import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, DeskCameraExposure, DeskCameraSettings, DeskCameraTelemetry } from '../api'
import {
  DeskRtcConnectionStatus,
  DeskWebRtcViewer,
  isWebRtcSupported,
  toLanMjpegUrl,
} from '../lib/deskWebRtc'
import DeskWebTranslatePanel, {
  DeskLastCheckSummary,
  TranslateCropRequest,
} from './DeskWebTranslatePanel'

export type WebCropBox = { x1: number; y1: number; x2: number; y2: number }

const EXPOSURE_LABELS: Record<DeskCameraExposure, string> = {
  anti_glare: '🌑 抗反光',
  standard: '☀️ 标准',
  bright: '🔆 提亮',
}

function nextExposure(cur?: DeskCameraExposure): DeskCameraExposure {
  if (cur === 'anti_glare') return 'bright'
  if (cur === 'bright') return 'standard'
  return 'anti_glare'
}

const CROP_PRESETS = [
  { key: 'compact' as const, label: '紧凑', hw: 0.17, hh: 0.11 },
  { key: 'standard' as const, label: '标准', hw: 0.24, hh: 0.17 },
  { key: 'wide' as const, label: '大题含图', hw: 0.36, hh: 0.26 },
]
type CropPresetKey = (typeof CROP_PRESETS)[number]['key']

function buildCropBox(cx: number, cy: number, presetKey: CropPresetKey): WebCropBox {
  const p = CROP_PRESETS.find((it) => it.key === presetKey) ?? CROP_PRESETS[1]
  const w = Math.min(0.96, p.hw * 2)
  const h = Math.min(0.96, p.hh * 2)
  let x1 = cx - w / 2
  let y1 = cy - h / 2
  if (x1 < 0) x1 = 0
  if (y1 < 0) y1 = 0
  if (x1 + w > 1) x1 = Math.max(0, 1 - w)
  if (y1 + h > 1) y1 = Math.max(0, 1 - h)
  return {
    x1: Number(x1.toFixed(4)),
    y1: Number(y1.toFixed(4)),
    x2: Number(Math.min(1, x1 + w).toFixed(4)),
    y2: Number(Math.min(1, y1 + h).toFixed(4)),
  }
}

type Props = {
  sessionId: string
  cameraConnected: boolean
  paused: boolean
  cameraSettings?: DeskCameraSettings
  cameraTelemetry?: DeskCameraTelemetry | null
  lanPreviewUrl?: string | null
  previewRevision?: number
  remoteShutterBusy?: boolean
  onToggleLiveView: (enabled: boolean) => void
  onUpdateCameraSettings: (patch: Partial<DeskCameraSettings>, triggerPreview?: boolean) => void
  onCaptureClean?: () => void
  onCaptureCleanCropped?: (box: WebCropBox) => void
  onCaptureDraft?: () => void
  onRequestHdPreview?: () => Promise<void> | void
  onOpenErrorBook?: () => void
  onMistakeSaved?: (mistakeId: number) => void
  onCheckCompleted?: (summary: DeskLastCheckSummary) => void
  onRedoMistake?: (mistakeId: number, subject?: string) => void
  onPracticeMistake?: (mistakeId: number) => void
  userId?: string | number | null
}

/**
 * Web 观测台实时摄像头画面窗：
 * - 双缓冲零闪烁拉帧（HTTP 页面同 Wi-Fi 优先 5fps 局域网直连；HTTPS 页面自动走同源云中继避免 Mixed Content 拦截）；
 * - 点击画面任意题目 -> 出现荧光绿选框 + 紧凑/标准/大题含图三档速调 -> 一键「✂️ 只定格框中这题」；
 * - 一键切换「🌿 专注隐屏」，切后台标签页自动停止拉流。
 */
export default function DeskWebLiveView({
  sessionId,
  cameraConnected,
  paused,
  cameraSettings,
  cameraTelemetry = null,
  lanPreviewUrl = null,
  previewRevision = 0,
  remoteShutterBusy = false,
  onToggleLiveView,
  onUpdateCameraSettings,
  onCaptureClean,
  onCaptureCleanCropped,
  onCaptureDraft,
  onRequestHdPreview,
  onOpenErrorBook,
  onMistakeSaved,
  onCheckCompleted,
  onRedoMistake,
  onPracticeMistake,
  userId = null,
}: Props) {
  const liveViewOn = Boolean(cameraSettings?.live_view)
  const zoom = cameraSettings?.zoom ?? 1
  const rotation = cameraSettings?.rotation ?? 0
  const exposure: DeskCameraExposure = cameraSettings?.exposure ?? 'standard'
  const [autoRotating, setAutoRotating] = useState(false)
  const [autoRotateTip, setAutoRotateTip] = useState<string | null>(null)
  const [showCamTune, setShowCamTune] = useState(false)
  const autoRotateTimerRef = useRef<number | null>(null)
  const autoRotateGenRef = useRef(0)
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      autoRotateGenRef.current += 1
      if (autoRotateTimerRef.current !== null) {
        window.clearTimeout(autoRotateTimerRef.current)
        autoRotateTimerRef.current = null
      }
    }
  }, [])
  useEffect(() => {
    autoRotateGenRef.current += 1
    setAutoRotating(false)
    setAutoRotateTip(null)
  }, [sessionId])

  // HTTPS 页面禁止加载非加密 http:// 局域网地址，避免浏览器 Mixed Content 静默拦截
  const allowLanDirect = useMemo(() => {
    if (!lanPreviewUrl || !lanPreviewUrl.startsWith('http://')) return false
    if (typeof window !== 'undefined' && window.location?.protocol === 'https:') return false
    return true
  }, [lanPreviewUrl])
  const lanMjpegUrl = useMemo(
    () => (allowLanDirect ? toLanMjpegUrl(lanPreviewUrl) : null),
    [allowLanDirect, lanPreviewUrl]
  )

  const [slots, setSlots] = useState<[number, number]>([0, 0])
  const [slotRots, setSlotRots] = useState<[number, number]>([rotation, rotation])
  const [frontSlot, setFrontSlot] = useState<0 | 1>(0)
  const [liveReady, setLiveReady] = useState(false)
  const [liveError, setLiveError] = useState<string | null>(null)
  const [shownRev, setShownRev] = useState(0)
  const [useLanDirect, setUseLanDirect] = useState<boolean>(allowLanDirect)
  const [useLanMjpeg, setUseLanMjpeg] = useState<boolean>(Boolean(lanMjpegUrl))
  const [lanConfirmed, setLanConfirmed] = useState(false)
  const [rtcStatus, setRtcStatus] = useState<DeskRtcConnectionStatus>('idle')
  const [rtcMode, setRtcMode] = useState<'video' | 'datachannel' | null>(null)
  const [rtcFrameUrl, setRtcFrameUrl] = useState<string | null>(null)
  const [rtcStreamReady, setRtcStreamReady] = useState(false)
  const [rtcAttemptKey, setRtcAttemptKey] = useState(0)
  const [tapCenter, setTapCenter] = useState<{ cx: number; cy: number } | null>(null)
  const [cropPreset, setCropPreset] = useState<CropPresetKey>('standard')
  const [natSize, setNatSize] = useState({ width: 0, height: 0 })
  const [vpSize, setVpSize] = useState({ width: 0, height: 0 })
  const [expandedView, setExpandedView] = useState(false)
  const [translateOpen, setTranslateOpen] = useState(false)
  const [translateCropReq, setTranslateCropReq] = useState<TranslateCropRequest | null>(null)

  const latestRevRef = useRef(0)
  const slotsRef = useRef<[number, number]>([0, 0])
  const frontSlotRef = useRef<0 | 1>(0)
  const rotationRef = useRef(rotation)
  const lanFailRef = useRef(0)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const rtcVideoRef = useRef<HTMLVideoElement | null>(null)
  const rtcStreamRef = useRef<MediaStream | null>(null)
  const prevRtcBlobUrlRef = useRef<string | null>(null)
  const latestRtcBlobRef = useRef<Blob | null>(null)
  const translateCropSeqRef = useRef(0)

  const rtcLiveActive =
    rtcStatus === 'connected' &&
    ((rtcMode === 'video' && rtcStreamReady) || (rtcMode === 'datachannel' && Boolean(rtcFrameUrl)))
  const lanMjpegActive = allowLanDirect && useLanDirect && useLanMjpeg && Boolean(lanMjpegUrl)
  const effectiveLiveReady = liveReady || rtcLiveActive || (lanMjpegActive && lanConfirmed)

  slotsRef.current = slots
  frontSlotRef.current = frontSlot
  rotationRef.current = rotation

  useEffect(() => {
    setTapCenter(null)
  }, [rotation])

  const tapBox = useMemo(
    () => (tapCenter ? buildCropBox(tapCenter.cx, tapCenter.cy, cropPreset) : null),
    [tapCenter, cropPreset]
  )

  const stepRotation = useCallback(
    (delta: 90 | 270) => {
      const next = (((rotation + delta) % 360) as 0 | 90 | 180 | 270)
      onUpdateCameraSettings({ rotation: next }, false)
    },
    [rotation, onUpdateCameraSettings]
  )

  const visualDelta = useMemo(() => {
    if (!effectiveLiveReady || rtcLiveActive || (allowLanDirect && useLanDirect)) return 0
    const shownRot = slotRots[frontSlot] ?? rotation
    return (((rotation - shownRot) % 360) + 360) % 360
  }, [effectiveLiveReady, rtcLiveActive, allowLanDirect, useLanDirect, slotRots, frontSlot, rotation])

  const visualSwapped = visualDelta === 90 || visualDelta === 270
  const isPortraitFrame = Boolean(
    effectiveLiveReady &&
      natSize.width > 0 &&
      natSize.height > 0 &&
      (visualSwapped ? natSize.width > natSize.height : natSize.height > natSize.width)
  )

  const renderRect = useMemo(() => {
    const bw = vpSize.width
    const bh = vpSize.height
    const nw = visualSwapped ? natSize.height : natSize.width
    const nh = visualSwapped ? natSize.width : natSize.height
    if (!bw || !bh || !nw || !nh) return { offX: 0, offY: 0, renderW: 0, renderH: 0 }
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
    (slotIdx: 0 | 1): React.CSSProperties | undefined => {
      const delta =
        !liveReady || (allowLanDirect && useLanDirect)
          ? 0
          : (((rotation - (slotRots[slotIdx] ?? rotation)) % 360) + 360) % 360
      if (delta === 0) return undefined
      if ((delta === 90 || delta === 270) && vpSize.width > 0 && vpSize.height > 0) {
        return {
          width: `${vpSize.height}px`,
          height: `${vpSize.width}px`,
          left: `${(vpSize.width - vpSize.height) / 2}px`,
          top: `${(vpSize.height - vpSize.width) / 2}px`,
          inset: 'auto',
          transform: `rotate(${delta}deg)`,
        }
      }
      return { transform: `rotate(${delta}deg)` }
    },
    [liveReady, allowLanDirect, useLanDirect, rotation, slotRots, vpSize.width, vpSize.height]
  )

  useEffect(() => {
    const el = viewportRef.current
    if (!el || !liveViewOn) return
    const measure = () => {
      const r = el.getBoundingClientRect()
      if (r.width > 0 && r.height > 0) {
        setVpSize((prev) =>
          prev.width === r.width && prev.height === r.height
            ? prev
            : { width: r.width, height: r.height }
        )
      }
    }
    measure()
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure)
      ro.observe(el)
      return () => ro.disconnect()
    }
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [liveViewOn, cameraConnected])

  useEffect(() => {
    lanFailRef.current = 0
    latestRevRef.current = 0
    setLanConfirmed(false)
    setUseLanDirect(allowLanDirect)
    setUseLanMjpeg(Boolean(lanMjpegUrl))
  }, [allowLanDirect, lanMjpegUrl, sessionId])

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
      setRtcStatus('idle')
      setRtcMode(null)
      setRtcStreamReady(false)
      rtcStreamRef.current = null
      if (prevRtcBlobUrlRef.current) {
        URL.revokeObjectURL(prevRtcBlobUrlRef.current)
        prevRtcBlobUrlRef.current = null
      }
      setRtcFrameUrl(null)
    }
  }, [liveViewOn, cameraConnected, paused, sessionId])

  // WebRTC 局域网 P2P 直连（HTTPS 下与云中继并发握手：首帧立刻可见，连通瞬间无缝切 15–30fps 并暂停云轮询）
  useEffect(() => {
    if (!liveViewOn || !cameraConnected || paused || !sessionId || lanMjpegActive || !isWebRtcSupported()) {
      return
    }
    let cancelled = false
    const viewer = new DeskWebRtcViewer({
      sessionId,
      onMode: (m) => {
        if (!cancelled) setRtcMode(m)
      },
      onStateChange: (st) => {
        if (cancelled) return
        setRtcStatus(st)
        if (st === 'fallback' || st === 'idle') {
          setRtcStreamReady(false)
          rtcStreamRef.current = null
          latestRtcBlobRef.current = null
          if (rtcVideoRef.current) rtcVideoRef.current.srcObject = null
        }
      },
      onStream: (stream) => {
        if (cancelled) return
        rtcStreamRef.current = stream
        setRtcStreamReady(true)
        setLiveReady(true)
        setLiveError(null)
        if (rtcVideoRef.current) {
          rtcVideoRef.current.srcObject = stream
          void rtcVideoRef.current.play().catch(() => {})
        }
      },
      onFrameBlob: (blob) => {
        if (cancelled) return
        latestRtcBlobRef.current = blob
        const nextUrl = URL.createObjectURL(blob)
        const old = prevRtcBlobUrlRef.current
        prevRtcBlobUrlRef.current = nextUrl
        setRtcFrameUrl(nextUrl)
        setLiveReady(true)
        setLiveError(null)
        if (old) {
          window.setTimeout(() => URL.revokeObjectURL(old), 300)
        }
      },
    })
    viewer.start()
    return () => {
      cancelled = true
      viewer.stop()
      rtcStreamRef.current = null
      latestRtcBlobRef.current = null
      if (rtcVideoRef.current) rtcVideoRef.current.srcObject = null
      if (prevRtcBlobUrlRef.current) {
        URL.revokeObjectURL(prevRtcBlobUrlRef.current)
        prevRtcBlobUrlRef.current = null
      }
      setRtcFrameUrl(null)
      setRtcStreamReady(false)
      setRtcStatus('idle')
      setRtcMode(null)
    }
  }, [sessionId, liveViewOn, cameraConnected, paused, lanMjpegActive, rtcAttemptKey])

  useEffect(() => {
    if (
      rtcLiveActive &&
      rtcStreamReady &&
      rtcStreamRef.current &&
      rtcVideoRef.current &&
      rtcVideoRef.current.srcObject !== rtcStreamRef.current
    ) {
      rtcVideoRef.current.srcObject = rtcStreamRef.current
      void rtcVideoRef.current.play().catch(() => {})
    }
  }, [rtcLiveActive, rtcStreamReady, rtcMode])

  // 局域网单帧轮询兜底（仅 HTTP 页面且 MJPEG 流失败时降级到 5fps /frame.jpg）
  useEffect(() => {
    if (
      !liveViewOn ||
      !cameraConnected ||
      paused ||
      !sessionId ||
      !allowLanDirect ||
      !useLanDirect ||
      lanMjpegActive
    ) {
      return
    }
    let cancelled = false
    let seq = 0
    const id = window.setInterval(() => {
      if (cancelled || document.visibilityState !== 'visible') return
      seq += 1
      const back: 0 | 1 = frontSlotRef.current === 0 ? 1 : 0
      setSlots((prev) => (back === 0 ? [seq, prev[1]] : [prev[0], seq]))
    }, 220)
    return () => {
      cancelled = true
      window.clearInterval(id)
    }
  }, [sessionId, liveViewOn, cameraConnected, paused, allowLanDirect, useLanDirect, lanMjpegActive])

  // 同源云中继 2fps 驱动（WebRTC 或 HTTP 局域网直连激活时自动静默，断流即无缝接管）
  useEffect(() => {
    if (!liveViewOn || !cameraConnected || paused || !sessionId) return
    if ((allowLanDirect && useLanDirect) || rtcLiveActive) return
    let cancelled = false
    let inFlight = false
    let failCount = 0
    let emptyTicks = 0
    let timerId: number | null = null

    const tick = async () => {
      if (cancelled) return
      let nextDelayMs = emptyTicks >= 15 ? 2000 : 550
      let stopPolling = false
      if (!inFlight && document.visibilityState === 'visible') {
        inFlight = true
        try {
          const meta = await api.getDeskLiveFrameMeta(sessionId)
          if (cancelled) return
          failCount = 0
          if (meta?.ended) {
            setLiveReady(false)
            setLiveError(null)
            stopPolling = true
          } else if (meta?.paused) {
            setLiveReady(false)
            setLiveError(null)
            nextDelayMs = 1500
          } else if (meta?.has_live_frame && meta.live_revision > latestRevRef.current) {
            emptyTicks = 0
            setLiveError(null)
            latestRevRef.current = meta.live_revision
            const back: 0 | 1 = frontSlotRef.current === 0 ? 1 : 0
            const frameRot =
              typeof meta.rotation === 'number'
                ? ((meta.rotation % 360) + 360) % 360
                : rotationRef.current
            setSlots((prev) =>
              back === 0 ? [meta.live_revision, prev[1]] : [prev[0], meta.live_revision]
            )
            setSlotRots((prev) =>
              back === 0 ? [frameRot, prev[1]] : [prev[0], frameRot]
            )
            nextDelayMs = 550
          } else if (meta?.has_live_frame) {
            emptyTicks = 0
            setLiveError(null)
            nextDelayMs = 550
          } else {
            emptyTicks += 1
            if (emptyTicks >= 15) {
              nextDelayMs = 2000
              setLiveError('等待摄像头画面推流…可点「🔭 看一眼取景」或检查摄像头端提示')
            } else {
              setLiveError(null)
            }
          }
        } catch (err: any) {
          if (cancelled) return
          const status = Number(err?.status || 0)
          const msg = String(err?.message || '')
          if (
            status === 401 ||
            status === 403 ||
            status === 404 ||
            msg.includes('401') ||
            msg.includes('403') ||
            msg.includes('404')
          ) {
            setLiveReady(false)
            setLiveError('会话已结束或权限失效')
            stopPolling = true
          } else {
            failCount += 1
            nextDelayMs = Math.min(5000, 550 * Math.pow(2, Math.min(failCount, 3)))
            if (failCount >= 2) setLiveError('网络波动，正在自动重连…')
          }
        } finally {
          inFlight = false
        }
      }
      if (!cancelled && !stopPolling) {
        timerId = window.setTimeout(() => void tick(), nextDelayMs)
      }
    }

    void tick()
    return () => {
      cancelled = true
      if (timerId !== null) window.clearTimeout(timerId)
    }
  }, [sessionId, liveViewOn, cameraConnected, paused, allowLanDirect, useLanDirect, rtcLiveActive])

  const makeUrl = useCallback(
    (rev: number): string | undefined => {
      if (rev <= 0) return undefined
      if (allowLanDirect && useLanDirect && lanPreviewUrl) {
        const sep = lanPreviewUrl.includes('?') ? '&' : '?'
        return `${lanPreviewUrl}${sep}t=${rev}`
      }
      return `/api/desk/sessions/${sessionId}/live-frame?rev=${rev}`
    },
    [sessionId, allowLanDirect, useLanDirect, lanPreviewUrl]
  )

  const captureCurrentFrameBlob = useCallback(async (): Promise<Blob | null> => {
    // 1. WebRTC DataChannel 最新 JPEG Blob（零编码开销、100% 当下鲜帧）
    if (rtcLiveActive && rtcMode === 'datachannel' && latestRtcBlobRef.current) {
      return latestRtcBlobRef.current
    }
    // 2. WebRTC Video 流当前帧 Canvas 截图（0ms 鲜帧）
    const v = rtcVideoRef.current
    if (rtcLiveActive && rtcMode === 'video' && v && v.videoWidth > 0 && v.videoHeight > 0) {
      try {
        const c = document.createElement('canvas')
        const longEdge = Math.max(v.videoWidth, v.videoHeight)
        const scale = longEdge > 1440 ? 1440 / longEdge : 1
        c.width = Math.max(1, Math.round(v.videoWidth * scale))
        c.height = Math.max(1, Math.round(v.videoHeight * scale))
        const ctx = c.getContext('2d')
        if (ctx) {
          ctx.drawImage(v, 0, 0, c.width, c.height)
          return await new Promise<Blob | null>((resolve) =>
            c.toBlob((b) => resolve(b), 'image/jpeg', 0.85)
          )
        }
      } catch {
        /* fall back to server frame */
      }
    }
    // 3. HTTP 局域网直连时直接拉取最新单帧（1.6s 超时防半开挂死，避免云端 5s 节流滞后）
    if (allowLanDirect && useLanDirect && lanPreviewUrl) {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
      const timer = ctrl ? window.setTimeout(() => ctrl.abort(), 1600) : null
      try {
        const sep = lanPreviewUrl.includes('?') ? '&' : '?'
        const resp = await fetch(
          `${lanPreviewUrl}${sep}t=${Date.now()}`,
          ctrl ? { signal: ctrl.signal } : undefined
        )
        if (resp.ok) {
          const b = await resp.blob()
          if (b && b.size > 0) return b
        }
      } catch {
        /* fall back to server frame */
      } finally {
        if (timer !== null) window.clearTimeout(timer)
      }
    }
    return null
  }, [rtcLiveActive, rtcMode, allowLanDirect, useLanDirect, lanPreviewUrl])

  const handleAutoRotate = useCallback(async () => {
    if (paused || autoRotating) return
    const sid = sessionId
    const gen = ++autoRotateGenRef.current
    setAutoRotating(true)
    setAutoRotateTip(null)
    try {
      const blob = await captureCurrentFrameBlob().catch(() => null)
      if (!mountedRef.current || gen !== autoRotateGenRef.current || sid !== sessionIdRef.current) return
      const res = await api.autoRotateDeskCamera(sid, blob)
      if (!mountedRef.current || gen !== autoRotateGenRef.current || sid !== sessionIdRef.current) return
      if (res?.ok) {
        if (res.applied_delta && res.applied_delta !== 0) {
          onUpdateCameraSettings({ rotation: res.rotation }, false)
          setAutoRotateTip(`🧭 已自动摆正（旋转 ${res.applied_delta}° → ${res.rotation}°）`)
        } else {
          setAutoRotateTip(res.reason ? `🧭 ${res.reason}` : '🧭 当前画面已正向，无需旋转')
        }
        if (autoRotateTimerRef.current !== null) window.clearTimeout(autoRotateTimerRef.current)
        autoRotateTimerRef.current = window.setTimeout(() => {
          if (mountedRef.current) setAutoRotateTip(null)
        }, 3200)
      }
    } catch {
      if (mountedRef.current && gen === autoRotateGenRef.current && sid === sessionIdRef.current) {
        setAutoRotateTip('⚠️ 自动摆正暂不可用，可手动点 🔄 旋转')
      }
    } finally {
      if (mountedRef.current && gen === autoRotateGenRef.current) setAutoRotating(false)
    }
  }, [paused, autoRotating, captureCurrentFrameBlob, sessionId, onUpdateCameraSettings])

  const handleViewportClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (paused || !effectiveLiveReady) return
    const rect = e.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height || !natSize.width || !natSize.height) return
    const nw = visualSwapped ? natSize.height : natSize.width
    const nh = visualSwapped ? natSize.width : natSize.height
    const imgAspect = nw / nh
    const boxAspect = rect.width / rect.height
    let offX = 0
    let offY = 0
    let renderW = rect.width
    let renderH = rect.height
    if (imgAspect > boxAspect) {
      renderH = rect.width / imgAspect
      offY = (rect.height - renderH) / 2
    } else {
      renderW = rect.height * imgAspect
      offX = (rect.width - renderW) / 2
    }
    setVpSize((prev) =>
      prev.width === rect.width && prev.height === rect.height
        ? prev
        : { width: rect.width, height: rect.height }
    )
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left - offX) / renderW))
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top - offY) / renderH))
    setTapCenter({ cx: nx, cy: ny })
  }

  const handleImgError = () => {
    if (allowLanDirect && useLanDirect) {
      lanFailRef.current += 1
      if (lanFailRef.current >= 2) {
        setUseLanDirect(false)
        setLanConfirmed(false)
        latestRevRef.current = 0
        slotsRef.current = [0, 0]
        setSlots([0, 0])
      }
    }
  }

  if (!cameraConnected) return null

  if (!liveViewOn) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#255246] bg-[#0e2520] px-4 py-3 text-left">
        <div>
          <div className="text-sm font-semibold text-[#cde8da]">
            🌿 专注隐屏中（摄像头后台静默守护）
          </div>
          <div className="text-xs text-[#7fa798]">
            展开即可实时看桌面纸面、点选单题直裁或调焦曝光
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={paused}
            onClick={() => {
              setTranslateOpen(true)
              translateCropSeqRef.current += 1
              setTranslateCropReq({ id: translateCropSeqRef.current, kind: 'check', box: null })
              onToggleLiveView(true)
            }}
            className="rounded-xl border border-emerald-300/70 bg-[#174839] px-3 py-2 text-xs font-semibold text-[#e6faef] disabled:opacity-45"
          >
            ✅ 核对作答
          </button>
          <button
            type="button"
            disabled={paused}
            onClick={() => {
              setTranslateOpen(true)
              onToggleLiveView(true)
            }}
            className="rounded-xl border border-[#316a5a] bg-[#163930] px-3 py-2 text-xs font-semibold text-[#daf1ce] disabled:opacity-45"
          >
            📖 实时翻译
          </button>
          <button
            type="button"
            disabled={paused}
            onClick={() => onToggleLiveView(true)}
            className="rounded-xl bg-[#daf1ce] px-3.5 py-2 text-xs font-semibold text-[#11392e] disabled:opacity-45"
          >
            📺 实时画面
          </button>
        </div>
      </div>
    )
  }

  const url0 = makeUrl(slots[0])
  const url1 = makeUrl(slots[1])

  return (
    <div className="rounded-3xl border border-emerald-400/35 bg-[#0d221e] p-4 text-left space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-[#d7f4e5]">
          <span
            className={`inline-block h-2 w-2 rounded-full ${
              effectiveLiveReady ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'
            }`}
          />
          <span>
            {paused
              ? '已暂停'
              : liveError && !rtcLiveActive
                ? liveError
                : effectiveLiveReady
                  ? rtcLiveActive
                    ? rtcMode === 'video'
                      ? '⚡ WebRTC 局域网直连 · 20fps'
                      : '⚡ WebRTC 局域网直连 · 15fps'
                    : lanMjpegActive && lanConfirmed
                      ? '⚡ 局域网 MJPEG · 15fps'
                      : lanConfirmed && useLanDirect
                        ? '⚡ 局域网直连 · 5fps'
                        : `实时画面${shownRev > 0 ? ` · #${shownRev}` : ''}`
                  : '连接实时画面中…'}
          </span>
          {cameraTelemetry && typeof cameraTelemetry.battery_pct === 'number' && (
            <span
              className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                cameraTelemetry.battery_pct <= 20 && !cameraTelemetry.charging
                  ? 'border-amber-400/60 bg-amber-950/60 text-amber-200'
                  : 'border-[#275147] bg-[#102923] text-[#a9d1c2]'
              }`}
            >
              {cameraTelemetry.charging
                ? `⚡ ${cameraTelemetry.battery_pct}%`
                : cameraTelemetry.battery_pct <= 20
                  ? `🪫 低电 ${cameraTelemetry.battery_pct}%·建议插电`
                  : `🔋 ${cameraTelemetry.battery_pct}%`}
            </span>
          )}
          {cameraTelemetry &&
            (cameraTelemetry.thermal === 'serious' || cameraTelemetry.thermal === 'critical') && (
              <span className="rounded-full border border-rose-400/50 bg-rose-950/50 px-2 py-0.5 text-[11px] text-rose-200">
                🌡️ 相机偏热已降帧
              </span>
            )}
          {autoRotateTip && (
            <span className="rounded-full border border-emerald-400/45 bg-emerald-950/55 px-2 py-0.5 text-[11px] text-emerald-200">
              {autoRotateTip}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!rtcLiveActive && rtcStatus === 'fallback' && !lanMjpegActive && !paused && isWebRtcSupported() && (
            <button
              type="button"
              onClick={() => setRtcAttemptKey((k) => k + 1)}
              className="rounded-xl border border-[#2a544b] bg-[#112a24] px-2.5 py-1 text-xs text-[#d0e6dc]"
            >
              ⚡ 试 WebRTC
            </button>
          )}
          {allowLanDirect && !useLanDirect && !paused && (
            <button
              type="button"
              onClick={() => {
                lanFailRef.current = 1
                latestRevRef.current = 0
                setLanConfirmed(false)
                setLiveError(null)
                setUseLanMjpeg(Boolean(lanMjpegUrl))
                setUseLanDirect(true)
              }}
              className="rounded-xl border border-[#2a544b] bg-[#112a24] px-2.5 py-1 text-xs text-[#d0e6dc]"
            >
              ⚡ 试直连
            </button>
          )}
          {!paused && (
            <>
              <button
                type="button"
                onClick={() => {
                  setTranslateOpen(true)
                  translateCropSeqRef.current += 1
                  setTranslateCropReq({ id: translateCropSeqRef.current, kind: 'check', box: null })
                }}
                className="rounded-xl border border-emerald-300/70 bg-[#174839] px-3 py-1 text-xs font-semibold text-[#e6faef]"
              >
                ✅ 核对作答
              </button>
              <button
                type="button"
                onClick={() =>
                  setTranslateOpen((v) => {
                    if (v) setTranslateCropReq(null)
                    return !v
                  })
                }
                className={`rounded-xl border px-3 py-1 text-xs font-semibold ${
                  translateOpen
                    ? 'border-[#daf1ce] bg-[#daf1ce] text-[#11392e]'
                    : 'border-emerald-300/60 bg-[#143c32] text-[#daf1ce]'
                }`}
              >
                📖 实时翻译
              </button>
              <button
                type="button"
                onClick={() => stepRotation(90)}
                className={`rounded-xl border px-3 py-1 text-xs font-semibold ${
                  rotation !== 0
                    ? 'border-emerald-300/70 bg-[#1b4d3f] text-[#daf1ce]'
                    : 'border-[#367563] bg-[#14382f] text-[#daf1ce]'
                }`}
              >
                🔄 旋转{rotation !== 0 ? ` ${rotation}°` : ''}
              </button>
              <button
                type="button"
                disabled={autoRotating}
                onClick={() => void handleAutoRotate()}
                className="rounded-xl border border-[#367563] bg-[#14382f] px-2.5 py-1 text-xs font-medium text-[#daf1ce] disabled:opacity-45"
              >
                {autoRotating ? '🧭 摆正中…' : '🧭 自动摆正'}
              </button>
              <button
                type="button"
                onClick={() => setExpandedView((v) => !v)}
                className={`rounded-xl border px-2.5 py-1 text-xs font-medium ${
                  expandedView
                    ? 'border-emerald-300/70 bg-[#1b4d3f] text-[#daf1ce]'
                    : 'border-[#2a544b] bg-[#112a24] text-[#d0e6dc]'
                }`}
              >
                {expandedView ? '⤡ 收小' : '⤢ 大窗'}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => onToggleLiveView(false)}
            className="rounded-xl border border-[#316a5a] bg-[#163930] px-3 py-1 text-xs font-medium text-[#bde8d3]"
          >
            🌿 专注隐屏
          </button>
        </div>
      </div>

      <div
        ref={viewportRef}
        onClick={handleViewportClick}
        className={`relative w-full cursor-crosshair overflow-hidden rounded-2xl border border-[#1e4239] bg-[#050b09] transition-[height] duration-200 ${
          expandedView
            ? 'h-[28rem] sm:h-[34rem]'
            : isPortraitFrame
              ? 'h-80 sm:h-[26rem]'
              : 'h-64 sm:h-72'
        }`}
      >
        {rtcLiveActive && rtcMode === 'video' ? (
          <video
            ref={rtcVideoRef}
            autoPlay
            playsInline
            muted
            onLoadedMetadata={(e) => {
              const vw = e.currentTarget.videoWidth
              const vh = e.currentTarget.videoHeight
              if (vw > 0 && vh > 0) {
                setNatSize((prev) =>
                  prev.width === vw && prev.height === vh ? prev : { width: vw, height: vh }
                )
              }
            }}
            onResize={(e) => {
              const vw = e.currentTarget.videoWidth
              const vh = e.currentTarget.videoHeight
              if (vw > 0 && vh > 0) {
                setNatSize((prev) =>
                  prev.width === vw && prev.height === vh ? prev : { width: vw, height: vh }
                )
              }
            }}
            className="absolute inset-0 z-20 h-full w-full object-contain"
          />
        ) : rtcLiveActive && rtcMode === 'datachannel' && rtcFrameUrl ? (
          <img
            src={rtcFrameUrl}
            alt="WebRTC 局域网实时画面"
            onLoad={(e) => {
              const nw = e.currentTarget.naturalWidth
              const nh = e.currentTarget.naturalHeight
              if (nw > 0 && nh > 0) {
                setNatSize((prev) =>
                  prev.width === nw && prev.height === nh ? prev : { width: nw, height: nh }
                )
              }
            }}
            className="absolute inset-0 z-20 h-full w-full object-contain"
          />
        ) : lanMjpegActive && lanMjpegUrl ? (
          <img
            src={lanMjpegUrl}
            alt="局域网 MJPEG 实时画面"
            onLoad={(e) => {
              const nw = e.currentTarget.naturalWidth
              const nh = e.currentTarget.naturalHeight
              if (nw > 0 && nh > 0) {
                setNatSize((prev) =>
                  prev.width === nw && prev.height === nh ? prev : { width: nw, height: nh }
                )
              }
              setLiveReady(true)
              setLanConfirmed(true)
              lanFailRef.current = 0
            }}
            onError={() => {
              setUseLanMjpeg(false)
              setLanConfirmed(false)
            }}
            className="absolute inset-0 z-20 h-full w-full object-contain"
          />
        ) : (
          <>
            {url0 && (
              <img
                src={url0}
                alt="摄像头实时画面 A"
                style={slotVisualStyle(0)}
                onLoad={(e) => {
                  const nw = e.currentTarget.naturalWidth
                  const nh = e.currentTarget.naturalHeight
                  if (nw > 0 && nh > 0) {
                    setNatSize((prev) =>
                      prev.width === nw && prev.height === nh ? prev : { width: nw, height: nh }
                    )
                  }
                  setLiveReady(true)
                  if (useLanDirect && allowLanDirect) {
                    lanFailRef.current = 0
                    setLanConfirmed(true)
                  }
                  const [r0, r1] = slotsRef.current
                  if (r0 > r1) {
                    setFrontSlot(0)
                    setShownRev(r0)
                  }
                }}
                onError={handleImgError}
                className={`absolute inset-0 h-full w-full object-contain ${
                  frontSlot === 0 ? 'z-20 opacity-100' : 'z-10 opacity-0'
                }`}
              />
            )}
            {url1 && (
              <img
                src={url1}
                alt="摄像头实时画面 B"
                style={slotVisualStyle(1)}
                onLoad={(e) => {
                  const nw = e.currentTarget.naturalWidth
                  const nh = e.currentTarget.naturalHeight
                  if (nw > 0 && nh > 0) {
                    setNatSize((prev) =>
                      prev.width === nw && prev.height === nh ? prev : { width: nw, height: nh }
                    )
                  }
                  setLiveReady(true)
                  if (useLanDirect && allowLanDirect) {
                    lanFailRef.current = 0
                    setLanConfirmed(true)
                  }
                  const [r0, r1] = slotsRef.current
                  if (r1 > r0) {
                    setFrontSlot(1)
                    setShownRev(r1)
                  }
                }}
                onError={handleImgError}
                className={`absolute inset-0 h-full w-full object-contain ${
                  frontSlot === 1 ? 'z-20 opacity-100' : 'z-10 opacity-0'
                }`}
              />
            )}
          </>
        )}
        {tapBox && renderRect.renderW > 0 && renderRect.renderH > 0 && (
          <div
            style={{
              left: renderRect.offX + tapBox.x1 * renderRect.renderW,
              top: renderRect.offY + tapBox.y1 * renderRect.renderH,
              width: (tapBox.x2 - tapBox.x1) * renderRect.renderW,
              height: (tapBox.y2 - tapBox.y1) * renderRect.renderH,
            }}
            className="pointer-events-none absolute z-30 rounded-lg border-2 border-emerald-300 bg-emerald-300/20"
          />
        )}
        {!effectiveLiveReady && (
          <div className="absolute inset-0 z-30 flex items-center justify-center text-xs text-[#8bb3a4]">
            正在等待摄像头回传实时帧…
          </div>
        )}
      </div>

      {tapBox ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {onCaptureCleanCropped && (
            <button
              type="button"
              disabled={remoteShutterBusy || paused}
              onClick={() => {
                const chosen = tapBox
                setTapCenter(null)
                onCaptureCleanCropped(chosen)
              }}
              className="rounded-xl bg-[#daf1ce] px-3 py-1.5 font-semibold text-[#11392e] disabled:opacity-45"
            >
              ✂️ 只定格框中这题
            </button>
          )}
          <button
            type="button"
            disabled={paused}
            onClick={() => {
              const chosen = tapBox
              setTapCenter(null)
              setTranslateOpen(true)
              translateCropSeqRef.current += 1
              setTranslateCropReq({ id: translateCropSeqRef.current, kind: 'check', box: chosen })
            }}
            className="rounded-xl border border-emerald-300/70 bg-[#1a5241] px-3 py-1.5 font-semibold text-[#e6faef] disabled:opacity-45"
          >
            ✅ 校验框中这题
          </button>
          <button
            type="button"
            disabled={paused}
            onClick={() => {
              const chosen = tapBox
              setTapCenter(null)
              setTranslateOpen(true)
              translateCropSeqRef.current += 1
              setTranslateCropReq({ id: translateCropSeqRef.current, kind: 'translate', box: chosen })
            }}
            className="rounded-xl border border-emerald-300/70 bg-[#174437] px-3 py-1.5 font-semibold text-[#e2f8ec] disabled:opacity-45"
          >
            📖 翻译框中这段
          </button>
          {CROP_PRESETS.map((p) => (
            <button
              key={p.key}
              type="button"
              onClick={() => setCropPreset(p.key)}
              className={`rounded-lg border px-2.5 py-1 ${
                cropPreset === p.key
                  ? 'border-[#daf1ce] bg-[#daf1ce] font-semibold text-[#11392e]'
                  : 'border-[#2b584d] text-[#c0ddd0]'
              }`}
            >
              {p.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setTapCenter(null)}
            className="rounded-lg border border-[#2a544b] px-2.5 py-1 text-[#d0e6dc]"
          >
            ✕ 取消
          </button>
        </div>
      ) : effectiveLiveReady ? (
        <div className="text-[11px] text-[#7da898]">
          💡 点击画面任意题目或英文段落，可一键「只定格这题」或「📖 翻译框中这段」
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowCamTune((v) => !v)}
            className={`rounded-lg border px-2.5 py-1 transition ${
              showCamTune
                ? 'border-emerald-300/60 bg-[#174237] text-[#daf1ce]'
                : 'border-[#2a544b] bg-[#112a24] text-[#9fc3b4]'
            }`}
          >
            {showCamTune ? '⚙️ 收起机位微调' : `⚙️ 机位微调 (${zoom}× · ${rotation}°)`}
          </button>
          {showCamTune && (
            <>
              {([1, 1.5, 2] as const).map((z) => (
                <button
                  key={z}
                  type="button"
                  onClick={() => onUpdateCameraSettings({ zoom: z }, false)}
                  className={`rounded-lg border px-2 py-1 font-mono ${
                    zoom === z
                      ? 'border-[#daf1ce] bg-[#daf1ce] font-semibold text-[#11392e]'
                      : 'border-[#2b584d] text-[#c0ddd0]'
                  }`}
                >
                  {z}×
                </button>
              ))}
              <button
                type="button"
                onClick={() => stepRotation(270)}
                className="rounded-lg border border-[#2a544b] bg-[#112a24] px-2.5 py-1 text-[#d0e6dc]"
              >
                ↺ 左转
              </button>
              <button
                type="button"
                onClick={() => stepRotation(90)}
                className={`rounded-lg border px-2.5 py-1 ${
                  rotation !== 0
                    ? 'border-emerald-300/70 bg-[#174237] text-[#daf1ce]'
                    : 'border-[#2a544b] bg-[#112a24] text-[#d0e6dc]'
                }`}
              >
                ↻ 右转 {rotation}°
              </button>
              <button
                type="button"
                onClick={() =>
                  onUpdateCameraSettings({ exposure: nextExposure(exposure) }, false)
                }
                className="rounded-lg border border-[#2a544b] bg-[#112a24] px-2.5 py-1 text-[#d0e6dc]"
              >
                {EXPOSURE_LABELS[exposure]}
              </button>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {onCaptureClean && (
            <button
              type="button"
              disabled={remoteShutterBusy || paused}
              onClick={onCaptureClean}
              className="rounded-xl bg-[#daf1ce] px-3 py-1.5 font-semibold text-[#11392e] disabled:opacity-45"
            >
              📸 定格原题
            </button>
          )}
          {onCaptureDraft && (
            <button
              type="button"
              disabled={remoteShutterBusy || paused}
              onClick={onCaptureDraft}
              className="rounded-lg border border-[#2a544b] bg-[#112a24] px-2.5 py-1 text-[#d0e6dc] disabled:opacity-45"
            >
              📝 同步草稿
            </button>
          )}
        </div>
      </div>
      {translateOpen && (
        <DeskWebTranslatePanel
          sessionId={sessionId}
          cameraConnected={cameraConnected}
          paused={paused}
          previewRevision={previewRevision}
          captureFrameBlob={captureCurrentFrameBlob}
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
    </div>
  )
}
