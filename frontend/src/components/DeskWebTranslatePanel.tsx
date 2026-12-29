import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  api,
  DeskCheckWorkResult,
  DeskTranslateMode,
  DeskTranslationResult,
  DeskVocabItem,
} from '../api'
import MathText from './MathText'
import {
  getWebTtsEnabled,
  isWebDictationSupported,
  isWebSpeechSupported,
  setWebTtsEnabled,
  speakDeskText,
  speakEnglishText,
  startWebDictation,
  stopDeskSpeech,
  subscribeWebTts,
} from '../lib/deskSpeech'

export type TranslateCropRequest = {
  id: number
  kind?: 'translate' | 'check'
  box?: { x1: number; y1: number; x2: number; y2: number } | null
}

export type DeskLastCheckSummary = {
  subject: string
  accuracyPct: number | null
  total: number
  correct: number
  incorrect: number
  partial: number
  wrongRefs: string[]
  ts: number
}

export function buildDeskCheckSummary(chk: DeskCheckWorkResult): DeskLastCheckSummary {
  const correct = chk.items.filter((it) => it.verdict === 'correct').length
  const incorrect = chk.items.filter((it) => it.verdict === 'incorrect').length
  const partial = chk.items.filter((it) => it.verdict === 'partial').length
  const wrongCnt = incorrect + partial
  const graded = correct + wrongCnt
  const wrongRefs = chk.items
    .filter((it) => it.verdict === 'incorrect' || it.verdict === 'partial')
    .map((it) => it.question_ref)
    .filter(Boolean)
    .slice(0, 4)
  return {
    subject: chk.subject || '综合',
    accuracyPct: graded > 0 ? Math.round((correct / graded) * 100) : null,
    total: chk.items.length,
    correct,
    incorrect,
    partial,
    wrongRefs,
    ts: Date.now(),
  }
}

