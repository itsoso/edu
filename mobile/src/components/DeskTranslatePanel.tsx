import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  AppState,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import { launchCamera } from 'react-native-image-picker'
import {
  api,
  DeskCheckWorkResult,
  DeskTranslateMode,
  DeskTranslationResult,
} from '../lib/api'
import { NormalizedBox } from '../lib/deskPacing'
import { deskVoiceNative } from '../lib/deskVoice'
import MathText from './MathText'

export type MobileTranslateCropRequest = {
  id: number
  kind?: 'translate' | 'check'
  box: NormalizedBox
}

type Props = {
  sessionId?: string | null
  cameraConnected?: boolean
  paused?: boolean
  lanPreviewUrl?: string | null
  previewRevision?: number
  onRequestHdPreview?: () => Promise<void> | void
  pendingCropRequest?: MobileTranslateCropRequest | null
  onClose?: () => void
}

const MODE_OPTIONS: Array<{ key: DeskTranslateMode; label: string }> = [
  { key: 'auto', label: '✨ 智能识别' },
  { key: 'paper', label: '📄 论文精读' },
  { key: 'exam', label: '📝 英语做题' },
]

const KIND_BADGES: Record<string, string> = {
  paper: '学术论文',
  exam: '英语题目',
  book: '英文原版',
  general: '英文精读',
}

const QUICK_ASKS = ['拆解最难那句', '提炼核心论点', '解释重点词搭配']

