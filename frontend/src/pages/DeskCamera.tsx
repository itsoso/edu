import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api } from '../api'

type PairedInfo = {
  sessionId: string
  cameraToken: string
  experimentMode: 'A_timer' | 'B_vision'
}

type RotationDeg = 0 | 90 | 180 | 270
type ZoomPreset = 1 | 1.5 | 2

const GRID_COLS = 6
const GRID_ROWS = 4
const CAM_SESSION_KEY = 'edu_desk_cam_session_v1'
const CAM_PREFS_KEY = 'edu_desk_cam_prefs_v1'

function loadCameraPrefs(): { zoom: ZoomPreset; rotation: RotationDeg } {
  try {
    const raw = localStorage.getItem(CAM_PREFS_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      const zoom: ZoomPreset = parsed.zoom === 1.5 || parsed.zoom === 2 ? parsed.zoom : 1
      const rotation: RotationDeg =
        parsed.rotation === 90 || parsed.rotation === 180 || parsed.rotation === 270
          ? parsed.rotation
          : 0
      return { zoom, rotation }
    }
  } catch {
    /* ignore storage errors */
  }
  return { zoom: 1, rotation: 0 }
}

function saveCameraPrefs(zoom: ZoomPreset, rotation: RotationDeg) {
  try {
    localStorage.setItem(CAM_PREFS_KEY, JSON.stringify({ zoom, rotation }))
  } catch {
    /* ignore */
  }
}

function loadSavedPairing(): PairedInfo | null {
  try {
    const raw = sessionStorage.getItem(CAM_SESSION_KEY)
    if (!raw) return null
    const p = JSON.parse(raw)
    if (p?.sessionId && p?.cameraToken) {
      return {
        sessionId: String(p.sessionId),
        cameraToken: String(p.cameraToken),
        experimentMode: p.experimentMode === 'B_vision' ? 'B_vision' : 'A_timer',
      }
    }
  } catch {
    /* ignore */
  }
  return null
}

function savePairing(info: PairedInfo | null) {
  try {
    if (info) sessionStorage.setItem(CAM_SESSION_KEY, JSON.stringify(info))
    else sessionStorage.removeItem(CAM_SESSION_KEY)
  } catch {
    /* ignore */
  }
}

function computeBlockLumas(rgba: Uint8ClampedArray, w: number, h: number): number[] {
  const blocks = new Array(GRID_COLS * GRID_ROWS).fill(0)
  const counts = new Array(GRID_COLS * GRID_ROWS).fill(0)
  for (let y = 0; y < h; y++) {
    const by = Math.min(GRID_ROWS - 1, Math.floor((y * GRID_ROWS) / h))
    for (let x = 0; x < w; x++) {
      const bx = Math.min(GRID_COLS - 1, Math.floor((x * GRID_COLS) / w))
      const idx = (y * w + x) * 4
      const luma = rgba[idx] * 0.299 + rgba[idx + 1] * 0.587 + rgba[idx + 2] * 0.114
      const b = by * GRID_COLS + bx
      blocks[b] += luma
      counts[b] += 1
    }
  }
  return blocks.map((sum, i) => (counts[i] ? sum / counts[i] : 0))
}

/**
 * 将高分辨率视频流按当前变焦倍率居中裁切，并按机位旋转角度校正为正向画面。
 * 同时用于上传给视觉模型的高清抓拍与 1fps 本地运动/擦改检测，保证旁桌干扰不入画面。
 */
function drawZoomedRotatedFrame(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  outW: number,
  outH: number,
  zoom: ZoomPreset,
  rotation: RotationDeg
) {
  const vw = video.videoWidth
  const vh = video.videoHeight
  const sw = vw / zoom
  const sh = vh / zoom
  const sx = (vw - sw) / 2
  const sy = (vh - sh) / 2

  ctx.save()
  ctx.translate(outW / 2, outH / 2)
  if (rotation !== 0) {
    ctx.rotate((rotation * Math.PI) / 180)
  }
  const drawW = rotation === 90 || rotation === 270 ? outH : outW
  const drawH = rotation === 90 || rotation === 270 ? outW : outH
  ctx.drawImage(video, sx, sy, sw, sh, -drawW / 2, -drawH / 2, drawW, drawH)
  ctx.restore()
}