type Props = {
  sessionId?: string | null
  cameraConnected?: boolean
  paused?: boolean
  previewRevision?: number
  captureFrameBlob?: () => Promise<Blob | null>
  onRequestHdPreview?: () => Promise<void> | void
  onRotate90?: () => void
  onAutoRotate?: () => Promise<void> | void
  onOpenErrorBook?: () => void
  onMistakeSaved?: (mistakeId: number) => void
  onCheckCompleted?: (summary: DeskLastCheckSummary) => void
  onRedoMistake?: (mistakeId: number, subject?: string) => void
  onPracticeMistake?: (mistakeId: number) => void
  userId?: string | number | null
  initialVocabOpen?: boolean
  initialRestoreLatestCheck?: boolean
  pendingCropRequest?: TranslateCropRequest | null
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
const CHECK_QUICK_ASKS = ['为什么我选的错？', '给一道同类变式题', '翻一下这题题干', '易错点总结']

type PanelHistoryItem = {
  id: number
  kind: 'translate' | 'check'
  label: string
  timeStr: string
  result: DeskTranslationResult | null
  checkResult: DeskCheckWorkResult | null
  wasCropped: boolean
  qaList: Array<{ q: string; a: string; quote?: string }>
  standaloneImage?: Blob | null
}

const HISTORY_STORAGE_PREFIX = 'edu.desk.translateHistory.v1:'

function loadPersistedHistory(scopeKey: string | null): PanelHistoryItem[] {
  if (!scopeKey) return []
  try {
    const raw = window.localStorage.getItem(`${HISTORY_STORAGE_PREFIX}${scopeKey}`)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((it) => it && typeof it.id === 'number' && (it.kind === 'translate' || it.kind === 'check'))
      .slice(0, 12)
  } catch {
    return []
  }
}

function savePersistedHistory(scopeKey: string | null, items: PanelHistoryItem[]) {
  if (!scopeKey) return
  try {
    const compact = items.slice(0, 12).map(({ standaloneImage: _omit, ...rest }) => rest)
    window.localStorage.setItem(`${HISTORY_STORAGE_PREFIX}${scopeKey}`, JSON.stringify(compact))
  } catch {
    /* ignore quota/private mode errors */
  }
}

/**
 * 桌面实时翻译 & 论文/英语伴读面板：
 * - 支持一键译当前实时画面、点图局部裁段精译、高清拍译（1440px 小字论文）、翻页自动译（2ms 指纹去重、不动零消耗）；
 * - 支持无相机时直接贴英文段落或上传图片翻译；
 * - 逐段中英对照（KaTeX 公式直出）、重点生词/学术术语卡片（点击英文朗读）、长难句结构拆解与追问本页。
 */
export default function DeskWebTranslatePanel({
  sessionId = null,
  cameraConnected = false,
  paused = false,
  previewRevision = 0,
  captureFrameBlob,
  onRequestHdPreview,
  onRotate90,
  onAutoRotate,
  onOpenErrorBook,
  onMistakeSaved,
  onCheckCompleted,
  onRedoMistake,
  onPracticeMistake,
  userId = null,
  initialVocabOpen = false,
  initialRestoreLatestCheck = false,
  pendingCropRequest = null,
  onClose,
}: Props) {
  const [mode, setMode] = useState<DeskTranslateMode>('auto')
  const [bilingual, setBilingual] = useState(true)
  const [autoFollow, setAutoFollow] = useState(false)
  const [autoCheck, setAutoCheck] = useState(false)
  const [ttsAuto, setTtsAuto] = useState<boolean>(() => getWebTtsEnabled())
  const [autoHint, setAutoHint] = useState<string>('')
  const [loading, setLoading] = useState(false)
  const [hdWaiting, setHdWaiting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<DeskTranslationResult | null>(null)
  const [checkResult, setCheckResult] = useState<DeskCheckWorkResult | null>(null)
  const [revealedExp, setRevealedExp] = useState<Record<number, boolean>>({})
  const [savedMistakes, setSavedMistakes] = useState<Record<number, number>>({})
  const [savingMistakeMap, setSavingMistakeMap] = useState<Record<number, boolean>>({})
  const [checkNote, setCheckNote] = useState('')
  const [latencyMs, setLatencyMs] = useState<number | null>(null)
  const [wasCropped, setWasCropped] = useState(false)

  const [showTextInput, setShowTextInput] = useState(false)
  const [showMoreTools, setShowMoreTools] = useState(false)
  const [checkFilter, setCheckFilter] = useState<'wrong' | 'all'>('all')
  const [focusedItemIdx, setFocusedItemIdx] = useState<number | null>(null)
  const itemCardRefs = useRef<Record<number, HTMLDivElement | null>>({})
  const focusScrollTimerRef = useRef<number | null>(null)
  const onCheckCompletedRef = useRef(onCheckCompleted)
  onCheckCompletedRef.current = onCheckCompleted
  const onMistakeSavedRef = useRef(onMistakeSaved)
  onMistakeSavedRef.current = onMistakeSaved
  const [pasteText, setPasteText] = useState('')
  const [askInput, setAskInput] = useState('')
  const [askLoading, setAskLoading] = useState(false)
  const [qaList, setQaList] = useState<Array<{ q: string; a: string; quote?: string }>>([])
  const [dictatingFor, setDictatingFor] = useState<'check' | 'ask' | null>(null)
  const [history, setHistory] = useState<PanelHistoryItem[]>([])
  const [activeHistoryId, setActiveHistoryId] = useState<number | null>(null)
  const [vocabOpen, setVocabOpen] = useState(Boolean(initialVocabOpen))
  const [batchSavingMistakes, setBatchSavingMistakes] = useState(false)
  const [batchSavingVocab, setBatchSavingVocab] = useState(false)
  const [vocabFilter, setVocabFilter] = useState<'due' | 'active' | 'mastered'>('active')
  const [vocabItems, setVocabItems] = useState<DeskVocabItem[]>([])
  const [vocabDueCount, setVocabDueCount] = useState(0)
  const [vocabActiveCount, setVocabActiveCount] = useState(0)
  const [vocabMasteredCount, setVocabMasteredCount] = useState(0)
  const [vocabLoading, setVocabLoading] = useState(false)
  const [savedVocabKeys, setSavedVocabKeys] = useState<Record<string, boolean>>({})
  const [savingVocabKeys, setSavingVocabKeys] = useState<Record<string, boolean>>({})
  const [vocabQuizHide, setVocabQuizHide] = useState(false)
  const [vocabAudioQuiz, setVocabAudioQuiz] = useState(false)
  const [vocabRevealed, setVocabRevealed] = useState<Record<number, boolean>>({})
  const [vocabQuery, setVocabQuery] = useState('')
  const [vocabCopied, setVocabCopied] = useState(false)
  const [loadingKind, setLoadingKind] = useState<'translate' | 'check' | null>(null)
  const [loadingDeep, setLoadingDeep] = useState(false)
  const copyTimerRef = useRef<number | null>(null)
  const loadingStageTimerRef = useRef<number | null>(null)
  const vocabSearchTimerRef = useRef<number | null>(null)
  const vocabQueryRef = useRef('')
  vocabQueryRef.current = vocabQuery
  const vocabFilterRef = useRef<'due' | 'active' | 'mastered'>('active')
  vocabFilterRef.current = vocabFilter
  const activeStandaloneImageRef = useRef<Blob | null>(null)
  const historyScopeKey = userId
    ? `u${userId}:${sessionId || 'standalone'}`
    : sessionId
      ? `s:${sessionId}`
      : null

  const inFlightRef = useRef(false)
  const reqGenRef = useRef(0)
  const historySeqRef = useRef(0)
  const activeHistoryIdRef = useRef<number | null>(null)
  activeHistoryIdRef.current = activeHistoryId
  const mountedRef = useRef(true)
  const lastHandledCropIdRef = useRef(0)
  const hdTargetRevRef = useRef<number | null>(null)
  const hdActionRef = useRef<'translate' | 'check'>('translate')
  const hdTimerRef = useRef<number | null>(null)
  const dictationHandleRef = useRef<{ stop: () => void; cancel: () => void } | null>(null)
  const savingMistakeRef = useRef<Record<number, boolean>>({})
  const savingVocabRef = useRef<Record<string, boolean>>({})
  const vocabReqGenRef = useRef(0)
  const ttsAutoRef = useRef(ttsAuto)
  ttsAutoRef.current = ttsAuto
  const checkNoteRef = useRef(checkNote)
  checkNoteRef.current = checkNote
  const modeRef = useRef<DeskTranslateMode>(mode)
  modeRef.current = mode
  const speechOk = isWebSpeechSupported()
  const dictationOk = isWebDictationSupported()

  const refreshVocab = useCallback(
    async (status: 'due' | 'active' | 'mastered' = 'active', query?: string) => {
      const vGen = ++vocabReqGenRef.current
      const q = (query !== undefined ? query : vocabQueryRef.current).trim()
      setVocabLoading(true)
      try {
        const res = await api.listDeskVocab(status, 60, q || undefined)
        if (!mountedRef.current || vGen !== vocabReqGenRef.current) return
        setVocabItems(res.items || [])
        setVocabDueCount(Number(res.due_count ?? res.active_count ?? 0))
        setVocabActiveCount(res.active_count || 0)
        setVocabMasteredCount(res.mastered_count || 0)
        if (status === 'active' || status === 'due') {
          const keyMap: Record<string, boolean> = {}
          for (const it of res.items || []) {
            keyMap[it.word.toLowerCase()] = true
          }
          setSavedVocabKeys((prev) => ({ ...prev, ...keyMap }))
        }
      } catch {
        /* 生词本加载失败不阻断核心翻译/核对 */
      } finally {
        if (mountedRef.current && vGen === vocabReqGenRef.current) {
          setVocabLoading(false)
        }
      }
    },
    []
  )

  useEffect(() => {
    mountedRef.current = true
    const unsubTts = subscribeWebTts((enabled) => setTtsAuto(enabled))
    void refreshVocab('active')
    return () => {
      unsubTts()
      mountedRef.current = false
      reqGenRef.current += 1
      dictationHandleRef.current?.cancel()
      dictationHandleRef.current = null
      stopDeskSpeech()
      if (hdTimerRef.current !== null) {
        window.clearTimeout(hdTimerRef.current)
        hdTimerRef.current = null
      }
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
      if (vocabSearchTimerRef.current !== null) {
        window.clearTimeout(vocabSearchTimerRef.current)
        vocabSearchTimerRef.current = null
      }
      if (loadingStageTimerRef.current !== null) {
        window.clearTimeout(loadingStageTimerRef.current)
        loadingStageTimerRef.current = null
      }
      if (focusScrollTimerRef.current !== null) {
        window.clearTimeout(focusScrollTimerRef.current)
        focusScrollTimerRef.current = null
      }
    }
  }, [refreshVocab])

  useEffect(() => {
    if (!loading) {
      setLoadingDeep(false)
      if (loadingStageTimerRef.current !== null) {
        window.clearTimeout(loadingStageTimerRef.current)
        loadingStageTimerRef.current = null
      }
      return
    }
    setLoadingDeep(false)
    loadingStageTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) setLoadingDeep(true)
    }, 2000)
    return () => {
      if (loadingStageTimerRef.current !== null) {
        window.clearTimeout(loadingStageTimerRef.current)
        loadingStageTimerRef.current = null
      }
    }
  }, [loading])

  useEffect(() => {
    if (initialVocabOpen) {
      setVocabOpen(true)
      void refreshVocab('active')
    }
  }, [initialVocabOpen, refreshVocab])

  useEffect(() => {
    reqGenRef.current += 1
    inFlightRef.current = false
    hdTargetRevRef.current = null
    dictationHandleRef.current?.cancel()
    dictationHandleRef.current = null
    setDictatingFor(null)
    if (hdTimerRef.current !== null) {
      window.clearTimeout(hdTimerRef.current)
      hdTimerRef.current = null
    }
    setHdWaiting(false)
    setLoading(false)
    setResult(null)
    setCheckResult(null)
    setRevealedExp({})
    setSavedMistakes({})
    savingMistakeRef.current = {}
    setSavingMistakeMap({})
    setQaList([])
    const restored = loadPersistedHistory(historyScopeKey)
    historySeqRef.current = restored.reduce((mx, it) => Math.max(mx, it.id), 0)
    setHistory(restored)
    setActiveHistoryId(null)
    setFocusedItemIdx(null)
    activeStandaloneImageRef.current = null
    setError(null)
    if (initialRestoreLatestCheck) {
      const latestCheck = restored.find((it) => it.kind === 'check' && it.checkResult)
      if (latestCheck && latestCheck.checkResult) {
        setCheckResult(latestCheck.checkResult)
        setQaList(latestCheck.qaList || [])
        setWasCropped(latestCheck.wasCropped)
        setActiveHistoryId(latestCheck.id)
        const wCnt = latestCheck.checkResult.items.filter(
          (it) => it.verdict === 'incorrect' || it.verdict === 'partial'
        ).length
        setCheckFilter(wCnt > 0 ? 'wrong' : 'all')
      }
    }
  }, [sessionId, historyScopeKey, initialRestoreLatestCheck])

  const pushHistory = useCallback(
    (entry: Omit<PanelHistoryItem, 'id' | 'timeStr'>) => {
      const id = ++historySeqRef.current
      const now = new Date()
      const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
      const full: PanelHistoryItem = { ...entry, id, timeStr }
      setHistory((prev) => {
        const next = [full, ...prev].slice(0, 12)
        savePersistedHistory(historyScopeKey, next)
        return next
      })
      setActiveHistoryId(id)
    },
    [historyScopeKey]
  )

  const handleSelectHistory = (item: PanelHistoryItem) => {
    reqGenRef.current += 1
    inFlightRef.current = false
    setLoading(false)
    setResult(item.result)
    setCheckResult(item.checkResult)
    if (item.checkResult) {
      const wCnt = item.checkResult.items.filter(
        (it) => it.verdict === 'incorrect' || it.verdict === 'partial'
      ).length
      setCheckFilter(wCnt > 0 ? 'wrong' : 'all')
    }
    setWasCropped(item.wasCropped)
    setQaList(item.qaList)
    setRevealedExp({})
    setSavedMistakes({})
    setActiveHistoryId(item.id)
    activeStandaloneImageRef.current = item.standaloneImage ?? null
    setError(null)
  }

  const runTranslate = useCallback(
    async (opts?: {
      cropRegion?: { x1: number; y1: number; x2: number; y2: number } | null
      auto?: boolean
      source?: 'live' | 'preview' | 'clean'
      text?: string
      fileBlob?: Blob | null
    }) => {
      const isAuto = Boolean(opts?.auto)
      if (isAuto && inFlightRef.current) return
      const gen = ++reqGenRef.current
      inFlightRef.current = true
      if (!isAuto) {
        setLoadingKind('translate')
        setLoading(true)
        setError(null)
      }
      try {
        let blob: Blob | null = opts?.fileBlob ?? null
        if (!blob && !opts?.text && opts?.source !== 'preview' && captureFrameBlob) {
          blob = await captureFrameBlob().catch(() => null)
        }
        if (!mountedRef.current || gen !== reqGenRef.current) return

        const res = sessionId
          ? await api.translateDeskSession(sessionId, {
              mode: modeRef.current,
              source: opts?.source ?? 'live',
              cropRegion: opts?.cropRegion ?? null,
              auto: isAuto,
              text: opts?.text,
              imageBlob: blob,
            })
          : await api.translateDeskStandalone({
              mode: modeRef.current,
              text: opts?.text,
              imageBlob: blob,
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
          const croppedFlag = Boolean(res.cropped || opts?.cropRegion)
          setResult(res.translation)
          setCheckResult(null)
          setRevealedExp({})
          setSavedMistakes({})
          setLatencyMs(res.latency_ms ?? null)
          setWasCropped(croppedFlag)
          setQaList([])
          activeStandaloneImageRef.current = null
          setError(null)
          pushHistory({
            kind: 'translate',
            label: (res.translation.title || res.translation.summary || '英文精译').slice(0, 14),
            result: res.translation,
            checkResult: null,
            wasCropped: croppedFlag,
            qaList: [],
          })
          if (isAuto) {
            setAutoHint(`已自动同步新页 · ${new Date().toLocaleTimeString()}`)
          }
          if (ttsAutoRef.current && res.translation.legible) {
            const spoken =
              res.translation.summary ||
              res.translation.paragraphs[0]?.zh ||
              ''
            if (spoken) speakDeskText(spoken)
          }
        }
      } catch (e: any) {
        if (!mountedRef.current || gen !== reqGenRef.current) return
        const msg = String(e?.message || '')
        if (!isAuto) {
          setError(
            msg === 'no_frame_available'
              ? '暂无摄像头实时帧，请先开启实时画面或点击「高清拍译」'
              : msg === 'desk_vision_not_configured'
                ? '后端尚未配置视觉模型密钥'
                : msg || '翻译失败，请稍后重试'
          )
        } else {
          setAutoHint('自动翻页检测网络波动，稍后重试…')
        }
      } finally {
        if (gen === reqGenRef.current) {
          inFlightRef.current = false
          if (!isAuto && mountedRef.current) setLoading(false)
        }
      }
    },
    [sessionId, captureFrameBlob]
  )

  const speakCheckSummary = useCallback((chk: DeskCheckWorkResult) => {
    if (!ttsAutoRef.current) return
    const first = chk.items[0]
    const line = first
      ? `${first.question_ref}，${first.feedback || chk.overall_summary}${first.verdict !== 'correct' && first.hint ? `。提示：${first.hint}` : ''}`
      : chk.overall_summary
    if (line) speakDeskText(line)
  }, [])

  const runCheckWork = useCallback(
    async (opts?: {
      cropRegion?: { x1: number; y1: number; x2: number; y2: number } | null
      source?: 'live' | 'preview' | 'clean' | 'draft'
      fileBlob?: Blob | null
      note?: string
      auto?: boolean
    }) => {
      const isAuto = Boolean(opts?.auto)
      if (isAuto && inFlightRef.current) return
      const gen = ++reqGenRef.current
      inFlightRef.current = true
      if (!isAuto) {
        setLoadingKind('check')
        setLoading(true)
        setError(null)
      }
      try {
        let blob: Blob | null = opts?.fileBlob ?? null
        if (!blob && opts?.source !== 'preview' && captureFrameBlob) {
          blob = await captureFrameBlob().catch(() => null)
        }
        if (!mountedRef.current || gen !== reqGenRef.current) return

        const note = isAuto ? '' : (opts?.note ?? checkNoteRef.current).trim()
        const res = sessionId
          ? await api.checkDeskWork(sessionId, {
              source: opts?.source ?? 'live',
              cropRegion: opts?.cropRegion ?? null,
              studentNote: note || undefined,
              auto: isAuto,
              imageBlob: blob,
            })
          : await api.checkDeskWorkStandalone({
              studentNote: note || undefined,
              imageBlob: blob,
              cropRegion: opts?.cropRegion ?? null,
            })

        if (!mountedRef.current || gen !== reqGenRef.current) return
        if (res.status === 'writing') {
          setAutoHint('落笔书写中，停笔自动核对…')
          return
        }
        if (res.status === 'unchanged') {
          setAutoHint('监听新笔迹中（写完停笔后自动校验）')
          return
        }
        if (res.ok && res.check) {
          const croppedFlag = Boolean(res.cropped || opts?.cropRegion)
          setCheckResult(res.check)
          setRevealedExp({})
          setSavedMistakes({})
          setLatencyMs(res.latency_ms ?? null)
          setWasCropped(croppedFlag)
          setQaList([])
          setError(null)
          const wrongCnt = res.check.items.filter(
            (it) => it.verdict === 'incorrect' || it.verdict === 'partial'
          ).length
          setCheckFilter(wrongCnt > 0 ? 'wrong' : 'all')
          setFocusedItemIdx(null)
          onCheckCompletedRef.current?.(buildDeskCheckSummary(res.check))
          const standaloneImg = !sessionId && blob ? blob : null
          activeStandaloneImageRef.current = standaloneImg
          pushHistory({
            kind: 'check',
            label: `${res.check.subject || '作业'}${wrongCnt > 0 ? ` ${wrongCnt}处待改` : ' ✓'}`,
            result: null,
            checkResult: res.check,
            wasCropped: croppedFlag,
            qaList: [],
            standaloneImage: standaloneImg,
          })
          if (isAuto) {
            setAutoHint(`已自动核对新笔迹 · ${new Date().toLocaleTimeString()}`)
          }
          speakCheckSummary(res.check)
        }
      } catch (e: any) {
        if (!mountedRef.current || gen !== reqGenRef.current) return
        const msg = String(e?.message || '')
        if (!isAuto) {
          setError(
            msg === 'no_frame_available'
              ? '暂无摄像头实时帧，请先开启实时画面或点击「🔍 高清核对」'
              : msg || '校验作答失败，请稍后重试'
          )
        } else {
          setAutoHint('写完自动检网络波动，稍后重试…')
        }
      } finally {
        if (gen === reqGenRef.current) {
          inFlightRef.current = false
          if (!isAuto && mountedRef.current) setLoading(false)
        }
      }
    },
    [sessionId, captureFrameBlob, speakCheckSummary]
  )

  // 响应实时画面点击「✅ 核对作答 / 校验框中这题」或「📖 翻译框中这段」
  useEffect(() => {
    if (!pendingCropRequest || pendingCropRequest.id === lastHandledCropIdRef.current) return
    lastHandledCropIdRef.current = pendingCropRequest.id
    if (pendingCropRequest.kind === 'check') {
      void runCheckWork({ cropRegion: pendingCropRequest.box ?? null })
    } else {
      void runTranslate({ cropRegion: pendingCropRequest.box ?? null, auto: false })
    }
  }, [pendingCropRequest, runTranslate, runCheckWork])

  // 响应高清拍译/高清核对：等远程 capture_preview 回来后自动处理高清图
  useEffect(() => {
    if (hdTargetRevRef.current === null) return
    if (previewRevision > hdTargetRevRef.current) {
      hdTargetRevRef.current = null
      if (hdTimerRef.current !== null) {
        window.clearTimeout(hdTimerRef.current)
        hdTimerRef.current = null
      }
      setHdWaiting(false)
      if (hdActionRef.current === 'check') {
        void runCheckWork({ source: 'preview' })
      } else {
        void runTranslate({ source: 'preview', auto: false })
      }
    }
  }, [previewRevision, runTranslate, runCheckWork])

  // 🔄 翻页自动实时翻译轮询（每 2.2s 探测指纹，未翻页或手部移动时服务端 2ms 跳过、零模型开销）
  useEffect(() => {
    if (!autoFollow || !sessionId || !cameraConnected || paused) {
      if (!autoFollow && !autoCheck) setAutoHint('')
      return
    }
    setAutoHint('已开启翻页自动译 · 翻页静止后自动刷新')
    const id = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || inFlightRef.current) return
      void runTranslate({ auto: true })
    }, 2200)
    return () => window.clearInterval(id)
  }, [autoFollow, autoCheck, sessionId, cameraConnected, paused, runTranslate])

  // ⚡ 写完自动检轮询（局部笔迹变化+停笔自动核对，落笔中/未写新内容时服务端 2ms 跳过、零模型开销）
  useEffect(() => {
    if (!autoCheck || !sessionId || !cameraConnected || paused) {
      if (!autoFollow && !autoCheck) setAutoHint('')
      return
    }
    setAutoHint('已开启写完自动检 · 写下答案停笔后自动核对')
    const id = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || inFlightRef.current) return
      void runCheckWork({ auto: true })
    }, 2400)
    return () => window.clearInterval(id)
  }, [autoCheck, autoFollow, sessionId, cameraConnected, paused, runCheckWork])

  const handleHdCapture = async (action: 'translate' | 'check') => {
    if (!sessionId || !onRequestHdPreview || loading || hdWaiting) return
    setError(null)
    setHdWaiting(true)
    hdActionRef.current = action
    hdTargetRevRef.current = previewRevision
    try {
      await onRequestHdPreview()
      if (!mountedRef.current) return
      if (hdTimerRef.current !== null) window.clearTimeout(hdTimerRef.current)
      hdTimerRef.current = window.setTimeout(() => {
        hdTimerRef.current = null
        if (mountedRef.current && hdTargetRevRef.current !== null) {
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

  const handleUploadFile = async (
    e: React.ChangeEvent<HTMLInputElement>,
    target: 'translate' | 'check' = 'translate'
  ) => {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) return
    if (target === 'check') {
      await runCheckWork({ fileBlob: f })
    } else {
      await runTranslate({ fileBlob: f, auto: false })
    }
  }

  const handlePanelPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const items = e.clipboardData?.items
    if (!items || loading || hdWaiting || paused) return
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      if (it.type && it.type.startsWith('image/')) {
        const blob = it.getAsFile()
        if (blob) {
          e.preventDefault()
          if (checkNoteRef.current.trim()) {
            void runCheckWork({ fileBlob: blob })
          } else {
            void runTranslate({ fileBlob: blob, auto: false })
          }
          return
        }
      }
    }
  }

  const handleCopyVocab = async () => {
    if (!vocabItems.length) return
    if (!navigator.clipboard?.writeText) {
      if (mountedRef.current) setError('当前浏览器不支持一键复制，请手动选中复制')
      return
    }
    const lines = vocabItems.map(
      (v, idx) =>
        `${idx + 1}. **${v.word}**${v.phonetic ? ` ${v.phonetic}` : ''} — ${v.meaning}${v.note ? `（${v.note}）` : ''}`
    )
    const text = `# 我的伴读生词本（${vocabFilter === 'active' ? '待复习' : '已掌握'} · ${vocabItems.length} 词）\n\n${lines.join('\n')}`
    try {
      await navigator.clipboard.writeText(text)
      if (mountedRef.current) {
        setVocabCopied(true)
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = window.setTimeout(() => {
          if (mountedRef.current) setVocabCopied(false)
        }, 2000)
      }
    } catch {
      if (mountedRef.current) setError('浏览器未授权剪贴板，请手动选中复制')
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
      const nextEntry = { q, a: res.answer, quote: res.highlight_quote }
      setQaList((prev) => [...prev, nextEntry])
      const curHistId = activeHistoryIdRef.current
      if (curHistId !== null) {
        setHistory((prev) =>
          prev.map((h) => (h.id === curHistId ? { ...h, qaList: [...h.qaList, nextEntry] } : h))
        )
      }
      setAskInput('')
      if (ttsAutoRef.current && res.answer) {
        speakDeskText(res.answer)
      }
    } catch (e: any) {
      if (mountedRef.current && askGen === reqGenRef.current) {
        setError(e?.message || '追问失败，请重试')
      }
    } finally {
      if (mountedRef.current) setAskLoading(false)
    }
  }

  const handleToggleDictation = (target: 'check' | 'ask') => {
    if (dictatingFor) {
      dictationHandleRef.current?.stop()
      dictationHandleRef.current = null
      setDictatingFor(null)
      return
    }
    setError(null)
    const handle = startWebDictation({
      lang: 'zh-CN',
      onInterim: (txt) => {
        if (!mountedRef.current) return
        if (target === 'check') setCheckNote(txt)
        else setAskInput(txt)
      },
      onFinal: (txt) => {
        if (!mountedRef.current) return
        setDictatingFor(null)
        dictationHandleRef.current = null
        if (target === 'check') {
          setCheckNote(txt)
          if (sessionId && cameraConnected) {
            void runCheckWork({ note: txt })
          }
        } else {
          setAskInput(txt)
          void handleAsk(txt)
        }
      },
      onError: (msg) => {
        if (mountedRef.current) setError(msg)
      },
      onEnd: () => {
        if (mountedRef.current) {
          setDictatingFor(null)
          dictationHandleRef.current = null
        }
      },
    })
    if (handle) {
      dictationHandleRef.current = handle
      setDictatingFor(target)
    }
  }

  const handleSaveMistake = async (idx: number) => {
    if (!checkResult || savingMistakeRef.current[idx] || savedMistakes[idx]) return
    const item = checkResult.items[idx]
    if (!item) return
    const saveGen = reqGenRef.current
    savingMistakeRef.current[idx] = true
    setSavingMistakeMap((prev) => ({ ...prev, [idx]: true }))
    setError(null)
    try {
      const res = await api.saveDeskCheckMistake(sessionId, {
        subject: checkResult.subject || '综合',
        question_ref: item.question_ref,
        question_summary: item.question_summary,
        detected_answer: item.detected_answer,
        feedback: item.feedback,
        hint: item.hint,
        correct_explanation: item.correct_explanation,
        include_image: true,
        ...(!sessionId && activeStandaloneImageRef.current
          ? { imageBlob: activeStandaloneImageRef.current }
          : {}),
      })
      if (mountedRef.current && saveGen === reqGenRef.current && res?.ok) {
        setSavedMistakes((prev) => ({ ...prev, [idx]: res.mistake_id }))
        onMistakeSavedRef.current?.(res.mistake_id)
      }
    } catch (e: any) {
      if (mountedRef.current && saveGen === reqGenRef.current) {
        setError(e?.message || '收入错题本失败，请稍后重试')
      }
    } finally {
      delete savingMistakeRef.current[idx]
      if (mountedRef.current) {
        setSavingMistakeMap((prev) => {
          const next = { ...prev }
          delete next[idx]
          return next
        })
      }
    }
  }

  const handleSaveAllMistakes = async () => {
    if (!checkResult || batchSavingMistakes) return
    const batchGen = reqGenRef.current
    const wrongIdxs = checkResult.items
      .map((it, i) => ({ it, i }))
      .filter(({ it, i }) => (it.verdict === 'incorrect' || it.verdict === 'partial') && !savedMistakes[i])
      .map(({ i }) => i)
    if (!wrongIdxs.length) return
    setBatchSavingMistakes(true)
    try {
      for (const idx of wrongIdxs) {
        if (!mountedRef.current || batchGen !== reqGenRef.current) break
        try {
          await handleSaveMistake(idx)
        } catch {
          /* 单条失败已在 handleSaveMistake 内提示，继续处理后续题目 */
        }
      }
    } finally {
      if (mountedRef.current) setBatchSavingMistakes(false)
    }
  }

  const handleSaveAllVocab = async () => {
    if (!result?.glossary?.length || batchSavingVocab) return
    const batchGen = reqGenRef.current
    const seen = new Set<string>()
    const pending = result.glossary.filter((g) => {
      const k = g.word.trim().toLowerCase()
      if (!k || savedVocabKeys[k] || seen.has(k)) return false
      seen.add(k)
      return true
    })
    if (!pending.length) return
    setBatchSavingVocab(true)
    try {
      for (const g of pending) {
        if (!mountedRef.current || batchGen !== reqGenRef.current) break
        try {
          await handleSaveVocab(g)
        } catch {
          /* 单条失败继续收藏其余生词 */
        }
      }
    } finally {
      if (mountedRef.current) setBatchSavingVocab(false)
    }
  }

  const handleSaveVocab = async (g: {
    word: string
    phonetic?: string
    meaning: string
    note?: string
  }) => {
    const key = g.word.trim().toLowerCase()
    if (!key || savingVocabRef.current[key]) return
    savingVocabRef.current[key] = true
    setSavingVocabKeys((prev) => ({ ...prev, [key]: true }))
    try {
      const res = await api.saveDeskVocab({
        word: g.word,
        phonetic: g.phonetic,
        meaning: g.meaning,
        note: g.note,
        context_en: result?.key_sentence?.en || result?.paragraphs?.[0]?.en || '',
        source_title: result?.title || '',
        mode: modeRef.current,
      })
      if (mountedRef.current && res?.ok) {
        setSavedVocabKeys((prev) => ({ ...prev, [key]: true }))
        void refreshVocab(vocabFilter)
      }
    } catch (e: any) {
      if (mountedRef.current) setError(e?.message || '收藏生词失败')
    } finally {
      delete savingVocabRef.current[key]
      if (mountedRef.current) {
        setSavingVocabKeys((prev) => {
          const next = { ...prev }
          delete next[key]
          return next
        })
      }
    }
  }

  const handleReviewVocab = async (
    item: DeskVocabItem,
    update: boolean | { review_result: 'good' | 'again' | 'mastered' }
  ) => {
    try {
      const res = await api.updateDeskVocab(item.id, update)
      if (!mountedRef.current) return
      const key = item.word.toLowerCase()
      const nowMastered =
        res?.item?.mastered !== undefined
          ? Boolean(res.item.mastered)
          : typeof update === 'boolean'
            ? update
            : update.review_result === 'mastered'
      setSavedVocabKeys((prev) => {
        const next = { ...prev }
        if (nowMastered) delete next[key]
        else next[key] = true
        return next
      })
      void refreshVocab(vocabFilterRef.current)
    } catch (e: any) {
      if (mountedRef.current) setError(e?.message || '更新生词状态失败，请稍后重试')
    }
  }

  const handleDeleteVocab = async (item: DeskVocabItem) => {
    try {
      await api.deleteDeskVocab(item.id)
      if (!mountedRef.current) return
      setSavedVocabKeys((prev) => {
        const next = { ...prev }
        delete next[item.word.toLowerCase()]
        return next
      })
      void refreshVocab(vocabFilter)
    } catch (e: any) {
      if (mountedRef.current) setError(e?.message || '删除生词失败，请稍后重试')
    }
  }

  return (
    <div
      onPaste={handlePanelPaste}
      className="rounded-2xl border border-emerald-400/35 bg-[#0b1f1b] p-4 text-left space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-[#dcf5e6]">
            ✅ 作业核对 · 📖 伴读翻译
          </span>
          {result?.detected_kind && (
            <span className="rounded-full border border-emerald-400/30 bg-[#14392f] px-2 py-0.5 text-[11px] text-emerald-200">
              {KIND_BADGES[result.detected_kind] || '英文精读'}
              {wasCropped ? ' · 局部精译' : ''}
            </span>
          )}
          {latencyMs !== null && (
            <span className="text-[11px] text-[#7ea797]">{(latencyMs / 1000).toFixed(1)}s</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {speechOk && (
            <button
              type="button"
              onClick={() =>
                setTtsAuto((v) => {
                  const next = !v
                  setWebTtsEnabled(next)
                  if (!next) {
                    stopDeskSpeech()
                  } else {
                    speakDeskText('语音播报已开启')
                  }
                  return next
                })
              }
              className={`rounded-lg border px-2 py-1 text-[11px] transition ${
                ttsAuto
                  ? 'border-emerald-300/80 bg-[#1a5242] font-semibold text-[#e6faef]'
                  : 'border-[#23483f] bg-[#0f2520] text-[#8eb8a8]'
              }`}
            >
              {ttsAuto ? '🔊 朗读开' : '🔇 朗读关'}
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowMoreTools((v) => !v)}
            className={`rounded-lg border px-2 py-1 text-[11px] transition ${
              showMoreTools
                ? 'border-emerald-300/60 bg-[#163f34] text-[#daf1ce]'
                : 'border-[#23483f] bg-[#0f2520] text-[#8eb8a8]'
            }`}
          >
            {showMoreTools ? '⚙️ 收起选项' : '⚙️ 模式/高清'}
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[#23483f] px-2 py-1 text-[11px] text-[#95b9aa] hover:text-white"
            >
              收起
            </button>
          )}
        </div>
      </div>

      {/* 主操作条（清晰层级：查作业错题 > 翻译 > 生词本） */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {sessionId && cameraConnected ? (
          <>
            <button
              type="button"
              disabled={loading || hdWaiting || paused}
              onClick={() => void runCheckWork()}
              className="rounded-xl bg-[#daf1ce] px-4 py-2 font-semibold text-[#11392e] shadow-sm transition hover:bg-[#cbe9bc] disabled:opacity-45"
            >
              {loading && loadingKind === 'check' ? '核对中…' : '✅ 校验我的作答'}
            </button>
            <button
              type="button"
              disabled={loading || hdWaiting || paused}
              onClick={() => void runTranslate({ auto: false })}
              className="rounded-xl border border-emerald-300/60 bg-[#154135] px-3.5 py-2 font-semibold text-[#e6faef] transition hover:bg-[#1a4e40] disabled:opacity-45"
            >
              {loading && loadingKind === 'translate' ? '精译中…' : '📖 译当前画面'}
            </button>
          </>
        ) : (
          <>
            <label className="cursor-pointer rounded-xl bg-[#daf1ce] px-4 py-2 font-semibold text-[#11392e] shadow-sm transition hover:bg-[#cbe9bc]">
              📷 传图核对
              <input
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => void handleUploadFile(e, 'check')}
              />
            </label>
            <label className="cursor-pointer rounded-xl border border-emerald-300/55 bg-[#154135] px-3.5 py-2 font-medium text-[#e6faef] hover:bg-[#1a4e40]">
              📷 传图译
              <input
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => void handleUploadFile(e, 'translate')}
              />
            </label>
          </>
        )}
        <button
          type="button"
          onClick={() => setShowTextInput((v) => !v)}
          className={`rounded-xl border px-3 py-2 text-xs transition ${
            showTextInput
              ? 'border-emerald-300/60 bg-[#163f34] text-[#daf1ce]'
              : 'border-[#254d43] bg-[#0f2621] text-[#b4d6c7]'
          }`}
        >
          ⌨️ 贴英文译
        </button>
        <button
          type="button"
          onClick={() => {
            const next = !vocabOpen
            setVocabOpen(next)
            if (next) void refreshVocab(vocabFilter)
          }}
          className={`rounded-xl border px-3 py-2 font-medium transition ${
            vocabOpen
              ? 'border-amber-300/70 bg-[#2f3b1e] text-[#f7f4cf]'
              : 'border-[#254d43] bg-[#0f2621] text-[#b4d6c7]'
          }`}
        >
          ⭐ 生词本{vocabActiveCount > 0 ? ` (${vocabActiveCount})` : ''}
        </button>
      </div>

      {/* 轻量辅助开关条（连接摄像头或已有译文时显示，避免单机空态孤立占位） */}
      {((sessionId && cameraConnected) || Boolean(result)) && (
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        {sessionId && cameraConnected && (
          <>
            <button
              type="button"
              disabled={paused}
              onClick={() => {
                setAutoCheck((v) => {
                  if (!v) setAutoFollow(false)
                  return !v
                })
              }}
              className={`rounded-lg border px-2.5 py-1 transition ${
                autoCheck
                  ? 'border-amber-300/80 bg-[#3a3b18] font-medium text-amber-100'
                  : 'border-[#21453c] bg-[#0c201b] text-[#8eb6a7]'
              }`}
            >
              {autoCheck ? '⚡ 写完自动检 · 开' : '⚡ 写完自动检'}
            </button>
            <button
              type="button"
              disabled={paused}
              onClick={() => {
                setAutoFollow((v) => {
                  if (!v) setAutoCheck(false)
                  return !v
                })
              }}
              className={`rounded-lg border px-2.5 py-1 transition ${
                autoFollow
                  ? 'border-emerald-300 bg-[#1a5242] font-medium text-[#e1f9ec]'
                  : 'border-[#21453c] bg-[#0c201b] text-[#8eb6a7]'
              }`}
            >
              {autoFollow ? '🔄 翻页自动译 · 开' : '🔄 翻页自动译'}
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => setBilingual((v) => !v)}
          className="rounded-lg border border-[#21453c] bg-[#0c201b] px-2.5 py-1 text-[#8eb6a7]"
        >
          {bilingual ? '中英对照' : '纯中文'}
        </button>
        {sessionId && cameraConnected && (
          <>
            <label className="cursor-pointer rounded-lg border border-[#21453c] bg-[#0c201b] px-2.5 py-1 text-[#8eb6a7] hover:text-[#cde6da]">
              📷 传图译
              <input
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => void handleUploadFile(e, 'translate')}
              />
            </label>
            <label className="cursor-pointer rounded-lg border border-[#21453c] bg-[#0c201b] px-2.5 py-1 text-[#8eb6a7] hover:text-[#cde6da]">
              📷 传图核对
              <input
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => void handleUploadFile(e, 'check')}
              />
            </label>
          </>
        )}
      </div>
      )}

      {/* 按需展开的进阶模式与高清选项 */}
      {showMoreTools && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[#1f443b] bg-[#0d221d] px-3 py-2 text-[11px]">
          <span className="text-[#7da798]">译文模式：</span>
          {MODE_OPTIONS.map((m) => (
            <button
              key={m.key}
              type="button"
              onClick={() => setMode(m.key)}
              className={`rounded-lg border px-2 py-0.5 transition ${
                mode === m.key
                  ? 'border-[#daf1ce] bg-[#daf1ce] font-semibold text-[#11392e]'
                  : 'border-[#275147] bg-[#102923] text-[#bad8ca]'
              }`}
            >
              {m.label}
            </button>
          ))}
          {sessionId && cameraConnected && onRequestHdPreview && (
            <>
              <span className="ml-1 text-[#7da798]">高清抓拍：</span>
              <button
                type="button"
                disabled={loading || hdWaiting || paused}
                onClick={() => void handleHdCapture('check')}
                className="rounded-lg border border-[#2b574c] bg-[#112c26] px-2.5 py-0.5 text-[#cbe4d8] disabled:opacity-45"
              >
                {hdWaiting && hdActionRef.current === 'check' ? '📷 高清核对中…' : '🔍 高清核对'}
              </button>
              <button
                type="button"
                disabled={loading || hdWaiting || paused}
                onClick={() => void handleHdCapture('translate')}
                className="rounded-lg border border-[#2b574c] bg-[#112c26] px-2.5 py-0.5 text-[#cbe4d8] disabled:opacity-45"
              >
                {hdWaiting && hdActionRef.current === 'translate' ? '📷 抓拍高清页…' : '🔍 高清拍译'}
              </button>
            </>
          )}
        </div>
      )}

      {/* 🕘 本次翻页/核对历史快切条（0ms 切回上一页/上一题，刷新后单条也可一键恢复） */}
      {(history.length > 1 || (history.length > 0 && !result && !checkResult)) && (
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 text-[11px]">
          <span className="shrink-0 text-[#7fa798]">🕘 本次记录：</span>
          {history.map((h) => {
            const active = h.id === activeHistoryId
            return (
              <button
                key={h.id}
                type="button"
                onClick={() => handleSelectHistory(h)}
                className={`shrink-0 rounded-full border px-2.5 py-0.5 transition ${
                  active
                    ? 'border-[#daf1ce] bg-[#daf1ce] font-semibold text-[#11392e]'
                    : 'border-[#264f45] bg-[#0e2620] text-[#b2d3c4] hover:border-emerald-300/50'
                }`}
              >
                {h.kind === 'check' ? '✅ ' : '📖 '}
                {h.label} · {h.timeStr}
              </button>
            )
          })}
        </div>
      )}

      {/* ⭐ 伴读生词本与遮挡自测抽屉 */}
      {vocabOpen && (
        <div className="rounded-xl border border-amber-300/30 bg-[#0d241e] p-3 space-y-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-semibold text-amber-200">⭐ 我的伴读生词本</span>
              <button
                type="button"
                onClick={() => {
                  if (vocabSearchTimerRef.current !== null) {
                    window.clearTimeout(vocabSearchTimerRef.current)
                    vocabSearchTimerRef.current = null
                  }
                  setVocabFilter('due')
                  void refreshVocab('due')
                }}
                className={`rounded-md border px-2 py-0.5 text-[11px] ${
                  vocabFilter === 'due'
                    ? 'border-amber-300/70 bg-amber-950/50 text-amber-200'
                    : 'border-[#275147] text-[#9fc3b4]'
                }`}
              >
                今日到期 ({vocabDueCount})
              </button>
              <button
                type="button"
                onClick={() => {
                  if (vocabSearchTimerRef.current !== null) {
                    window.clearTimeout(vocabSearchTimerRef.current)
                    vocabSearchTimerRef.current = null
                  }
                  setVocabFilter('active')
                  void refreshVocab('active')
                }}
                className={`rounded-md border px-2 py-0.5 text-[11px] ${
                  vocabFilter === 'active'
                    ? 'border-emerald-300/70 bg-[#174638] text-[#e6faef]'
                    : 'border-[#275147] text-[#9fc3b4]'
                }`}
              >
                待复习 ({vocabActiveCount})
              </button>
              <button
                type="button"
                onClick={() => {
                  if (vocabSearchTimerRef.current !== null) {
                    window.clearTimeout(vocabSearchTimerRef.current)
                    vocabSearchTimerRef.current = null
                  }
                  setVocabFilter('mastered')
                  void refreshVocab('mastered')
                }}
                className={`rounded-md border px-2 py-0.5 text-[11px] ${
                  vocabFilter === 'mastered'
                    ? 'border-emerald-300/70 bg-[#174638] text-[#e6faef]'
                    : 'border-[#275147] text-[#9fc3b4]'
                }`}
              >
                已掌握 ({vocabMasteredCount})
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {vocabItems.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleCopyVocab()}
                    className="rounded-md border border-[#275147] px-2 py-0.5 text-[11px] text-[#b4d6c7] hover:border-emerald-300/50"
                  >
                    {vocabCopied ? '✓ 已复制' : '📋 复制词卡'}
                  </button>
                  <a
                    href={api.deskVocabExportUrl(vocabFilter)}
                    download
                    className="rounded-md border border-[#275147] px-2 py-0.5 text-[11px] text-[#b4d6c7] hover:border-emerald-300/50"
                  >
                    ⬇️ 导出CSV
                  </a>
                </>
              )}
              {(vocabQuizHide || vocabAudioQuiz) && vocabItems.length > 0 && (
                <>
                  <span className="rounded-md border border-amber-300/40 bg-amber-950/35 px-1.5 py-0.5 text-[10px] text-amber-200">
                    已自测 {vocabItems.filter((it) => vocabRevealed[it.id]).length}/{vocabItems.length}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const allShown = vocabItems.every((it) => vocabRevealed[it.id])
                      if (allShown) {
                        setVocabRevealed({})
                      } else {
                        const next: Record<number, boolean> = {}
                        for (const it of vocabItems) next[it.id] = true
                        setVocabRevealed(next)
                      }
                    }}
                    className="rounded-md border border-[#275147] px-2 py-0.5 text-[11px] text-[#b4d6c7]"
                  >
                    {vocabItems.every((it) => vocabRevealed[it.id]) ? '🙈 全遮' : '👁️ 全显'}
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  setVocabQuizHide((v) => !v)
                  setVocabAudioQuiz(false)
                  setVocabRevealed({})
                }}
                className={`rounded-md border px-2 py-0.5 text-[11px] ${
                  vocabQuizHide
                    ? 'border-amber-300/70 bg-amber-950/50 text-amber-200'
                    : 'border-[#275147] text-[#b4d6c7]'
                }`}
              >
                {vocabQuizHide ? '🙈 遮挡自测 · 开' : '🙈 遮挡自测'}
              </button>
              {speechOk && (
                <button
                  type="button"
                  onClick={() => {
                    setVocabAudioQuiz((v) => !v)
                    setVocabQuizHide(false)
                    setVocabRevealed({})
                  }}
                  className={`rounded-md border px-2 py-0.5 text-[11px] ${
                    vocabAudioQuiz
                      ? 'border-sky-300/70 bg-sky-950/55 text-sky-200'
                      : 'border-[#275147] text-[#b4d6c7]'
                  }`}
                >
                  {vocabAudioQuiz ? '🎧 听音辨义 · 开' : '🎧 听音辨义'}
                </button>
              )}
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={vocabQuery}
              onChange={(e) => {
                const next = e.target.value
                vocabQueryRef.current = next
                setVocabQuery(next)
                if (vocabSearchTimerRef.current !== null) {
                  window.clearTimeout(vocabSearchTimerRef.current)
                }
                vocabSearchTimerRef.current = window.setTimeout(() => {
                  vocabSearchTimerRef.current = null
                  void refreshVocab(vocabFilterRef.current, next)
                }, 220)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  if (vocabSearchTimerRef.current !== null) {
                    window.clearTimeout(vocabSearchTimerRef.current)
                    vocabSearchTimerRef.current = null
                  }
                  void refreshVocab(vocabFilterRef.current, vocabQueryRef.current)
                }
              }}
              placeholder="🔍 搜索生词或释义…"
              className="flex-1 rounded-lg border border-[#244e44] bg-[#091915] px-2.5 py-1 text-[11px] text-[#e7f4ec] placeholder:text-[#668c7e] focus:border-emerald-300/60 focus:outline-none"
            />
            {vocabQuery.trim() && (
              <button
                type="button"
                onClick={() => {
                  setVocabQuery('')
                  if (vocabSearchTimerRef.current !== null) {
                    window.clearTimeout(vocabSearchTimerRef.current)
                    vocabSearchTimerRef.current = null
                  }
                  void refreshVocab(vocabFilter, '')
                }}
                className="rounded-lg border border-[#275147] px-2 py-1 text-[11px] text-[#9fc3b4]"
              >
                清空
              </button>
            )}
          </div>
          {vocabLoading ? (
            <div className="text-[11px] text-[#83ad9d]">加载生词本中…</div>
          ) : vocabItems.length === 0 ? (
            <div className="text-[11px] text-[#83ad9d]">
              {vocabQuery.trim()
                ? `未找到包含“${vocabQuery.trim()}”的词条。`
                : vocabFilter === 'active'
                  ? vocabMasteredCount > 0
                    ? `🎉 待复习生词已全部掌握（已掌握 ${vocabMasteredCount} 词）！`
                    : '暂无待复习生词，翻译论文或英语题后点词汇卡旁的「+⭐」即可一键收藏。'
                  : '暂无已掌握生词。'}
            </div>
          ) : (
            <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
              {vocabItems.map((v) => {
                const hidden = (vocabQuizHide || vocabAudioQuiz) && !vocabRevealed[v.id]
                const audioMasked = vocabAudioQuiz && !vocabRevealed[v.id]
                const ivDays = Math.max(1, Math.round(v.interval_days || 1))
                return (
                  <div
                    key={v.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#21483e] bg-[#102b24] px-2.5 py-2"
                  >
                    <div
                      className="min-w-0 flex-1 cursor-pointer"
                      onClick={() => {
                        if (vocabQuizHide || vocabAudioQuiz) {
                          setVocabRevealed((p) => ({ ...p, [v.id]: !p[v.id] }))
                        }
                      }}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[#daf1ce]">
                          {audioMasked ? '🎧 听音回忆拼写与释义（点击揭晓）' : v.word}
                        </span>
                        {!audioMasked && v.phonetic && (
                          <span className="text-[11px] text-[#7ea797]">{v.phonetic}</span>
                        )}
                        {v.seen_count > 1 && (
                          <span className="rounded bg-black/25 px-1.5 text-[10px] text-amber-200/90">
                            遇 {v.seen_count} 次
                          </span>
                        )}
                        {!v.mastered && (
                          <span className="rounded bg-black/25 px-1.5 text-[10px] text-emerald-200/80">
                            {v.is_due ? '今日到期' : `${ivDays}天间隔`}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-[11px] text-[#cde6da]">
                        {hidden ? '点击显示释义（先回忆一下）' : v.meaning}
                      </div>
                      {!hidden && v.note && (
                        <div className="text-[10px] text-[#83ad9d]">{v.note}</div>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      {speechOk && (
                        <button
                          type="button"
                          onClick={() => speakEnglishText(v.word)}
                          className="rounded-md border border-[#2a5449] px-1.5 py-0.5 text-[11px] text-[#cde6da]"
                        >
                          🔊
                        </button>
                      )}
                      {!v.mastered && (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleReviewVocab(v, { review_result: 'again' })}
                            title="忘了，明天继续重点复习"
                            className="rounded-md border border-amber-400/40 bg-amber-950/35 px-1.5 py-0.5 text-[11px] text-amber-200"
                          >
                            😓 忘了
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleReviewVocab(v, { review_result: 'good' })}
                            title="按记忆曲线延后下次复习"
                            className="rounded-md border border-sky-400/40 bg-sky-950/35 px-1.5 py-0.5 text-[11px] text-sky-200"
                          >
                            ⏩ 延后
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleReviewVocab(v, !v.mastered)}
                        className="rounded-md border border-emerald-400/40 bg-[#143b30] px-2 py-0.5 text-[11px] text-emerald-200"
                      >
                        {v.mastered ? '↺ 重练' : '✓ 记住了'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteVocab(v)}
                        title="移除"
                        className="rounded-md border border-[#2a5449] px-1.5 py-0.5 text-[11px] text-[#8cb3a4] hover:text-rose-200"
                      >
                        ×
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* 可选作答补充条（如“第一题我写了B”，不填则直接识别纸面手写；单机也可先填再点“传图核对”或 Cmd+V 粘贴截图） */}
      <div className="flex gap-2">
        <input
          type="text"
          value={checkNote}
          onChange={(e) => setCheckNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && sessionId && cameraConnected) void runCheckWork()
          }}
          placeholder={
            sessionId && cameraConnected
              ? '可选告知作答：如“第一题我写了B”，留空则直接识别纸上手写选项/步骤…'
              : '可选告知作答（如“第一题我写了B”），然后点「📷 传图核对」或直接 Cmd+V 粘贴截图…'
          }
          className="flex-1 rounded-xl border border-[#244e44] bg-[#091915] px-3 py-1.5 text-xs text-[#e7f4ec] placeholder:text-[#668c7e] focus:border-emerald-300/60 focus:outline-none"
        />
        {dictationOk && (
          <button
            type="button"
            disabled={loading || hdWaiting || paused}
            onClick={() => handleToggleDictation('check')}
            className={`rounded-xl border px-2.5 py-1.5 text-xs font-medium disabled:opacity-45 ${
              dictatingFor === 'check'
                ? 'border-rose-400 bg-rose-950/70 text-rose-200'
                : 'border-[#2b574c] bg-[#112c26] text-[#cbe4d8]'
            }`}
          >
            {dictatingFor === 'check' ? '🎙️ 听写中…' : '🎙️ 说作答'}
          </button>
        )}
        {sessionId && cameraConnected && (
          <button
            type="button"
            disabled={loading || hdWaiting || paused}
            onClick={() => void runCheckWork()}
            className="rounded-xl border border-emerald-400/50 bg-[#143d31] px-3 py-1.5 text-xs font-semibold text-[#daf1ce] disabled:opacity-45"
          >
            核对
          </button>
        )}
      </div>

      {(autoFollow || autoCheck) && autoHint && (
        <div className="flex items-center gap-2 text-[11px] text-emerald-300/90">
          <span className="inline-block h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
          <span>{autoHint}</span>
        </div>
      )}

      {showTextInput && (
        <div className="space-y-2 rounded-xl border border-[#21473e] bg-[#0e2620] p-3">
          <textarea
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            rows={3}
            placeholder="粘贴任意英文论文段落、英语阅读材料或长难句，点下方一键精译…"
            className="w-full rounded-xl border border-[#295449] bg-[#091915] px-3 py-2 text-xs text-[#e7f4ec] placeholder:text-[#6a9082] focus:border-emerald-300/60 focus:outline-none"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={loading || !pasteText.trim()}
              onClick={() => void runTranslate({ text: pasteText.trim(), auto: false })}
              className="rounded-xl bg-[#daf1ce] px-3.5 py-1.5 text-xs font-semibold text-[#11392e] disabled:opacity-45"
            >
              {loading ? '精译中…' : '✨ 立即翻译这段'}
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      {loading && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-400/30 bg-[#102d25] px-3.5 py-2.5 text-xs text-emerald-200">
          <span className="inline-block h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
          <span>
            {loadingKind === 'check'
              ? loadingDeep
                ? '✨ 正在比对步骤与生成错因反馈…'
                : '🔍 正在读题与识别手写答案…'
              : loadingDeep
                ? '✨ 正在组织双语译文与重点词汇…'
                : '📖 正在读取英文段落与术语…'}
          </span>
        </div>
      )}

      {!result && !checkResult && !loading && !hdWaiting && (
        <div className="rounded-xl border border-dashed border-[#244c42] bg-[#0d241f]/70 px-3.5 py-2.5 text-xs text-[#8fb6a6]">
          {sessionId && cameraConnected ? (
            <p>
              💡 对准纸面作业后点「<strong>✅ 校验我的作答</strong>」，3 秒标出<strong>准确率</strong>并置顶所有错题（或在画面轻点单题精检）。
            </p>
          ) : (
            <p>
              💡 点「<strong>📷 传图核对</strong>」或直接按 <strong>Cmd+V 粘贴截图</strong>，3 秒标出准确率并把错题置顶标红，也可点「<strong>⌨️ 贴英文译</strong>」精读论文。
            </p>
          )}
        </div>
      )}

      {checkResult && (() => {
        const correctCnt = checkResult.items.filter((it) => it.verdict === 'correct').length
        const incorrectCnt = checkResult.items.filter((it) => it.verdict === 'incorrect').length
        const partialCnt = checkResult.items.filter((it) => it.verdict === 'partial').length
        const wrongCnt = incorrectCnt + partialCnt
        const gradedCnt = correctCnt + wrongCnt
        const accuracyPct = gradedCnt > 0 ? Math.round((correctCnt / gradedCnt) * 100) : null
        const unsavedWrongCnt = checkResult.items.filter(
          (it, i) => (it.verdict === 'incorrect' || it.verdict === 'partial') && !savedMistakes[i]
        ).length
        const explainableIdxs = checkResult.items
          .map((it, i) => (it.correct_explanation ? i : -1))
          .filter((i) => i >= 0)
        const allExpOpen =
          explainableIdxs.length > 0 && explainableIdxs.every((i) => Boolean(revealedExp[i]))

        const verdictRank = (v: string) =>
          v === 'incorrect' ? 0 : v === 'partial' ? 1 : v === 'unanswered' ? 2 : 3
        const indexedItems = checkResult.items
          .map((item, idx) => ({ item, idx }))
          .sort((a, b) => verdictRank(a.item.verdict) - verdictRank(b.item.verdict) || a.idx - b.idx)
        const onlyWrongActive = checkFilter === 'wrong' && wrongCnt > 0
        const visibleItems = onlyWrongActive
          ? indexedItems.filter(({ item }) => item.verdict === 'incorrect' || item.verdict === 'partial')
          : indexedItems
        const correctSummaryItems = indexedItems.filter(({ item }) => item.verdict === 'correct')

        return (
        <div className="space-y-3">
          {/* 一目了然的准确率仪表盘 + 错题聚焦筛选 */}
          <div
            className={`rounded-2xl border px-4 py-3 space-y-2.5 ${
              wrongCnt > 0
                ? 'border-rose-400/35 bg-gradient-to-br from-[#192826] to-[#23191d]'
                : 'border-emerald-400/45 bg-gradient-to-br from-[#102f26] to-[#13382c]'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-baseline gap-2.5">
                {accuracyPct !== null ? (
                  <span
                    className={`text-2xl font-bold tracking-tight ${
                      accuracyPct === 100
                        ? 'text-emerald-300'
                        : accuracyPct >= 70
                          ? 'text-amber-200'
                          : 'text-rose-300'
                    }`}
                  >
                    准确率 {accuracyPct}%
                  </span>
                ) : (
                  <span className="text-base font-bold text-emerald-200">
                    ✅ 作业核对 · {checkResult.subject}
                  </span>
                )}
                <span className="text-xs text-[#a5ccc0]">
                  {checkResult.subject} · 共 {checkResult.items.length} 题
                  {wrongCnt > 0 ? ` · ${wrongCnt} 题待攻克` : correctCnt > 0 ? ' · 🎉 全部做对' : ''}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {correctCnt > 0 && (
                  <span className="rounded-full border border-emerald-400/40 bg-emerald-950/60 px-2 py-0.5 text-[11px] text-emerald-200">
                    ✅ {correctCnt} 对
                  </span>
                )}
                {incorrectCnt > 0 && (
                  <span className="rounded-full border border-rose-400/45 bg-rose-950/65 px-2 py-0.5 text-[11px] font-semibold text-rose-200">
                    ❌ {incorrectCnt} 错
                  </span>
                )}
                {partialCnt > 0 && (
                  <span className="rounded-full border border-amber-400/45 bg-amber-950/60 px-2 py-0.5 text-[11px] font-semibold text-amber-200">
                    ⚠️ {partialCnt} 偏
                  </span>
                )}
              </div>
            </div>

            {gradedCnt > 0 && (
              <div className="flex h-2 w-full overflow-hidden rounded-full bg-black/35">
                {correctCnt > 0 && (
                  <div
                    className="bg-emerald-400 transition-all"
                    style={{ width: `${(correctCnt / gradedCnt) * 100}%` }}
                  />
                )}
                {partialCnt > 0 && (
                  <div
                    className="bg-amber-400 transition-all"
                    style={{ width: `${(partialCnt / gradedCnt) * 100}%` }}
                  />
                )}
                {incorrectCnt > 0 && (
                  <div
                    className="bg-rose-400 transition-all"
                    style={{ width: `${(incorrectCnt / gradedCnt) * 100}%` }}
                  />
                )}
              </div>
            )}

            {/* 题号红绿灯速览条：0.5 秒纵览全卷对错，点击精准跳到对应题卡 */}
            {checkResult.items.length >= 2 && (
              <div className="flex flex-wrap items-center gap-1.5" aria-label="题号准确率速览">
                {checkResult.items.map((it, origIdx) => {
                  const isWrong = it.verdict === 'incorrect'
                  const isPartial = it.verdict === 'partial'
                  const isCorrect = it.verdict === 'correct'
                  const isFocused = focusedItemIdx === origIdx
                  const pillCls = isWrong
                    ? 'border-rose-400/55 bg-rose-950/65 text-rose-100 hover:bg-rose-950/90'
                    : isPartial
                      ? 'border-amber-400/55 bg-amber-950/60 text-amber-100 hover:bg-amber-950/85'
                      : isCorrect
                        ? 'border-emerald-400/35 bg-emerald-950/45 text-emerald-200 hover:bg-emerald-950/75'
                        : 'border-sky-400/35 bg-sky-950/45 text-sky-200'
                  const icon = isWrong ? '❌' : isPartial ? '⚠️' : isCorrect ? '✅' : '💡'
                  return (
                    <button
                      key={`map-${it.question_ref}-${origIdx}`}
                      type="button"
                      onClick={() => {
                        if (onlyWrongActive && !isWrong && !isPartial) {
                          setCheckFilter('all')
                        }
                        setFocusedItemIdx(origIdx)
                        if (focusScrollTimerRef.current !== null) {
                          window.clearTimeout(focusScrollTimerRef.current)
                        }
                        focusScrollTimerRef.current = window.setTimeout(() => {
                          focusScrollTimerRef.current = null
                          if (!mountedRef.current) return
                          itemCardRefs.current[origIdx]?.scrollIntoView?.({
                            behavior: 'smooth',
                            block: 'nearest',
                          })
                        }, 30)
                      }}
                      className={`rounded-lg border px-2 py-0.5 text-[11px] font-medium transition ${pillCls} ${
                        isFocused ? 'ring-2 ring-white/75' : ''
                      }`}
                    >
                      {it.question_ref} {icon}
                    </button>
                  )
                })}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                {wrongCnt > 0 && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setCheckFilter('wrong')
                        setFocusedItemIdx(null)
                      }}
                      className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                        onlyWrongActive
                          ? 'border-rose-300/70 bg-rose-950/70 text-rose-100'
                          : 'border-[#2b554a] bg-[#102923] text-[#9fc3b4]'
                      }`}
                    >
                      🔥 只看错题 ({wrongCnt})
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setCheckFilter('all')
                        setFocusedItemIdx(null)
                      }}
                      className={`rounded-lg border px-2.5 py-1 text-[11px] transition ${
                        !onlyWrongActive
                          ? 'border-emerald-300/60 bg-[#174638] font-medium text-[#e6faef]'
                          : 'border-[#2b554a] bg-[#102923] text-[#9fc3b4]'
                      }`}
                    >
                      全部题目 ({checkResult.items.length})
                    </button>
                  </>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {unsavedWrongCnt > 0 ? (
                  <button
                    type="button"
                    disabled={batchSavingMistakes}
                    onClick={() => void handleSaveAllMistakes()}
                    className="rounded-lg border border-amber-400/60 bg-amber-950/55 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-950/80 disabled:opacity-50"
                  >
                    {batchSavingMistakes ? '保存中…' : `📌 全收错题 (${unsavedWrongCnt})`}
                  </button>
                ) : wrongCnt > 0 && onOpenErrorBook ? (
                  <button
                    type="button"
                    onClick={onOpenErrorBook}
                    className="rounded-lg border border-emerald-400/50 bg-emerald-950/60 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-900/60"
                  >
                    📓 去错题本集中攻克 →
                  </button>
                ) : null}
                {explainableIdxs.length > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      const next: Record<number, boolean> = {}
                      if (!allExpOpen) {
                        for (const i of explainableIdxs) next[i] = true
                      }
                      setRevealedExp(next)
                    }}
                    className="rounded-lg border border-[#2d5d51] bg-[#12322a] px-2.5 py-1 text-[11px] text-[#cbe7da]"
                  >
                    {allExpOpen ? '收起全部解析' : '👀 全展解析'}
                  </button>
                )}
              </div>
            </div>
            {!checkResult.legible && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-400/35 bg-amber-950/45 px-2.5 py-1.5 text-[11px] text-amber-200">
                <span>⚠️ 画面略模糊或角度偏斜，建议切高清或旋转后重核</span>
                <div className="flex items-center gap-1.5">
                  {onRequestHdPreview && (
                    <button
                      type="button"
                      disabled={loading || hdWaiting || paused}
                      onClick={() => void handleHdCapture('check')}
                      className="rounded-md border border-amber-300/50 bg-amber-900/50 px-2 py-0.5 text-[11px] font-semibold text-amber-100 disabled:opacity-45"
                    >
                      🔍 立即高清核对
                    </button>
                  )}
                  {onAutoRotate && (
                    <button
                      type="button"
                      disabled={paused || loading}
                      onClick={() => void onAutoRotate()}
                      className="rounded-md border border-amber-300/45 bg-amber-900/45 px-2 py-0.5 text-[11px] font-medium text-amber-100 disabled:opacity-45"
                    >
                      🧭 自动摆正
                    </button>
                  )}
                  {onRotate90 && (
                    <button
                      type="button"
                      disabled={paused}
                      onClick={onRotate90}
                      className="rounded-md border border-amber-300/40 bg-black/25 px-2 py-0.5 text-[11px] text-amber-100 disabled:opacity-45"
                    >
                      🔄 旋转 90°
                    </button>
                  )}
                </div>
              </div>
            )}
            {checkResult.overall_summary && (
              <div className="text-xs leading-relaxed text-[#d9f0e5]">
                <MathText text={checkResult.overall_summary} />
              </div>
            )}
          </div>

          {visibleItems.map(({ item, idx }) => {
            const badge =
              item.verdict === 'correct'
                ? { text: '✅ 正确', cls: 'border-emerald-400/40 bg-emerald-950/60 text-emerald-200' }
                : item.verdict === 'incorrect'
                  ? { text: '❌ 有误', cls: 'border-rose-400/50 bg-rose-950/70 text-rose-200' }
                  : item.verdict === 'partial'
                    ? { text: '⚠️ 部分偏差', cls: 'border-amber-400/50 bg-amber-950/65 text-amber-200' }
                    : { text: '💡 待作答', cls: 'border-sky-400/40 bg-sky-950/60 text-sky-200' }
            const cardAccent =
              item.verdict === 'incorrect'
                ? 'border-[#3e2930] border-l-4 border-l-rose-400 bg-[#1a181c]'
                : item.verdict === 'partial'
                  ? 'border-[#443822] border-l-4 border-l-amber-400 bg-[#1c1d18]'
                  : 'border-[#224c41] bg-[#0e2620]'
            const expOpen = Boolean(revealedExp[idx])
            const isCardFocused = focusedItemIdx === idx
            return (
              <div
                key={`${item.question_ref}-${idx}`}
                ref={(el) => {
                  itemCardRefs.current[idx] = el
                }}
                className={`rounded-xl border p-3.5 space-y-2 text-xs transition ${cardAccent} ${
                  isCardFocused ? 'ring-2 ring-emerald-300/80' : ''
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold text-[#f1faf5]">{item.question_ref}</span>
                    <span
                      className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${
                        item.verdict === 'incorrect'
                          ? 'bg-rose-950/70 text-rose-200'
                          : item.verdict === 'partial'
                            ? 'bg-amber-950/70 text-amber-200'
                            : 'bg-black/25 text-[#a7cec0]'
                      }`}
                    >
                      识别作答：{item.detected_answer}
                    </span>
                  </div>
                  <span className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${badge.cls}`}>
                    {badge.text}
                  </span>
                </div>
                {item.question_summary && (
                  <div className="text-[11px] text-[#9ac0b1]">
                    <MathText text={item.question_summary} />
                  </div>
                )}
                {item.feedback && (
                  <div className="text-sm leading-relaxed text-[#f2faf5]">
                    <MathText text={item.feedback} />
                  </div>
                )}
                {item.hint && item.verdict !== 'correct' && (
                  <div className="rounded-lg border border-sky-400/25 bg-sky-950/30 px-2.5 py-1.5 text-sky-200">
                    💡 自查线索：<MathText text={item.hint} />
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  {item.correct_explanation && (
                    <button
                      type="button"
                      onClick={() =>
                        setRevealedExp((prev) => ({ ...prev, [idx]: !prev[idx] }))
                      }
                      className="rounded-lg border border-[#2d5d51] bg-[#12322a] px-2.5 py-1 text-[11px] font-medium text-[#cbe7da]"
                    >
                      {expOpen ? '收起核对解析' : '👀 展开核对答案与解析'}
                    </button>
                  )}
                  {speechOk && (item.feedback || item.hint) && (
                    <button
                      type="button"
                      onClick={() =>
                        speakDeskText(`${item.question_ref}，${item.feedback}${item.hint ? `。提示：${item.hint}` : ''}`)
                      }
                      className="rounded-lg border border-[#2d5d51] bg-[#12322a] px-2 py-1 text-[11px] text-[#cbe7da]"
                    >
                      🔊 播报
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={askLoading}
                    onClick={() =>
                      void handleAsk(
                        `针对${item.question_ref}（我的作答：${item.detected_answer || '未写'}），请一步步讲清错因与正确思路`
                      )
                    }
                    className="rounded-lg border border-sky-400/40 bg-sky-950/35 px-2.5 py-1 text-[11px] font-medium text-sky-200 disabled:opacity-45"
                  >
                    💬 追问这题
                  </button>
                  {(item.verdict === 'incorrect' || item.verdict === 'partial') && (
                    savedMistakes[idx] && onOpenErrorBook ? (
                      <>
                        <button
                          type="button"
                          onClick={onOpenErrorBook}
                          className="rounded-lg border border-emerald-400/50 bg-emerald-950/60 px-2.5 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-900/60"
                        >
                          ✓ 已收错题本 #{savedMistakes[idx]} · 查看
                        </button>
                        {onRedoMistake && (
                          <button
                            type="button"
                            onClick={() => onRedoMistake(savedMistakes[idx], checkResult.subject)}
                            className="rounded-lg border border-[#daf1ce]/60 bg-[#1a493c] px-2.5 py-1 text-[11px] font-semibold text-[#e8faef] hover:bg-[#225b4b]"
                          >
                            🔁 立即重做
                          </button>
                        )}
                        {onPracticeMistake && (
                          <button
                            type="button"
                            onClick={() => onPracticeMistake(savedMistakes[idx])}
                            className="rounded-lg border border-purple-400/50 bg-purple-950/50 px-2.5 py-1 text-[11px] font-medium text-purple-200 hover:bg-purple-900/60"
                          >
                            🏋️ 练同款
                          </button>
                        )}
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={Boolean(savingMistakeMap[idx]) || Boolean(savedMistakes[idx])}
                        onClick={() => void handleSaveMistake(idx)}
                        className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium disabled:opacity-70 ${
                          savedMistakes[idx]
                            ? 'border-emerald-400/50 bg-emerald-950/60 text-emerald-200'
                            : 'border-amber-400/45 bg-amber-950/40 text-amber-200 hover:bg-amber-950/65'
                        }`}
                      >
                        {savedMistakes[idx]
                          ? `✓ 已收错题本 #${savedMistakes[idx]}`
                          : savingMistakeMap[idx]
                            ? '保存中…'
                            : '📌 收进错题本'}
                      </button>
                    )
                  )}
                </div>
                {item.correct_explanation && expOpen && (
                  <div className="rounded-lg border border-emerald-400/25 bg-[#12332a] p-2.5 leading-relaxed text-[#e6f7ee]">
                    <MathText text={item.correct_explanation} />
                  </div>
                )}
              </div>
            )
          })}

          {onlyWrongActive && correctSummaryItems.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-400/25 bg-emerald-950/25 px-3 py-2 text-xs text-emerald-200">
              <span>
                ✅ 已做对 {correctSummaryItems.length} 题：
                {correctSummaryItems
                  .map(({ item }) =>
                    item.detected_answer && item.detected_answer !== '未识别到作答'
                      ? `${item.question_ref} (${item.detected_answer})`
                      : item.question_ref
                  )
                  .join(' · ')}
              </span>
              <button
                type="button"
                onClick={() => setCheckFilter('all')}
                className="rounded-md border border-emerald-400/35 px-2 py-0.5 text-[11px] text-emerald-200 hover:bg-emerald-950/50"
              >
                展开全部
              </button>
            </div>
          )}

          {!result && (
            <div className="space-y-2 border-t border-[#1e4239] pt-2.5">
              {qaList.map((item, idx) => (
                <div
                  key={idx}
                  className="rounded-xl border border-[#234d42] bg-[#0e2620] p-2.5 text-xs space-y-1"
                >
                  <div className="font-medium text-emerald-200">Q: {item.q}</div>
                  <div className="leading-relaxed text-[#eaf6ef]">
                    <MathText text={item.a} />
                  </div>
                </div>
              ))}
              <div className="flex flex-wrap gap-1.5">
                {CHECK_QUICK_ASKS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    disabled={askLoading}
                    onClick={() => void handleAsk(q)}
                    className="rounded-full border border-[#295348] bg-[#102b24] px-2.5 py-0.5 text-[11px] text-[#bad8ca] hover:border-emerald-300/50"
                  >
                    {q}
                  </button>
                ))}
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={askInput}
                  onChange={(e) => setAskInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleAsk(askInput)
                  }}
                  placeholder="继续追问这题：例如“为什么 B 不对？”或“帮我翻一下第2段”"
                  className="flex-1 rounded-xl border border-[#275147] bg-[#091915] px-3 py-1.5 text-xs text-[#e7f4ec] placeholder:text-[#6b9183] focus:border-emerald-300/60 focus:outline-none"
                />
                {dictationOk && (
                  <button
                    type="button"
                    disabled={askLoading}
                    onClick={() => handleToggleDictation('ask')}
                    className={`rounded-xl border px-2.5 py-1.5 text-xs ${
                      dictatingFor === 'ask'
                        ? 'border-rose-400 bg-rose-950/70 text-rose-200'
                        : 'border-[#275147] bg-[#102923] text-[#cbe4d8]'
                    }`}
                  >
                    {dictatingFor === 'ask' ? '🎙️ 听中' : '🎙️'}
                  </button>
                )}
                <button
                  type="button"
                  disabled={askLoading || !askInput.trim()}
                  onClick={() => void handleAsk(askInput)}
                  className="rounded-xl bg-[#daf1ce] px-3 py-1.5 text-xs font-semibold text-[#11392e] disabled:opacity-45"
                >
                  {askLoading ? '思考中…' : '追问'}
                </button>
              </div>
            </div>
          )}
        </div>
        )
      })()}

      {result && (
        <div className="space-y-3">
          {!result.legible && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
              <span>
                ⚠️ {result.summary || '画面文字略模糊，建议点击「🔍 高清拍译」或点选单个段落翻译'}
              </span>
              <div className="flex items-center gap-1.5">
                {onRequestHdPreview && (
                  <button
                    type="button"
                    disabled={loading || hdWaiting || paused}
                    onClick={() => void handleHdCapture('translate')}
                    className="rounded-md border border-amber-300/50 bg-amber-900/50 px-2 py-0.5 text-[11px] font-semibold text-amber-100 disabled:opacity-45"
                  >
                    🔍 立即高清拍译
                  </button>
                )}
                {onRotate90 && (
                  <button
                    type="button"
                    disabled={paused}
                    onClick={onRotate90}
                    className="rounded-md border border-amber-300/40 bg-black/25 px-2 py-0.5 text-[11px] text-amber-100 disabled:opacity-45"
                  >
                    🔄 旋转 90°
                  </button>
                )}
              </div>
            </div>
          )}

          {/* 核心主旨 */}
          {(result.title || result.summary) && result.legible && (
            <div className="rounded-xl border border-emerald-400/25 bg-[#112f27] px-3.5 py-2.5 space-y-1">
              <div className="flex items-center justify-between gap-2">
                {result.title ? (
                  <div className="text-xs font-semibold text-emerald-200">{result.title}</div>
                ) : (
                  <span className="text-xs font-semibold text-emerald-200">📌 译文摘要</span>
                )}
                {speechOk && (
                  <button
                    type="button"
                    onClick={() =>
                      speakDeskText(
                        result.summary || result.paragraphs.map((p) => p.zh).filter(Boolean).join('。')
                      )
                    }
                    className="rounded-md border border-[#2d5d51] bg-[#12322a] px-2 py-0.5 text-[11px] text-[#cbe7da]"
                  >
                    🔊 播报译文
                  </button>
                )}
              </div>
              {result.summary && (
                <div className="text-xs leading-relaxed text-[#daf2e4]">
                  <span className="font-semibold text-emerald-300">📌 核心大意：</span>
                  <MathText text={result.summary} />
                </div>
              )}
            </div>
          )}

          {/* 英语做题模式提示（防剧透） */}
          {result.exam_tip && (
            <div className="rounded-xl border border-amber-400/30 bg-amber-950/30 px-3.5 py-2 text-xs text-amber-100">
              <span className="font-semibold text-amber-300">📝 做题线索：</span>
              <MathText text={result.exam_tip} />
            </div>
          )}

          {/* 逐段对照译文 */}
          {result.paragraphs.length > 0 && (
            <div className="max-h-96 space-y-2.5 overflow-y-auto pr-1">
              {result.paragraphs.map((p, idx) => (
                <div
                  key={idx}
                  className="rounded-xl border border-[#1f453c] bg-[#0e2620] p-3 space-y-1.5"
                >
                  {bilingual && p.en && (
                    <div className="flex items-start justify-between gap-2">
                      <div className="text-xs leading-relaxed text-[#9cc2b3]">
                        <MathText text={p.en} />
                      </div>
                      {speechOk && (
                        <button
                          type="button"
                          onClick={() => speakEnglishText(p.en)}
                          title="朗读本段英文"
                          className="shrink-0 rounded-md border border-[#2a5449] px-1.5 py-0.5 text-[11px] text-[#b4d7c8] hover:bg-[#173b31]"
                        >
                          🔊
                        </button>
                      )}
                    </div>
                  )}
                  {p.zh && (
                    <div className="text-sm leading-relaxed text-[#edf7f1]">
                      <MathText text={p.zh} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* 重点生词 & 学术术语 */}
          {result.glossary.length > 0 && (() => {
            const unsavedSet = new Set<string>()
            for (const g of result.glossary) {
              const k = g.word.trim().toLowerCase()
              if (k && !savedVocabKeys[k]) unsavedSet.add(k)
            }
            const unsavedGlossCnt = unsavedSet.size
            return (
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-[11px] font-semibold text-[#8bb7a6]">
                  🔤 重点术语 & 生词{speechOk ? '（点词听发音）' : ''}
                </div>
                {unsavedGlossCnt > 0 && (
                  <button
                    type="button"
                    disabled={batchSavingVocab}
                    onClick={() => void handleSaveAllVocab()}
                    className="rounded-lg border border-amber-300/45 bg-amber-950/40 px-2 py-0.5 text-[11px] font-medium text-amber-200 hover:bg-amber-950/70 disabled:opacity-50"
                  >
                    {batchSavingVocab ? '收藏中…' : `+⭐ 全部收藏 (${unsavedGlossCnt})`}
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {result.glossary.map((g, i) => {
                  const vKey = g.word.trim().toLowerCase()
                  const isSaved = Boolean(savedVocabKeys[vKey])
                  const isSaving = Boolean(savingVocabKeys[vKey])
                  return (
                    <div
                      key={`${g.word}-${i}`}
                      className="flex items-start gap-2 rounded-xl border border-[#275147] bg-[#102b24] px-2.5 py-1.5 text-left"
                    >
                      <button
                        type="button"
                        onClick={() => speechOk && speakEnglishText(g.word)}
                        className="text-left hover:opacity-90"
                      >
                        <div className="flex items-center gap-1.5 text-xs">
                          <span className="font-semibold text-[#daf1ce]">{g.word}</span>
                          {g.phonetic && (
                            <span className="text-[11px] text-[#7ca595]">{g.phonetic}</span>
                          )}
                        </div>
                        <div className="text-[11px] text-[#cde6da]">{g.meaning}</div>
                        {g.note && <div className="text-[10px] text-[#83ad9d]">{g.note}</div>}
                      </button>
                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() => void handleSaveVocab(g)}
                        title={isSaved ? '再次巩固收藏' : '收藏到生词本'}
                        className={`shrink-0 rounded-lg border px-1.5 py-0.5 text-[10px] font-semibold ${
                          isSaved
                            ? 'border-amber-300/60 bg-amber-950/50 text-amber-200'
                            : 'border-[#2e5d51] bg-[#14372d] text-[#c5e2d5] hover:border-amber-300/50'
                        }`}
                      >
                        {isSaving ? '…' : isSaved ? '⭐ 已收' : '+⭐'}
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
            )
          })()}

          {/* 长难句拆解 */}
          {result.key_sentence && (
            <div className="rounded-xl border border-sky-400/25 bg-[#0e2429] p-3 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-sky-200">🔍 长难句拆解</span>
                {speechOk && (
                  <button
                    type="button"
                    onClick={() => speakEnglishText(result.key_sentence!.en)}
                    className="rounded-md border border-sky-400/30 px-1.5 py-0.5 text-[11px] text-sky-200"
                  >
                    🔊 听读
                  </button>
                )}
              </div>
              <div className="text-xs leading-relaxed text-[#b7d9e4]">
                <MathText text={result.key_sentence.en} />
              </div>
              {result.key_sentence.structure && (
                <div className="text-xs text-sky-200/95">
                  <span className="font-semibold">结构：</span>
                  {result.key_sentence.structure}
                </div>
              )}
              {result.key_sentence.zh && (
                <div className="text-xs leading-relaxed text-[#e8f5f9]">
                  <span className="font-semibold text-sky-300">译文：</span>
                  <MathText text={result.key_sentence.zh} />
                </div>
              )}
            </div>
          )}

          {/* 追问本页 */}
          <div className="space-y-2 border-t border-[#1e4239] pt-2.5">
            {qaList.length > 0 && (
              <div className="space-y-2">
                {qaList.map((item, idx) => (
                  <div
                    key={idx}
                    className="rounded-xl border border-[#234d42] bg-[#0e2620] p-2.5 text-xs space-y-1"
                  >
                    <div className="font-medium text-emerald-200">Q: {item.q}</div>
                    {item.quote && (
                      <div className="border-l-2 border-emerald-400/50 pl-2 text-[11px] text-[#8fb8a8]">
                        “{item.quote}”
                      </div>
                    )}
                    <div className="leading-relaxed text-[#eaf6ef]">
                      <MathText text={item.a} />
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="flex flex-wrap gap-1.5">
              {QUICK_ASKS.map((q) => (
                <button
                  key={q}
                  type="button"
                  disabled={askLoading}
                  onClick={() => void handleAsk(q)}
                  className="rounded-full border border-[#295348] bg-[#102b24] px-2.5 py-0.5 text-[11px] text-[#bad8ca] hover:border-emerald-300/50"
                >
                  {q}
                </button>
              ))}
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={askInput}
                onChange={(e) => setAskInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleAsk(askInput)
                }}
                placeholder="追问这页：例如“第二句的 which 指代什么？”或“为什么用虚拟语气？”"
                className="flex-1 rounded-xl border border-[#275147] bg-[#091915] px-3 py-1.5 text-xs text-[#e7f4ec] placeholder:text-[#6b9183] focus:border-emerald-300/60 focus:outline-none"
              />
              {dictationOk && (
                <button
                  type="button"
                  disabled={askLoading}
                  onClick={() => handleToggleDictation('ask')}
                  className={`rounded-xl border px-2.5 py-1.5 text-xs ${
                    dictatingFor === 'ask'
                      ? 'border-rose-400 bg-rose-950/70 text-rose-200'
                      : 'border-[#275147] bg-[#102923] text-[#cbe4d8]'
                  }`}
                >
                  {dictatingFor === 'ask' ? '🎙️ 听中' : '🎙️'}
                </button>
              )}
              <button
                type="button"
                disabled={askLoading || !askInput.trim()}
                onClick={() => void handleAsk(askInput)}
                className="rounded-xl bg-[#daf1ce] px-3 py-1.5 text-xs font-semibold text-[#11392e] disabled:opacity-45"
              >
                {askLoading ? '思考中…' : '追问'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