async function fetchLanFrameDataUrl(lanUrl: string): Promise<string | null> {
  if (!lanUrl || !lanUrl.startsWith('http://')) return null
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 1600) : null
  try {
    const sep = lanUrl.includes('?') ? '&' : '?'
    const resp = await fetch(`${lanUrl}${sep}t=${Date.now()}`, ctrl ? { signal: ctrl.signal } : undefined)
    if (!resp.ok) return null
    const blob = await resp.blob()
    if (!blob || blob.size === 0 || typeof FileReader === 'undefined') return null
    return await new Promise<string | null>((resolve) => {
      const reader = new FileReader()
      reader.onloadend = () => {
        const res = typeof reader.result === 'string' ? reader.result : null
        resolve(res && res.startsWith('data:image/') ? res : null)
      }
      reader.onerror = () => resolve(null)
      reader.readAsDataURL(blob)
    })
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * 移动端（iPad / 手机）桌面实时翻译 & 论文/英语伴读面板：
 * - 同 Wi-Fi 下直接抓取灯杆相机最新 LAN 帧（<65ms 鲜度，彻底绕过云端 5s 节流），离网无缝回退云端 live_frame；
 * - 支持一键译整页、点实时画面框选单段精译、高清拍译（1440px 小字论文）、翻页自动译（2ms 指纹去重、不动零开销）；
 * - 支持无相机时直接贴英文段落或调用本机相机拍一页翻译。
 */
const DeskTranslatePanel = React.memo(function DeskTranslatePanel({
  sessionId = null,
  cameraConnected = false,
  paused = false,
  lanPreviewUrl = null,
  previewRevision = 0,
  onRequestHdPreview,
  pendingCropRequest = null,
  onClose,
}: Props) {
  const [mode, setMode] = useState<DeskTranslateMode>('auto')
  const [bilingual, setBilingual] = useState(true)
  const [autoFollow, setAutoFollow] = useState(false)
  const [autoHint, setAutoHint] = useState('')
  const [loading, setLoading] = useState(false)
  const [hdWaiting, setHdWaiting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<DeskTranslationResult | null>(null)
  const [checkResult, setCheckResult] = useState<DeskCheckWorkResult | null>(null)
  const [revealedExp, setRevealedExp] = useState<Record<number, boolean>>({})
  const [checkNote, setCheckNote] = useState('')
  const [latencyMs, setLatencyMs] = useState<number | null>(null)
  const [wasCropped, setWasCropped] = useState(false)

  const [showTextInput, setShowTextInput] = useState(!cameraConnected)
  const [pasteText, setPasteText] = useState('')
  const [askInput, setAskInput] = useState('')
  const [askLoading, setAskLoading] = useState(false)
  const [qaList, setQaList] = useState<Array<{ q: string; a: string; quote?: string }>>([])

  const inFlightRef = useRef(false)
  const reqGenRef = useRef(0)
  const mountedRef = useRef(true)
  const appActiveRef = useRef(AppState.currentState !== 'background')
  const lastCropIdRef = useRef(0)
  const hdTargetRevRef = useRef<number | null>(null)
  const hdActionRef = useRef<'translate' | 'check'>('translate')
  const hdTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const checkNoteRef = useRef(checkNote)
  checkNoteRef.current = checkNote
  const modeRef = useRef<DeskTranslateMode>(mode)
  modeRef.current = mode

  useEffect(() => {
    mountedRef.current = true
    const sub = AppState.addEventListener('change', (next) => {
      appActiveRef.current = next !== 'background'
    })
    return () => {
      mountedRef.current = false
      reqGenRef.current += 1
      sub.remove()
      if (hdTimeoutRef.current) clearTimeout(hdTimeoutRef.current)
    }
  }, [])

  useEffect(() => {
    reqGenRef.current += 1
    inFlightRef.current = false
    hdTargetRevRef.current = null
    if (hdTimeoutRef.current) {
      clearTimeout(hdTimeoutRef.current)
      hdTimeoutRef.current = null
    }
    setHdWaiting(false)
    setLoading(false)
    setResult(null)
    setCheckResult(null)
    setRevealedExp({})
    setQaList([])
    setError(null)
  }, [sessionId])

  const runTranslate = useCallback(
    async (opts?: {
      cropRegion?: NormalizedBox | null
      auto?: boolean
      source?: 'live' | 'preview' | 'clean'
      text?: string
      imageB64?: string
    }) => {
      const isAuto = Boolean(opts?.auto)
      if (isAuto && inFlightRef.current) return
      const gen = ++reqGenRef.current
      inFlightRef.current = true
      if (!isAuto) {
        setLoading(true)
        setError(null)
      }
      try {
        let imgB64 = opts?.imageB64
        if (!imgB64 && !opts?.text && opts?.source !== 'preview' && lanPreviewUrl) {
          imgB64 = (await fetchLanFrameDataUrl(lanPreviewUrl)) ?? undefined
        }
        if (!mountedRef.current || gen !== reqGenRef.current) return

        const res = sessionId
          ? await api.translateDeskSession(sessionId, {
              mode: modeRef.current,
              source: opts?.source ?? 'live',
              cropRegion: opts?.cropRegion ?? null,
              auto: isAuto,
              text: opts?.text,
              imageB64: imgB64,
            })
          : await api.translateDeskStandalone({
              mode: modeRef.current,
              text: opts?.text,
              imageB64: imgB64,
              cropRegion: opts?.cropRegion ?? null,
            })

        if (!mountedRef.current || gen !== reqGenRef.current) return
        if (res.status === 'moving') {
          setAutoHint('翻页移动中，等页面静止…')
          return
        }
        if (res.status === 'unchanged') {
          setAutoHint('监听翻页中（当前页未变动）')
          return
        }
        if (res.status === 'ok' && res.translation) {
          setResult(res.translation)
          setCheckResult(null)
          setRevealedExp({})
          setLatencyMs(res.latency_ms ?? null)
          setWasCropped(Boolean(res.cropped || opts?.cropRegion))
          setQaList([])
          setError(null)
          if (isAuto) {
            setAutoHint(`已自动同步新页 · ${new Date().toLocaleTimeString()}`)
          }
        }
      } catch (e: any) {
        if (!mountedRef.current || gen !== reqGenRef.current) return
        const msg = String(e?.message || '')
        if (!isAuto) {
          setError(
            msg === 'no_frame_available'
              ? '暂无摄像头实时帧，请先展开实时画面或点「🔍 高清拍译」'
              : msg === 'desk_vision_not_configured'
                ? '后端尚未配置视觉模型密钥'
                : msg || '翻译失败，请稍后重试'
          )
        } else {
          setAutoHint('翻页监听网络波动，稍后重试…')
        }
      } finally {
        if (gen === reqGenRef.current) {
          inFlightRef.current = false
          if (!isAuto && mountedRef.current) setLoading(false)
        }
      }
    },
    [sessionId, lanPreviewUrl]
  )

  const runCheckWork = useCallback(
    async (opts?: {
      cropRegion?: NormalizedBox | null
      source?: 'live' | 'preview' | 'clean' | 'draft'
      imageB64?: string
      note?: string
    }) => {
      const gen = ++reqGenRef.current
      inFlightRef.current = true
      setLoading(true)
      setError(null)
      try {
        let imgB64 = opts?.imageB64
        if (!imgB64 && opts?.source !== 'preview' && lanPreviewUrl) {
          imgB64 = (await fetchLanFrameDataUrl(lanPreviewUrl)) ?? undefined
        }
        if (!mountedRef.current || gen !== reqGenRef.current) return

        const note = (opts?.note ?? checkNoteRef.current).trim()
        const res = sessionId
          ? await api.checkDeskWork(sessionId, {
              source: opts?.source ?? 'live',
              cropRegion: opts?.cropRegion ?? null,
              studentNote: note || undefined,
              imageB64: imgB64,
            })
          : await api.checkDeskWorkStandalone({
              studentNote: note || undefined,
              imageB64: imgB64,
              cropRegion: opts?.cropRegion ?? null,
            })

        if (!mountedRef.current || gen !== reqGenRef.current) return
        if (res.ok && res.check) {
          setCheckResult(res.check)
          setRevealedExp({})
          setLatencyMs(res.latency_ms ?? null)
          setWasCropped(Boolean(res.cropped || opts?.cropRegion))
          setQaList([])
          setError(null)
        }
      } catch (e: any) {
        if (!mountedRef.current || gen !== reqGenRef.current) return
        const msg = String(e?.message || '')
        setError(
          msg === 'no_frame_available'
            ? '暂无摄像头实时帧，请先展开实时画面或点「🔍 高清核对」'
            : msg || '校验作答失败，请稍后重试'
        )
      } finally {
        if (gen === reqGenRef.current) {
          inFlightRef.current = false
          if (mountedRef.current) setLoading(false)
        }
      }
    },
    [sessionId, lanPreviewUrl]
  )

  // 响应点击实时画面「📖 翻译框中这段」或「✅ 校验框中这题」
  useEffect(() => {
    if (!pendingCropRequest || pendingCropRequest.id === lastCropIdRef.current) return
    lastCropIdRef.current = pendingCropRequest.id
    if (pendingCropRequest.kind === 'check') {
      void runCheckWork({ cropRegion: pendingCropRequest.box })
    } else {
      void runTranslate({ cropRegion: pendingCropRequest.box, auto: false })
    }
  }, [pendingCropRequest, runTranslate, runCheckWork])

  // 响应高清拍译/高清核对：等远端 capture_preview 返回后自动处理高清图
  useEffect(() => {
    if (hdTargetRevRef.current === null) return
    if (previewRevision > hdTargetRevRef.current) {
      hdTargetRevRef.current = null
      if (hdTimeoutRef.current) {
        clearTimeout(hdTimeoutRef.current)
        hdTimeoutRef.current = null
      }
      setHdWaiting(false)
      if (hdActionRef.current === 'check') {
        void runCheckWork({ source: 'preview' })
      } else {
        void runTranslate({ source: 'preview', auto: false })
      }
    }
  }, [previewRevision, runTranslate, runCheckWork])

  // 🔄 翻页自动实时翻译（每 2.4s 探测，后台静默暂停，未翻页/移动中零模型开销）
  useEffect(() => {
    if (!autoFollow || !sessionId || !cameraConnected || paused) {
      if (!autoFollow) setAutoHint('')
      return
    }
    setAutoHint('已开启翻页自动译 · 翻页静止后自动刷新')
    const id = setInterval(() => {
      if (!appActiveRef.current || inFlightRef.current) return
      void runTranslate({ auto: true })
    }, 2400)
    return () => clearInterval(id)
  }, [autoFollow, sessionId, cameraConnected, paused, runTranslate])

  const handleHdCapture = async (action: 'translate' | 'check') => {
    if (!sessionId || !onRequestHdPreview || loading || hdWaiting) return
    setError(null)
    setHdWaiting(true)
    hdActionRef.current = action
    hdTargetRevRef.current = previewRevision
    try {
      await onRequestHdPreview()
      if (hdTimeoutRef.current) clearTimeout(hdTimeoutRef.current)
      hdTimeoutRef.current = setTimeout(() => {
        if (hdTargetRevRef.current !== null && mountedRef.current) {
          hdTargetRevRef.current = null
          setHdWaiting(false)
          if (hdActionRef.current === 'check') {
            void runCheckWork({ source: 'live' })
          } else {
            void runTranslate({ source: 'live', auto: false })
          }
        }
      }, 6000)
    } catch {
      hdTargetRevRef.current = null
      if (mountedRef.current) setHdWaiting(false)
    }
  }

  const handleSnapLocalPhoto = async () => {
    try {
      const res = await launchCamera({
        mediaType: 'photo',
        includeBase64: true,
        maxWidth: 1600,
        maxHeight: 1600,
        quality: 0.8,
      })
      const b64 = res.assets?.[0]?.base64
      if (b64) {
        await runTranslate({ imageB64: `data:image/jpeg;base64,${b64}`, auto: false })
      }
    } catch {
      /* user cancelled */
    }
  }

  const handleAsk = async (rawQ: string) => {
    const q = rawQ.trim()
    const checkCtx: DeskTranslationResult | null = checkResult
      ? {
          legible: checkResult.legible,
          detected_kind: 'exam',
          title: `作业核对 · ${checkResult.subject}`,
          summary: checkResult.overall_summary,
          paragraphs: [
            ...checkResult.items.map((it) => ({
              en: `${it.question_ref}: ${it.question_summary} (作答: ${it.detected_answer})`,
              zh: `${it.feedback} ${it.hint}`.trim(),
            })),
            ...(result?.paragraphs ?? []).slice(0, 3),
          ],
          glossary: result?.glossary ?? [],
          key_sentence: result?.key_sentence ?? null,
          exam_tip: result?.exam_tip ?? '',
        }
      : null
    const askCtx: DeskTranslationResult | null = checkCtx ?? result
    if (!q || !askCtx || askLoading) return
    const askGen = reqGenRef.current
    setAskLoading(true)
    setError(null)
    try {
      const res = sessionId
        ? await api.askDeskTranslation(sessionId, q, mode, askCtx)
        : await api.askDeskTranslationStandalone(q, askCtx, mode)
      if (!mountedRef.current || askGen !== reqGenRef.current) return
      setQaList((prev) => [...prev, { q, a: res.answer, quote: res.highlight_quote }])
      setAskInput('')
    } catch (e: any) {
      if (mountedRef.current && askGen === reqGenRef.current) {
        setError(e?.message || '追问失败，请重试')
      }
    } finally {
      if (mountedRef.current) setAskLoading(false)
    }
  }

  return (
    <View style={styles.panel}>
      <View style={styles.topRow}>
        <View style={styles.titleWrap}>
          <Text style={styles.title}>📖 实时翻译 · ✅ 作业核对</Text>
          {result?.detected_kind && (
            <View style={styles.kindBadge}>
              <Text style={styles.kindBadgeText}>
                {KIND_BADGES[result.detected_kind] || '英文精读'}
                {wasCropped ? ' · 局部' : ''}
              </Text>
            </View>
          )}
          {latencyMs !== null && (
            <Text style={styles.latencyText}>{(latencyMs / 1000).toFixed(1)}s</Text>
          )}
        </View>
        {onClose && (
          <Pressable onPress={onClose} style={styles.closeBtn}>
            <Text style={styles.closeBtnText}>收起</Text>
          </Pressable>
        )}
      </View>

      {/* 模式切换 + 中英对照 */}
      <View style={styles.chipRow}>
        {MODE_OPTIONS.map((m) => {
          const active = mode === m.key
          return (
            <Pressable
              key={m.key}
              onPress={() => setMode(m.key)}
              style={[styles.chip, active && styles.chipActive]}
            >
              <Text style={[styles.chipText, active && styles.chipTextActive]}>{m.label}</Text>
            </Pressable>
          )
        })}
        <Pressable onPress={() => setBilingual((v) => !v)} style={styles.chip}>
          <Text style={styles.chipText}>{bilingual ? '中英对照' : '纯中文'}</Text>
        </Pressable>
      </View>

      {/* 动作条 */}
      <View style={styles.chipRow}>
        {sessionId && cameraConnected && (
          <>
            <Pressable
              disabled={loading || hdWaiting || paused}
              onPress={() => void runTranslate({ auto: false })}
              style={[styles.primaryBtn, (loading || hdWaiting || paused) && { opacity: 0.45 }]}
            >
              <Text style={styles.primaryBtnText}>
                {loading ? '处理中…' : '📖 译当前画面'}
              </Text>
            </Pressable>
            <Pressable
              disabled={loading || hdWaiting || paused}
              onPress={() => void runCheckWork()}
              style={[styles.chip, styles.autoOnChip, (loading || hdWaiting || paused) && { opacity: 0.45 }]}
            >
              <Text style={[styles.chipText, styles.autoOnText]}>✅ 校验我的作答</Text>
            </Pressable>
            <Pressable
              disabled={paused}
              onPress={() => setAutoFollow((v) => !v)}
              style={[styles.chip, autoFollow && styles.autoOnChip]}
            >
              <Text style={[styles.chipText, autoFollow && styles.autoOnText]}>
                {autoFollow ? '🔄 翻页自动译 · 开' : '🔄 翻页自动译'}
              </Text>
            </Pressable>
            {onRequestHdPreview && (
              <>
                <Pressable
                  disabled={loading || hdWaiting || paused}
                  onPress={() => void handleHdCapture('translate')}
                  style={[styles.chip, (loading || hdWaiting || paused) && { opacity: 0.45 }]}
                >
                  <Text style={styles.chipText}>
                    {hdWaiting && hdActionRef.current === 'translate' ? '📷 抓拍中…' : '🔍 高清拍译'}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={loading || hdWaiting || paused}
                  onPress={() => void handleHdCapture('check')}
                  style={[styles.chip, (loading || hdWaiting || paused) && { opacity: 0.45 }]}
                >
                  <Text style={styles.chipText}>
                    {hdWaiting && hdActionRef.current === 'check' ? '📷 抓拍中…' : '🔍 高清核对'}
                  </Text>
                </Pressable>
              </>
            )}
          </>
        )}
        <Pressable
          onPress={() => setShowTextInput((v) => !v)}
          style={[styles.chip, showTextInput && styles.autoOnChip]}
        >
          <Text style={styles.chipText}>⌨️ 贴英文译</Text>
        </Pressable>
        {!cameraConnected && (
          <Pressable
            disabled={loading}
            onPress={() => void handleSnapLocalPhoto()}
            style={styles.chip}
          >
            <Text style={styles.chipText}>📷 拍照译</Text>
          </Pressable>
        )}
      </View>

      {sessionId && cameraConnected && (
        <View style={styles.askRow}>
          <TextInput
            value={checkNote}
            onChangeText={setCheckNote}
            placeholder="可选告知作答：如“第一题我写了B”，留空直接看手写…"
            placeholderTextColor="#698f81"
            style={styles.askInput}
            returnKeyType="send"
            onSubmitEditing={() => void runCheckWork()}
          />
          <Pressable
            disabled={loading || hdWaiting || paused}
            onPress={() => void runCheckWork()}
            style={[styles.chip, styles.autoOnChip, (loading || hdWaiting || paused) && { opacity: 0.45 }]}
          >
            <Text style={[styles.chipText, styles.autoOnText]}>核对</Text>
          </Pressable>
        </View>
      )}

      {autoFollow && !!autoHint && (
        <Text style={styles.autoHintText}>● {autoHint}</Text>
      )}

      {showTextInput && (
        <View style={styles.pasteBox}>
          <TextInput
            value={pasteText}
            onChangeText={setPasteText}
            multiline
            placeholder="粘贴英文论文段落、英语阅读材料或长难句…"
            placeholderTextColor="#698f81"
            style={styles.pasteInput}
          />
          <Pressable
            disabled={loading || !pasteText.trim()}
            onPress={() => void runTranslate({ text: pasteText.trim(), auto: false })}
            style={[
              styles.primaryBtn,
              { alignSelf: 'flex-end' },
              (loading || !pasteText.trim()) && { opacity: 0.45 },
            ]}
          >
            <Text style={styles.primaryBtnText}>{loading ? '精译中…' : '✨ 立即翻译'}</Text>
          </Pressable>
        </View>
      )}

      {error && (
        <View style={styles.errBox}>
          <Text style={styles.errText}>{error}</Text>
        </View>
      )}

      {(loading || hdWaiting) && !result && !checkResult && (
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color="#daf1ce" />
          <Text style={styles.loadingText}>
            {hdWaiting ? '正在请灯杆手机拍 1440px 高清页…' : 'Qwen 视觉分析中，约 2~3 秒…'}
          </Text>
        </View>
      )}

      {!result && !checkResult && !loading && !hdWaiting && (
        <Text style={styles.emptyTip}>
          💡 对准作业或英文论文后点「📖 译当前画面」或「✅ 校验我的作答」（也可输入“第一题我写了B”再点核对，或轻点实时画面单题/单段精检）。
        </Text>
      )}

      {checkResult && (
        <View style={{ gap: 10 }}>
          <View style={styles.summaryBox}>
            <Text style={styles.summaryTitle}>✅ 实时作业核对 · {checkResult.subject}</Text>
            {!!checkResult.overall_summary && (
              <MathText text={checkResult.overall_summary} style={styles.summaryText} />
            )}
          </View>
          {checkResult.items.map((item, idx) => {
            const expOpen = Boolean(revealedExp[idx])
            const verdictText =
              item.verdict === 'correct'
                ? '✅ 正确'
                : item.verdict === 'incorrect'
                  ? '❌ 有误'
                  : item.verdict === 'partial'
                    ? '⚠️ 部分偏差'
                    : '💡 待作答'
            return (
              <View key={`${item.question_ref}-${idx}`} style={styles.paraCard}>
                <View style={styles.topRow}>
                  <Text style={styles.summaryTitle}>
                    {item.question_ref} · 作答：{item.detected_answer}
                  </Text>
                  <Text
                    style={[
                      styles.summaryTitle,
                      item.verdict === 'incorrect' && { color: '#fda4af' },
                      item.verdict === 'partial' && { color: '#fde68a' },
                    ]}
                  >
                    {verdictText}
                  </Text>
                </View>
                {!!item.question_summary && (
                  <MathText text={item.question_summary} style={styles.enText} />
                )}
                {!!item.feedback && <MathText text={item.feedback} style={styles.zhText} />}
                {!!item.hint && item.verdict !== 'correct' && (
                  <View style={styles.keyBox}>
                    <MathText text={`💡 自查线索：${item.hint}`} style={styles.keyZh} />
                  </View>
                )}
                {!!item.correct_explanation && (
                  <View style={{ gap: 6 }}>
                    <Pressable
                      onPress={() =>
                        setRevealedExp((prev) => ({ ...prev, [idx]: !prev[idx] }))
                      }
                      style={[styles.chip, { alignSelf: 'flex-start' }]}
                    >
                      <Text style={styles.chipText}>
                        {expOpen ? '收起核对解析' : '👀 展开核对答案与解析'}
                      </Text>
                    </Pressable>
                    {expOpen && (
                      <View style={styles.summaryBox}>
                        <MathText text={item.correct_explanation} style={styles.summaryText} />
                      </View>
                    )}
                  </View>
                )}
              </View>
            )
          })}

          {!result && (
            <View style={styles.askWrap}>
              {qaList.map((item, i) => (
                <View key={i} style={styles.qaItem}>
                  <Text style={styles.qaQ}>Q: {item.q}</Text>
                  <MathText text={item.a} style={styles.qaA} />
                </View>
              ))}
              <View style={styles.askRow}>
                <TextInput
                  value={askInput}
                  onChangeText={setAskInput}
                  placeholder="继续追问这题（如“为什么 B 不对？”）…"
                  placeholderTextColor="#698f81"
                  style={styles.askInput}
                  returnKeyType="send"
                  onSubmitEditing={() => void handleAsk(askInput)}
                />
                <Pressable
                  disabled={askLoading || !askInput.trim()}
                  onPress={() => void handleAsk(askInput)}
                  style={[styles.primaryBtn, (askLoading || !askInput.trim()) && { opacity: 0.45 }]}
                >
                  <Text style={styles.primaryBtnText}>{askLoading ? '…' : '追问'}</Text>
                </Pressable>
              </View>
            </View>
          )}
        </View>
      )}

      {result && (
        <View style={{ gap: 10 }}>
          {!result.legible && (
            <View style={styles.warnBox}>
              <Text style={styles.warnText}>
                ⚠️ {result.summary || '画面偏糊，建议点「🔍 高清拍译」或轻点单段翻译'}
              </Text>
            </View>
          )}

          {result.legible && (result.title || result.summary) ? (
            <View style={styles.summaryBox}>
              {!!result.title && <Text style={styles.summaryTitle}>{result.title}</Text>}
              {!!result.summary && (
                <MathText
                  text={`📌 核心大意：${result.summary}`}
                  style={styles.summaryText}
                />
              )}
            </View>
          ) : null}

          {!!result.exam_tip && (
            <View style={styles.warnBox}>
              <MathText text={`📝 做题线索：${result.exam_tip}`} style={styles.warnText} />
            </View>
          )}

          {result.paragraphs.length > 0 && (
            <ScrollView
              style={styles.paraScroll}
              nestedScrollEnabled
              contentContainerStyle={{ gap: 8 }}
            >
              {result.paragraphs.map((p, idx) => (
                <View key={idx} style={styles.paraCard}>
                  {bilingual && !!p.en && (
                    <MathText text={p.en} style={styles.enText} />
                  )}
                  {!!p.zh && <MathText text={p.zh} style={styles.zhText} />}
                </View>
              ))}
            </ScrollView>
          )}

          {result.glossary.length > 0 && (
            <View style={{ gap: 6 }}>
              <Text style={styles.secLabel}>🔤 重点术语 & 生词</Text>
              <View style={styles.glossaryWrap}>
                {result.glossary.map((g, i) => (
                  <Pressable
                    key={`${g.word}-${i}`}
                    onPress={() => {
                      if (deskVoiceNative.isSupported) {
                        deskVoiceNative.speak(g.word, { rate: 0.48, volume: 0.9 })
                      }
                    }}
                    style={styles.glossCard}
                  >
                    <Text style={styles.glossWord}>
                      {g.word}
                      {g.phonetic ? ` ${g.phonetic}` : ''}
                    </Text>
                    <Text style={styles.glossMean}>{g.meaning}</Text>
                    {!!g.note && <Text style={styles.glossNote}>{g.note}</Text>}
                  </Pressable>
                ))}
              </View>
            </View>
          )}

          {result.key_sentence && (
            <View style={styles.keyBox}>
              <Text style={styles.keyLabel}>🔍 长难句拆解</Text>
              <MathText text={result.key_sentence.en} style={styles.keyEn} />
              {!!result.key_sentence.structure && (
                <Text style={styles.keyStruct}>结构：{result.key_sentence.structure}</Text>
              )}
              {!!result.key_sentence.zh && (
                <MathText text={`译文：${result.key_sentence.zh}`} style={styles.keyZh} />
              )}
            </View>
          )}

          {/* 追问本页 */}
          <View style={styles.askWrap}>
            {qaList.map((item, i) => (
              <View key={i} style={styles.qaItem}>
                <Text style={styles.qaQ}>Q: {item.q}</Text>
                {!!item.quote && <Text style={styles.qaQuote}>“{item.quote}”</Text>}
                <MathText text={item.a} style={styles.qaA} />
              </View>
            ))}
            <View style={styles.chipRow}>
              {QUICK_ASKS.map((q) => (
                <Pressable
                  key={q}
                  disabled={askLoading}
                  onPress={() => void handleAsk(q)}
                  style={styles.quickAskChip}
                >
                  <Text style={styles.quickAskText}>{q}</Text>
                </Pressable>
              ))}
            </View>
            <View style={styles.askRow}>
              <TextInput
                value={askInput}
                onChangeText={setAskInput}
                placeholder="追问这页（如指代/语法/公式含义）…"
                placeholderTextColor="#698f81"
                style={styles.askInput}
                returnKeyType="send"
                onSubmitEditing={() => void handleAsk(askInput)}
              />
              <Pressable
                disabled={askLoading || !askInput.trim()}
                onPress={() => void handleAsk(askInput)}
                style={[styles.primaryBtn, (askLoading || !askInput.trim()) && { opacity: 0.45 }]}
              >
                <Text style={styles.primaryBtnText}>{askLoading ? '…' : '追问'}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      )}
    </View>
  )
})

export default DeskTranslatePanel

const styles = StyleSheet.create({
  panel: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(110,231,183,0.34)',
    backgroundColor: '#0b1f1b',
    padding: 12,
    gap: 10,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  titleWrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  title: { color: '#dcf5e6', fontSize: 13, fontWeight: '700' },
  kindBadge: {
    borderRadius: 99,
    borderWidth: 1,
    borderColor: 'rgba(110,231,183,0.35)',
    backgroundColor: '#14392f',
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  kindBadgeText: { color: '#a7f3d0', fontSize: 10, fontWeight: '600' },
  latencyText: { color: '#7ea797', fontSize: 11 },
  closeBtn: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#275147',
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  closeBtnText: { color: '#9bc0b1', fontSize: 11 },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  chip: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#275147',
    backgroundColor: '#102923',
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  chipActive: {
    borderColor: '#daf1ce',
    backgroundColor: '#daf1ce',
  },
  chipText: { color: '#c4e0d3', fontSize: 12, fontWeight: '600' },
  chipTextActive: { color: '#11392e' },
  autoOnChip: {
    borderColor: '#6ee7b7',
    backgroundColor: '#184b3d',
  },
  autoOnText: { color: '#e1f9ec' },
  primaryBtn: {
    borderRadius: 10,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  primaryBtnText: { color: '#11392e', fontSize: 12, fontWeight: '700' },
  autoHintText: { color: '#6ee7b7', fontSize: 11 },
  pasteBox: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#21473e',
    backgroundColor: '#0e2620',
    padding: 8,
    gap: 8,
  },
  pasteInput: {
    minHeight: 68,
    color: '#e7f4ec',
    fontSize: 13,
    textAlignVertical: 'top',
  },
  errBox: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'rgba(244,63,94,0.45)',
    backgroundColor: 'rgba(136,19,55,0.4)',
    padding: 8,
  },
  errText: { color: '#fecdd3', fontSize: 12 },
  loadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
  },
  loadingText: { color: '#9ec4b5', fontSize: 12 },
  emptyTip: { color: '#8ab2a2', fontSize: 12, lineHeight: 18 },
  warnBox: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'rgba(251,191,36,0.4)',
    backgroundColor: 'rgba(120,53,15,0.3)',
    padding: 8,
  },
  warnText: { color: '#fde68a', fontSize: 12, lineHeight: 18 },
  summaryBox: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(110,231,183,0.28)',
    backgroundColor: '#112f27',
    padding: 10,
    gap: 4,
  },
  summaryTitle: { color: '#a7f3d0', fontSize: 12, fontWeight: '700' },
  summaryText: { color: '#e2f7eb', fontSize: 13, lineHeight: 20 },
  paraScroll: { maxHeight: 320 },
  paraCard: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#1f453c',
    backgroundColor: '#0e2620',
    padding: 10,
    gap: 6,
  },
  enText: { color: '#9cc2b3', fontSize: 12, lineHeight: 19 },
  zhText: { color: '#edf7f1', fontSize: 14, lineHeight: 22 },
  secLabel: { color: '#8bb7a6', fontSize: 11, fontWeight: '700' },
  glossaryWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  glossCard: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#275147',
    backgroundColor: '#102b24',
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 2,
  },
  glossWord: { color: '#daf1ce', fontSize: 12, fontWeight: '700' },
  glossMean: { color: '#cde6da', fontSize: 11 },
  glossNote: { color: '#83ad9d', fontSize: 10 },
  keyBox: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(56,189,248,0.32)',
    backgroundColor: '#0e2429',
    padding: 10,
    gap: 4,
  },
  keyLabel: { color: '#bae6fd', fontSize: 11, fontWeight: '700' },
  keyEn: { color: '#b7d9e4', fontSize: 12, lineHeight: 19 },
  keyStruct: { color: '#7dd3fc', fontSize: 12, lineHeight: 18 },
  keyZh: { color: '#e8f5f9', fontSize: 13, lineHeight: 20 },
  askWrap: {
    borderTopWidth: 1,
    borderTopColor: '#1e4239',
    paddingTop: 8,
    gap: 8,
  },
  qaItem: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#234d42',
    backgroundColor: '#0e2620',
    padding: 8,
    gap: 4,
  },
  qaQ: { color: '#a7f3d0', fontSize: 12, fontWeight: '700' },
  qaQuote: { color: '#8fb8a8', fontSize: 11, fontStyle: 'italic' },
  qaA: { color: '#eaf6ef', fontSize: 12, lineHeight: 19 },
  quickAskChip: {
    borderRadius: 99,
    borderWidth: 1,
    borderColor: '#295348',
    backgroundColor: '#102b24',
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  quickAskText: { color: '#bad8ca', fontSize: 11 },
  askRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  askInput: {
    flex: 1,
    height: 36,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#275147',
    backgroundColor: '#091915',
    color: '#e7f4ec',
    fontSize: 12,
    paddingHorizontal: 10,
  },
})
