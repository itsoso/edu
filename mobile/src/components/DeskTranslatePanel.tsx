import React, { useCallback, useEffect, useRef, useState } from 'react'
import AsyncStorage from '@react-native-async-storage/async-storage'
import {
  ActivityIndicator,
  AppState,
  Pressable,
  ScrollView,
  Share,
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
  DeskVocabItem,
} from '../lib/api'
import { NormalizedBox } from '../lib/deskPacing'
import {
  deskVoiceNative,
  loadDeskVoicePrefs,
  saveDeskVoicePrefs,
  subscribeDeskVoicePrefs,
} from '../lib/deskVoice'
import MathText from './MathText'

export type MobileTranslateCropRequest = {
  id: number
  kind?: 'translate' | 'check' | 'ask'
  box?: NormalizedBox | null
  note?: string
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

export function buildMobileCheckSummary(chk: DeskCheckWorkResult): DeskLastCheckSummary {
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
  lanPreviewUrl?: string | null
  captureRtcFrameB64?: () => Promise<string | null>
  previewRevision?: number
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
const CHECK_QUICK_ASKS = ['为什么我选的错？', '给一道同类变式题', '翻一下这题题干', '易错点总结']

type MobileHistoryItem = {
  id: number
  kind: 'translate' | 'check'
  label: string
  timeStr: string
  result: DeskTranslationResult | null
  checkResult: DeskCheckWorkResult | null
  wasCropped: boolean
  qaList: Array<{ q: string; a: string; quote?: string }>
  standaloneImageB64?: string | null
}

const MOBILE_HISTORY_PREFIX = 'edu.desk.translateHistory.v1:'

async function loadMobilePersistedHistory(scopeKey: string | null): Promise<MobileHistoryItem[]> {
  if (!scopeKey) return []
  try {
    const raw = await AsyncStorage.getItem(`${MOBILE_HISTORY_PREFIX}${scopeKey}`)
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

function saveMobilePersistedHistory(scopeKey: string | null, items: MobileHistoryItem[]) {
  if (!scopeKey) return
  try {
    const compact = items.slice(0, 12).map(({ standaloneImageB64: _omit, ...rest }) => rest)
    void AsyncStorage.setItem(`${MOBILE_HISTORY_PREFIX}${scopeKey}`, JSON.stringify(compact)).catch(() => {})
  } catch {
    /* ignore storage errors */
  }
}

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
  captureRtcFrameB64,
  previewRevision = 0,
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
  const [ttsAuto, setTtsAuto] = useState(false)
  const [autoHint, setAutoHint] = useState('')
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
  const onCheckCompletedRef = useRef(onCheckCompleted)
  onCheckCompletedRef.current = onCheckCompleted
  const onMistakeSavedRef = useRef(onMistakeSaved)
  onMistakeSavedRef.current = onMistakeSaved
  const [pasteText, setPasteText] = useState('')
  const [askInput, setAskInput] = useState('')
  const [askLoading, setAskLoading] = useState(false)
  const [qaList, setQaList] = useState<Array<{ q: string; a: string; quote?: string }>>([])
  const [dictatingFor, setDictatingFor] = useState<'check' | 'ask' | null>(null)
  const [history, setHistory] = useState<MobileHistoryItem[]>([])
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
  const [loadingKind, setLoadingKind] = useState<'translate' | 'check' | null>(null)
  const [loadingDeep, setLoadingDeep] = useState(false)

  const inFlightRef = useRef(false)
  const reqGenRef = useRef(0)
  const historySeqRef = useRef(0)
  const activeHistoryIdRef = useRef<number | null>(null)
  activeHistoryIdRef.current = activeHistoryId
  const vocabQueryRef = useRef('')
  vocabQueryRef.current = vocabQuery
  const vocabFilterRef = useRef<'due' | 'active' | 'mastered'>('active')
  vocabFilterRef.current = vocabFilter
  const vocabSearchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const loadingStageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeStandaloneImageRef = useRef<string | null>(null)
  const historyScopeKey = userId
    ? `u${userId}:${sessionId || 'standalone'}`
    : sessionId
      ? `s:${sessionId}`
      : null
  const mountedRef = useRef(true)
  const appActiveRef = useRef(AppState.currentState !== 'background')
  const lastCropIdRef = useRef(0)
  const hdTargetRevRef = useRef<number | null>(null)
  const hdActionRef = useRef<'translate' | 'check'>('translate')
  const hdTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dictatingForRef = useRef<'check' | 'ask' | null>(null)
  const dictationTokenRef = useRef(0)
  const savingMistakeRef = useRef<Record<number, boolean>>({})
  const savingVocabRef = useRef<Record<string, boolean>>({})
  const vocabReqGenRef = useRef(0)
  const voicePrefsCacheRef = useRef<{ ttsEnabled: boolean; wakeListeningEnabled: boolean }>({
    ttsEnabled: false,
    wakeListeningEnabled: false,
  })
  const ttsAutoRef = useRef(ttsAuto)
  ttsAutoRef.current = ttsAuto
  const checkNoteRef = useRef(checkNote)
  checkNoteRef.current = checkNote
  const modeRef = useRef<DeskTranslateMode>(mode)
  modeRef.current = mode
  const sessionReadyForLiveRef = useRef(Boolean(sessionId && cameraConnected))
  sessionReadyForLiveRef.current = Boolean(sessionId && cameraConnected)
  const runCheckWorkRef = useRef<(opts?: { note?: string }) => Promise<void>>(async () => {})
  const handleAskRef = useRef<(q: string) => Promise<void>>(async () => {})

  const releaseDictation = useCallback(() => {
    dictationTokenRef.current += 1
    if (deskVoiceNative.getDictationOwner() === 'translate_panel') {
      deskVoiceNative.stopListening()
      deskVoiceNative.setDictationOwner(null)
    }
    dictatingForRef.current = null
    if (mountedRef.current) setDictatingFor(null)
  }, [])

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
    void refreshVocab('active')
    void loadDeskVoicePrefs().then((prefs) => {
      if (mountedRef.current) {
        voicePrefsCacheRef.current = prefs
        setTtsAuto(Boolean(prefs.ttsEnabled))
      }
    })
    const unsubPrefs = subscribeDeskVoicePrefs((prefs) => {
      if (mountedRef.current) {
        voicePrefsCacheRef.current = prefs
        setTtsAuto(Boolean(prefs.ttsEnabled))
      }
    })
    const sub = AppState.addEventListener('change', (next) => {
      appActiveRef.current = next !== 'background'
      if (next === 'background') releaseDictation()
    })
    return () => {
      unsubPrefs()
      mountedRef.current = false
      reqGenRef.current += 1
      releaseDictation()
      sub.remove()
      if (hdTimeoutRef.current) clearTimeout(hdTimeoutRef.current)
      if (vocabSearchTimerRef.current) clearTimeout(vocabSearchTimerRef.current)
      if (loadingStageTimerRef.current) clearTimeout(loadingStageTimerRef.current)
    }
  }, [releaseDictation, refreshVocab])

  useEffect(() => {
    if (!loading) {
      setLoadingDeep(false)
      if (loadingStageTimerRef.current) {
        clearTimeout(loadingStageTimerRef.current)
        loadingStageTimerRef.current = null
      }
      return
    }
    setLoadingDeep(false)
    loadingStageTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setLoadingDeep(true)
    }, 2000)
    return () => {
      if (loadingStageTimerRef.current) {
        clearTimeout(loadingStageTimerRef.current)
        loadingStageTimerRef.current = null
      }
    }
  }, [loading])

  useEffect(() => {
    if (paused) releaseDictation()
  }, [paused, releaseDictation])

  useEffect(() => {
    if (initialVocabOpen) {
      setVocabOpen(true)
      void refreshVocab('active')
    }
  }, [initialVocabOpen, refreshVocab])

  useEffect(() => {
    if (!deskVoiceNative.isSupported) return
    const unsub = deskVoiceNative.subscribe((ev) => {
      if (deskVoiceNative.getDictationOwner() !== 'translate_panel') return
      const target = dictatingForRef.current
      if (!target) return
      if (ev.type === 'partial') {
        if (target === 'check') setCheckNote(ev.text)
        else setAskInput(ev.text)
      } else if (ev.type === 'final') {
        const spoken = String(ev.text || '').trim()
        deskVoiceNative.setDictationOwner(null)
        dictatingForRef.current = null
        setDictatingFor(null)
        if (!spoken) return
        if (target === 'check') {
          setCheckNote(spoken)
          if (sessionReadyForLiveRef.current) {
            void runCheckWorkRef.current({ note: spoken })
          }
        } else {
          setAskInput(spoken)
          void handleAskRef.current(spoken)
        }
      } else if (ev.type === 'listening_stop') {
        deskVoiceNative.setDictationOwner(null)
        dictatingForRef.current = null
        setDictatingFor(null)
      } else if (ev.type === 'error') {
        deskVoiceNative.setDictationOwner(null)
        dictatingForRef.current = null
        setDictatingFor(null)
        if (ev.message) setError(ev.message)
      }
    })
    return unsub
  }, [])

  useEffect(() => {
    reqGenRef.current += 1
    inFlightRef.current = false
    hdTargetRevRef.current = null
    releaseDictation()
    if (hdTimeoutRef.current) {
      clearTimeout(hdTimeoutRef.current)
      hdTimeoutRef.current = null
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
    setHistory([])
    setActiveHistoryId(null)
    setFocusedItemIdx(null)
    activeStandaloneImageRef.current = null
    setError(null)
    let cancelled = false
    void loadMobilePersistedHistory(historyScopeKey).then((restored) => {
      if (cancelled || !mountedRef.current || restored.length === 0) return
      setHistory((prev) => {
        if (prev.length > 0) return prev
        historySeqRef.current = Math.max(
          historySeqRef.current,
          restored.reduce((mx, it) => Math.max(mx, it.id), 0)
        )
        return restored
      })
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
    })
    return () => {
      cancelled = true
    }
  }, [sessionId, historyScopeKey, initialRestoreLatestCheck, releaseDictation])

  const pushHistory = useCallback(
    (entry: Omit<MobileHistoryItem, 'id' | 'timeStr'>) => {
      const id = ++historySeqRef.current
      const now = new Date()
      const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
      const full: MobileHistoryItem = { ...entry, id, timeStr }
      setHistory((prev) => {
        const next = [full, ...prev].slice(0, 12)
        saveMobilePersistedHistory(historyScopeKey, next)
        return next
      })
      setActiveHistoryId(id)
    },
    [historyScopeKey]
  )

  const handleSelectHistory = (item: MobileHistoryItem) => {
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
    activeStandaloneImageRef.current = item.standaloneImageB64 ?? null
    setError(null)
  }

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
        setLoadingKind('translate')
        setLoading(true)
        setError(null)
      }
      try {
        let imgB64 = opts?.imageB64
        if (!imgB64 && !opts?.text && opts?.source !== 'preview') {
          if (captureRtcFrameB64) {
            imgB64 = (await captureRtcFrameB64().catch(() => null)) ?? undefined
          }
          if (!imgB64 && lanPreviewUrl) {
            imgB64 = (await fetchLanFrameDataUrl(lanPreviewUrl)) ?? undefined
          }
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
          if (ttsAutoRef.current && deskVoiceNative.isSupported && res.translation.legible) {
            const spoken =
              res.translation.summary ||
              res.translation.paragraphs[0]?.zh ||
              ''
            if (spoken) deskVoiceNative.speak(spoken, { rate: 0.48, volume: 0.9 })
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
    [sessionId, lanPreviewUrl, captureRtcFrameB64]
  )

  const speakCheckSummary = useCallback((chk: DeskCheckWorkResult) => {
    if (!ttsAutoRef.current || !deskVoiceNative.isSupported) return
    const first = chk.items[0]
    const line = first
      ? `${first.question_ref}，${first.feedback || chk.overall_summary}${first.verdict !== 'correct' && first.hint ? `。提示：${first.hint}` : ''}`
      : chk.overall_summary
    if (line) deskVoiceNative.speak(line, { rate: 0.48, volume: 0.88 })
  }, [])

  const runCheckWork = useCallback(
    async (opts?: {
      cropRegion?: NormalizedBox | null
      source?: 'live' | 'preview' | 'clean' | 'draft'
      imageB64?: string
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
        let imgB64 = opts?.imageB64
        if (!imgB64 && opts?.source !== 'preview') {
          if (captureRtcFrameB64) {
            imgB64 = (await captureRtcFrameB64().catch(() => null)) ?? undefined
          }
          if (!imgB64 && lanPreviewUrl) {
            imgB64 = (await fetchLanFrameDataUrl(lanPreviewUrl)) ?? undefined
          }
        }
        if (!mountedRef.current || gen !== reqGenRef.current) return

        const note = isAuto ? '' : (opts?.note ?? checkNoteRef.current).trim()
        const res = sessionId
          ? await api.checkDeskWork(sessionId, {
              source: opts?.source ?? 'live',
              cropRegion: opts?.cropRegion ?? null,
              studentNote: note || undefined,
              auto: isAuto,
              imageB64: imgB64,
            })
          : await api.checkDeskWorkStandalone({
              studentNote: note || undefined,
              imageB64: imgB64,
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
          onCheckCompletedRef.current?.(buildMobileCheckSummary(res.check))
          const standaloneImg = !sessionId && imgB64 ? imgB64 : null
          activeStandaloneImageRef.current = standaloneImg
          pushHistory({
            kind: 'check',
            label: `${res.check.subject || '作业'}${wrongCnt > 0 ? ` ${wrongCnt}处待改` : ' ✓'}`,
            result: null,
            checkResult: res.check,
            wasCropped: croppedFlag,
            qaList: [],
            standaloneImageB64: standaloneImg,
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
              ? '暂无摄像头实时帧，请先展开实时画面或点「🔍 高清核对」'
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
    [sessionId, lanPreviewUrl, captureRtcFrameB64, speakCheckSummary]
  )
  runCheckWorkRef.current = runCheckWork

  // 响应点击实时画面或语音路由「✅ 核对作答 / 📖 实时翻译 / 💬 语音追问」
  useEffect(() => {
    if (!pendingCropRequest || pendingCropRequest.id === lastCropIdRef.current) return
    lastCropIdRef.current = pendingCropRequest.id
    if (pendingCropRequest.kind === 'check') {
      if (pendingCropRequest.note) setCheckNote(pendingCropRequest.note)
      void runCheckWork({
        cropRegion: pendingCropRequest.box ?? null,
        note: pendingCropRequest.note || undefined,
      })
    } else if (pendingCropRequest.kind === 'ask' && pendingCropRequest.note) {
      setAskInput(pendingCropRequest.note)
      void handleAskRef.current(pendingCropRequest.note)
    } else {
      void runTranslate({ cropRegion: pendingCropRequest.box ?? null, auto: false })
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
      if (!autoFollow && !autoCheck) setAutoHint('')
      return
    }
    setAutoHint('已开启翻页自动译 · 翻页静止后自动刷新')
    const id = setInterval(() => {
      if (!appActiveRef.current || inFlightRef.current) return
      void runTranslate({ auto: true })
    }, 2400)
    return () => clearInterval(id)
  }, [autoFollow, autoCheck, sessionId, cameraConnected, paused, runTranslate])

  // ⚡ 写完自动检（局部笔迹变化+停笔自动核对，后台/落笔中零模型开销）
  useEffect(() => {
    if (!autoCheck || !sessionId || !cameraConnected || paused) {
      if (!autoFollow && !autoCheck) setAutoHint('')
      return
    }
    setAutoHint('已开启写完自动检 · 写下答案停笔后自动核对')
    const id = setInterval(() => {
      if (!appActiveRef.current || inFlightRef.current) return
      void runCheckWork({ auto: true })
    }, 2600)
    return () => clearInterval(id)
  }, [autoCheck, autoFollow, sessionId, cameraConnected, paused, runCheckWork])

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

  const handleSnapLocalPhoto = async (target: 'translate' | 'check' = 'translate') => {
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
        const dataUrl = `data:image/jpeg;base64,${b64}`
        if (target === 'check') {
          await runCheckWork({ imageB64: dataUrl })
        } else {
          await runTranslate({ imageB64: dataUrl, auto: false })
        }
      }
    } catch {
      /* user cancelled */
    }
  }

  const handleShareVocab = async () => {
    if (!vocabItems.length) return
    const lines = vocabItems.map(
      (v, idx) =>
        `${idx + 1}. ${v.word}${v.phonetic ? ` ${v.phonetic}` : ''} — ${v.meaning}${v.note ? `（${v.note}）` : ''}`
    )
    const message = `我的伴读生词本（${vocabFilter === 'active' ? '待复习' : '已掌握'} · ${vocabItems.length} 词）\n\n${lines.join('\n')}`
    try {
      await Share.share({ message })
    } catch (e: any) {
      const msg = String(e?.message || '')
      if (!/cancel|did not share/i.test(msg) && mountedRef.current) {
        setError('分享生词卡失败，请稍后重试')
      }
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
      if (ttsAutoRef.current && deskVoiceNative.isSupported && res.answer) {
        deskVoiceNative.speak(res.answer, { rate: 0.48, volume: 0.88 })
      }
    } catch (e: any) {
      if (mountedRef.current && askGen === reqGenRef.current) {
        setError(e?.message || '追问失败，请重试')
      }
    } finally {
      if (mountedRef.current) setAskLoading(false)
    }
  }
  handleAskRef.current = handleAsk

  const handleToggleDictation = async (target: 'check' | 'ask') => {
    if (!deskVoiceNative.isSupported) return
    if (dictatingFor) {
      releaseDictation()
      return
    }
    setError(null)
    const token = ++dictationTokenRef.current
    try {
      deskVoiceNative.stopSpeaking()
      deskVoiceNative.stopListening()
      deskVoiceNative.setDictationOwner('translate_panel')
      dictatingForRef.current = target
      setDictatingFor(target)
      await deskVoiceNative.startListening({
        mode: 'oneshot',
        silenceTimeoutMs: 1400,
        maxDurationMs: 10000,
        onDeviceOnly: false,
      })
      if (token !== dictationTokenRef.current || !mountedRef.current) {
        deskVoiceNative.stopListening()
        if (deskVoiceNative.getDictationOwner() === 'translate_panel') {
          deskVoiceNative.setDictationOwner(null)
        }
      }
    } catch {
      if (token === dictationTokenRef.current) {
        releaseDictation()
        if (mountedRef.current) setError('麦克风启动失败，请在系统设置开启语音与麦克风权限')
      }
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
          ? { image_b64: activeStandaloneImageRef.current }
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
    <View style={styles.panel}>
      <View style={styles.topRow}>
        <View style={styles.titleWrap}>
          <Text style={styles.title}>✅ 作业核对 · 📖 伴读翻译</Text>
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
        <View style={styles.chipRow}>
          {deskVoiceNative.isSupported && (
            <Pressable
              onPress={() => {
                const next = !ttsAutoRef.current
                const updated = { ...voicePrefsCacheRef.current, ttsEnabled: next }
                voicePrefsCacheRef.current = updated
                setTtsAuto(next)
                void saveDeskVoicePrefs(updated)
                if (!next) {
                  deskVoiceNative.stopSpeaking()
                } else {
                  deskVoiceNative.speak('语音播报已开启', { rate: 0.48, volume: 0.9 })
                }
              }}
              style={[styles.chip, ttsAuto && styles.autoOnChip]}
            >
              <Text style={[styles.chipText, ttsAuto && styles.autoOnText]}>
                {ttsAuto ? '🔊 朗读开' : '🔇 朗读关'}
              </Text>
            </Pressable>
          )}
          <Pressable
            onPress={() => setShowMoreTools((v) => !v)}
            style={[styles.chip, showMoreTools && styles.autoOnChip]}
          >
            <Text style={[styles.chipText, showMoreTools && styles.autoOnText]}>
              {showMoreTools ? '⚙️ 收起' : '⚙️ 模式/高清'}
            </Text>
          </Pressable>
          {onClose && (
            <Pressable onPress={onClose} style={styles.closeBtn}>
              <Text style={styles.closeBtnText}>收起</Text>
            </Pressable>
          )}
        </View>
      </View>

      {/* 主操作条（清晰层级：查作业错题 > 翻译 > 生词本） */}
      <View style={styles.chipRow}>
        {sessionId && cameraConnected ? (
          <>
            <Pressable
              disabled={loading || hdWaiting || paused}
              onPress={() => void runCheckWork()}
              style={[styles.primaryBtn, (loading || hdWaiting || paused) && { opacity: 0.45 }]}
            >
              <Text style={styles.primaryBtnText}>
                {loading && loadingKind === 'check' ? '核对中…' : '✅ 校验我的作答'}
              </Text>
            </Pressable>
            <Pressable
              disabled={loading || hdWaiting || paused}
              onPress={() => void runTranslate({ auto: false })}
              style={[styles.chip, styles.autoOnChip, (loading || hdWaiting || paused) && { opacity: 0.45 }]}
            >
              <Text style={[styles.chipText, styles.autoOnText]}>
                {loading && loadingKind === 'translate' ? '精译中…' : '📖 译当前画面'}
              </Text>
            </Pressable>
          </>
        ) : (
          <>
            <Pressable
              disabled={loading}
              onPress={() => void handleSnapLocalPhoto('check')}
              style={[styles.primaryBtn, loading && { opacity: 0.45 }]}
            >
              <Text style={styles.primaryBtnText}>📷 拍照核对</Text>
            </Pressable>
            <Pressable
              disabled={loading}
              onPress={() => void handleSnapLocalPhoto('translate')}
              style={[styles.chip, styles.autoOnChip, loading && { opacity: 0.45 }]}
            >
              <Text style={[styles.chipText, styles.autoOnText]}>📷 拍照译</Text>
            </Pressable>
          </>
        )}
        <Pressable
          onPress={() => setShowTextInput((v) => !v)}
          style={[styles.chip, showTextInput && styles.autoOnChip]}
        >
          <Text style={styles.chipText}>⌨️ 贴英文译</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            const next = !vocabOpen
            setVocabOpen(next)
            if (next) void refreshVocab(vocabFilter)
          }}
          style={[styles.chip, vocabOpen && styles.autoOnChip]}
        >
          <Text style={[styles.chipText, vocabOpen && styles.autoOnText]}>
            ⭐ 生词本{vocabActiveCount > 0 ? ` (${vocabActiveCount})` : ''}
          </Text>
        </Pressable>
      </View>

      {/* 轻量辅助开关条（连接摄像头或已有译文时显示，避免单机空态孤立占位） */}
      {((sessionId && cameraConnected) || Boolean(result)) && (
      <View style={styles.chipRow}>
        {sessionId && cameraConnected && (
          <>
            <Pressable
              disabled={paused}
              onPress={() =>
                setAutoCheck((v) => {
                  if (!v) setAutoFollow(false)
                  return !v
                })
              }
              style={[styles.chip, autoCheck && styles.autoOnChip]}
            >
              <Text style={[styles.chipText, autoCheck && styles.autoOnText]}>
                {autoCheck ? '⚡ 写完自动检 · 开' : '⚡ 写完自动检'}
              </Text>
            </Pressable>
            <Pressable
              disabled={paused}
              onPress={() =>
                setAutoFollow((v) => {
                  if (!v) setAutoCheck(false)
                  return !v
                })
              }
              style={[styles.chip, autoFollow && styles.autoOnChip]}
            >
              <Text style={[styles.chipText, autoFollow && styles.autoOnText]}>
                {autoFollow ? '🔄 翻页自动译 · 开' : '🔄 翻页自动译'}
              </Text>
            </Pressable>
          </>
        )}
        <Pressable onPress={() => setBilingual((v) => !v)} style={styles.chip}>
          <Text style={styles.chipText}>{bilingual ? '中英对照' : '纯中文'}</Text>
        </Pressable>
      </View>
      )}

      {showMoreTools && (
        <View style={styles.summaryBox}>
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
            {sessionId && cameraConnected && onRequestHdPreview && (
              <>
                <Pressable
                  disabled={loading || hdWaiting || paused}
                  onPress={() => void handleHdCapture('check')}
                  style={[styles.chip, (loading || hdWaiting || paused) && { opacity: 0.45 }]}
                >
                  <Text style={styles.chipText}>
                    {hdWaiting && hdActionRef.current === 'check' ? '📷 抓拍中…' : '🔍 高清核对'}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={loading || hdWaiting || paused}
                  onPress={() => void handleHdCapture('translate')}
                  style={[styles.chip, (loading || hdWaiting || paused) && { opacity: 0.45 }]}
                >
                  <Text style={styles.chipText}>
                    {hdWaiting && hdActionRef.current === 'translate' ? '📷 抓拍中…' : '🔍 高清拍译'}
                  </Text>
                </Pressable>
              </>
            )}
          </View>
        </View>
      )}

      {(history.length > 1 || (history.length > 0 && !result && !checkResult)) && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View style={styles.chipRow}>
            <Text style={styles.latencyText}>🕘 记录：</Text>
            {history.map((h) => {
              const active = h.id === activeHistoryId
              return (
                <Pressable
                  key={h.id}
                  onPress={() => handleSelectHistory(h)}
                  style={[styles.chip, active && styles.chipActive]}
                >
                  <Text style={[styles.chipText, active && styles.chipTextActive]}>
                    {h.kind === 'check' ? '✅ ' : '📖 '}
                    {h.label} · {h.timeStr}
                  </Text>
                </Pressable>
              )
            })}
          </View>
        </ScrollView>
      )}

      {vocabOpen && (
        <View style={styles.summaryBox}>
          <View style={styles.topRow}>
            <Text style={styles.summaryTitle}>⭐ 我的伴读生词本</Text>
            <View style={styles.chipRow}>
              {vocabItems.length > 0 && (
                <Pressable onPress={() => void handleShareVocab()} style={styles.chip}>
                  <Text style={styles.chipText}>📤 分享词卡</Text>
                </Pressable>
              )}
              {(vocabQuizHide || vocabAudioQuiz) && vocabItems.length > 0 && (
                <>
                  <View style={styles.chip}>
                    <Text style={styles.chipText}>
                      已自测 {vocabItems.filter((it) => vocabRevealed[it.id]).length}/{vocabItems.length}
                    </Text>
                  </View>
                  <Pressable
                    onPress={() => {
                      const allShown = vocabItems.every((it) => vocabRevealed[it.id])
                      if (allShown) {
                        setVocabRevealed({})
                      } else {
                        const next: Record<number, boolean> = {}
                        for (const it of vocabItems) next[it.id] = true
                        setVocabRevealed(next)
                      }
                    }}
                    style={styles.chip}
                  >
                    <Text style={styles.chipText}>
                      {vocabItems.every((it) => vocabRevealed[it.id]) ? '🙈 全遮' : '👁️ 全显'}
                    </Text>
                  </Pressable>
                </>
              )}
              <Pressable
                onPress={() => {
                  setVocabQuizHide((v) => !v)
                  setVocabAudioQuiz(false)
                  setVocabRevealed({})
                }}
                style={[styles.chip, vocabQuizHide && styles.autoOnChip]}
              >
                <Text style={[styles.chipText, vocabQuizHide && styles.autoOnText]}>
                  {vocabQuizHide ? '🙈 遮挡自测 · 开' : '🙈 遮挡自测'}
                </Text>
              </Pressable>
              {deskVoiceNative.isSupported && (
                <Pressable
                  onPress={() => {
                    setVocabAudioQuiz((v) => !v)
                    setVocabQuizHide(false)
                    setVocabRevealed({})
                  }}
                  style={[styles.chip, vocabAudioQuiz && styles.autoOnChip]}
                >
                  <Text style={[styles.chipText, vocabAudioQuiz && styles.autoOnText]}>
                    {vocabAudioQuiz ? '🎧 听音辨义 · 开' : '🎧 听音辨义'}
                  </Text>
                </Pressable>
              )}
            </View>
          </View>
          <View style={styles.chipRow}>
            <Pressable
              onPress={() => {
                if (vocabSearchTimerRef.current) {
                  clearTimeout(vocabSearchTimerRef.current)
                  vocabSearchTimerRef.current = null
                }
                setVocabFilter('due')
                void refreshVocab('due')
              }}
              style={[styles.chip, vocabFilter === 'due' && styles.autoOnChip]}
            >
              <Text style={[styles.chipText, vocabFilter === 'due' && styles.autoOnText]}>
                今日到期 ({vocabDueCount})
              </Text>
            </Pressable>
            <Pressable
              onPress={() => {
                if (vocabSearchTimerRef.current) {
                  clearTimeout(vocabSearchTimerRef.current)
                  vocabSearchTimerRef.current = null
                }
                setVocabFilter('active')
                void refreshVocab('active')
              }}
              style={[styles.chip, vocabFilter === 'active' && styles.autoOnChip]}
            >
              <Text style={[styles.chipText, vocabFilter === 'active' && styles.autoOnText]}>
                待复习 ({vocabActiveCount})
              </Text>
            </Pressable>
            <Pressable
              onPress={() => {
                if (vocabSearchTimerRef.current) {
                  clearTimeout(vocabSearchTimerRef.current)
                  vocabSearchTimerRef.current = null
                }
                setVocabFilter('mastered')
                void refreshVocab('mastered')
              }}
              style={[styles.chip, vocabFilter === 'mastered' && styles.autoOnChip]}
            >
              <Text style={[styles.chipText, vocabFilter === 'mastered' && styles.autoOnText]}>
                已掌握 ({vocabMasteredCount})
              </Text>
            </Pressable>
          </View>
          <View style={styles.askRow}>
            <TextInput
              value={vocabQuery}
              onChangeText={(next) => {
                vocabQueryRef.current = next
                setVocabQuery(next)
                if (vocabSearchTimerRef.current) clearTimeout(vocabSearchTimerRef.current)
                vocabSearchTimerRef.current = setTimeout(() => {
                  vocabSearchTimerRef.current = null
                  void refreshVocab(vocabFilterRef.current, next)
                }, 220)
              }}
              placeholder="🔍 搜索生词或释义…"
              placeholderTextColor="#698f81"
              style={styles.askInput}
              returnKeyType="search"
              onSubmitEditing={() => {
                if (vocabSearchTimerRef.current) {
                  clearTimeout(vocabSearchTimerRef.current)
                  vocabSearchTimerRef.current = null
                }
                void refreshVocab(vocabFilterRef.current, vocabQueryRef.current)
              }}
            />
            {!!vocabQuery.trim() && (
              <Pressable
                onPress={() => {
                  setVocabQuery('')
                  if (vocabSearchTimerRef.current) {
                    clearTimeout(vocabSearchTimerRef.current)
                    vocabSearchTimerRef.current = null
                  }
                  void refreshVocab(vocabFilter, '')
                }}
                style={styles.chip}
              >
                <Text style={styles.chipText}>清空</Text>
              </Pressable>
            )}
          </View>
          {vocabLoading ? (
            <Text style={styles.latencyText}>加载生词本中…</Text>
          ) : vocabItems.length === 0 ? (
            <Text style={styles.latencyText}>
              {vocabQuery.trim()
                ? `未找到包含“${vocabQuery.trim()}”的词条。`
                : vocabFilter === 'active'
                  ? vocabMasteredCount > 0
                    ? `🎉 待复习生词已全部掌握（已掌握 ${vocabMasteredCount} 词）！`
                    : '暂无待复习生词，翻译后点词汇卡旁的「+⭐」即可一键收藏。'
                  : '暂无已掌握生词。'}
            </Text>
          ) : (
            <ScrollView style={{ maxHeight: 220 }} nestedScrollEnabled contentContainerStyle={{ gap: 6 }}>
              {vocabItems.map((v) => {
                const hidden = (vocabQuizHide || vocabAudioQuiz) && !vocabRevealed[v.id]
                const audioMasked = vocabAudioQuiz && !vocabRevealed[v.id]
                const ivDays = Math.max(1, Math.round(v.interval_days || 1))
                return (
                  <View key={v.id} style={styles.paraCard}>
                    <View style={styles.topRow}>
                      <Pressable
                        style={{ flex: 1 }}
                        onPress={() => {
                          if (vocabQuizHide || vocabAudioQuiz) {
                            setVocabRevealed((p) => ({ ...p, [v.id]: !p[v.id] }))
                          }
                        }}
                      >
                        <Text style={styles.glossWord}>
                          {audioMasked
                            ? '🎧 听音回忆拼写与释义（轻点揭晓）'
                            : `${v.word}${v.phonetic ? ` ${v.phonetic}` : ''}${v.seen_count > 1 ? ` · 遇${v.seen_count}次` : ''}${!v.mastered ? ` · ${v.is_due ? '今日到期' : `${ivDays}天间隔`}` : ''}`}
                        </Text>
                        <Text style={styles.glossMean}>
                          {hidden ? '轻点显示释义（先回忆一下）' : v.meaning}
                        </Text>
                        {!hidden && !!v.note && <Text style={styles.glossNote}>{v.note}</Text>}
                      </Pressable>
                      <View style={styles.chipRow}>
                        {deskVoiceNative.isSupported && (
                          <Pressable
                            onPress={() =>
                              deskVoiceNative.speakEnglish(v.word, { rate: 0.46, volume: 0.92 })
                            }
                            style={styles.chip}
                          >
                            <Text style={styles.chipText}>🔊</Text>
                          </Pressable>
                        )}
                        {!v.mastered && (
                          <>
                            <Pressable
                              onPress={() => void handleReviewVocab(v, { review_result: 'again' })}
                              style={styles.chip}
                            >
                              <Text style={styles.chipText}>😓 忘了</Text>
                            </Pressable>
                            <Pressable
                              onPress={() => void handleReviewVocab(v, { review_result: 'good' })}
                              style={styles.chip}
                            >
                              <Text style={styles.chipText}>⏩ 延后</Text>
                            </Pressable>
                          </>
                        )}
                        <Pressable
                          onPress={() => void handleReviewVocab(v, !v.mastered)}
                          style={[styles.chip, styles.autoOnChip]}
                        >
                          <Text style={[styles.chipText, styles.autoOnText]}>
                            {v.mastered ? '↺ 重练' : '✓ 记住了'}
                          </Text>
                        </Pressable>
                        <Pressable onPress={() => void handleDeleteVocab(v)} style={styles.chip}>
                          <Text style={styles.chipText}>×</Text>
                        </Pressable>
                      </View>
                    </View>
                  </View>
                )
              })}
            </ScrollView>
          )}
        </View>
      )}

      <View style={styles.askRow}>
        <TextInput
          value={checkNote}
          onChangeText={setCheckNote}
          placeholder={
            sessionId && cameraConnected
              ? '可选告知作答：如“第一题我写了B”，留空直接看手写…'
              : '可选告知作答（如“第一题我写了B”），再点「📷 拍照核对」…'
          }
          placeholderTextColor="#698f81"
          style={styles.askInput}
          returnKeyType="send"
          onSubmitEditing={() => {
            if (sessionId && cameraConnected) void runCheckWork()
          }}
        />
        {deskVoiceNative.isSupported && (
          <Pressable
            disabled={loading || hdWaiting || paused}
            onPress={() => void handleToggleDictation('check')}
            style={[
              styles.chip,
              dictatingFor === 'check' && styles.autoOnChip,
              (loading || hdWaiting || paused) && { opacity: 0.45 },
            ]}
          >
            <Text style={[styles.chipText, dictatingFor === 'check' && styles.autoOnText]}>
              {dictatingFor === 'check' ? '🎙️ 听中' : '🎙️ 说作答'}
            </Text>
          </Pressable>
        )}
        {sessionId && cameraConnected && (
          <Pressable
            disabled={loading || hdWaiting || paused}
            onPress={() => void runCheckWork()}
            style={[styles.chip, styles.autoOnChip, (loading || hdWaiting || paused) && { opacity: 0.45 }]}
          >
            <Text style={[styles.chipText, styles.autoOnText]}>核对</Text>
          </Pressable>
        )}
      </View>

      {(autoFollow || autoCheck) && !!autoHint && (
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

      {(loading || hdWaiting) && (
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color="#daf1ce" />
          <Text style={styles.loadingText}>
            {hdWaiting
              ? '正在请灯杆手机拍 1440px 高清页…'
              : loadingKind === 'check'
                ? loadingDeep
                  ? '✨ 正在比对步骤与生成错因反馈…'
                  : '🔍 正在读题与识别手写答案…'
                : loadingDeep
                  ? '✨ 正在组织双语译文与重点词汇…'
                  : '📖 正在读取英文段落与术语…'}
          </Text>
        </View>
      )}

      {!result && !checkResult && !loading && !hdWaiting && (
        <Text style={styles.emptyTip}>
          {sessionId && cameraConnected
            ? '💡 对准纸面作业点「✅ 校验我的作答」，3 秒标出准确率并置顶错题（或轻点画面框选单题）。'
            : '💡 点「📷 拍照核对」3 秒标出准确率与错题，也可点「⌨️ 贴英文译」精读论文。'}
        </Text>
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
        <View style={{ gap: 10 }}>
          <View style={[styles.summaryBox, wrongCnt > 0 && styles.wrongSummaryBox]}>
            <View style={styles.topRow}>
              <Text
                style={[
                  styles.accuracyHeroText,
                  accuracyPct === 100
                    ? { color: '#6ee7b7' }
                    : accuracyPct !== null && accuracyPct < 70
                      ? { color: '#fda4af' }
                      : { color: '#fde68a' },
                ]}
              >
                {accuracyPct !== null ? `准确率 ${accuracyPct}%` : `✅ ${checkResult.subject}核对`}
              </Text>
              <Text style={styles.summaryTitle}>
                {checkResult.subject}
                {correctCnt > 0 ? ` · 对${correctCnt}` : ''}
                {incorrectCnt > 0 ? ` · 错${incorrectCnt}` : ''}
                {partialCnt > 0 ? ` · 偏${partialCnt}` : ''}
              </Text>
            </View>
            {gradedCnt > 0 && (
              <View style={styles.accBarTrack}>
                {correctCnt > 0 && (
                  <View style={[styles.accBarSeg, { flex: correctCnt, backgroundColor: '#34d399' }]} />
                )}
                {partialCnt > 0 && (
                  <View style={[styles.accBarSeg, { flex: partialCnt, backgroundColor: '#fbbf24' }]} />
                )}
                {incorrectCnt > 0 && (
                  <View style={[styles.accBarSeg, { flex: incorrectCnt, backgroundColor: '#fb7185' }]} />
                )}
              </View>
            )}
            {checkResult.items.length >= 2 && (
              <View style={styles.chipRow}>
                {checkResult.items.map((it, origIdx) => {
                  const isWrong = it.verdict === 'incorrect'
                  const isPartial = it.verdict === 'partial'
                  const isCorrect = it.verdict === 'correct'
                  const isFocused = focusedItemIdx === origIdx
                  const icon = isWrong ? '❌' : isPartial ? '⚠️' : isCorrect ? '✅' : '💡'
                  return (
                    <Pressable
                      key={`map-${it.question_ref}-${origIdx}`}
                      onPress={() => {
                        if (onlyWrongActive && !isWrong && !isPartial) {
                          setCheckFilter('all')
                        }
                        setFocusedItemIdx(origIdx)
                      }}
                      style={[
                        styles.qMapPill,
                        isWrong && styles.qMapWrong,
                        isPartial && styles.qMapPartial,
                        isCorrect && styles.qMapCorrect,
                        isFocused && styles.qMapFocused,
                      ]}
                    >
                      <Text
                        style={[
                          styles.qMapText,
                          isWrong && { color: '#ffe4e6' },
                          isPartial && { color: '#fef3c7' },
                          isCorrect && { color: '#a7f3d0' },
                        ]}
                      >
                        {it.question_ref} {icon}
                      </Text>
                    </Pressable>
                  )
                })}
              </View>
            )}
            <View style={styles.chipRow}>
              {wrongCnt > 0 && (
                <>
                  <Pressable
                    onPress={() => {
                      setCheckFilter('wrong')
                      setFocusedItemIdx(null)
                    }}
                    style={[styles.chip, onlyWrongActive && styles.wrongFilterActive]}
                  >
                    <Text style={[styles.chipText, onlyWrongActive && { color: '#ffe4e6', fontWeight: '700' }]}>
                      🔥 只看错题 ({wrongCnt})
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      setCheckFilter('all')
                      setFocusedItemIdx(null)
                    }}
                    style={[styles.chip, !onlyWrongActive && styles.autoOnChip]}
                  >
                    <Text style={[styles.chipText, !onlyWrongActive && styles.autoOnText]}>
                      全部 ({checkResult.items.length})
                    </Text>
                  </Pressable>
                </>
              )}
              {unsavedWrongCnt > 0 ? (
                <Pressable
                  disabled={batchSavingMistakes}
                  onPress={() => void handleSaveAllMistakes()}
                  style={[styles.chip, batchSavingMistakes && { opacity: 0.45 }]}
                >
                  <Text style={[styles.chipText, { color: '#fde68a' }]}>
                    {batchSavingMistakes ? '保存中…' : `📌 全收错题 (${unsavedWrongCnt})`}
                  </Text>
                </Pressable>
              ) : wrongCnt > 0 && onOpenErrorBook ? (
                <Pressable onPress={onOpenErrorBook} style={[styles.chip, styles.autoOnChip]}>
                  <Text style={[styles.chipText, styles.autoOnText]}>📓 去错题本集中攻克 →</Text>
                </Pressable>
              ) : null}
              {explainableIdxs.length > 1 && (
                <Pressable
                  onPress={() => {
                    const next: Record<number, boolean> = {}
                    if (!allExpOpen) {
                      for (const i of explainableIdxs) next[i] = true
                    }
                    setRevealedExp(next)
                  }}
                  style={styles.chip}
                >
                  <Text style={styles.chipText}>
                    {allExpOpen ? '收起全部解析' : '👀 全展解析'}
                  </Text>
                </Pressable>
              )}
            </View>
            {!checkResult.legible && (
              <View style={styles.warnBox}>
                <Text style={styles.warnText}>⚠️ 画面略糊或角度偏斜，可一键切高清或旋转重核</Text>
                <View style={styles.chipRow}>
                  {onRequestHdPreview && (
                    <Pressable
                      disabled={loading || hdWaiting || paused}
                      onPress={() => void handleHdCapture('check')}
                      style={[styles.chip, styles.autoOnChip, (loading || hdWaiting || paused) && { opacity: 0.45 }]}
                    >
                      <Text style={[styles.chipText, styles.autoOnText]}>🔍 立即高清核对</Text>
                    </Pressable>
                  )}
                  {onAutoRotate && (
                    <Pressable
                      disabled={paused || loading}
                      onPress={() => void onAutoRotate()}
                      style={[styles.chip, styles.autoOnChip, (paused || loading) && { opacity: 0.45 }]}
                    >
                      <Text style={[styles.chipText, styles.autoOnText]}>🧭 自动摆正</Text>
                    </Pressable>
                  )}
                  {onRotate90 && (
                    <Pressable disabled={paused} onPress={onRotate90} style={styles.chip}>
                      <Text style={styles.chipText}>🔄 旋转 90°</Text>
                    </Pressable>
                  )}
                </View>
              </View>
            )}
            {!!checkResult.overall_summary && (
              <MathText text={checkResult.overall_summary} style={styles.summaryText} />
            )}
          </View>
          {visibleItems.map(({ item, idx }) => {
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
              <View
                key={`${item.question_ref}-${idx}`}
                style={[
                  styles.paraCard,
                  item.verdict === 'incorrect' && styles.wrongCardIncorrect,
                  item.verdict === 'partial' && styles.wrongCardPartial,
                  focusedItemIdx === idx && styles.focusedItemCard,
                ]}
              >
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
                <View style={styles.chipRow}>
                  {!!item.correct_explanation && (
                    <Pressable
                      onPress={() =>
                        setRevealedExp((prev) => ({ ...prev, [idx]: !prev[idx] }))
                      }
                      style={styles.chip}
                    >
                      <Text style={styles.chipText}>
                        {expOpen ? '收起核对解析' : '👀 展开核对答案与解析'}
                      </Text>
                    </Pressable>
                  )}
                  {deskVoiceNative.isSupported && !!(item.feedback || item.hint) && (
                    <Pressable
                      onPress={() =>
                        deskVoiceNative.speak(
                          `${item.question_ref}，${item.feedback}${item.hint ? `。提示：${item.hint}` : ''}`,
                          { rate: 0.48, volume: 0.88 }
                        )
                      }
                      style={styles.chip}
                    >
                      <Text style={styles.chipText}>🔊 播报</Text>
                    </Pressable>
                  )}
                  <Pressable
                    disabled={askLoading}
                    onPress={() =>
                      void handleAsk(
                        `针对${item.question_ref}（我的作答：${item.detected_answer || '未写'}），请一步步讲清错因与正确思路`
                      )
                    }
                    style={[styles.chip, askLoading && { opacity: 0.45 }]}
                  >
                    <Text style={styles.chipText}>💬 追问这题</Text>
                  </Pressable>
                  {(item.verdict === 'incorrect' || item.verdict === 'partial') && (
                    savedMistakes[idx] && onOpenErrorBook ? (
                      <>
                        <Pressable
                          onPress={onOpenErrorBook}
                          style={[styles.chip, styles.autoOnChip]}
                        >
                          <Text style={[styles.chipText, styles.autoOnText]}>
                            ✓ 已收错题本 #{savedMistakes[idx]} · 查看
                          </Text>
                        </Pressable>
                        {onRedoMistake && (
                          <Pressable
                            onPress={() => onRedoMistake(savedMistakes[idx], checkResult.subject)}
                            style={[styles.chip, styles.redoNowChip]}
                          >
                            <Text style={[styles.chipText, { color: '#e8faef', fontWeight: '700' }]}>
                              🔁 立即重做
                            </Text>
                          </Pressable>
                        )}
                        {onPracticeMistake && (
                          <Pressable
                            onPress={() => onPracticeMistake(savedMistakes[idx])}
                            style={[styles.chip, styles.practiceNowChip]}
                          >
                            <Text style={[styles.chipText, { color: '#e9d5ff', fontWeight: '600' }]}>
                              🏋️ 练同款
                            </Text>
                          </Pressable>
                        )}
                      </>
                    ) : (
                      <Pressable
                        disabled={Boolean(savingMistakeMap[idx]) || Boolean(savedMistakes[idx])}
                        onPress={() => void handleSaveMistake(idx)}
                        style={[
                          styles.chip,
                          savedMistakes[idx] ? styles.autoOnChip : undefined,
                        ]}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            savedMistakes[idx] ? styles.autoOnText : { color: '#fde68a' },
                          ]}
                        >
                          {savedMistakes[idx]
                            ? `✓ 已收错题本 #${savedMistakes[idx]}`
                            : savingMistakeMap[idx]
                              ? '保存中…'
                              : '📌 收进错题本'}
                        </Text>
                      </Pressable>
                    )
                  )}
                </View>
                {!!item.correct_explanation && expOpen && (
                  <View style={styles.summaryBox}>
                    <MathText text={item.correct_explanation} style={styles.summaryText} />
                  </View>
                )}
              </View>
            )
          })}

          {onlyWrongActive && correctSummaryItems.length > 0 && (
            <View style={styles.correctCollapsedBar}>
              <Text style={styles.correctCollapsedText}>
                ✅ 已做对 {correctSummaryItems.length} 题：
                {correctSummaryItems
                  .map(({ item }) =>
                    item.detected_answer && item.detected_answer !== '未识别到作答'
                      ? `${item.question_ref}(${item.detected_answer})`
                      : item.question_ref
                  )
                  .join(' · ')}
              </Text>
              <Pressable onPress={() => setCheckFilter('all')} style={styles.chip}>
                <Text style={styles.chipText}>展开全部</Text>
              </Pressable>
            </View>
          )}

          {!result && (
            <View style={styles.askWrap}>
              {qaList.map((item, i) => (
                <View key={i} style={styles.qaItem}>
                  <Text style={styles.qaQ}>Q: {item.q}</Text>
                  <MathText text={item.a} style={styles.qaA} />
                </View>
              ))}
              <View style={styles.chipRow}>
                {CHECK_QUICK_ASKS.map((q) => (
                  <Pressable
                    key={q}
                    disabled={askLoading}
                    onPress={() => void handleAsk(q)}
                    style={styles.chip}
                  >
                    <Text style={styles.chipText}>{q}</Text>
                  </Pressable>
                ))}
              </View>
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
                {deskVoiceNative.isSupported && (
                  <Pressable
                    disabled={askLoading}
                    onPress={() => void handleToggleDictation('ask')}
                    style={[styles.chip, dictatingFor === 'ask' && styles.autoOnChip]}
                  >
                    <Text style={[styles.chipText, dictatingFor === 'ask' && styles.autoOnText]}>
                      {dictatingFor === 'ask' ? '🎙️ 听中' : '🎙️'}
                    </Text>
                  </Pressable>
                )}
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
        )
      })()}

      {result && (
        <View style={{ gap: 10 }}>
          {!result.legible && (
            <View style={styles.warnBox}>
              <Text style={styles.warnText}>
                ⚠️ {result.summary || '画面偏糊，建议点「🔍 高清拍译」或轻点单段翻译'}
              </Text>
              {(onRequestHdPreview || onRotate90) && (
                <View style={styles.chipRow}>
                  {onRequestHdPreview && (
                    <Pressable
                      disabled={loading || hdWaiting || paused}
                      onPress={() => void handleHdCapture('translate')}
                      style={[styles.chip, styles.autoOnChip, (loading || hdWaiting || paused) && { opacity: 0.45 }]}
                    >
                      <Text style={[styles.chipText, styles.autoOnText]}>🔍 立即高清拍译</Text>
                    </Pressable>
                  )}
                  {onAutoRotate && (
                    <Pressable
                      disabled={paused || loading}
                      onPress={() => void onAutoRotate()}
                      style={[styles.chip, styles.autoOnChip, (paused || loading) && { opacity: 0.45 }]}
                    >
                      <Text style={[styles.chipText, styles.autoOnText]}>🧭 自动摆正</Text>
                    </Pressable>
                  )}
                  {onRotate90 && (
                    <Pressable disabled={paused} onPress={onRotate90} style={styles.chip}>
                      <Text style={styles.chipText}>🔄 旋转 90°</Text>
                    </Pressable>
                  )}
                </View>
              )}
            </View>
          )}

          {result.legible && (result.title || result.summary) ? (
            <View style={styles.summaryBox}>
              <View style={styles.topRow}>
                <Text style={styles.summaryTitle}>{result.title || '📌 译文摘要'}</Text>
                {deskVoiceNative.isSupported && (
                  <Pressable
                    onPress={() =>
                      deskVoiceNative.speak(
                        result.summary ||
                          result.paragraphs.map((p) => p.zh).filter(Boolean).join('。'),
                        { rate: 0.48, volume: 0.9 }
                      )
                    }
                    style={styles.chip}
                  >
                    <Text style={styles.chipText}>🔊 播报译文</Text>
                  </Pressable>
                )}
              </View>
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

          {result.glossary.length > 0 && (() => {
            const unsavedSet = new Set<string>()
            for (const g of result.glossary) {
              const k = g.word.trim().toLowerCase()
              if (k && !savedVocabKeys[k]) unsavedSet.add(k)
            }
            const unsavedGlossCnt = unsavedSet.size
            return (
            <View style={{ gap: 6 }}>
              <View style={styles.topRow}>
                <Text style={styles.secLabel}>🔤 重点术语 & 生词</Text>
                {unsavedGlossCnt > 0 && (
                  <Pressable
                    disabled={batchSavingVocab}
                    onPress={() => void handleSaveAllVocab()}
                    style={[styles.chip, batchSavingVocab && { opacity: 0.45 }]}
                  >
                    <Text style={[styles.chipText, { color: '#fde68a' }]}>
                      {batchSavingVocab ? '收藏中…' : `+⭐ 全部收藏 (${unsavedGlossCnt})`}
                    </Text>
                  </Pressable>
                )}
              </View>
              <View style={styles.glossaryWrap}>
                {result.glossary.map((g, i) => {
                  const vKey = g.word.trim().toLowerCase()
                  const isSaved = Boolean(savedVocabKeys[vKey])
                  const isSaving = Boolean(savingVocabKeys[vKey])
                  return (
                    <View key={`${g.word}-${i}`} style={styles.glossCard}>
                      <View style={styles.topRow}>
                        <Pressable
                          style={{ flex: 1 }}
                          onPress={() => {
                            if (deskVoiceNative.isSupported) {
                              deskVoiceNative.speakEnglish(g.word, { rate: 0.46, volume: 0.92 })
                            }
                          }}
                        >
                          <Text style={styles.glossWord}>
                            {g.word}
                            {g.phonetic ? ` ${g.phonetic}` : ''}
                          </Text>
                          <Text style={styles.glossMean}>{g.meaning}</Text>
                          {!!g.note && <Text style={styles.glossNote}>{g.note}</Text>}
                        </Pressable>
                        <Pressable
                          disabled={isSaving}
                          onPress={() => void handleSaveVocab(g)}
                          style={[styles.chip, isSaved && styles.autoOnChip]}
                        >
                          <Text style={[styles.chipText, isSaved && styles.autoOnText]}>
                            {isSaving ? '…' : isSaved ? '⭐ 已收' : '+⭐'}
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  )
                })}
              </View>
            </View>
            )
          })()}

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
              {deskVoiceNative.isSupported && (
                <Pressable
                  disabled={askLoading}
                  onPress={() => void handleToggleDictation('ask')}
                  style={[styles.chip, dictatingFor === 'ask' && styles.autoOnChip]}
                >
                  <Text style={[styles.chipText, dictatingFor === 'ask' && styles.autoOnText]}>
                    {dictatingFor === 'ask' ? '🎙️ 听中' : '🎙️'}
                  </Text>
                </Pressable>
              )}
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
    gap: 6,
  },
  wrongSummaryBox: {
    borderColor: 'rgba(251,113,133,0.38)',
    backgroundColor: '#1d1c20',
  },
  accuracyHeroText: {
    fontSize: 18,
    fontWeight: '800',
  },
  accBarTrack: {
    height: 7,
    borderRadius: 99,
    overflow: 'hidden',
    flexDirection: 'row',
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  accBarSeg: {
    height: '100%',
  },
  wrongFilterActive: {
    borderColor: 'rgba(253,164,175,0.75)',
    backgroundColor: 'rgba(136,19,55,0.65)',
  },
  wrongCardIncorrect: {
    borderColor: '#482831',
    borderLeftWidth: 4,
    borderLeftColor: '#fb7185',
    backgroundColor: '#1b181d',
  },
  wrongCardPartial: {
    borderColor: '#493c23',
    borderLeftWidth: 4,
    borderLeftColor: '#fbbf24',
    backgroundColor: '#1d1d18',
  },
  correctCollapsedBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'rgba(52,211,153,0.3)',
    backgroundColor: 'rgba(6,78,59,0.28)',
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  correctCollapsedText: {
    flex: 1,
    color: '#a7f3d0',
    fontSize: 12,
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
  qMapPill: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#295348',
    backgroundColor: '#102b24',
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  qMapWrong: {
    borderColor: 'rgba(251,113,133,0.6)',
    backgroundColor: 'rgba(136,19,55,0.55)',
  },
  qMapPartial: {
    borderColor: 'rgba(251,191,36,0.55)',
    backgroundColor: 'rgba(120,53,15,0.5)',
  },
  qMapCorrect: {
    borderColor: 'rgba(52,211,153,0.4)',
    backgroundColor: 'rgba(6,78,59,0.45)',
  },
  qMapFocused: {
    borderColor: '#ffffff',
    borderWidth: 1.5,
  },
  qMapText: { color: '#cde6da', fontSize: 11, fontWeight: '600' },
  focusedItemCard: {
    borderColor: '#6ee7b7',
    borderWidth: 1.5,
  },
  redoNowChip: {
    borderColor: 'rgba(218,241,206,0.65)',
    backgroundColor: '#1a493c',
  },
  practiceNowChip: {
    borderColor: 'rgba(192,132,252,0.55)',
    backgroundColor: 'rgba(88,28,135,0.45)',
  },
})
