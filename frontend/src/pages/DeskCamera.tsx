import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api } from '../api'

type PairedInfo = {
  sessionId: string
  cameraToken: string
  experimentMode: 'A_timer' | 'B_vision'
}

const GRID_COLS = 6
const GRID_ROWS = 4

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
 * iPhone 17 Pro Max 零安装 Safari 俯拍采集端 (/desk/camera)
 *
 * 特点:
 * - 免登录，凭 iPad 上生成的 6 位一次性配对码或扫码兑换临时 camera_token
 * - 仅开后置视频，绝不请求麦克风权限，绝不录制视频文件
 * - 支持一键定格 4K 干净原题帧 (T0 -> 后台识题 + 预解蓝图)
 * - 1fps 轻量本地 Canvas 帧差 + 手部遮挡 + 局部反复擦改检测 (repeated_erase)
 * - 每 5 秒与 iPad 会话同步生命周期: 换题自动重置、暂停静默、结束伴学自动关摄像头
 */
export default function DeskCamera() {
  const [params] = useSearchParams()
  const [codeInput, setCodeInput] = useState((params.get('code') || '').toUpperCase())
  const [paired, setPaired] = useState<PairedInfo | null>(null)
  const [cameraReady, setCameraReady] = useState(false)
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
  const prevSampleRef = useRef<Uint8ClampedArray | null>(null)
  const prevSettledBlocksRef = useRef<number[] | null>(null)
  const darkenedBlockTsRef = useRef<Record<number, number>>({})
  const eraseHistoryRef = useRef<Record<number, number[]>>({})
  const stableTicksRef = useRef(0)
  const pendingStrokeRef = useRef(false)
  const occludedRef = useRef(false)
  const remoteProblemIdRef = useRef<string | null>(null)

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop())
      streamRef.current = null
    }
    setCameraReady(false)
  }, [])

  const startCamera = useCallback(async () => {
    setError(null)
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('当前浏览器不支持相机采集，请使用 HTTPS 或本地局域网 Safari 打开')
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 2560 },
          height: { ideal: 1440 },
        },
      })
      streamRef.current = stream
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        await videoRef.current.play()
      }
      setCameraReady(true)
      setStatusText('后置主摄已就绪 · 请对准题干与草稿区')
    } catch (e: any) {
      setError(`相机启动失败：${e?.message || '请允许 Safari 使用后置摄像头'}`)
    }
  }, [])

  const doPair = useCallback(
    async (rawCode: string) => {
      const clean = rawCode.trim().toUpperCase()
      if (clean.length < 4) return
      setBusy(true)
      setError(null)
      try {
        const res = await api.pairDeskCamera(clean, 'web-iphone')
        setPaired({
          sessionId: res.session_id,
          cameraToken: res.camera_token,
          experimentMode: res.experiment_mode,
        })
        setRemoteEnded(false)
        setRemotePaused(false)
        remoteProblemIdRef.current = res.problem?.problem_id || null
        setRemoteProblemLabel(res.problem?.label || '')
        setStatusText('已与 iPad 配对，正在打开后置主摄…')
        await startCamera()
      } catch (e: any) {
        setError(
          e?.message === 'invalid_or_expired_pair_code'
            ? '配对码无效或已过期，请在 iPad 刷新'
            : e?.message || '配对失败'
        )
      } finally {
        setBusy(false)
      }
    },
    [startCamera]
  )

  // URL 带有 ?code= 时自动配对
  useEffect(() => {
    const initial = params.get('code')
    if (initial && !paired) {
      void doPair(initial)
    }
  }, [params, paired, doPair])

  // 每 5 秒同步 iPad 会话生命周期 (换题自动重置、暂停静默、结束自动关闭摄像头!)
  useEffect(() => {
    if (!paired || remoteEnded) return
    const poll = window.setInterval(() => {
      void api
        .getDeskCameraStatus(paired.sessionId, paired.cameraToken)
        .then((st) => {
          if (st.ended) {
            setRemoteEnded(true)
            setDimScreen(false)
            stopCamera()
            setStatusText('今晚伴学已结束，摄像头已自动关闭')
            return
          }
          setRemotePaused(st.paused)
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
            setStatusText(`已切换到 ${st.problem?.label || '新题'} · 落笔前点「定格干净原题」`)
          }
        })
        .catch((err: any) => {
          if (err?.status === 401) {
            setRemoteEnded(true)
            setDimScreen(false)
            stopCamera()
            setStatusText('伴学会话已结束，摄像头已自动关闭')
          }
        })
    }, 5000)
    return () => window.clearInterval(poll)
  }, [paired, remoteEnded, stopCamera])

  // 页面切后台时立刻通知冻结判断并释放资源
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden' && paired && !remoteEnded) {
        void api.postDeskObservation(paired.sessionId, 'paper_moved', paired.cameraToken).catch(() => {})
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      stopCamera()
    }
  }, [paired, remoteEnded, stopCamera])

  const captureFrameDataUrl = (maxWidth = 1600, quality = 0.85): string | null => {
    const v = videoRef.current
    if (!v || !v.videoWidth || !v.videoHeight) return null
    const scale = Math.min(1, maxWidth / Math.max(v.videoWidth, v.videoHeight))
    const w = Math.max(1, Math.round(v.videoWidth * scale))
    const h = Math.max(1, Math.round(v.videoHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(v, 0, 0, w, h)
    return canvas.toDataURL('image/jpeg', quality)
  }

  const handleLockCleanFrame = async () => {
    if (!paired || !cameraReady || busy || remotePaused || remoteEnded) return
    const dataUrl = captureFrameDataUrl(1800, 0.88)
    if (!dataUrl) return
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
      setBusy(false)
    }
  }

  const handleSendDraftNow = useCallback(
    async (hasNewStroke = true) => {
      if (!paired || !cameraReady || remotePaused || remoteEnded) return
      const dataUrl = captureFrameDataUrl(1400, 0.82)
      if (!dataUrl) return
      try {
        await api.uploadDeskDraftFrame(paired.sessionId, dataUrl, hasNewStroke, paired.cameraToken)
        setDraftCount((c) => c + 1)
        setStatusText(`草稿已同步 (${new Date().toLocaleTimeString()})`)
      } catch {
        /* 可能处于暂停态 */
      }
    },
    [paired, cameraReady, remotePaused, remoteEnded]
  )

  // 1fps 轻量本地 Canvas 帧差 + 局部反复擦改检测 (repeated_erase)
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
      ctx.drawImage(v, 0, 0, 96, 54)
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
            // 检测局部暗→亮擦除往复 (非整页亮度变化)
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
                  } else if (adj > 6 && darkenedBlockTsRef.current[b] && nowMs - darkenedBlockTsRef.current[b] < 120000) {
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

  return (
    <div className="min-h-screen bg-black text-[#eef4ec] flex flex-col">
      {/* 极暗省电防发热罩 */}
      {dimScreen && !remoteEnded && (
        <button
          type="button"
          onClick={() => setDimScreen(false)}
          className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-black/95 text-[#66897b]"
        >
          <span className="text-sm">🌙 低亮省电观察中（轻点任意处唤醒）</span>
          <span className="text-xs opacity-70">{statusText}</span>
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
          {/* 视频取景框 + 题干/草稿参考线 */}
          <div className="relative flex-1 bg-black overflow-hidden">
            <video ref={videoRef} playsInline muted className="h-full w-full object-cover" />
            <div className="pointer-events-none absolute inset-4 flex flex-col justify-between rounded-2xl border border-emerald-300/35">
              <div className="flex items-center justify-between border-b border-dashed border-emerald-300/35 px-3 py-1.5 text-[11px] text-emerald-200/85">
                <span>上方：题干与图形区</span>
                {remoteProblemLabel && (
                  <span className="rounded bg-black/50 px-2 py-0.5 text-emerald-100">
                    {remoteProblemLabel}
                  </span>
                )}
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
              <span>1fps 本地自动感知草稿、手部遮挡与反复擦改</span>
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