/**
 * iPhone 17 Pro Max 零安装 Safari 俯拍采集端 (/desk/camera)
 *
 * 特点:
 * - 免登录，凭 iPad 上生成的 6 位一次性配对码或扫码兑换临时 camera_token（刷新自动续接）
 * - 仅开后置视频，绝不请求麦克风权限，绝不录制视频文件，自动启用 Screen Wake Lock 防息屏
 * - 支持 1× / 1.5× / 2× 高清中心裁切变焦 + 0°/90°/180°/270° 机位旋转校准（本地持久化记忆）
 * - 支持接收 iPad 远程快门指令（capture_clean / capture_draft），全程免起身碰灯杆
 * - 1fps 轻量本地 Canvas 帧差 + 手部遮挡 + 局部反复擦改检测（限定在变焦纸面区域内，屏蔽邻桌干扰）
 */
export default function DeskCamera() {
  const [params] = useSearchParams()
  const initialPrefs = loadCameraPrefs()
  const [codeInput, setCodeInput] = useState((params.get('code') || '').toUpperCase())
  const [paired, setPaired] = useState<PairedInfo | null>(null)
  const [cameraReady, setCameraReady] = useState(false)
  const [wakeLocked, setWakeLocked] = useState(false)
  const [zoom, setZoom] = useState<ZoomPreset>(initialPrefs.zoom)
  const [rotation, setRotation] = useState<RotationDeg>(initialPrefs.rotation)
  const [remotePaused, setRemotePaused] = useState(false)
  const [remoteEnded, setRemoteEnded] = useState(false)
  const [remoteProblemLabel, setRemoteProblemLabel] = useState<string>('')
  const [autoWatch, setAutoWatch] = useState(true)
  const [dimScreen, setDimScreen] = useState(false)
  const [statusText, setStatusText] = useState('扫码或输入 iPad 上的 6 位配对码开始')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [cleanLocked, setCleanLocked] = useState(false)
  const [draftCount, setDraftCount] = useState(0)

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const wakeLockRef = useRef<any>(null)
  const prevSampleRef = useRef<Uint8ClampedArray | null>(null)
  const prevSettledBlocksRef = useRef<number[] | null>(null)
  const darkenedBlockTsRef = useRef<Record<number, number>>({})
  const eraseHistoryRef = useRef<Record<number, number[]>>({})
  const stableTicksRef = useRef(0)
  const pendingStrokeRef = useRef(false)
  const occludedRef = useRef(false)
  const remoteProblemIdRef = useRef<string | null>(null)
  const handledCmdIdsRef = useRef<Set<string>>(new Set())
  const zoomRef = useRef<ZoomPreset>(zoom)
  const rotationRef = useRef<RotationDeg>(rotation)
  const autoResumedRef = useRef(false)
  const mountedRef = useRef(true)
  const remoteEndedRef = useRef(false)
  const cameraStartingRef = useRef(false)
  const cleanLockInFlightRef = useRef(false)
  const draftInFlightRef = useRef(false)
  const previewInFlightRef = useRef(false)
  const wakeLockGenRef = useRef(0)
  const lastRemoteSettingsKeyRef = useRef<string>('1:0:false')

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    remoteEndedRef.current = remoteEnded
  }, [remoteEnded])

  useEffect(() => {
    zoomRef.current = zoom
    rotationRef.current = rotation
    saveCameraPrefs(zoom, rotation)
    // 切换变焦或旋转时重置帧差基准，防止误判一次整屏大变化
    prevSampleRef.current = null
    prevSettledBlocksRef.current = null
    darkenedBlockTsRef.current = {}
    eraseHistoryRef.current = {}
  }, [zoom, rotation])

  const releaseWakeLock = useCallback(() => {
    wakeLockGenRef.current += 1
    if (wakeLockRef.current) {
      void wakeLockRef.current.release?.().catch(() => {})
      wakeLockRef.current = null
    }
    setWakeLocked(false)
  }, [])

  const requestWakeLock = useCallback(async () => {
    const wl = (navigator as any)?.wakeLock
    if (!wl?.request || document.visibilityState !== 'visible') return
    const gen = ++wakeLockGenRef.current
    try {
      const sentinel = await wl.request('screen')
      if (gen !== wakeLockGenRef.current || !mountedRef.current || remoteEndedRef.current) {
        void sentinel.release?.().catch(() => {})
        return
      }
      if (wakeLockRef.current && wakeLockRef.current !== sentinel) {
        void wakeLockRef.current.release?.().catch(() => {})
      }
      wakeLockRef.current = sentinel
      setWakeLocked(true)
      sentinel.addEventListener?.('release', () => {
        if (wakeLockRef.current === sentinel) {
          wakeLockRef.current = null
          setWakeLocked(false)
        }
      })
    } catch {
      if (mountedRef.current) setWakeLocked(false)
    }
  }, [])

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop())
      streamRef.current = null
    }
    releaseWakeLock()
    setCameraReady(false)
  }, [releaseWakeLock])

  const startCamera = useCallback(async () => {
    if (cameraStartingRef.current || streamRef.current) return
    setError(null)
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('当前浏览器不支持相机采集，请使用 HTTPS 或本地局域网 Safari 打开')
      return
    }
    cameraStartingRef.current = true
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 2560 },
          height: { ideal: 1440 },
        },
      })
      // 若等待授权期间组件已卸载或远端已结束会话，立即停止 MediaStream 防止后置摄像头泄漏
      if (!mountedRef.current || remoteEndedRef.current) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      const existingStream = streamRef.current as MediaStream | null
      if (existingStream) {
        existingStream.getTracks().forEach((t) => t.stop())
      }
      streamRef.current = stream
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        await videoRef.current.play()
      }
      setCameraReady(true)
      void requestWakeLock()
      setStatusText('后置主摄已就绪 · 可直接在 iPad 远程拍原题')
    } catch (e: any) {
      if (mountedRef.current) {
        setError(`相机启动失败：${e?.message || '请允许 Safari 使用后置摄像头'}`)
      }
    } finally {
      cameraStartingRef.current = false
    }
  }, [requestWakeLock])

  const doPair = useCallback(
    async (rawCode: string) => {
      const clean = rawCode.trim().toUpperCase()
      if (clean.length < 4) return
      setBusy(true)
      setError(null)
      try {
        const res = await api.pairDeskCamera(clean, 'web-iphone')
        const info: PairedInfo = {
          sessionId: res.session_id,
          cameraToken: res.camera_token,
          experimentMode: res.experiment_mode,
        }
        savePairing(info)
        setPaired(info)
        setRemoteEnded(false)
        setRemotePaused(false)
        remoteProblemIdRef.current = res.problem?.problem_id || null
        setRemoteProblemLabel(res.problem?.label || '')
        setCleanLocked(Boolean(res.problem?.has_clean_frame))
        setDraftCount(res.problem?.draft_frame_count || 0)
        setStatusText('已与 iPad 配对，正在打开后置主摄…')
        await startCamera()
      } catch (e: any) {
        setError(
          e?.message === 'invalid_or_expired_pair_code'
            ? '配对码无效或已过期，请在 iPad 刷新'
            : e?.message === 'too_many_pair_attempts'
              ? '尝试次数过多，请稍后再试'
              : e?.message || '配对失败'
        )
      } finally {
        setBusy(false)
      }
    },
    [startCamera]
  )

  // URL 带有 ?code= 时自动配对；否则尝试从 sessionStorage 无感续接活跃会话
  useEffect(() => {
    if (autoResumedRef.current) return
    autoResumedRef.current = true
    const initial = params.get('code')
    if (initial) {
      void doPair(initial)
      return
    }
    const saved = loadSavedPairing()
    if (!saved) return
    void api
      .getDeskCameraStatus(saved.sessionId, saved.cameraToken)
      .then((st) => {
        if (st.ended) {
          savePairing(null)
          return
        }
        setPaired(saved)
        setRemotePaused(st.paused)
        remoteProblemIdRef.current = st.problem?.problem_id || null
        setRemoteProblemLabel(st.problem?.label || '')
        setCleanLocked(Boolean(st.problem?.has_clean_frame))
        setDraftCount(st.problem?.draft_frame_count || 0)
        setStatusText('已自动续接 iPad 会话，正在恢复摄像头…')
        void startCamera()
      })
      .catch(() => {
        savePairing(null)
      })
  }, [params, doPair, startCamera])

  const captureFrameDataUrl = useCallback((maxLongEdge = 1600, quality = 0.85): string | null => {
    const v = videoRef.current
    if (!v || !v.videoWidth || !v.videoHeight) return null
    const curZoom = zoomRef.current
    const curRot = rotationRef.current
    const croppedW = v.videoWidth / curZoom
    const croppedH = v.videoHeight / curZoom
    const logicalW = curRot === 90 || curRot === 270 ? croppedH : croppedW
    const logicalH = curRot === 90 || curRot === 270 ? croppedW : croppedH
    const scale = Math.min(1, maxLongEdge / Math.max(logicalW, logicalH))
    const outW = Math.max(1, Math.round(logicalW * scale))
    const outH = Math.max(1, Math.round(logicalH * scale))

    const canvas = document.createElement('canvas')
    canvas.width = outW
    canvas.height = outH
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    drawZoomedRotatedFrame(ctx, v, outW, outH, curZoom, curRot)
    return canvas.toDataURL('image/jpeg', quality)
  }, [])

  const handleLockCleanFrame = useCallback(async () => {
    if (!paired || !cameraReady || remotePaused || remoteEnded || cleanLockInFlightRef.current) return
    const dataUrl = captureFrameDataUrl(1800, 0.88)
    if (!dataUrl) return
    cleanLockInFlightRef.current = true
    setBusy(true)
    setError(null)
    try {
      const res = await api.uploadDeskCleanFrame(paired.sessionId, dataUrl, paired.cameraToken)
      remoteProblemIdRef.current = res.problem_id
      setCleanLocked(true)
      setDraftCount(0)
      prevSampleRef.current = null
      prevSettledBlocksRef.current = null
      darkenedBlockTsRef.current = {}
      eraseHistoryRef.current = {}
      setStatusText('✓ 干净原题已定格 (T0)，正在后台识题并预解蓝图')
    } catch (e: any) {
      setError(e?.message || '上传原题失败')
    } finally {
      cleanLockInFlightRef.current = false
      setBusy(false)
    }
  }, [paired, cameraReady, remotePaused, remoteEnded, captureFrameDataUrl])

  const handleSendDraftNow = useCallback(
    async (hasNewStroke = true) => {
      if (!paired || !cameraReady || remotePaused || remoteEnded || draftInFlightRef.current) return
      const dataUrl = captureFrameDataUrl(1400, 0.82)
      if (!dataUrl) return
      draftInFlightRef.current = true
      try {
        await api.uploadDeskDraftFrame(paired.sessionId, dataUrl, hasNewStroke, paired.cameraToken)
        setDraftCount((c) => c + 1)
        setStatusText(`草稿已同步 (${new Date().toLocaleTimeString()})`)
      } catch {
        /* 可能处于暂停态 */
      } finally {
        draftInFlightRef.current = false
      }
    },
    [paired, cameraReady, remotePaused, remoteEnded, captureFrameDataUrl]
  )

  const handleSendPreviewFrame = useCallback(async () => {
    if (!paired || !cameraReady || remotePaused || remoteEnded || previewInFlightRef.current) return
    const dataUrl = captureFrameDataUrl(1200, 0.78)
    if (!dataUrl) return
    previewInFlightRef.current = true
    try {
      await api.uploadDeskPreviewFrame(paired.sessionId, dataUrl, paired.cameraToken)
      setStatusText(`✓ 取景校准图已回传 iPad (${zoomRef.current}× · ${rotationRef.current}°)`)
    } catch {
      /* 忽略临时网络抖动 */
    } finally {
      previewInFlightRef.current = false
    }
  }, [paired, cameraReady, remotePaused, remoteEnded, captureFrameDataUrl])

  const lockCleanRef = useRef(handleLockCleanFrame)
  const sendDraftRef = useRef(handleSendDraftNow)
  const sendPreviewRef = useRef(handleSendPreviewFrame)
  useEffect(() => {
    lockCleanRef.current = handleLockCleanFrame
    sendDraftRef.current = handleSendDraftNow
    sendPreviewRef.current = handleSendPreviewFrame
  }, [handleLockCleanFrame, handleSendDraftNow, handleSendPreviewFrame])

  // 每 2.5 秒同步 iPad 会话生命周期、远程机位设置与远程快门指令
  useEffect(() => {
    if (!paired || remoteEnded) return
    const poll = window.setInterval(() => {
      void api
        .getDeskCameraStatus(paired.sessionId, paired.cameraToken)
        .then((st) => {
          if (st.ended) {
            savePairing(null)
            setRemoteEnded(true)
            setDimScreen(false)
            stopCamera()
            setStatusText('今晚伴学已结束，摄像头已自动关闭')
            return
          }
          setRemotePaused(st.paused)
          // 先同步 iPad 远程机位参数 (zoom/rotation/dim_screen)，使紧随其后的远程快门立刻用上新构图
          if (st.camera_settings) {
            const cs = st.camera_settings
            const nextKey = `${cs.zoom}:${cs.rotation}:${Boolean(cs.dim_screen)}`
            if (nextKey !== lastRemoteSettingsKeyRef.current) {
              lastRemoteSettingsKeyRef.current = nextKey
              const nextZoom: ZoomPreset = cs.zoom === 1.5 || cs.zoom === 2 ? cs.zoom : 1
              const nextRot: RotationDeg =
                cs.rotation === 90 || cs.rotation === 180 || cs.rotation === 270 ? cs.rotation : 0
              zoomRef.current = nextZoom
              rotationRef.current = nextRot
              setZoom(nextZoom)
              setRotation(nextRot)
              setDimScreen(Boolean(cs.dim_screen))
            }
          }
          const pid = st.problem?.problem_id || null
          setRemoteProblemLabel(st.problem?.label || '')
          if (pid && pid !== remoteProblemIdRef.current) {
            remoteProblemIdRef.current = pid
            setCleanLocked(Boolean(st.problem?.has_clean_frame))
            setDraftCount(st.problem?.draft_frame_count || 0)
            prevSampleRef.current = null
            prevSettledBlocksRef.current = null
            darkenedBlockTsRef.current = {}
            eraseHistoryRef.current = {}
            setStatusText(`已切换到 ${st.problem?.label || '新题'} · 可在 iPad 远程拍原题`)
          }
          const cmd = st.pending_command
          if (!st.paused && cmd && !handledCmdIdsRef.current.has(cmd.id)) {
            handledCmdIdsRef.current.add(cmd.id)
            void api.getDeskCameraStatus(paired.sessionId, paired.cameraToken, cmd.id).catch(() => {})
            if (cmd.action === 'capture_clean') {
              setStatusText('📡 收到 iPad 远程快门：正在定格干净原题…')
              void lockCleanRef.current()
            } else if (cmd.action === 'capture_draft') {
              setStatusText('📡 收到 iPad 远程快门：正在同步草稿…')
              void sendDraftRef.current(false)
            } else if (cmd.action === 'capture_preview') {
              setStatusText('📡 收到 iPad 取景校准：正在回传预览图…')
              void sendPreviewRef.current()
            }
          }
        })
        .catch((err: any) => {
          if (err?.status === 401) {
            savePairing(null)
            setRemoteEnded(true)
            setDimScreen(false)
            stopCamera()
            setStatusText('伴学会话已结束，摄像头已自动关闭')
          }
        })
    }, 2500)
    return () => window.clearInterval(poll)
  }, [paired, remoteEnded, stopCamera])

  // 页面切后台通知冻结；切回前台自动重申 Screen Wake Lock
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden' && paired && !remoteEnded) {
        void api.postDeskObservation(paired.sessionId, 'paper_moved', paired.cameraToken).catch(() => {})
      } else if (document.visibilityState === 'visible' && paired && !remoteEnded && cameraReady) {
        void requestWakeLock()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [paired, remoteEnded, cameraReady, requestWakeLock])

  useEffect(() => {
    return () => stopCamera()
  }, [stopCamera])

  // 1fps 轻量本地 Canvas 帧差 + 局部反复擦改检测 (严格限定在当前变焦+旋转后的作业纸面内)
  useEffect(() => {
    if (!paired || !cameraReady || !autoWatch || remotePaused || remoteEnded) return
    const sampleCanvas = document.createElement('canvas')
    sampleCanvas.width = 96
    sampleCanvas.height = 54
    const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return

    let tickCount = 0
    const timer = window.setInterval(() => {
      const v = videoRef.current
      if (!v || !v.videoWidth) return
      drawZoomedRotatedFrame(ctx, v, 96, 54, zoomRef.current, rotationRef.current)
      const frame = ctx.getImageData(0, 0, 96, 54).data
      const prev = prevSampleRef.current

      let lumaSum = 0
      for (let i = 0; i < frame.length; i += 4) {
        lumaSum += frame[i] * 0.299 + frame[i + 1] * 0.587 + frame[i + 2] * 0.114
      }
      const avgLuma = lumaSum / (96 * 54)

      if (prev) {
        let diffPixels = 0
        for (let i = 0; i < frame.length; i += 4) {
          const d =
            Math.abs(frame[i] - prev[i]) +
            Math.abs(frame[i + 1] - prev[i + 1]) +
            Math.abs(frame[i + 2] - prev[i + 2])
          if (d > 48) diffPixels++
        }
        const changeRatio = diffPixels / (96 * 54)

        if (avgLuma < 45 || changeRatio > 0.28) {
          stableTicksRef.current = 0
          pendingStrokeRef.current = true
          if (!occludedRef.current) {
            occludedRef.current = true
            setStatusText('检测到手部遮挡或移动 · 已冻结判断')
            void api.postDeskObservation(paired.sessionId, 'hand_occluded', paired.cameraToken).catch(() => {})
          }
        } else if (changeRatio > 0.018) {
          stableTicksRef.current = 0
          pendingStrokeRef.current = true
        } else {
          stableTicksRef.current += 1
          if (occludedRef.current && stableTicksRef.current >= 2) {
            occludedRef.current = false
            void api.postDeskObservation(paired.sessionId, 'visible', paired.cameraToken).catch(() => {})
          }
          if (pendingStrokeRef.current && stableTicksRef.current >= 2) {
            pendingStrokeRef.current = false
            const curBlocks = computeBlockLumas(frame, 96, 54)
            const prevBlocks = prevSettledBlocksRef.current
            const nowMs = Date.now()
            let detectedRepeatedErase = false
            if (prevBlocks) {
              const deltas = curBlocks.map((b, i) => b - prevBlocks[i])
              const globalShift = deltas.reduce((a, b) => a + b, 0) / deltas.length
              const localizedChanges = deltas.filter((d) => Math.abs(d - globalShift) > 6).length
              if (localizedChanges >= 1 && localizedChanges <= 6) {
                for (let b = 0; b < deltas.length; b++) {
                  const adj = deltas[b] - globalShift
                  if (adj < -6) {
                    darkenedBlockTsRef.current[b] = nowMs
                  } else if (
                    adj > 6 &&
                    darkenedBlockTsRef.current[b] &&
                    nowMs - darkenedBlockTsRef.current[b] < 120000
                  ) {
                    const hist = (eraseHistoryRef.current[b] || []).filter((ts) => nowMs - ts < 120000)
                    hist.push(nowMs)
                    eraseHistoryRef.current[b] = hist
                    if (hist.length >= 2) detectedRepeatedErase = true
                  }
                }
              }
            }
            prevSettledBlocksRef.current = curBlocks

            if (detectedRepeatedErase) {
              setStatusText('检测到局部反复擦改 · 已同步草稿')
              void api.postDeskObservation(paired.sessionId, 'repeated_erase', paired.cameraToken).catch(() => {})
              void handleSendDraftNow(false)
            } else {
              void handleSendDraftNow(true)
            }
          }
        }
      }

      prevSampleRef.current = new Uint8ClampedArray(frame)
      tickCount += 1
      if (tickCount % 15 === 0 && !occludedRef.current) {
        void api.postDeskObservation(paired.sessionId, 'idle_tick', paired.cameraToken).catch(() => {})
      }
    }, 1000)

    return () => window.clearInterval(timer)
  }, [paired, cameraReady, autoWatch, remotePaused, remoteEnded, handleSendDraftNow])

  const cycleRotation = () => {
    setRotation((prev) => (((prev + 90) % 360) as RotationDeg))
  }

  return (
    <div className="min-h-screen bg-black text-[#eef4ec] flex flex-col">
      {/* 极暗省电防发热罩（保持 Wake Lock 与远程快门常驻） */}
      {dimScreen && !remoteEnded && (
        <button
          type="button"
          onClick={() => setDimScreen(false)}
          className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-black/95 text-[#66897b]"
        >
          <span className="text-sm">🌙 低亮省电观察中（轻点任意处唤醒）</span>
          <span className="text-xs opacity-70">
            {statusText} · {zoom}× · {rotation}°{wakeLocked ? ' · 防息屏' : ''}
          </span>
        </button>
      )}

      {!paired ? (
        <div className="mx-auto my-auto w-full max-w-sm p-6 space-y-6 text-center">
          <div className="space-y-2">
            <div className="text-3xl">📷</div>
            <h1 className="text-xl font-semibold">下一笔 · iPhone 观察眼</h1>
            <p className="text-xs leading-relaxed text-[#92b2a4]">
              仅采集桌面纸笔，不请求麦克风，不录制视频文件。请在 iPad 打开「下一笔」扫码或获取 6 位配对码。
            </p>
          </div>

          {error && (
            <div className="rounded-2xl border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
              {error}
            </div>
          )}

          <input
            type="text"
            value={codeInput}
            onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
            placeholder="输入 6 位配对码"
            maxLength={8}
            className="w-full min-h-14 rounded-2xl border border-[#2d5b50] bg-[#0e221e] text-center font-mono text-2xl tracking-[0.25em] text-[#daf1ce] focus:outline-none"
          />

          <button
            type="button"
            disabled={busy || codeInput.trim().length < 4}
            onClick={() => void doPair(codeInput)}
            className="w-full min-h-12 rounded-2xl bg-[#daf1ce] font-semibold text-[#11392e] disabled:opacity-40"
          >
            {busy ? '配对中…' : '配对并开启俯拍'}
          </button>
        </div>
      ) : remoteEnded ? (
        <div className="mx-auto my-auto max-w-sm p-6 text-center space-y-4">
          <div className="text-4xl">🌙</div>
          <h2 className="text-lg font-semibold text-[#eef4ec]">今晚伴学已结束</h2>
          <p className="text-xs text-[#95b5a7]">
            摄像头已自动关闭，所有内存纸面帧已清空。下次使用时在 iPad 重新生成配对码即可。
          </p>
          <button
            type="button"
            onClick={() => {
              savePairing(null)
              setPaired(null)
              setRemoteEnded(false)
              setCodeInput('')
            }}
            className="min-h-11 rounded-2xl border border-[#2d5b50] px-5 text-xs text-[#d2e8dc]"
          >
            重新配对新会话
          </button>
        </div>
      ) : (
        <div className="flex flex-1 flex-col">
          {/* 视频取景框 + 实时预览同步变焦与旋转 */}
          <div className="relative flex-1 bg-black overflow-hidden">
            <video
              ref={videoRef}
              playsInline
              muted
              style={{ transform: `rotate(${rotation}deg) scale(${zoom})` }}
              className="h-full w-full object-cover transition-transform duration-200"
            />
            <div className="pointer-events-none absolute inset-4 flex flex-col justify-between rounded-2xl border border-emerald-300/35">
              <div className="flex items-center justify-between border-b border-dashed border-emerald-300/35 px-3 py-1.5 text-[11px] text-emerald-200/85">
                <span>
                  上方：题干与图形区 ({zoom}× · {rotation}°)
                </span>
                <div className="flex items-center gap-1.5">
                  {wakeLocked && (
                    <span className="rounded bg-black/50 px-1.5 py-0.5 text-[10px] text-amber-200">
                      常亮
                    </span>
                  )}
                  {remoteProblemLabel && (
                    <span className="rounded bg-black/50 px-2 py-0.5 text-emerald-100">
                      {remoteProblemLabel}
                    </span>
                  )}
                </div>
              </div>
              <div className="px-3 py-1.5 text-[11px] text-emerald-200/80">
                下方：草稿与作答区 · 已同步 {draftCount} 帧
                {remotePaused ? ' · iPad 已暂停' : ''}
              </div>
            </div>
          </div>

          {/* 底部控制区 */}
          <div className="bg-[#0e201c] border-t border-[#1f423a] p-4 space-y-3">
            <div className="flex items-center justify-between gap-2 text-xs text-[#a8c5b8]">
              <span className="truncate">{remotePaused ? '⏸ iPad 已暂停，停止采集' : statusText}</span>
              <button
                type="button"
                onClick={() => setDimScreen(true)}
                className="shrink-0 rounded-xl border border-[#2c5a4f] px-2.5 py-1 text-[#cfe7da]"
              >
                🌙 低亮省电
              </button>
            </div>

            {/* 机位构图微调：高杆裁切变焦 + 倒装/横装旋转 */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-1.5">
                <span className="text-[#88ab9c]">裁切变焦:</span>
                {([1, 1.5, 2] as ZoomPreset[]).map((z) => (
                  <button
                    key={z}
                    type="button"
                    onClick={() => setZoom(z)}
                    className={`rounded-lg px-2.5 py-1 font-mono ${
                      zoom === z
                        ? 'bg-[#daf1ce] font-semibold text-[#11392e]'
                        : 'border border-[#285046] bg-[#132f29] text-[#bfd9cd]'
                    }`}
                  >
                    {z}×
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={cycleRotation}
                className="rounded-lg border border-[#285046] bg-[#132f29] px-2.5 py-1 text-[#bfd9cd]"
              >
                🔄 画面旋转 ({rotation}°)
              </button>
            </div>

            {error && <div className="text-xs text-rose-300">{error}</div>}
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                disabled={busy || !cameraReady || remotePaused}
                onClick={() => void handleLockCleanFrame()}
                className="min-h-12 rounded-2xl bg-[#daf1ce] px-3 text-sm font-semibold text-[#11392e] disabled:opacity-40"
              >
                {cleanLocked ? '📸 重拍干净原题' : '📸 定格干净原题 (T0)'}
              </button>
              <button
                type="button"
                disabled={!cameraReady || remotePaused}
                onClick={() => void handleSendDraftNow(true)}
                className="min-h-12 rounded-2xl border border-[#32685b] bg-[#163b33] px-3 text-sm font-medium text-[#e7f3ec] disabled:opacity-40"
              >
                📝 立即同步草稿
              </button>
            </div>
            <label className="flex items-center justify-between text-xs text-[#92b4a6]">
              <span>1fps 自动感知变焦纸面内的草稿、遮挡与反复擦改</span>
              <input
                type="checkbox"
                checked={autoWatch}
                onChange={(e) => setAutoWatch(e.target.checked)}
                className="accent-emerald-400"
              />
            </label>
          </div>
        </div>
      )}
    </div>
  )
}
