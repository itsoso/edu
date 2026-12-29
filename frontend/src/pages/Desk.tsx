import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import {
  api,
  DeskCameraExposure,
  DeskCameraSettings,
  DeskConfig,
  DeskErrorbookSuggestion,
  DeskEveningPacing,
  DeskEveningPlan,
  DeskEveningPlanItem,
  DeskExperimentStats,
  DeskFinishResponse,
  DeskHintResponse,
  DeskLogItem,
  DeskSessionState,
  DeskSheetItem,
  DeskSubject,
  DeskTrustedCameraItem,
  DeskVerificationResult,
  DeskWeekendDrillResponse,
  DeskYesterdayReviewItem,
  DeskYesterdayReviewResponse,
  Mistake,
} from '../api'
import { useAuth } from '../auth'
import DeskParentWeeklyCard from '../components/DeskParentWeeklyCard'
import DeskWebEveningPlanCard from '../components/DeskWebEveningPlanCard'
import DeskWebFinishSummaryCard from '../components/DeskWebFinishSummaryCard'
import DeskWebLiveView, { WebCropBox } from '../components/DeskWebLiveView'
import DeskWebMicroBoard from '../components/DeskWebMicroBoard'
import DeskWebSheetMapModal from '../components/DeskWebSheetMapModal'
import DeskWebTranslatePanel, {
  DeskLastCheckSummary,
} from '../components/DeskWebTranslatePanel'
import MathText from '../components/MathText'
import QrCodeSvg from '../components/QrCodeSvg'
import {
  getWebTtsEnabled,
  isWebSpeechSupported,
  setWebTtsEnabled,
  speakDeskText,
  stopDeskSpeech,
  subscribeWebTts,
} from '../lib/deskSpeech'

type FocusBox = { x1: number; y1: number; x2: number; y2: number }

const LAST_CHECK_STORAGE_PREFIX = 'edu.desk.lastCheck.v1:'
const TODAY_CHECKS_STORAGE_PREFIX = 'edu.desk.todayChecks.v1:'
const LAST_CHECK_MAX_AGE_MS = 12 * 3600 * 1000

function getLocalDateKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function isValidCheckSummary(parsed: unknown): parsed is DeskLastCheckSummary {
  if (!parsed || typeof parsed !== 'object') return false
  const p = parsed as Partial<DeskLastCheckSummary>
  const now = Date.now()
  return (
    typeof p.ts === 'number' &&
    now - p.ts >= -60_000 &&
    now - p.ts <= LAST_CHECK_MAX_AGE_MS &&
    getLocalDateKey(new Date(p.ts)) === getLocalDateKey(new Date(now)) &&
    typeof p.subject === 'string' &&
    typeof p.correct === 'number' &&
    typeof p.incorrect === 'number' &&
    typeof p.partial === 'number' &&
    typeof p.total === 'number' &&
    Array.isArray(p.wrongRefs)
  )
}

function loadTodayCheckSummaries(userId?: number | string | null): DeskLastCheckSummary[] {
  if (!userId) return []
  const today = getLocalDateKey()
  try {
    const rawList = window.localStorage.getItem(`${TODAY_CHECKS_STORAGE_PREFIX}u${userId}`)
    if (rawList) {
      const parsed = JSON.parse(rawList)
      if (parsed && parsed.date === today && Array.isArray(parsed.items)) {
        const valid = parsed.items.filter(isValidCheckSummary).slice(0, 10)
        if (valid.length > 0) return valid
      }
    }
    const rawLegacy = window.localStorage.getItem(`${LAST_CHECK_STORAGE_PREFIX}u${userId}`)
    if (rawLegacy) {
      const parsed = JSON.parse(rawLegacy)
      if (isValidCheckSummary(parsed)) return [parsed]
    }
    return []
  } catch {
    return []
  }
}

function saveTodayCheckSummaries(
  userId: number | string | null | undefined,
  items: DeskLastCheckSummary[]
) {
  if (!userId) return
  try {
    const trimmed = items.slice(0, 10)
    window.localStorage.setItem(
      `${TODAY_CHECKS_STORAGE_PREFIX}u${userId}`,
      JSON.stringify({ date: getLocalDateKey(), items: trimmed })
    )
    if (trimmed[0]) {
      window.localStorage.setItem(`${LAST_CHECK_STORAGE_PREFIX}u${userId}`, JSON.stringify(trimmed[0]))
    }
  } catch {
    /* ignore storage errors */
  }
}

function parseUnmasteredBySubject(
  st?: { by_subject?: Array<{ subject?: string; n?: number; mastered_n?: number }> } | null
): Array<{ subject: string; open: number }> {
  if (!st || !Array.isArray(st.by_subject)) return []
  return st.by_subject
    .map((row) => {
      const subj = String(row?.subject || '').trim()
      const total = Number(row?.n || 0)
      const mastered = Number(row?.mastered_n || 0)
      return { subject: subj, open: Math.max(0, total - mastered) }
    })
    .filter((r) => Boolean(r.subject) && r.open > 0)
    .sort((a, b) => b.open - a.open)
}
type WebCleanCropPreset = 'compact' | 'standard' | 'tall'

const WEB_CLEAN_CROP_PRESETS: Record<
  WebCleanCropPreset,
  { label: string; w: number; h: number }
> = {
  compact: { label: '紧凑', w: 0.76, h: 0.28 },
  standard: { label: '标准', w: 0.9, h: 0.44 },
  tall: { label: '大题含图', w: 0.96, h: 0.62 },
}

function computeWebCleanCropBox(
  center: { x: number; y: number },
  preset: WebCleanCropPreset
): [number, number, number, number] {
  const { w, h } = WEB_CLEAN_CROP_PRESETS[preset]
  let x1 = Math.max(0, Math.min(1 - w, center.x - w / 2))
  let y1 = Math.max(0, Math.min(1 - h, center.y - h / 2))
  const x2 = Math.min(1, x1 + w)
  const y2 = Math.min(1, y1 + h)
  x1 = Math.max(0, x2 - w)
  y1 = Math.max(0, y2 - h)
  return [
    Number(x1.toFixed(4)),
    Number(y1.toFixed(4)),
    Number(x2.toFixed(4)),
    Number(y2.toFixed(4)),
  ]
}

const WEB_EXPOSURE_LABELS: Record<DeskCameraExposure, string> = {
  anti_glare: '🌑 抗反光',
  standard: '☀️ 标准',
  bright: '🔆 提亮',
}

function nextWebExposure(cur?: DeskCameraExposure): DeskCameraExposure {
  if (cur === 'anti_glare') return 'bright'
  if (cur === 'bright') return 'standard'
  return 'anti_glare'
}

function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('read_failed'))
    reader.readAsDataURL(file)
  })
}

export default function Desk() {
  const { user } = useAuth()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const consumedRedoQueryRef = useRef<string | null>(null)
  const [config, setConfig] = useState<DeskConfig | null>(null)
  const [session, setSession] = useState<DeskSessionState | null>(null)
  const [logs, setLogs] = useState<DeskLogItem[]>([])
  const [stats, setStats] = useState<DeskExperimentStats | null>(null)
  const [showStats, setShowStats] = useState(false)
  const [yesterdayReview, setYesterdayReview] = useState<DeskYesterdayReviewResponse | null>(null)
  const [reviewBusyId, setReviewBusyId] = useState<number | null>(null)
  const [errorbookBusyId, setErrorbookBusyId] = useState<number | null>(null)
  const [historySubject, setHistorySubject] = useState<'all' | DeskSubject>('all')
  const [weekendDrill, setWeekendDrill] = useState<DeskWeekendDrillResponse | null>(null)
  const [weekendDrillBusy, setWeekendDrillBusy] = useState(false)
  const [revealedDrillIdx, setRevealedDrillIdx] = useState<Record<number, boolean>>({})
  const [ttsEnabled, setTtsEnabled] = useState<boolean>(() => getWebTtsEnabled())
  const [error, setError] = useState<string | null>(null)

  // 开题表单状态
  const [experimentMode, setExperimentMode] = useState<'A_timer' | 'B_vision'>('A_timer')
  const [subject, setSubject] = useState<DeskSubject>('数学')
  const [sleepGuard, setSleepGuard] = useState(true)
  const [problemLabel, setProblemLabel] = useState('')
  const [preset, setPreset] = useState<'standard' | 'challenge'>('standard')

  // 副屏运行视图状态
  const [showClock, setShowClock] = useState(false)
  const [localElapsed, setLocalElapsed] = useState(0)
  const [activeHint, setActiveHint] = useState<DeskHintResponse | null>(null)
  const [hintLoading, setHintLoading] = useState(false)
  const [verifyLoading, setVerifyLoading] = useState(false)
  const [activeVerification, setActiveVerification] = useState<DeskVerificationResult | null>(null)
  const [dismissedVerifyTs, setDismissedVerifyTs] = useState<number | null>(null)
  const [retryPresolveBusy, setRetryPresolveBusy] = useState(false)
  const [showCleanOverlay, setShowCleanOverlay] = useState(false)
  const [showDraftHintOverlay, setShowDraftHintOverlay] = useState(false)
  const [showSlipDraftOverlay, setShowSlipDraftOverlay] = useState(false)
  const [showExtractPreview, setShowExtractPreview] = useState(false)
  const [showHwGuide, setShowHwGuide] = useState(false)
  const [standaloneTranslateOpen, setStandaloneTranslateOpen] = useState(false)
  const [standaloneInitialVocab, setStandaloneInitialVocab] = useState(false)
  const [standaloneRestoreLatestCheck, setStandaloneRestoreLatestCheck] = useState(false)
  const [showAdvancedStart, setShowAdvancedStart] = useState(false)
  const [openMistakeTotal, setOpenMistakeTotal] = useState(0)
  const [recentMistakes, setRecentMistakes] = useState<Mistake[]>([])
  const [unmasteredBySubject, setUnmasteredBySubject] = useState<Array<{ subject: string; open: number }>>([])
  const [focusMistakeSubject, setFocusMistakeSubject] = useState<string>('')
  const [dueVocabCount, setDueVocabCount] = useState(0)
  const [expandedFocusMistakeId, setExpandedFocusMistakeId] = useState<number | null>(null)
  const [focusMistakeBusyId, setFocusMistakeBusyId] = useState<number | null>(null)
  const [practiceBusyId, setPracticeBusyId] = useState<number | null>(null)
  const practiceBusyRef = useRef(false)
  const [todayCheckSummaries, setTodayCheckSummaries] = useState<DeskLastCheckSummary[]>([])
  const focusRefreshGenRef = useRef(0)
  const focusSubjectRef = useRef('')
  focusSubjectRef.current = focusMistakeSubject
  const [copiedHwCmd, setCopiedHwCmd] = useState(false)
  const [sheetModalOpen, setSheetModalOpen] = useState(false)
  const [sheetBusy, setSheetBusy] = useState(false)
  const [eveningPlan, setEveningPlan] = useState<DeskEveningPlan | null>(null)
  const [eveningPacing, setEveningPacing] = useState<DeskEveningPacing | null>(null)
  const [planBusy, setPlanBusy] = useState(false)
  const [photoPlanBusy, setPhotoPlanBusy] = useState(false)
  const [trustedCameras, setTrustedCameras] = useState<DeskTrustedCameraItem[]>([])
  const [revokingCamId, setRevokingCamId] = useState<number | null>(null)
  const [lastFinishSummary, setLastFinishSummary] = useState<DeskFinishResponse | null>(null)
  const [startingNext, setStartingNext] = useState(false)

  // “看错了”局部框选纠偏 & 笔迹澄清回复
  const [showCorrection, setShowCorrection] = useState(false)
  const [focusBox, setFocusBox] = useState<FocusBox | null>(null)
  const [correctionNote, setCorrectionNote] = useState('')
  const [clarifyReply, setClarifyReply] = useState('')

  // 体面止损弹窗
  const [showParkModal, setShowParkModal] = useState(false)
  const [parkKnown, setParkKnown] = useState('')
  const [parkStuck, setParkStuck] = useState('')
  const [saveToMistakes, setSaveToMistakes] = useState(true)

  const [copiedPair, setCopiedPair] = useState(false)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)
  const [sseDegraded, setSseDegraded] = useState(false)
  const [subQuestionFocus, setSubQuestionFocus] = useState<'' | '第(1)问' | '第(2)问' | '第(3)问'>('')
  const [remoteShutterBusy, setRemoteShutterBusy] = useState(false)
  const [rotateCleanBusy, setRotateCleanBusy] = useState(false)
  const [cropCleanBusy, setCropCleanBusy] = useState(false)
  const [cleanCropCenter, setCleanCropCenter] = useState<{ x: number; y: number } | null>(null)
  const [cleanCropPreset, setCleanCropPreset] = useState<WebCleanCropPreset>('standard')
  const [openingSession, setOpeningSession] = useState(false)
  const [startingProblem, setStartingProblem] = useState(false)
  const [refreshingPair, setRefreshingPair] = useState(false)

  const reqSeqRef = useRef(0)
  const openingSessionRef = useRef(false)
  const startingProblemRef = useRef(false)
  const refreshingPairRef = useRef(false)
  const sheetScanSeqRef = useRef(0)
  const hintShownAtRef = useRef(0)
  const wakeLockRef = useRef<any>(null)
  const inviteAutoHideRef = useRef<number | null>(null)
  const draftFileInputRef = useRef<HTMLInputElement | null>(null)
  const cleanFileInputRef = useRef<HTMLInputElement | null>(null)
  const sheetFileInputRef = useRef<HTMLInputElement | null>(null)
  const subjectRef = useRef<DeskSubject>(subject)
  subjectRef.current = subject

  const isStudent = user?.role === 'student'

  const refreshFocusData = useCallback(async (subjOverride?: string) => {
    const targetSubj = subjOverride !== undefined ? subjOverride : focusSubjectRef.current
    const reqGen = ++focusRefreshGenRef.current
    try {
      const [mkRes, mkStats, vcRes] = await Promise.all([
        api.listMistakesPaged
          ? api
              .listMistakesPaged({
                mastered: 0,
                subject: targetSubj || undefined,
                limit: 3,
              })
              .catch(() => null)
          : Promise.resolve(null),
        api.mistakeStats ? api.mistakeStats().catch(() => null) : Promise.resolve(null),
        api.listDeskVocab ? api.listDeskVocab('due', 1).catch(() => null) : Promise.resolve(null),
      ])
      if (reqGen !== focusRefreshGenRef.current) return
      const subjList = parseUnmasteredBySubject(mkStats)
      if (mkStats) {
        setUnmasteredBySubject(subjList)
      }
      if (mkRes && Array.isArray(mkRes.items)) {
        setRecentMistakes(mkRes.items.slice(0, 3))
        if (!targetSubj) {
          setOpenMistakeTotal(typeof mkRes.total === 'number' ? mkRes.total : mkRes.items.length)
        } else if (mkStats) {
          setOpenMistakeTotal(subjList.reduce((acc, r) => acc + r.open, 0))
        }
      }
      if (vcRes) {
        setDueVocabCount(Number(vcRes.due_count ?? vcRes.active_count ?? 0))
      }
    } catch {
      /* ignore focus refresh errors */
    }
  }, [])

  useEffect(() => {
    setTodayCheckSummaries(loadTodayCheckSummaries(user?.id))
  }, [user?.id])

  const handleCheckCompleted = useCallback(
    (summary: DeskLastCheckSummary) => {
      const todayKey = getLocalDateKey()
      setTodayCheckSummaries((prev) => {
        const sameDayPrev = prev.filter((s) => getLocalDateKey(new Date(s.ts)) === todayKey)
        const next = [summary, ...sameDayPrev].slice(0, 10)
        saveTodayCheckSummaries(user?.id, next)
        return next
      })
    },
    [user?.id]
  )

  const handlePracticeMistakeDirect = async (mistakeId: number) => {
    if (practiceBusyRef.current) return
    practiceBusyRef.current = true
    setPracticeBusyId(mistakeId)
    setError(null)
    try {
      const created = await api.generatePractice(mistakeId, 3)
      setStatusNotice('🏋️ 已生成 3 道同款变式题，正在前往巩固训练…')
      window.setTimeout(() => setStatusNotice(null), 2600)
      navigate(created?.id ? `/practice?set=${created.id}` : '/practice')
    } catch (e: any) {
      setError(e?.message || '生成同款变式题失败，请稍后重试')
    } finally {
      practiceBusyRef.current = false
      setPracticeBusyId(null)
    }
  }

  const handleMarkFocusMistakeMastered = async (m: Mistake) => {
    if (focusMistakeBusyId !== null || startingProblemRef.current) return
    setFocusMistakeBusyId(m.id)
    setError(null)
    try {
      await api.updateMistake(m.id, { mastered: 1 })
      setRecentMistakes((prev) => prev.filter((item) => item.id !== m.id))
      setOpenMistakeTotal((prev) => Math.max(0, prev - 1))
      setExpandedFocusMistakeId((cur) => (cur === m.id ? null : cur))
      setStatusNotice(`✅ 已攻克并标记掌握：${m.knowledge_point || m.subject || `错题 #${m.id}`}`)
      window.setTimeout(() => setStatusNotice(null), 2800)
      void refreshFocusData()
    } catch (e: any) {
      setError(e?.message || '标记掌握失败，请重试')
    } finally {
      setFocusMistakeBusyId(null)
    }
  }

  const handleRedoMistakeDirect = async (mistakeId: number, subj?: string) => {
    if (focusMistakeBusyId !== null || startingProblemRef.current) return
    setFocusMistakeBusyId(mistakeId)
    startingProblemRef.current = true
    setStartingProblem(true)
    setError(null)
    try {
      const targetSub: DeskSubject =
        subj && ['科学', '物理', '化学', '生物'].includes(subj) ? '科学' : '数学'
      let current = session
      if (!current || current.ended) {
        current = await api.createDeskSession({
          experiment_mode: experimentMode,
          sleep_guard_enabled: sleepGuard,
          sleep_guard_hour: 22,
          default_subject: targetSub,
        })
      }
      const st = await api.startDeskProblemFromMistake(current.session_id, {
        mistake_id: mistakeId,
        redo_mode: 'fading_1',
        preset,
      })
      setSession(st)
      setStandaloneTranslateOpen(false)
      setStandaloneRestoreLatestCheck(false)
      setExpandedFocusMistakeId(null)
      resetProblemScopedUi()
      setStatusNotice('🔁 已载入本题上灯杆重做（最多 1 条线索 · 独立写出第一步）')
      window.setTimeout(() => setStatusNotice(null), 3200)
    } catch (e: any) {
      setError(e?.message || '启动错题重做失败，请稍后重试')
    } finally {
      startingProblemRef.current = false
      setStartingProblem(false)
      setFocusMistakeBusyId(null)
    }
  }

  const loadHistory = useCallback(async () => {
    try {
      const [items, st, yr] = await Promise.all([
        api.listDeskLogs(14),
        api.getDeskStats(14),
        api.getDeskYesterdayReview ? api.getDeskYesterdayReview(5, 14).catch(() => null) : Promise.resolve(null),
      ])
      setLogs(items)
      setStats(st)
      if (yr) setYesterdayReview(yr)
    } catch {
      /* ignore */
    }
  }, [])

  // 初始化: 加载模型配置 + 自动续接活跃会话 (刷新/切页回来免重新扫码) + 最近 14 天实验记录 + 昨晚微复盘
  useEffect(() => {
    if (!isStudent) return
    let active = true
    void (async () => {
      try {
        const [cfg, activeRes, recent, st, yr, ep, tc, mkRes, mkStats, vcRes] = await Promise.all([
          api.getDeskConfig(),
          api.getActiveDeskSession().catch(() => ({ session: null })),
          api.listDeskLogs(14),
          api.getDeskStats(14).catch(() => null),
          api.getDeskYesterdayReview ? api.getDeskYesterdayReview(5, 14).catch(() => null) : Promise.resolve(null),
          api.getDeskEveningPlan ? api.getDeskEveningPlan().catch(() => null) : Promise.resolve(null),
          api.listDeskTrustedCameras ? api.listDeskTrustedCameras().catch(() => []) : Promise.resolve([]),
          api.listMistakesPaged
            ? api.listMistakesPaged({ mastered: 0, limit: 3 }).catch(() => null)
            : Promise.resolve(null),
          api.mistakeStats ? api.mistakeStats().catch(() => null) : Promise.resolve(null),
          api.listDeskVocab ? api.listDeskVocab('due', 1).catch(() => null) : Promise.resolve(null),
        ])
        if (!active) return
        setConfig(cfg)
        let resolvedSession: DeskSessionState | null =
          activeRes?.session && !activeRes.session.ended ? activeRes.session : null
        if (resolvedSession) {
          setSession(resolvedSession)
        }
        setLogs(recent)
        setStats(st)
        if (yr) setYesterdayReview(yr)
        if (ep) {
          setEveningPlan(ep.plan || null)
          setEveningPacing(ep.pacing || null)
        }
        if (Array.isArray(tc)) setTrustedCameras(tc)
        if (mkStats) {
          setUnmasteredBySubject(parseUnmasteredBySubject(mkStats))
        }
        if (mkRes && Array.isArray(mkRes.items)) {
          setOpenMistakeTotal(Number(mkRes.total ?? mkRes.items.length))
          setRecentMistakes(mkRes.items.slice(0, 3))
        }
        if (vcRes) {
          setDueVocabCount(Number(vcRes.due_count ?? vcRes.active_count ?? 0))
        }

        // 支持从首页一键深链 ?panel=vocab 或 ?panel=translate 直达伴读生词本/实时翻译（消费后清除 query 避免关掉再弹出）
        const panelParam = searchParams.get('panel')
        if (panelParam === 'vocab' || panelParam === 'translate') {
          setStandaloneTranslateOpen(true)
          if (panelParam === 'vocab') setStandaloneInitialVocab(true)
          const nextParams = new URLSearchParams(searchParams)
          nextParams.delete('panel')
          setSearchParams(nextParams, { replace: true })
        }

        // 支持从错题本一键深链 ?redo_mistake=<id>&redo_mode=fading_1|solo_0 自动上灯杆重做
        const redoParamRaw = searchParams.get('redo_mistake')
        const redoMistakeId = redoParamRaw ? Number.parseInt(redoParamRaw, 10) : 0
        const redoModeParam = searchParams.get('redo_mode') === 'solo_0' ? 'solo_0' : 'fading_1'
        const redoQueryKey = `${redoMistakeId}|${redoModeParam}`
        if (
          Number.isFinite(redoMistakeId) &&
          redoMistakeId > 0 &&
          consumedRedoQueryRef.current !== redoQueryKey &&
          !startingProblemRef.current
        ) {
          consumedRedoQueryRef.current = redoQueryKey
          startingProblemRef.current = true
          setStartingProblem(true)
          try {
            let targetSess = resolvedSession
            if (!targetSess || targetSess.ended) {
              targetSess = await api.createDeskSession({
                experiment_mode: experimentMode,
                sleep_guard_enabled: sleepGuard,
                sleep_guard_hour: 22,
                default_subject: subjectRef.current,
              })
            }
            const redoSt = await api.startDeskProblemFromMistake(targetSess.session_id, {
              mistake_id: redoMistakeId,
              redo_mode: redoModeParam,
              preset,
            })
            if (active) {
              setSession(redoSt)
              resetProblemScopedUi()
              setSearchParams({}, { replace: true })
              setStatusNotice(
                redoModeParam === 'solo_0'
                  ? '🏆 已从错题本载入零提示挑战（写完自动标掌握）'
                  : '🔁 已从错题本载入本题（最多 1 条线索 · 盖住旧稿独立写第一步）'
              )
              window.setTimeout(() => setStatusNotice(null), 3600)
            }
          } catch (redoErr: any) {
            consumedRedoQueryRef.current = null
            if (active) setError(redoErr?.message || '自动载入错题重做失败，请稍后重试')
          } finally {
            startingProblemRef.current = false
            if (active) setStartingProblem(false)
          }
        }
      } catch (e: any) {
        if (active) setError(e?.message || '初始化失败')
      }
    })()
    return () => {
      active = false
    }
  }, [isStudent])

  // 组件卸载时停止浏览器朗读，并与翻译/核对面板的播报开关保持双向同步
  useEffect(() => {
    const unsub = subscribeWebTts((enabled) => setTtsEnabled(enabled))
    return () => {
      unsub()
      stopDeskSpeech()
    }
  }, [])

  // iPad 做题期间自动保持防息屏常亮 (Screen Wake Lock), 带 cancelled 守卫消除异步释放竞态
  useEffect(() => {
    let cancelled = false
    const shouldHold = Boolean(session && !session.ended && !session.paused && session.problem)
    const release = () => {
      if (wakeLockRef.current) {
        void wakeLockRef.current.release?.().catch(() => {})
        wakeLockRef.current = null
      }
    }
    const acquire = async () => {
      const wl = (navigator as any)?.wakeLock
      if (!wl?.request || document.visibilityState !== 'visible' || cancelled) return
      try {
        const sentinel = await wl.request('screen')
        if (cancelled || !shouldHold) {
          void sentinel.release?.().catch(() => {})
          return
        }
        if (wakeLockRef.current && wakeLockRef.current !== sentinel) {
          void wakeLockRef.current.release?.().catch(() => {})
        }
        wakeLockRef.current = sentinel
      } catch {
        /* 浏览器不支持或低电量模式时静默跳过 */
      }
    }
    if (shouldHold) {
      void acquire()
    } else {
      release()
    }
    const onVisible = () => {
      if (!cancelled && shouldHold && document.visibilityState === 'visible') {
        void acquire()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', onVisible)
      release()
    }
  }, [session?.session_id, session?.ended, session?.paused, session?.problem?.problem_id])

  // 建立 SSE 实时同步 + 断线自动降级轮询兜底
  useEffect(() => {
    if (!session?.session_id || session.ended) return
    if (typeof EventSource === 'undefined') return
    const es = new EventSource(`/api/desk/sessions/${session.session_id}/stream`, {
      withCredentials: true,
    })
    es.onopen = () => setSseDegraded(false)
    es.onerror = () => setSseDegraded(true)
    es.onmessage = (ev) => {
      try {
        const payload = JSON.parse(ev.data)
        if (payload?.state) {
          setSession(payload.state)
          if (payload.type === 'progress_detected' || payload.type === 'draft_stroke') {
            // 至少留出 12 秒静读窗口, 避免提示刚弹出就被后台自动帧清掉
            if (Date.now() - hintShownAtRef.current >= 12000) {
              setActiveHint(null)
              setShowCleanOverlay(false)
              setShowCorrection(false)
            }
          }
          if (payload.type === 'camera_paired') {
            setStatusNotice('iPhone 观察端已连接')
            window.setTimeout(() => setStatusNotice(null), 3000)
            if (api.listDeskTrustedCameras) {
              void api
                .listDeskTrustedCameras()
                .then((list) => {
                  if (Array.isArray(list)) setTrustedCameras(list)
                })
                .catch(() => {})
            }
          }
          if (payload.type === 'clean_frame_locked') {
            setStatusNotice('✓ 头顶 iPhone 已定格干净原题，正在后台识题预解')
            window.setTimeout(() => setStatusNotice(null), 3000)
          }
          if (payload.type === 'sheet_frame_locked') {
            const seq = ++sheetScanSeqRef.current
            setSheetBusy(true)
            setStatusNotice('📑 已拍下整页作业，正在自动切分题号…')
            void api
              .scanDeskSheet(session.session_id, { subject: subjectRef.current })
              .then((res) => {
                if (seq !== sheetScanSeqRef.current) return
                if (res?.state) setSession(res.state)
                if (res?.plan !== undefined) setEveningPlan(res.plan)
                if (res?.pacing) setEveningPacing(res.pacing)
                setSheetModalOpen(true)
                setStatusNotice(`✓ 自动切出 ${res?.sheet_items?.length || 0} 道题，点一下即可开题`)
                window.setTimeout(() => setStatusNotice(null), 3500)
              })
              .catch(() => {
                if (seq !== sheetScanSeqRef.current) return
                setSheetModalOpen(true)
                setStatusNotice('整页图已就绪，可点开手动框选任意题目')
                window.setTimeout(() => setStatusNotice(null), 3500)
              })
              .finally(() => {
                if (seq === sheetScanSeqRef.current) setSheetBusy(false)
              })
          }
        }
      } catch {
        /* ignore malformed event */
      }
    }
    return () => {
      es.close()
    }
  }, [session?.session_id, session?.ended])

  // SSE 异常时每 6 秒降级轮询一次状态, 保障局域网波动不断步
  useEffect(() => {
    if (!sseDegraded || !session?.session_id || session.ended) return
    const sid = session.session_id
    const id = window.setInterval(() => {
      void api.getDeskSession(sid).then(setSession).catch(() => {})
    }, 6000)
    return () => window.clearInterval(id)
  }, [sseDegraded, session?.session_id, session?.ended])

  // 本地平滑时钟 + 定时向后端同步 idle_tick (驱动 A_timer 与 22:00 睡眠守护)
  useEffect(() => {
    if (!session?.problem) {
      setLocalElapsed(0)
      return
    }
    setLocalElapsed(session.problem.elapsed_sec)
  }, [session?.problem?.problem_id, session?.problem?.elapsed_sec])

  useEffect(() => {
    if (!session?.problem || session.paused || session.occluded || session.ended) return
    const id = window.setInterval(() => {
      setLocalElapsed((prev) => prev + 1)
    }, 1000)
    return () => window.clearInterval(id)
  }, [session?.problem?.problem_id, session?.paused, session?.occluded, session?.ended])

  useEffect(() => {
    if (!session?.session_id || !session.problem || session.paused || session.occluded || session.ended) return
    const sid = session.session_id
    const tickId = window.setInterval(() => {
      void api
        .postDeskObservation(sid, 'idle_tick')
        .then((res) => {
          if (res?.state) setSession(res.state)
        })
        .catch(() => {})
    }, 15000)
    return () => window.clearInterval(tickId)
  }, [session?.session_id, session?.problem?.problem_id, session?.paused, session?.occluded, session?.ended])

  // 20 秒无视微光邀请 -> 自动退回安静陪练态
  useEffect(() => {
    if (inviteAutoHideRef.current) {
      window.clearTimeout(inviteAutoHideRef.current)
      inviteAutoHideRef.current = null
    }
    const kind = session?.problem?.pending_invite?.kind
    if (session?.session_id && (kind === 'hint_invite' || kind === 'copy_slip')) {
      const sid = session.session_id
      inviteAutoHideRef.current = window.setTimeout(() => {
        void api
          .dismissDeskInvite(sid)
          .then((st) => setSession(st))
          .catch(() => {})
      }, 20000)
    }
    return () => {
      if (inviteAutoHideRef.current) window.clearTimeout(inviteAutoHideRef.current)
    }
  }, [session?.session_id, session?.problem?.pending_invite?.created_at, session?.problem?.pending_invite?.kind])

  // 离开页面自动暂停, 保护计时准确并清空临时待处理帧
  useEffect(() => {
    if (!session?.session_id || !session.problem || session.paused || session.ended) return
    const sid = session.session_id
    const onHidden = () => {
      if (document.visibilityState === 'hidden') {
        void api.pauseDeskSession(sid, true).then(setSession).catch(() => {})
      }
    }
    document.addEventListener('visibilitychange', onHidden)
    return () => document.removeEventListener('visibilitychange', onHidden)
  }, [session?.session_id, session?.problem?.problem_id, session?.paused, session?.ended])

  const pairUrl = useMemo(() => {
    if (!session?.pair_code) return ''
    return `${window.location.origin}/desk/camera?code=${session.pair_code}`
  }, [session?.pair_code])

  const hwBridgeCmd = useMemo(() => {
    const origin =
      typeof window !== 'undefined' ? window.location.origin : 'https://edu.executor.life'
    const code = session?.pair_code || '<6位配对码>'
    const sq = (v: string) => `'${v.replace(/'/g, "'\\''")}'`
    return `python3 backend/desk_cam_bridge.py --server ${sq(origin)} --source usb:0 --code ${sq(code)} --lan-host 0.0.0.0 --lan-port 8765`
  }, [session?.pair_code])

  const handleCopyHwCmd = async () => {
    try {
      await navigator.clipboard.writeText(hwBridgeCmd)
      setCopiedHwCmd(true)
      window.setTimeout(() => setCopiedHwCmd(false), 2000)
    } catch {
      /* ignore */
    }
  }

  const handleOpenSession = async () => {
    if (openingSessionRef.current) return
    openingSessionRef.current = true
    setOpeningSession(true)
    setError(null)
    try {
      const st = await api.createDeskSession({
        experiment_mode: experimentMode,
        sleep_guard_enabled: sleepGuard,
        sleep_guard_hour: 22,
        default_subject: subject,
      })
      setSession(st)
      setActiveHint(null)
      setActiveVerification(null)
      setShowCleanOverlay(false)
      setShowCorrection(false)
    } catch (e: any) {
      setError(e?.message || '无法开启伴学会话')
    } finally {
      openingSessionRef.current = false
      setOpeningSession(false)
    }
  }

  const handleRefreshPairCode = async () => {
    if (!session?.session_id || refreshingPairRef.current) return
    const sid = session.session_id
    refreshingPairRef.current = true
    setRefreshingPair(true)
    setError(null)
    try {
      const st = await api.refreshDeskPairCode(sid)
      setSession((prev) => (!prev || prev.session_id === sid ? st : prev))
    } catch (e: any) {
      setError(e?.message || '刷新配对码失败')
    } finally {
      refreshingPairRef.current = false
      setRefreshingPair(false)
    }
  }

  const handleEndSession = async () => {
    if (!session?.session_id) return
    reqSeqRef.current += 1
    try {
      await api.endDeskSession(session.session_id)
      setSession(null)
      setActiveHint(null)
      setActiveVerification(null)
      setShowCleanOverlay(false)
      setShowExtractPreview(false)
      setShowCorrection(false)
      setStatusNotice('今晚伴学已结束，内存图片已清空，摄像头将自动停止')
      window.setTimeout(() => setStatusNotice(null), 4000)
    } catch (e: any) {
      setError(e?.message || '结束会话失败')
    }
  }

  const handleStartProblem = async () => {
    if (startingProblemRef.current) return
    startingProblemRef.current = true
    setStartingProblem(true)
    setError(null)
    try {
      let current = session
      if (!current || current.ended) {
        current = await api.createDeskSession({
          experiment_mode: experimentMode,
          sleep_guard_enabled: sleepGuard,
          sleep_guard_hour: 22,
          default_subject: subject,
        })
      }
      const st = await api.startDeskProblem(current.session_id, {
        label: problemLabel.trim() || undefined,
        preset,
        subject,
      })
      setSession(st)
      setProblemLabel('')
      setActiveHint(null)
      setActiveVerification(null)
      setShowCleanOverlay(false)
      setShowExtractPreview(false)
      setShowCorrection(false)
      setFocusBox(null)
      setCorrectionNote('')
      setClarifyReply('')
      setSubQuestionFocus('')
      setShowParkModal(false)
      reqSeqRef.current = 0
      if (
        !st.problem?.has_clean_frame &&
        st.camera_connected &&
        !st.paused &&
        (st.camera_last_seen_age_sec ?? 0) <= 45
      ) {
        void api
          .sendDeskCameraCommand(st.session_id, 'capture_clean')
          .then(() => {
            setStatusNotice('已开题，正自动让摄像头定格原题（请移开手约 2 秒）…')
            window.setTimeout(() => setStatusNotice(null), 3200)
          })
          .catch(() => {
            /* 自动定格失败时不展示假成功提示，用户可随时点远程拍原题 */
          })
      }
    } catch (e: any) {
      setError(e?.message || '开题失败')
    } finally {
      startingProblemRef.current = false
      setStartingProblem(false)
    }
  }

  const handleRemoteCameraCapture = async (
    action: 'capture_clean' | 'capture_draft' | 'capture_preview',
    cropRegion?: WebCropBox
  ) => {
    if (!session?.session_id || remoteShutterBusy) return
    setError(null)
    setRemoteShutterBusy(true)
    try {
      if (cropRegion) {
        await api.sendDeskCameraCommand(session.session_id, action, { cropRegion })
      } else {
        await api.sendDeskCameraCommand(session.session_id, action)
      }
      setStatusNotice(
        action === 'capture_clean'
          ? cropRegion
            ? '✂️ 已通知摄像头高分抓拍并裁出框中单题，请移开手静止约 2 秒…'
            : '已通知摄像头拍摄干净原题，请移开手保持纸面静止约 2 秒…'
          : action === 'capture_preview'
            ? '正在让摄像头回传一张取景预览（约 2 秒）…'
            : '已通知摄像头同步最新草稿…'
      )
      window.setTimeout(() => setStatusNotice(null), 3500)
    } catch (e: any) {
      setError(e?.message || '远程快门指令发送失败')
    } finally {
      window.setTimeout(() => setRemoteShutterBusy(false), 2000)
    }
  }

  const handleRetryPresolve = async () => {
    if (
      !session?.session_id ||
      !session.problem?.has_clean_frame ||
      session.paused ||
      retryPresolveBusy
    ) {
      return
    }
    setRetryPresolveBusy(true)
    setError(null)
    try {
      const res = await api.retryDeskPresolve(session.session_id)
      if (res?.state) setSession(res.state)
      setStatusNotice('🔄 已复用当前原题图重新识题预解（无需重拍）…')
      window.setTimeout(() => setStatusNotice(null), 3200)
    } catch (e: any) {
      setError(e?.message || '重新识题失败，可稍后再试或重拍原题')
    } finally {
      setRetryPresolveBusy(false)
    }
  }

  const handleVerifySolution = async () => {
    if (!session?.session_id || !session.problem || verifyLoading) return
    setVerifyLoading(true)
    setError(null)
    try {
      const res = await api.verifyDeskSolution(session.session_id)
      setActiveVerification(res)
      setDismissedVerifyTs(null)
      const st = await api.getDeskSession(session.session_id).catch(() => null)
      if (st) setSession(st)
    } catch (e: any) {
      setError(e?.message || '核对解答失败，请确认已拍原题和草稿后再试')
    } finally {
      setVerifyLoading(false)
    }
  }

  const handleUpdateCameraSettings = async (
    patch: Partial<DeskCameraSettings>,
    triggerPreview = false
  ) => {
    if (!session?.session_id) return
    setError(null)
    try {
      const st = await api.updateDeskCameraSettings(session.session_id, {
        ...patch,
        trigger_preview: triggerPreview,
      })
      setSession(st)
      if (triggerPreview) {
        setStatusNotice('已调整摄像头构图，约 2 秒后刷新取景图…')
        window.setTimeout(() => setStatusNotice(null), 2800)
      }
    } catch (e: any) {
      setError(e?.message || '远程调整相机参数失败')
    }
  }

  const handleToggleTts = () => {
    setTtsEnabled((prev) => {
      const next = !prev
      setWebTtsEnabled(next)
      if (!next) {
        stopDeskSpeech()
      } else {
        // 在点击手势内立刻轻声播报确认，同时解锁 Safari/Chrome 异步回调语音权限
        speakDeskText('语音播报已开启')
      }
      return next
    })
  }

  const handleDismissSlipAlert = async () => {
    if (!session?.session_id) return
    try {
      const st = await api.dismissDeskSlipAlert(session.session_id)
      setSession(st)
      setShowSlipDraftOverlay(false)
    } catch (e: any) {
      setError(e?.message || '关闭提醒失败')
    }
  }

  const handleStartRedoFromMistake = async (
    item: DeskYesterdayReviewItem,
    redoMode: 'fading_1' | 'solo_0'
  ) => {
    if (reviewBusyId !== null) return
    setError(null)
    setReviewBusyId(item.id)
    try {
      let current = session
      if (!current || current.ended) {
        current = await api.createDeskSession({
          experiment_mode: experimentMode,
          sleep_guard_enabled: sleepGuard,
          sleep_guard_hour: 22,
          default_subject: item.subject || subject,
        })
      }
      const st = await api.startDeskProblemFromMistake(current.session_id, {
        ...(item.saved_mistake_id ? { mistake_id: item.saved_mistake_id } : {}),
        log_id: item.id,
        redo_mode: redoMode,
        preset,
      })
      setSession(st)
      setActiveHint(null)
      setActiveVerification(null)
      setShowCleanOverlay(false)
      setShowDraftHintOverlay(false)
      setShowSlipDraftOverlay(false)
      setShowCorrection(false)
      setStatusNotice(
        redoMode === 'solo_0' ? '🏆 已开启零提示独立挑战' : '已上灯杆重做，本题最多 1 条线索'
      )
      window.setTimeout(() => setStatusNotice(null), 3200)
    } catch (e: any) {
      setError(e?.message || '启动重做失败，请稍后重试')
    } finally {
      setReviewBusyId(null)
    }
  }

  const handleStartRedoFromErrorbook = async (
    item: DeskErrorbookSuggestion,
    redoMode: 'fading_1' | 'solo_0'
  ) => {
    if (errorbookBusyId !== null) return
    setError(null)
    setErrorbookBusyId(item.mistake_id)
    try {
      const targetSub: DeskSubject = item.subject === '科学' ? '科学' : '数学'
      let current = session
      if (!current || current.ended) {
        current = await api.createDeskSession({
          experiment_mode: experimentMode,
          sleep_guard_enabled: sleepGuard,
          sleep_guard_hour: 22,
          default_subject: targetSub,
        })
      }
      const st = await api.startDeskProblemFromMistake(current.session_id, {
        mistake_id: item.mistake_id,
        redo_mode: redoMode,
        preset,
      })
      setSession(st)
      resetProblemScopedUi()
      setStatusNotice(
        redoMode === 'solo_0'
          ? '🏆 已开启错题零提示挑战（做对自动标掌握）'
          : '已从错题本上灯杆重做，本题最多 1 条线索'
      )
      window.setTimeout(() => setStatusNotice(null), 3200)
    } catch (e: any) {
      setError(e?.message || '启动错题重做失败，请稍后重试')
    } finally {
      setErrorbookBusyId(null)
    }
  }

  const handleGenerateWeekendDrill = async () => {
    if (weekendDrillBusy) return
    setWeekendDrillBusy(true)
    setError(null)
    try {
      const res = await api.getDeskWeekendDrill(14, historySubject)
      setWeekendDrill(res)
      setRevealedDrillIdx({})
    } catch (e: any) {
      setError(e?.message || '生成周末微练卡失败，请稍后再试')
    } finally {
      setWeekendDrillBusy(false)
    }
  }

  const handleEnsureSessionForSheet = async (): Promise<DeskSessionState | null> => {
    if (session && !session.ended) return session
    try {
      const created = await api.createDeskSession({
        experiment_mode: experimentMode,
        sleep_guard_enabled: sleepGuard,
        sleep_guard_hour: 22,
        default_subject: subject,
      })
      setSession(created)
      return created
    } catch (e: any) {
      setError(e?.message || '无法开启伴学会话')
      return null
    }
  }

  const handleTriggerCaptureSheet = async () => {
    setError(null)
    const cur = await handleEnsureSessionForSheet()
    if (!cur) return
    if (cur.camera_connected && (cur.camera_last_seen_age_sec ?? 0) <= 45) {
      setRemoteShutterBusy(true)
      try {
        await api.sendDeskCameraCommand(cur.session_id, 'capture_sheet')
        setStatusNotice('📑 已通知摄像头拍摄整页作业，请移开手保持约 2 秒…')
        window.setTimeout(() => setStatusNotice(null), 3500)
      } catch (e: any) {
        setError(e?.message || '发送整页拍摄指令失败')
      } finally {
        window.setTimeout(() => setRemoteShutterBusy(false), 2000)
      }
      return
    }
    sheetFileInputRef.current?.click()
  }

  const resetProblemScopedUi = () => {
    setActiveHint(null)
    setActiveVerification(null)
    setDismissedVerifyTs(null)
    setShowCleanOverlay(false)
    setShowDraftHintOverlay(false)
    setShowSlipDraftOverlay(false)
    setShowExtractPreview(false)
    setCleanCropCenter(null)
    setShowCorrection(false)
    setFocusBox(null)
    setCorrectionNote('')
    setClarifyReply('')
    setShowParkModal(false)
  }

  const handleSheetFileSelected = async (file?: File) => {
    if (!file) return
    if (file.size > 12 * 1024 * 1024) {
      setError('整页图片超过 12MB，请压缩或重拍后再试')
      return
    }
    setError(null)
    const seq = ++sheetScanSeqRef.current
    setSheetBusy(true)
    try {
      const cur = await handleEnsureSessionForSheet()
      if (!cur) return
      const b64 = await fileToBase64(file)
      await api.uploadDeskSheetFrame(cur.session_id, b64)
      const res = await api.scanDeskSheet(cur.session_id, { subject })
      if (seq !== sheetScanSeqRef.current) return
      if (res?.state) setSession(res.state)
      if (res?.plan !== undefined) setEveningPlan(res.plan)
      if (res?.pacing) setEveningPacing(res.pacing)
      setSheetModalOpen(true)
      setStatusNotice(`✓ 自动切出 ${res?.sheet_items?.length || 0} 道题`)
      window.setTimeout(() => setStatusNotice(null), 3200)
    } catch (e: any) {
      if (seq === sheetScanSeqRef.current) {
        setError(e?.message || '整页识题失败，请重试或直接拍单题')
      }
    } finally {
      if (seq === sheetScanSeqRef.current) setSheetBusy(false)
    }
  }

  const handleRescanSheet = async () => {
    if (!session?.session_id || sheetBusy) return
    const seq = ++sheetScanSeqRef.current
    setSheetBusy(true)
    setError(null)
    try {
      const res = await api.scanDeskSheet(session.session_id, { subject })
      if (seq !== sheetScanSeqRef.current) return
      if (res?.state) setSession(res.state)
      if (res?.plan !== undefined) setEveningPlan(res.plan)
      if (res?.pacing) setEveningPacing(res.pacing)
      setStatusNotice(`✓ 重新切出 ${res?.sheet_items?.length || 0} 道题`)
      window.setTimeout(() => setStatusNotice(null), 2800)
    } catch (e: any) {
      if (seq === sheetScanSeqRef.current) setError(e?.message || '重新切题失败')
    } finally {
      if (seq === sheetScanSeqRef.current) setSheetBusy(false)
    }
  }

  const handleSelectSheetItem = async (item: DeskSheetItem) => {
    if (!session?.session_id || sheetBusy) return
    setSheetBusy(true)
    setError(null)
    try {
      const res = await api.selectDeskSheetProblem(session.session_id, {
        item_id: item.id,
        label: item.label,
        subject: item.subject || subject,
        kind: item.kind,
        bbox: item.sheet_bbox || null,
        preset: item.kind === 'hard' ? 'challenge' : preset,
        plan_item_id: item.id,
      })
      if (res?.state) setSession(res.state)
      setSheetModalOpen(false)
      resetProblemScopedUi()
      setStatusNotice(`已切到 ${item.label}，正后台预解原题…`)
      window.setTimeout(() => setStatusNotice(null), 3000)
    } catch (e: any) {
      setError(e?.message || '切换题目失败')
    } finally {
      setSheetBusy(false)
    }
  }

  const handleSelectCustomSheetBox = async (bbox: [number, number, number, number]) => {
    if (!session?.session_id || sheetBusy) return
    setSheetBusy(true)
    setError(null)
    try {
      const res = await api.selectDeskSheetProblem(session.session_id, {
        label: problemLabel.trim() || '框选题目',
        subject,
        bbox,
        preset,
      })
      if (res?.state) setSession(res.state)
      setSheetModalOpen(false)
      resetProblemScopedUi()
      setStatusNotice('已裁出框选题目，正后台预解原题…')
      window.setTimeout(() => setStatusNotice(null), 3000)
    } catch (e: any) {
      setError(e?.message || '框选开题失败')
    } finally {
      setSheetBusy(false)
    }
  }

  const handleReopenLastHint = () => {
    const list = session?.problem?.hints_given || []
    if (list.length === 0) return
    const last = list[list.length - 1]
    hintShownAtRef.current = Date.now()
    setActiveHint({
      action: 'ask_question',
      question: last.question,
      region: last.region || null,
      draft_region: last.draft_region || null,
      micro_board: last.micro_board || null,
      show_clean_diagram: Boolean(last.show_clean_diagram),
      hint_level: last.level,
      hints_used: list.length,
      max_hints: session?.problem?.max_hints || 2,
      source: last.source,
    })
    setShowCorrection(false)
    setShowDraftHintOverlay(false)
  }

  const handleRequestHint = async (opts?: {
    inlineDraftB64?: string
    studentNote?: string
    focusRegion?: FocusBox
    skipMicroCheck?: boolean
    forceHint?: boolean
    microCheckChoice?: string
    _autoRetried?: boolean
  }) => {
    if (!session?.problem || (hintLoading && !opts?._autoRetried)) return
    setError(null)
    setHintLoading(true)
    const seq = ++reqSeqRef.current
    try {
      const nextLevel = (session.problem.hints_used >= 1 ? 2 : 1) as 1 | 2
      const composedNote =
        opts?.studentNote || (subQuestionFocus ? `当前主要卡在${subQuestionFocus}` : undefined)
      const res = await api.requestDeskHint({
        session_id: session.session_id,
        problem_id: session.problem.problem_id,
        hint_level: nextLevel,
        request_seq: seq,
        draft_image_b64: opts?.inlineDraftB64,
        student_note: composedNote,
        focus_region: opts?.focusRegion,
        ...(opts?.skipMicroCheck ? { skip_micro_check: true } : {}),
        ...(opts?.forceHint ? { force_hint: true } : {}),
        ...(opts?.microCheckChoice ? { micro_check_choice: opts.microCheckChoice } : {}),
      })
      if (seq !== reqSeqRef.current) return
      if (res.action === 'stale_discarded') {
        if (!opts?._autoRetried) {
          await handleRequestHint({ ...opts, _autoRetried: true })
          return
        }
        setStatusNotice('检测到你刚落了新笔迹，旧提示已自动退场，需要时再轻点求助')
        window.setTimeout(() => setStatusNotice(null), 3000)
      } else {
        hintShownAtRef.current = Date.now()
        setActiveHint(res)
        setShowCleanOverlay(false)
        setShowDraftHintOverlay(false)
        setShowCorrection(false)
        setClarifyReply('')
        if (ttsEnabled) {
          const speakText =
            res.action === 'micro_check'
              ? res.micro_check?.prompt || res.question || ''
              : res.action === 'hold'
                ? '方向已经对了，最后一步留给你自己写完。'
                : res.question || ''
          if (speakText) speakDeskText(speakText)
        }
      }
      const st = await api.getDeskSession(session.session_id)
      if (seq === reqSeqRef.current) {
        setSession(st)
      }
    } catch (e: any) {
      if (seq === reqSeqRef.current) {
        const msg = String(e?.message || '')
        const isStale409 =
          e?.status === 409 &&
          (msg.includes('stale_discarded') || msg.includes('draft_or_problem_changed'))
        if (isStale409 && !opts?._autoRetried) {
          await handleRequestHint({ ...opts, _autoRetried: true })
          return
        }
        if (isStale409) {
          setStatusNotice('检测到你刚写了新步骤，旧提示已自动退场，需要时再轻点求助')
          window.setTimeout(() => setStatusNotice(null), 3200)
        } else {
          setError(msg || '获取提示失败，稍后再试')
        }
      }
    } finally {
      if (seq === reqSeqRef.current) {
        setHintLoading(false)
      }
    }
  }

  const handleMisread = async () => {
    if (!session?.session_id) return
    reqSeqRef.current += 1
    try {
      const st = await api.reportDeskMisread(session.session_id)
      setSession(st)
      setActiveHint(null)
      setShowCleanOverlay(false)
      setFocusBox(null)
      setCorrectionNote('')
      setShowCorrection(true)
      setStatusNotice('已撤回这条提示（不计入提示次数），可点选草稿位置重新看')
      window.setTimeout(() => setStatusNotice(null), 3500)
    } catch (e: any) {
      setError(e?.message || '撤回失败')
    }
  }

  const handleTapDraftForFocus = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const cx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    const cy = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))
    setFocusBox({
      x1: Math.max(0, cx - 0.24),
      y1: Math.max(0, cy - 0.14),
      x2: Math.min(1, cx + 0.24),
      y2: Math.min(1, cy + 0.14),
    })
  }

  const handleDismissInvite = async () => {
    if (!session?.session_id) return
    try {
      const st = await api.dismissDeskInvite(session.session_id)
      setSession(st)
    } catch {
      /* ignore */
    }
  }

  const handleTogglePause = async () => {
    if (!session?.session_id) return
    try {
      const st = await api.pauseDeskSession(session.session_id, !session.paused)
      setSession(st)
      if (!session.paused) {
        setActiveHint(null)
        setShowCleanOverlay(false)
        setShowCorrection(false)
      }
    } catch (e: any) {
      setError(e?.message || '切换暂停失败')
    }
  }

  const handleRotateCleanProblem = async (degrees: 90 | 270 = 90) => {
    if (!session?.session_id || !session.problem?.has_clean_frame || session.paused || rotateCleanBusy) {
      return
    }
    setRotateCleanBusy(true)
    setError(null)
    try {
      const res = await api.rotateDeskCleanFrame(session.session_id, degrees)
      if (res?.state) {
        setSession(res.state)
      }
      setActiveHint(null)
      setCleanCropCenter(null)
      setStatusNotice('🔄 已旋转原题图，正在重新识题与后台预解…')
      window.setTimeout(() => setStatusNotice(null), 3200)
    } catch (e: any) {
      setError(e?.message || '旋转原题失败，请稍后重试')
    } finally {
      setRotateCleanBusy(false)
    }
  }

  const handleCropCleanProblem = async () => {
    if (
      !session?.session_id ||
      !session.problem?.has_clean_frame ||
      session.paused ||
      !cleanCropCenter ||
      cropCleanBusy
    ) {
      return
    }
    const [x1, y1, x2, y2] = computeWebCleanCropBox(cleanCropCenter, cleanCropPreset)
    setCropCleanBusy(true)
    setError(null)
    try {
      const cropRes = await api.cropDeskCleanFrame(session.session_id, { x1, y1, x2, y2 })
      // 先立即用裁剪响应中的新 clean_revision / blueprint_status 更新本地预览，防止后续刷新抖动时仍显示旧整页图
      setSession((prev) =>
        prev && prev.problem && prev.problem.problem_id === cropRes.problem_id
          ? {
              ...prev,
              problem: {
                ...prev.problem,
                clean_revision: cropRes.clean_revision,
                blueprint_status: 'extracting',
              },
            }
          : prev
      )
      setActiveHint(null)
      setCleanCropCenter(null)
      try {
        const st = await api.getDeskSession(session.session_id)
        setSession(st)
        setStatusNotice('✂️ 已按框选裁出单题，正在重新识题与后台预解…')
        window.setTimeout(() => setStatusNotice(null), 3200)
      } catch {
        setStatusNotice('✂️ 已按框选裁出单题，状态将在几秒内自动同步…')
        window.setTimeout(() => setStatusNotice(null), 3600)
      }
    } catch (e: any) {
      setError(e?.message || '框选裁题失败，请稍后重试')
    } finally {
      setCropCleanBusy(false)
    }
  }

  const handleSaveEveningPlan = async (payload: {
    target_finish_time: string
    items: DeskEveningPlanItem[]
    sort_easy_first?: boolean
  }) => {
    if (planBusy) return
    setPlanBusy(true)
    setError(null)
    try {
      const res = await api.saveDeskEveningPlan(payload)
      setEveningPlan(res.plan || null)
      setEveningPacing(res.pacing || null)
    } catch (e: any) {
      setError(e?.message || '保存今晚任务清单失败')
    } finally {
      setPlanBusy(false)
    }
  }

  const handleParseHomeworkListPhoto = async (file: File) => {
    if (photoPlanBusy || planBusy) return
    if (file.size > 12 * 1024 * 1024) {
      setError('作业清单图片超过 12MB，请压缩或重拍后再试')
      return
    }
    setPhotoPlanBusy(true)
    setError(null)
    try {
      const b64 = await fileToBase64(file)
      const parsed = await api.parseDeskEveningPlanPhoto(b64)
      const incoming = Array.isArray(parsed?.items) ? parsed.items : []
      if (incoming.length === 0) {
        setStatusNotice('未识别到清晰作业条目，请靠近拍清晰一点或手动添加')
        window.setTimeout(() => setStatusNotice(null), 3500)
        return
      }
      const existing = eveningPlan?.items || []
      const seen = new Set(
        existing.map((it) => `${it.title.trim()}::${it.subject || '数学'}`)
      )
      const stampedNew: DeskEveningPlanItem[] = []
      const nowMs = Date.now()
      for (let i = 0; i < incoming.length; i += 1) {
        const it = incoming[i]
        const title = String(it?.title || '').trim()
        if (!title) continue
        const sub = it.subject === '科学' ? '科学' : '数学'
        const key = `${title}::${sub}`
        if (seen.has(key)) continue
        seen.add(key)
        stampedNew.push({
          ...it,
          id: it.id || `photo_${nowMs}_${i}`,
          title: title.slice(0, 48),
          subject: sub,
          status: it.status || 'pending',
        })
      }
      if (stampedNew.length === 0) {
        setStatusNotice('这些作业条目已经在今晚清单里啦')
        window.setTimeout(() => setStatusNotice(null), 3000)
        return
      }
      const merged = [...existing, ...stampedNew].slice(0, 12)
      const addedCount = Math.max(0, merged.length - existing.length)
      const targetTime =
        eveningPlan?.target_finish_time || eveningPacing?.target_finish_time || '22:30'
      const saved = await api.saveDeskEveningPlan({
        target_finish_time: targetTime,
        items: merged,
      })
      setEveningPlan(saved.plan || null)
      setEveningPacing(saved.pacing || null)
      setStatusNotice(`✓ 已从作业清单导入 ${addedCount} 条任务`)
      window.setTimeout(() => setStatusNotice(null), 3500)
    } catch (e: any) {
      setError(e?.message || '识别作业清单失败，请重试或手动添加')
    } finally {
      setPhotoPlanBusy(false)
    }
  }

  const handleRevokeTrustedCamera = async (deviceId: number) => {
    if (revokingCamId !== null) return
    setRevokingCamId(deviceId)
    setError(null)
    try {
      await api.revokeDeskTrustedCamera(deviceId)
      setTrustedCameras((prev) => prev.filter((cam) => cam.id !== deviceId))
      if (session?.session_id && !session.ended) {
        const refreshed = await api.getDeskSession(session.session_id).catch(() => null)
        if (refreshed) setSession(refreshed)
      }
      setStatusNotice('已解绑固定书桌机位')
      window.setTimeout(() => setStatusNotice(null), 3000)
    } catch (e: any) {
      setError(e?.message || '解绑固定书桌机位失败')
    } finally {
      setRevokingCamId(null)
    }
  }

  const handleStartPlanItem = async (
    item: DeskEveningPlanItem,
    opts?: { skipStartingGuard?: boolean }
  ) => {
    if (planBusy || (!opts?.skipStartingGuard && startingNext)) return
    setError(null)
    setPlanBusy(true)
    try {
      const cur = await handleEnsureSessionForSheet()
      if (!cur) return
      if (item.sheet_bbox && cur.has_sheet_frame) {
        const res = await api.selectDeskSheetProblem(cur.session_id, {
          item_id: item.id,
          label: item.title.slice(0, 24),
          subject: item.subject || subject,
          kind: item.kind,
          bbox: item.sheet_bbox,
          preset: item.kind === 'hard' ? 'challenge' : 'standard',
          plan_item_id: item.id,
        })
        if (res?.state) setSession(res.state)
      } else {
        const st = await api.startDeskProblem(cur.session_id, {
          label: item.title.slice(0, 24),
          preset: item.kind === 'hard' ? 'challenge' : 'standard',
          subject: item.subject || subject,
          plan_item_id: item.id,
        })
        setSession(st)
      }
      setLastFinishSummary(null)
      resetProblemScopedUi()
      setStatusNotice(`已开启：${item.title}`)
      window.setTimeout(() => setStatusNotice(null), 2800)
    } catch (e: any) {
      setError(e?.message || '启动该任务失败')
    } finally {
      setPlanBusy(false)
    }
  }

  const handleStartNextFromSummary = async () => {
    if (startingNext) return
    setStartingNext(true)
    try {
      const nextPlanItem = (eveningPlan?.items || []).find((it) => it.status === 'pending')
      if (nextPlanItem) {
        await handleStartPlanItem(nextPlanItem, { skipStartingGuard: true })
        return
      }
      const nextSheetItem = (session?.sheet_items || []).find((it) => it.status === 'pending')
      if (nextSheetItem) {
        await handleSelectSheetItem(nextSheetItem)
        return
      }
      setLastFinishSummary(null)
      await handleStartProblem()
    } finally {
      setStartingNext(false)
    }
  }

  const handleFinish = async (parked: boolean) => {
    if (!session?.session_id) return
    reqSeqRef.current += 1
    const note = parked
      ? [
          parkKnown.trim() ? `我已知道：${parkKnown.trim()}` : '',
          parkStuck.trim() ? `还没弄懂：${parkStuck.trim()}` : '',
        ]
          .filter(Boolean)
          .join('；')
      : ''
    try {
      const finishRes = await api.finishDeskProblem(session.session_id, {
        parked,
        park_note: note,
        save_to_mistakes: parked && saveToMistakes,
      })
      setLastFinishSummary(finishRes)
      if (finishRes?.evening_plan !== undefined) setEveningPlan(finishRes.evening_plan)
      if (finishRes?.evening_pacing) setEveningPacing(finishRes.evening_pacing)
      const st = await api.getDeskSession(session.session_id)
      setSession(st)
      resetProblemScopedUi()
      setParkKnown('')
      setParkStuck('')
      setStatusNotice(parked ? '已留好记号，先做下一题吧' : '这一题完成啦，收笔很利落')
      window.setTimeout(() => setStatusNotice(null), 3500)
      await loadHistory()
    } catch (e: any) {
      setError(e?.message || '结束本题失败')
    }
  }

  const handleSingleDeviceFile = async (kind: 'clean' | 'draft', file?: File) => {
    if (!file || !session?.session_id) return
    try {
      const b64 = await fileToBase64(file)
      if (kind === 'clean') {
        await api.uploadDeskCleanFrame(session.session_id, b64)
        setStatusNotice('干净原题已定格，后台正在识题并预解蓝图')
        window.setTimeout(() => setStatusNotice(null), 3500)
        const st = await api.getDeskSession(session.session_id)
        setSession(st)
      } else {
        await handleRequestHint({ inlineDraftB64: b64 })
      }
    } catch (e: any) {
      setError(e?.message || '图片上传失败')
    }
  }

  const handleCopyPair = async () => {
    if (!pairUrl) return
    try {
      await navigator.clipboard.writeText(pairUrl)
      setCopiedPair(true)
      window.setTimeout(() => setCopiedPair(false), 2000)
    } catch {
      /* ignore */
    }
  }

  const handleTransferUpdate = async (
    logId: number,
    status: 'step1_ok' | 'full_ok' | 'skipped'
  ) => {
    if (reviewBusyId !== null) return
    setReviewBusyId(logId)
    try {
      await api.updateDeskTransfer(logId, status)
      await loadHistory()
    } catch {
      /* ignore */
    } finally {
      setReviewBusyId(null)
    }
  }

  // 家长视角拦截 (隐私契约: 家长不看实时伴学界面，仅展示零监控周报与近晚轻复盘)
  if (!isStudent) {
    return (
      <div className="min-h-screen bg-[#0f2420] text-[#eff4ec] flex flex-col items-center justify-center p-6 gap-5">
        <div className="max-w-md w-full rounded-3xl border border-[#244a42] bg-[#14332d] p-8 text-center space-y-4">
          <div className="text-3xl">🖋️</div>
          <h1 className="text-xl font-semibold">「下一笔」仅限学生本人使用</h1>
          <p className="text-sm leading-relaxed text-[#a8c5b8]">
            为了保护独立思考空间、消除被监控感，双屏伴学不提供家长端实时画面或逐分钟记录。
            学生主动收进错题本的题目会在错题本中同步。
          </p>
          <Link
            to="/"
            className="inline-flex min-h-11 items-center justify-center rounded-2xl bg-[#daf1ce] px-5 text-sm font-semibold text-[#11392e]"
          >
            返回学习系统
          </Link>
        </div>
        <div className="max-w-md w-full">
          <DeskParentWeeklyCard theme="dark" />
        </div>
      </div>
    )
  }

  const problem = session?.problem || null
  const pendingInvite = problem?.pending_invite || null
  const hintsUsed = problem?.hints_used || 0
  const maxHints = problem?.max_hints || 2
  const cameraStale = Boolean(
    session?.camera_connected && (session.camera_last_seen_age_sec ?? 0) > 45
  )
  const rawVerification = activeVerification ?? problem?.last_verification ?? null
  const displayedVerification =
    rawVerification && rawVerification.ts !== dismissedVerifyTs ? rawVerification : null
  const visibleLogs =
    historySubject === 'all'
      ? logs
      : logs.filter((item) => (item.subject || '数学') === historySubject)
  const speechAvailable = isWebSpeechSupported()

  return (
    <div className="min-h-screen bg-[#0c1f1b] text-[#f3f5ec] flex flex-col">
      {/* 顶部极简导航条 */}
      <header className="border-b border-[#1d3e37] px-4 py-3 sm:px-8">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Link
              to="/"
              className="rounded-xl border border-[#275148] px-3 py-1.5 text-xs text-[#b5d0c4] hover:bg-[#173932]"
            >
              ← 返回
            </Link>
            <div className="flex items-center gap-2">
              <span className="text-lg font-semibold tracking-wide">下一笔</span>
              <span className="hidden text-xs text-[#8cb0a1] sm:inline">
                实时查错 · 伴读精译 · 高效攻克错题
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => setStandaloneTranslateOpen((v) => !v)}
              className={`rounded-full border px-3 py-1 font-medium transition ${
                standaloneTranslateOpen
                  ? 'border-[#daf1ce] bg-[#daf1ce] text-[#11392e]'
                  : 'border-[#336f5e] bg-[#14372e] text-[#daf1ce] hover:bg-[#194439]'
              }`}
            >
              📖 实时翻译/论文
            </button>
            {speechAvailable && (
              <button
                type="button"
                onClick={handleToggleTts}
                className={`rounded-full border px-3 py-1 transition ${
                  ttsEnabled
                    ? 'border-[#4d937e] bg-[#1b4a3d] text-[#dcf7e7]'
                    : 'border-[#275148] bg-[#122b26] text-[#9eb9ad] hover:bg-[#173932]'
                }`}
              >
                {ttsEnabled ? '🔊 轻声朗读开' : '🔇 静音'}
              </button>
            )}
            {session && !session.ended && (
              <>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 ${
                    session.occluded
                      ? 'bg-amber-900/50 text-amber-200 border border-amber-700/60'
                      : session.camera_connected
                        ? 'bg-[#174237] text-[#c5ebd0] border border-[#2c6b5a]'
                        : 'bg-[#142d28] text-[#9eb9ad] border border-[#244740]'
                  }`}
                >
                  <span
                    className={`h-2 w-2 rounded-full ${
                      session.occluded
                        ? 'bg-amber-400'
                        : session.camera_connected
                          ? 'bg-emerald-400'
                          : 'bg-slate-400'
                    }`}
                  />
                  {session.occluded
                    ? '手部遮挡 · 已冻结计时'
                    : cameraStale
                      ? '相机心跳延迟 · 请轻点唤醒 iPhone'
                      : session.camera_connected
                        ? `纸面已连接 (${session.camera_client || 'cam'})`
                        : '未连相机 · 单机可用'}
                </span>
                <button
                  type="button"
                  onClick={handleEndSession}
                  className="rounded-full border border-[#2a5047] px-3 py-1 text-[#9bbab0] hover:border-rose-400/50 hover:text-rose-200"
                >
                  结束今晚伴学
                </button>
              </>
            )}
            {session?.sleep_guard_active && (
              <span className="rounded-full border border-amber-600/50 bg-amber-950/60 px-3 py-1 text-amber-200">
                🌙 睡眠守护中（单题上限 {problem?.effective_late_min || 9} 分）
              </span>
            )}
            {config && (!config.vision_configured || !config.solver_configured) && (
              <span className="rounded-full border border-amber-500/45 bg-amber-950/50 px-3 py-1 text-amber-200">
                ⚠️ 模型未完整配置
              </span>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-6 sm:px-8">
        {error && (
          <div className="rounded-2xl border border-rose-500/40 bg-rose-950/50 px-4 py-3 text-sm text-rose-200 flex items-center justify-between">
            <span>{error}</span>
            <button type="button" onClick={() => setError(null)} className="text-xs underline">
              关闭
            </button>
          </div>
        )}
        {statusNotice && (
          <div className="rounded-2xl border border-emerald-500/30 bg-emerald-950/40 px-4 py-2.5 text-center text-sm text-emerald-200">
            {statusNotice}
          </div>
        )}
        {standaloneTranslateOpen && (
          <DeskWebTranslatePanel
            sessionId={session && !session.ended ? session.session_id : null}
            cameraConnected={Boolean(session && !session.ended && session.camera_connected)}
            paused={Boolean(session?.paused)}
            previewRevision={session?.preview_revision ?? 0}
            initialVocabOpen={standaloneInitialVocab}
            initialRestoreLatestCheck={standaloneRestoreLatestCheck}
            userId={user?.id}
            onOpenErrorBook={() => navigate('/mistakes?status=0')}
            onMistakeSaved={() => void refreshFocusData()}
            onCheckCompleted={handleCheckCompleted}
            onRedoMistake={(mid, subj) => void handleRedoMistakeDirect(mid, subj)}
            onPracticeMistake={(mid) => void handlePracticeMistakeDirect(mid)}
            onRequestHdPreview={
              session && !session.ended && session.camera_connected
                ? () => handleRemoteCameraCapture('capture_preview')
                : undefined
            }
            onClose={() => {
              setStandaloneTranslateOpen(false)
              setStandaloneInitialVocab(false)
              setStandaloneRestoreLatestCheck(false)
            }}
          />
        )}

        {/* 场景 A: 尚未开题 -> 今日学习焦点（一键查错+最近准确率+待攻克错题就地速学）+ 实时画面 + 极简开题与配对 + 折叠式晚间编排 */}
        {!problem && (
          <div className="space-y-5">
            {/* 🎯 今日学习焦点：一眼看清下一步 + 最近批改准确率 + 待攻克错题就地攻克 */}
            <section className="rounded-3xl border border-emerald-400/30 bg-gradient-to-br from-[#12332a] via-[#102923] to-[#0d221d] p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-medium tracking-wider text-emerald-300/90">
                    🎯 学习焦点控制台
                  </div>
                  <h2 className="mt-1 text-lg font-semibold text-[#f3f8f4]">
                    {openMistakeTotal > 0
                      ? `查清本次作业准确率，优先攻克 ${openMistakeTotal} 道未掌握错题`
                      : '拍照或对准桌面，3 秒看清做题准确率并锁定错题'}
                  </h2>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setStandaloneInitialVocab(false)
                      setStandaloneRestoreLatestCheck(false)
                      setStandaloneTranslateOpen(true)
                    }}
                    className="rounded-xl bg-[#daf1ce] px-4 py-2 text-xs font-semibold text-[#11392e] shadow-sm transition hover:bg-[#c9e9ba]"
                  >
                    ✅ 立即查作业 · 找错题
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate('/mistakes?status=0')}
                    className={`rounded-xl border px-3.5 py-2 text-xs font-medium transition ${
                      openMistakeTotal > 0
                        ? 'border-rose-400/50 bg-rose-950/45 text-rose-100 hover:bg-rose-950/65'
                        : 'border-[#2c594e] bg-[#102b24] text-[#c5e2d5]'
                    }`}
                  >
                    ❌ 待攻克错题 ({openMistakeTotal})
                  </button>
                  {dueVocabCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setStandaloneInitialVocab(true)
                        setStandaloneRestoreLatestCheck(false)
                        setStandaloneTranslateOpen(true)
                      }}
                      className="rounded-xl border border-amber-400/45 bg-amber-950/40 px-3 py-2 text-xs font-medium text-amber-200 hover:bg-amber-950/65"
                    >
                      ⭐ 到期生词 ({dueVocabCount})
                    </button>
                  )}
                </div>
              </div>

              {todayCheckSummaries.length > 0 && (() => {
                const latest = todayCheckSummaries[0]
                const sumCorrect = todayCheckSummaries.reduce((a, s) => a + s.correct, 0)
                const sumIncorrect = todayCheckSummaries.reduce((a, s) => a + s.incorrect, 0)
                const sumPartial = todayCheckSummaries.reduce((a, s) => a + s.partial, 0)
                const sumGraded = sumCorrect + sumIncorrect + sumPartial
                const displayAcc =
                  todayCheckSummaries.length > 1
                    ? sumGraded > 0
                      ? Math.round((sumCorrect / sumGraded) * 100)
                      : latest.accuracyPct
                    : latest.accuracyPct
                const latestWrongCnt = latest.incorrect + latest.partial
                return (
                <div
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-2xl border px-3.5 py-2.5 text-xs ${
                    latestWrongCnt > 0
                      ? 'border-rose-400/35 bg-rose-950/25 text-rose-100'
                      : 'border-emerald-400/35 bg-emerald-950/30 text-emerald-100'
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold">
                      {todayCheckSummaries.length > 1
                        ? `📊 今日 ${todayCheckSummaries.length} 次核对 · 最近 ${latest.subject}`
                        : `📊 最近核对 · ${latest.subject}`}
                    </span>
                    {displayAcc !== null && (
                      <span
                        className={`rounded-md px-2 py-0.5 font-bold ${
                          displayAcc === 100
                            ? 'bg-emerald-900/70 text-emerald-200'
                            : displayAcc >= 70
                              ? 'bg-amber-900/70 text-amber-200'
                              : 'bg-rose-900/70 text-rose-200'
                        }`}
                      >
                        {todayCheckSummaries.length > 1 ? `综合准确率 ${displayAcc}%` : `准确率 ${displayAcc}%`}
                      </span>
                    )}
                    <span className="text-[11px] text-[#bcd8cc]">
                      ✅ {todayCheckSummaries.length > 1 ? sumCorrect : latest.correct} 对
                      {(todayCheckSummaries.length > 1 ? sumIncorrect : latest.incorrect) > 0
                        ? ` · ❌ ${todayCheckSummaries.length > 1 ? sumIncorrect : latest.incorrect} 错`
                        : ''}
                      {(todayCheckSummaries.length > 1 ? sumPartial : latest.partial) > 0
                        ? ` · ⚠️ ${todayCheckSummaries.length > 1 ? sumPartial : latest.partial} 偏`
                        : ''}
                      {latest.wrongRefs.length > 0
                        ? `（待改：${latest.wrongRefs.join('、')}）`
                        : ''}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setStandaloneInitialVocab(false)
                      setStandaloneRestoreLatestCheck(true)
                      setStandaloneTranslateOpen(true)
                    }}
                    className="rounded-lg border border-white/20 bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-white/20"
                  >
                    {latestWrongCnt > 0 ? '🔥 直达本次错题 →' : '查看本次报告 →'}
                  </button>
                </div>
                )
              })()}

              {(recentMistakes.length > 0 || focusMistakeSubject) && (
                <div className="space-y-2 border-t border-white/10 pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#9ec4b5]">
                    <span>🔥 最近待攻克错题（轻点就地看错因 · 重做 / 练同款 / 标掌握）</span>
                    <button
                      type="button"
                      onClick={() =>
                        navigate(
                          focusMistakeSubject
                            ? `/mistakes?status=0&subject=${encodeURIComponent(focusMistakeSubject)}`
                            : '/mistakes?status=0'
                        )
                      }
                      className="text-emerald-300 hover:underline"
                    >
                      查看全部 →
                    </button>
                  </div>
                  {unmasteredBySubject.length >= 2 && (
                    <div className="flex flex-wrap items-center gap-1.5" aria-label="按学科速筛待攻克错题">
                      <button
                        type="button"
                        onClick={() => {
                          setFocusMistakeSubject('')
                          setExpandedFocusMistakeId(null)
                          void refreshFocusData('')
                        }}
                        className={`rounded-lg border px-2 py-0.5 text-[11px] font-medium transition ${
                          focusMistakeSubject === ''
                            ? 'border-emerald-300/70 bg-emerald-950/70 text-emerald-100'
                            : 'border-white/10 bg-black/20 text-[#9ec4b5] hover:text-white'
                        }`}
                      >
                        全科 ({openMistakeTotal})
                      </button>
                      {unmasteredBySubject.map((item) => (
                        <button
                          key={item.subject}
                          type="button"
                          onClick={() => {
                            setFocusMistakeSubject(item.subject)
                            setExpandedFocusMistakeId(null)
                            void refreshFocusData(item.subject)
                          }}
                          className={`rounded-lg border px-2 py-0.5 text-[11px] font-medium transition ${
                            focusMistakeSubject === item.subject
                              ? 'border-rose-300/70 bg-rose-950/70 text-rose-100'
                              : 'border-white/10 bg-black/20 text-[#9ec4b5] hover:text-white'
                          }`}
                        >
                          {item.subject} ({item.open})
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="grid gap-2 sm:grid-cols-3">
                    {recentMistakes.map((m) => {
                      const isOpen = expandedFocusMistakeId === m.id
                      const isBusy = focusMistakeBusyId !== null || startingProblem
                      const isThisBusy = focusMistakeBusyId === m.id
                      const isPracticeBusy = practiceBusyId === m.id
                      return (
                        <div
                          key={m.id}
                          className={`flex flex-col justify-between gap-2 rounded-2xl border p-3 text-left transition ${
                            isOpen
                              ? 'border-rose-300/65 bg-[#241f24] shadow-md'
                              : 'border-rose-400/25 bg-[#191d1f]/80 hover:border-rose-300/55 hover:bg-[#222227]'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => setExpandedFocusMistakeId(isOpen ? null : m.id)}
                            className="flex flex-col gap-1.5 rounded-xl text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-rose-300/60"
                          >
                            <div className="flex items-center justify-between gap-1.5 text-[11px]">
                              <span className="rounded-md bg-rose-950/70 px-1.5 py-0.5 font-semibold text-rose-200">
                                {m.subject || '综合'}
                              </span>
                              <span className="truncate text-[#8fb6a6]">
                                {m.knowledge_point || m.reason || '待复盘'}
                              </span>
                            </div>
                            <div className="line-clamp-2 text-xs font-medium text-[#eef6f1]">
                              <MathText text={m.question_text || m.reason || `错题 #${m.id}`} />
                            </div>
                            {m.wrong_answer && (
                              <div className="truncate text-[11px] text-amber-200/85">
                                上次作答：{m.wrong_answer}
                              </div>
                            )}
                          </button>
                          {isOpen && (
                            <div className="space-y-2 border-t border-white/10 pt-2 text-[11px]">
                              {m.image_url && (
                                <img
                                  src={m.image_url}
                                  alt="错题原图"
                                  loading="lazy"
                                  className="max-h-36 w-full rounded-xl border border-white/10 bg-black/30 object-contain"
                                />
                              )}
                              {m.reason && (
                                <div className="text-[#d6e9df]">
                                  <span className="text-rose-300">错因：</span>
                                  {m.reason}
                                </div>
                              )}
                              {m.correct_answer && (
                                <div className="text-emerald-200/95">
                                  <span className="text-emerald-300">正解：</span>
                                  <MathText text={m.correct_answer} />
                                </div>
                              )}
                              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void handleRedoMistakeDirect(m.id, m.subject)}
                                  className="rounded-lg bg-[#daf1ce] px-2.5 py-1 text-[11px] font-semibold text-[#11392e] hover:bg-[#c8e8b8] disabled:opacity-50"
                                >
                                  {isThisBusy ? '载入中…' : '🔁 上灯杆重做'}
                                </button>
                                <button
                                  type="button"
                                  disabled={practiceBusyId !== null}
                                  onClick={() => void handlePracticeMistakeDirect(m.id)}
                                  className="rounded-lg border border-purple-400/50 bg-purple-950/50 px-2 py-1 text-[11px] font-medium text-purple-200 hover:bg-purple-900/65 disabled:opacity-50"
                                >
                                  {isPracticeBusy ? '出题中…' : '🏋️ 练同款'}
                                </button>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void handleMarkFocusMistakeMastered(m)}
                                  className="rounded-lg border border-emerald-400/50 bg-emerald-950/60 px-2 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-900/70 disabled:opacity-50"
                                >
                                  ✅ 标已掌握
                                </button>
                                <button
                                  type="button"
                                  onClick={() => navigate(`/mistakes?status=0&focus=${m.id}`)}
                                  className="rounded-lg border border-white/15 bg-black/25 px-2 py-1 text-[11px] text-[#c4dfd3] hover:text-white"
                                >
                                  📓 详情
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
            </section>

            {session && !session.ended && session.camera_connected && (
              <DeskWebLiveView
                sessionId={session.session_id}
                cameraConnected={session.camera_connected}
                paused={session.paused}
                cameraSettings={session.camera_settings}
                cameraTelemetry={session.camera_telemetry}
                lanPreviewUrl={session.camera_telemetry?.lan_preview_url}
                previewRevision={session.preview_revision ?? 0}
                remoteShutterBusy={remoteShutterBusy}
                userId={user?.id}
                onOpenErrorBook={() => navigate('/mistakes?status=0')}
                onMistakeSaved={() => void refreshFocusData()}
                onCheckCompleted={handleCheckCompleted}
                onRedoMistake={(mid, subj) => void handleRedoMistakeDirect(mid, subj)}
                onPracticeMistake={(mid) => void handlePracticeMistakeDirect(mid)}
                onToggleLiveView={(enabled) =>
                  void handleUpdateCameraSettings({ live_view: enabled }, false)
                }
                onUpdateCameraSettings={(patch, trig) =>
                  void handleUpdateCameraSettings(patch, trig)
                }
                onCaptureClean={() => void handleRemoteCameraCapture('capture_clean')}
                onCaptureCleanCropped={(box) =>
                  void handleRemoteCameraCapture('capture_clean', box)
                }
                onRequestHdPreview={() => handleRemoteCameraCapture('capture_preview')}
              />
            )}
            {lastFinishSummary && (
              <DeskWebFinishSummaryCard
                summary={lastFinishSummary}
                formatDuration={formatDuration}
                nextPlanTitle={
                  (eveningPlan?.items || []).find((it) => it.status === 'pending')?.title ||
                  (session?.sheet_items || []).find((it) => it.status === 'pending')?.label ||
                  null
                }
                startingNext={startingNext}
                onStartNextProblem={() => void handleStartNextFromSummary()}
                onDismiss={() => setLastFinishSummary(null)}
              />
            )}
            <div className="grid gap-5 lg:grid-cols-5">
              <section className="lg:col-span-3 rounded-3xl border border-[#21473f] bg-[#122d27] p-6 sm:p-7 space-y-5">
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs uppercase tracking-[0.18em] text-[#89b5a2]">难题陪练模式</p>
                    <div className="flex items-center gap-1.5">
                      {(['数学', '科学'] as const).map((sub) => (
                        <button
                          key={sub}
                          type="button"
                          onClick={() => setSubject(sub)}
                          className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
                            subject === sub
                              ? 'border-[#b9e6b2] bg-[#daf1ce] text-[#11392e] font-semibold'
                              : 'border-[#2a544b] bg-[#0e231f] text-[#b9d3c7]'
                          }`}
                        >
                          {sub === '科学' ? '🔬 科学' : '📐 数学'}
                        </button>
                      ))}
                    </div>
                  </div>
                  <h1 className="mt-2 text-xl font-semibold text-[#f5f6ee]">
                    {subject === '科学' ? '挑一道想啃透的科学难题' : '挑一道想认真啃的数学难题'}
                  </h1>
                  <p className="mt-1 text-xs text-[#9dbab0]">
                    {subject === '科学'
                      ? '卡壳时给不剧透短提示，写完立刻核对步骤。'
                      : '遇到几何或函数难题再开陪练，一次最多给 2 句短问句，绝不剧透答案。'}
                  </p>
                </div>

              <div className="space-y-3">
                <label className="block space-y-1.5 text-sm">
                  <span className="text-[#a8c5b8]">题号（可空）</span>
                  <input
                    type="text"
                    value={problemLabel}
                    onChange={(e) => setProblemLabel(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleStartProblem()
                    }}
                    placeholder="例如 第 22 题"
                    maxLength={24}
                    className="w-full min-h-12 rounded-2xl border border-[#2a544b] bg-[#0e231f] px-4 text-[#f3f5ec] placeholder-[#5f8276] focus:border-[#78b89b] focus:outline-none"
                  />
                </label>

                <button
                  type="button"
                  onClick={() => setShowAdvancedStart((v) => !v)}
                  className="text-xs text-[#8bb5a6] hover:text-[#d7f0e2]"
                >
                  {showAdvancedStart
                    ? '▾ 收起进阶节奏设置'
                    : `▸ 进阶设置（${preset === 'challenge' ? '压轴 6/14分' : '常规 4/10分'}${sleepGuard ? ' · 22:00 睡眠守护' : ''}）`}
                </button>

                {showAdvancedStart && (
                  <div className="space-y-3 rounded-2xl border border-[#1f413a] bg-[#0f2521] p-3.5 text-xs text-[#a8c5b8]">
                    <div className="space-y-1.5">
                      <span>时间节奏</span>
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() => setPreset('standard')}
                          className={`min-h-10 rounded-xl border px-3 text-xs font-medium transition ${
                            preset === 'standard'
                              ? 'border-[#b9e6b2] bg-[#daf1ce] text-[#11392e]'
                              : 'border-[#2a544b] bg-[#0e231f] text-[#b9d3c7]'
                          }`}
                        >
                          常规 4/10分
                        </button>
                        <button
                          type="button"
                          onClick={() => setPreset('challenge')}
                          className={`min-h-10 rounded-xl border px-3 text-xs font-medium transition ${
                            preset === 'challenge'
                              ? 'border-[#b9e6b2] bg-[#daf1ce] text-[#11392e]'
                              : 'border-[#2a544b] bg-[#0e231f] text-[#b9d3c7]'
                          }`}
                        >
                          压轴 6/14分
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="flex items-center gap-1.5">
                        <span>引导模式:</span>
                        <button
                          type="button"
                          onClick={() => setExperimentMode('A_timer')}
                          className={`rounded-lg px-2 py-1 ${
                            experimentMode === 'A_timer' ? 'bg-[#225849] text-white' : 'hover:bg-[#193b33]'
                          }`}
                        >
                          A 固定时间
                        </button>
                        <button
                          type="button"
                          onClick={() => setExperimentMode('B_vision')}
                          className={`rounded-lg px-2 py-1 ${
                            experimentMode === 'B_vision' ? 'bg-[#225849] text-white' : 'hover:bg-[#193b33]'
                          }`}
                        >
                          B 纸面进度
                        </button>
                      </div>
                      <label className="inline-flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          checked={sleepGuard}
                          onChange={(e) => setSleepGuard(e.target.checked)}
                          className="accent-emerald-400"
                        />
                        <span>22:00 后收紧止损</span>
                      </label>
                    </div>
                  </div>
                )}
              </div>

              <button
                type="button"
                disabled={startingProblem}
                onClick={handleStartProblem}
                className="w-full min-h-14 rounded-2xl bg-[#daf1ce] text-base font-semibold text-[#11392e] transition hover:bg-[#c8e8ba] disabled:opacity-50"
              >
                {startingProblem ? '正在开题…' : '开始这一题'}
              </button>

              {/* 整页自动切题 & 本页题目快捷切换条 */}
              <div className="space-y-2.5 border-t border-[#1e423a] pt-4">
                <input
                  ref={sheetFileInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    if (f) void handleSheetFileSelected(f)
                    e.target.value = ''
                  }}
                />
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <button
                    type="button"
                    disabled={sheetBusy || remoteShutterBusy}
                    onClick={() => void handleTriggerCaptureSheet()}
                    className="rounded-xl border border-[#34695c] bg-[#163930] px-3.5 py-2 font-medium text-[#d9f3e3] hover:bg-[#1e4c40] disabled:opacity-50"
                  >
                    {sheetBusy ? '识题切题中…' : '📑 拍整页自动切题'}
                  </button>
                  {session?.has_sheet_frame && (
                    <button
                      type="button"
                      onClick={() => setSheetModalOpen(true)}
                      className="rounded-xl border border-[#2d5b50] px-3 py-2 text-[#b8dbc9] hover:bg-[#173a32]"
                    >
                      打开整页题图（{session.sheet_items?.length || 0} 题）
                    </button>
                  )}
                </div>

                {session?.sheet_items && session.sheet_items.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="text-[#8cb5a4]">本页切题：</span>
                    {session.sheet_items.map((it) => (
                      <button
                        key={it.id}
                        type="button"
                        disabled={sheetBusy}
                        onClick={() => void handleSelectSheetItem(it)}
                        className={`rounded-xl border px-2.5 py-1 transition disabled:opacity-50 ${
                          it.status === 'done'
                            ? 'border-[#2f4d46] bg-[#112621] text-[#7ea395]'
                            : it.status === 'parked'
                              ? 'border-amber-400/50 bg-amber-950/40 text-amber-200'
                              : 'border-[#3d7c6b] bg-[#163f35] text-[#dcf7e7] hover:bg-[#20574a]'
                        }`}
                      >
                        {it.status === 'done' ? '✓ ' : ''}
                        {it.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </section>

            {/* 右侧: 观察眼配对卡（支持 Android / iPhone 双手机与 USB/RTSP 硬件摄像头） */}
            <aside className="lg:col-span-2 rounded-3xl border border-[#21473f] bg-[#102823] p-6 flex flex-col justify-between gap-5">
              <div className="space-y-3">
                <p className="text-xs uppercase tracking-[0.18em] text-[#89b5a2]">
                  观察眼配对（手机 / 硬件摄像头）
                </p>
                {!session || session.ended ? (
                  <>
                    <p className="text-sm leading-relaxed text-[#a8c5b8]">
                      开启会话后生成一次性配对二维码与 6 位码。支持 Android / iPhone 扫码免登接入，也支持 USB 4K 高拍仪或 RTSP 独立摄像头。
                    </p>
                    <button
                      type="button"
                      disabled={openingSession}
                      onClick={handleOpenSession}
                      className="min-h-11 rounded-2xl border border-[#32685b] bg-[#184138] px-4 text-sm font-medium text-[#e4f3e9] hover:bg-[#205448] disabled:opacity-50"
                    >
                      {openingSession ? '正在生成配对码…' : '生成摄像头配对码'}
                    </button>
                  </>
                ) : session.camera_connected ? (
                  <div className="rounded-2xl border border-emerald-500/30 bg-emerald-950/30 p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-emerald-200">
                        ✓ 观察眼俯拍已就绪 ({session.camera_client || 'cam'})
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            void handleUpdateCameraSettings(
                              { live_view: !session.camera_settings?.live_view },
                              false
                            )
                          }
                          className="rounded-xl border border-[#32685b] bg-[#163930] px-2.5 py-1 text-xs font-semibold text-[#d9f3e3]"
                        >
                          {session.camera_settings?.live_view ? '🌿 关闭实时流' : '📺 开启实时画面'}
                        </button>
                        <button
                          type="button"
                          disabled={remoteShutterBusy}
                          onClick={() => void handleRemoteCameraCapture('capture_preview')}
                          className="rounded-xl bg-[#daf1ce] px-2.5 py-1 text-xs font-semibold text-[#11392e] disabled:opacity-50"
                        >
                          🔭 看一眼取景
                        </button>
                      </div>
                    </div>
                    <p className="text-xs text-[#a5c5b8]">
                      直接在观测台即可看实时画面、远程变焦、旋转与切换大路灯抗反光曝光（零 AI 费用）。
                    </p>

                    {session.has_preview_frame && (
                      <div className="relative overflow-hidden rounded-xl border border-[#2c5d51] bg-black/50">
                        <img
                          src={`/api/desk/sessions/${session.session_id}/preview-frame?rev=${session.preview_revision || 0}`}
                          alt="摄像头实时取景校准"
                          className="max-h-44 w-full object-contain"
                        />
                        <div className="pointer-events-none absolute inset-x-2 top-1/2 border-t border-dashed border-emerald-300/40" />
                      </div>
                    )}

                    {/* 远程调摄像头变焦、曝光、旋转与熄屏防发热 */}
                    <div className="space-y-2 border-t border-emerald-500/20 pt-2.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="text-[#8cb6a5]">远程变焦:</span>
                        <div className="flex items-center gap-1">
                          {([1, 1.5, 2] as const).map((z) => {
                            const activeZoom = session.camera_settings?.zoom ?? 1
                            return (
                              <button
                                key={z}
                                type="button"
                                onClick={() =>
                                  void handleUpdateCameraSettings(
                                    { zoom: z },
                                    !session.camera_settings?.live_view
                                  )
                                }
                                className={`rounded-lg px-2 py-0.5 font-mono ${
                                  activeZoom === z
                                    ? 'bg-[#daf1ce] font-semibold text-[#11392e]'
                                    : 'border border-[#2b584d] text-[#c0ddd0] hover:bg-[#173a32]'
                                }`}
                              >
                                {z}×
                              </button>
                            )
                          })}
                          <button
                            type="button"
                            onClick={() =>
                              void handleUpdateCameraSettings(
                                { exposure: nextWebExposure(session.camera_settings?.exposure) },
                                !session.camera_settings?.live_view
                              )
                            }
                            className="rounded-lg border border-[#2b584d] px-2 py-0.5 text-[#c6e2d5] hover:bg-[#173a32]"
                          >
                            {WEB_EXPOSURE_LABELS[session.camera_settings?.exposure ?? 'standard']}
                          </button>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              const cur = session.camera_settings?.rotation ?? 0
                              const next = (((cur + 270) % 360) as 0 | 90 | 180 | 270)
                              void handleUpdateCameraSettings(
                                { rotation: next },
                                !session.camera_settings?.live_view
                              )
                            }}
                            className="rounded-lg border border-[#2b584d] px-2.5 py-1 text-[#c6e2d5] hover:bg-[#173a32]"
                          >
                            ↺ 左转
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const cur = session.camera_settings?.rotation ?? 0
                              const next = (((cur + 90) % 360) as 0 | 90 | 180 | 270)
                              void handleUpdateCameraSettings(
                                { rotation: next },
                                !session.camera_settings?.live_view
                              )
                            }}
                            className="rounded-lg border border-[#2b584d] px-2.5 py-1 text-[#c6e2d5] hover:bg-[#173a32]"
                          >
                            ↻ 右转 ({session.camera_settings?.rotation ?? 0}°)
                          </button>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            void handleUpdateCameraSettings(
                              { dim_screen: !session.camera_settings?.dim_screen },
                              false
                            )
                          }
                          className="rounded-lg border border-[#2b584d] px-2.5 py-1 text-[#c6e2d5] hover:bg-[#173a32]"
                        >
                          {session.camera_settings?.dim_screen ? '☀️ 亮起采集屏' : '🌙 熄暗采集屏'}
                        </button>
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={refreshingPair}
                      onClick={() => void handleRefreshPairCode()}
                      className="text-xs text-[#8fd4b6] underline disabled:opacity-50"
                    >
                      {refreshingPair ? '正在刷新配对码…' : '重新生成配对码'}
                    </button>
                  </div>
                ) : (
                  <div className="space-y-3 text-center">
                    {pairUrl && <QrCodeSvg value={pairUrl} size={140} />}
                    <div className="rounded-2xl border border-[#2c5e52] bg-[#0b1d19] py-2.5 px-4">
                      <div className="text-[11px] text-[#8db2a2]">
                        另一台手机（Android / iPhone）扫码或输入 6 位码
                      </div>
                      <div className="mt-0.5 font-mono text-2xl font-bold tracking-[0.26em] text-[#daf1ce]">
                        {session.pair_code || '------'}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={handleCopyPair}
                        className="flex-1 min-h-10 rounded-xl border border-[#2d5d51] bg-[#163830] px-3 text-xs text-[#dff0e5]"
                      >
                        {copiedPair ? '已复制链接 ✓' : '复制相机链接'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowHwGuide((v) => !v)}
                        className="min-h-10 rounded-xl border border-[#2d5d51] bg-[#122e27] px-3 text-xs text-[#cde8da]"
                      >
                        {showHwGuide ? '收起硬件指令' : '🔌 USB/RTSP 摄像头'}
                      </button>
                      <button
                        type="button"
                        disabled={refreshingPair}
                        onClick={() => void handleRefreshPairCode()}
                        className="min-h-10 rounded-xl border border-[#264b43] px-3 text-xs text-[#a8c5b8] disabled:opacity-50"
                      >
                        {refreshingPair ? '刷新中…' : '刷新'}
                      </button>
                    </div>
                    {showHwGuide && (
                      <div className="rounded-2xl border border-[#29554a] bg-[#0b1d19] p-3 text-left space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-[#d7f0e2]">
                            独立硬件摄像头（USB 4K AF / RTSP）
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleCopyHwCmd()}
                            className="rounded-lg border border-[#34695c] px-2 py-0.5 text-[11px] text-[#daf1ce]"
                          >
                            {copiedHwCmd ? '已复制 ✓' : '📋 复制命令'}
                          </button>
                        </div>
                        <p className="text-[11px] text-[#8db2a2] leading-relaxed">
                          先用 <code className="text-[#c5e8d6]">--list-cameras</code> 查 USB 编号，在书房电脑或树莓派执行（支持 <code className="text-[#c5e8d6]">--source rtsp://...</code>）；macOS 可附加 <code className="text-[#c5e8d6]">--install-launchd</code>、Linux/树莓派可附加 <code className="text-[#c5e8d6]">--install-systemd</code> 设为开机自启，并在浏览器打开日志中的本地 <code className="text-[#c5e8d6]">/setup</code> 配置台：
                        </p>
                        <pre className="overflow-x-auto rounded-xl bg-black/50 p-2 font-mono text-[11px] text-[#daf1ce] select-all">
                          {hwBridgeCmd}
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {trustedCameras.length > 0 && (
                <div className="space-y-2 border-t border-[#1d3e37] pt-3.5 text-xs">
                  <div className="text-[11px] font-medium tracking-wide text-[#9ec2b2]">
                    已绑定固定书桌机位
                  </div>
                  <div className="space-y-1.5">
                    {trustedCameras.map((cam) => (
                      <div
                        key={cam.id}
                        className="flex items-center justify-between gap-2 rounded-xl border border-[#224c42] bg-[#0c201c] px-3 py-2"
                      >
                        <div className="min-w-0 truncate text-[#d7eee2]">
                          {cam.device_name || cam.client_type || '固定观察眼'}
                        </div>
                        <button
                          type="button"
                          disabled={revokingCamId !== null}
                          onClick={() => void handleRevokeTrustedCamera(cam.id)}
                          className="shrink-0 rounded-lg border border-rose-500/35 px-2 py-0.5 text-[11px] text-rose-200 hover:bg-rose-950/50 disabled:opacity-50"
                        >
                          解绑
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="border-t border-[#1d3e37] pt-4 text-xs leading-relaxed text-[#7fa395]">
                只拍桌面纸笔，不拍人脸，不录视频文件，不向家长端推送实时画面。按暂停或换题立刻清空内存原图。
              </div>
            </aside>
            </div>
            <DeskWebEveningPlanCard
              plan={eveningPlan}
              pacing={eveningPacing}
              defaultSubject={subject}
              busy={planBusy}
              photoBusy={photoPlanBusy}
              onSavePlan={(p) => void handleSaveEveningPlan(p)}
              onStartItemInDesk={(it) => void handleStartPlanItem(it)}
              onParsePhoto={(f) => void handleParseHomeworkListPhoto(f)}
            />
          </div>
        )}

        {/* 场景 B: 做题中的 OLED 深色极简副屏大卡片 */}
        {problem && (
          <section
            className={`relative flex min-h-[440px] flex-1 flex-col justify-between rounded-[32px] border p-6 sm:p-10 text-center transition-all duration-500 ${
              pendingInvite
                ? 'border-amber-400/70 bg-[#14352f] shadow-[0_0_50px_rgba(245,193,114,0.18)]'
                : 'border-[#21473f] bg-[#12302a]'
            }`}
          >
            {/* 卡片顶栏 */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm text-[#a8c5b8]">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="font-semibold text-[#eaf3eb]">{problem.label}</span>
                {problem.subject === '科学' && (
                  <span className="rounded-full bg-[#1a435a] px-2.5 py-0.5 text-xs text-[#c7e6f5]">
                    🔬 科学
                  </span>
                )}
                {problem.problem_extract?.topic_tag && (
                  <span className="rounded-full bg-[#1a433a] px-2.5 py-0.5 text-xs text-[#c7e6d5]">
                    {problem.problem_extract.topic_tag}
                  </span>
                )}
                {problem.blueprint_status === 'extracting' && (
                  <span className="animate-pulse text-xs text-amber-200">识题中…</span>
                )}
                {problem.blueprint_status === 'solving' && (
                  <span className="animate-pulse text-xs text-emerald-200">
                    ✓ 题干已识 · 可随时求助
                  </span>
                )}
                {problem.blueprint_status === 'ready' && problem.problem_extract?.legible !== false && (
                  <span className="text-xs text-emerald-300">
                    ● 预解就绪{problem.draft_analysis_warm ? ' · 草稿已预热' : ''}
                  </span>
                )}
                {(problem.blueprint_status === 'failed' || problem.problem_extract?.legible === false) && (
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span className="rounded-full border border-amber-500/40 bg-amber-950/60 px-2.5 py-0.5 text-xs text-amber-200">
                      ⚠️ 原题偏糊或方向不正 · 可旋转或重拍
                    </span>
                    {problem.has_clean_frame && !session?.paused && (
                      <button
                        type="button"
                        disabled={rotateCleanBusy}
                        onClick={() => void handleRotateCleanProblem(90)}
                        className="rounded-xl border border-amber-400/45 bg-amber-900/40 px-2.5 py-0.5 text-xs text-amber-100 hover:bg-amber-900/60 disabled:opacity-50"
                      >
                        {rotateCleanBusy ? '旋转中…' : '🔄 旋转原题'}
                      </button>
                    )}
                    {problem.blueprint_status === 'failed' &&
                      problem.has_clean_frame &&
                      !session?.paused && (
                        <button
                          type="button"
                          disabled={retryPresolveBusy}
                          onClick={() => void handleRetryPresolve()}
                          className="rounded-xl border border-[#34695c] bg-[#163930] px-2.5 py-0.5 text-xs text-[#d9f3e3] disabled:opacity-50"
                        >
                          {retryPresolveBusy ? '重试中…' : '🔄 重试识题'}
                        </button>
                      )}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {(problem.problem_extract?.problem_text || problem.has_clean_frame) && (
                  <button
                    type="button"
                    onClick={() => setShowExtractPreview((v) => !v)}
                    className="rounded-xl border border-[#2a544b] px-3 py-1.5 text-xs text-[#cde2d7] hover:bg-[#1a423a]"
                  >
                    {showExtractPreview ? '收起题干核对' : '核对已识题干'}
                  </button>
                )}
                {!activeHint && !showCorrection && (problem.hints_given?.length || 0) > 0 && (
                  <button
                    type="button"
                    onClick={handleReopenLastHint}
                    className="rounded-xl border border-[#2a544b] px-3 py-1.5 text-xs text-[#cde2d7] hover:bg-[#1a423a]"
                  >
                    回顾上次线索
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowClock((v) => !v)}
                  className="rounded-xl border border-[#2a544b] px-3 py-1.5 font-mono text-xs text-[#cde2d7] hover:bg-[#1a423a]"
                >
                  {showClock ? formatDuration(localElapsed) : '查看用时'}
                </button>
                <button
                  type="button"
                  onClick={handleTogglePause}
                  className="rounded-xl border border-[#2a544b] px-3 py-1.5 text-xs text-[#cde2d7] hover:bg-[#1a423a]"
                >
                  {session?.paused ? '继续写' : '暂停'}
                </button>
              </div>
            </div>

            {/* 做题中的实时摄像头画面窗（一键切换专注隐屏 / 点图框单题） */}
            {session && !session.ended && session.camera_connected && (
              <div className="mt-4">
                <DeskWebLiveView
                  sessionId={session.session_id}
                  cameraConnected={session.camera_connected}
                  paused={session.paused}
                  cameraSettings={session.camera_settings}
                  cameraTelemetry={session.camera_telemetry}
                  lanPreviewUrl={session.camera_telemetry?.lan_preview_url}
                  previewRevision={session.preview_revision ?? 0}
                  remoteShutterBusy={remoteShutterBusy}
                  userId={user?.id}
                  onOpenErrorBook={() => navigate('/mistakes?status=0')}
                  onMistakeSaved={() => void refreshFocusData()}
                  onCheckCompleted={handleCheckCompleted}
                  onRedoMistake={(mid, subj) => void handleRedoMistakeDirect(mid, subj)}
                  onPracticeMistake={(mid) => void handlePracticeMistakeDirect(mid)}
                  onToggleLiveView={(enabled) =>
                    void handleUpdateCameraSettings({ live_view: enabled }, false)
                  }
                  onUpdateCameraSettings={(patch, trig) =>
                    void handleUpdateCameraSettings(patch, trig)
                  }
                  onCaptureClean={() => void handleRemoteCameraCapture('capture_clean')}
                  onCaptureCleanCropped={(box) =>
                    void handleRemoteCameraCapture('capture_clean', box)
                  }
                  onCaptureDraft={() => void handleRemoteCameraCapture('capture_draft')}
                  onRequestHdPreview={() => handleRemoteCameraCapture('capture_preview')}
                />
              </div>
            )}

            {/* 无原图旧错题重做时常驻展示文字题干卡片（支持 LaTeX），无需点开隐藏抽屉 */}
            {Boolean(problem.redo_mode) &&
              !problem.has_clean_frame &&
              Boolean(problem.problem_extract?.problem_text) &&
              !session?.paused && (
                <div className="mt-4 rounded-2xl border border-emerald-400/35 bg-[#0e2620] p-4 text-left space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-emerald-200">
                    <span>📄 本次重做错题（盖住旧稿 · 在纸上独立写出步骤）</span>
                    <span className="rounded-md bg-black/25 px-2 py-0.5 text-[11px] font-normal text-[#9bc2b1]">
                      {problem.redo_mode === 'solo_0' ? '零提示挑战' : '撤脚手架 · 最多 1 条线索'}
                    </span>
                  </div>
                  <div className="text-sm sm:text-base leading-relaxed text-[#eef6f0]">
                    <MathText text={problem.problem_extract!.problem_text} />
                  </div>
                </div>
              )}

            {/* 镜头草稿看不清提示条（防止横拍/反光导致连续识别失败无反馈） */}
            {problem.draft_legible === false && !session?.paused && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-400/45 bg-amber-950/35 px-4 py-2.5 text-left text-xs text-amber-100">
                <span>
                  ⚠️ 当前镜头画面偏斜或偏暗，AI 暂时看不清草稿；可先旋转画面或把当前题移到镜头中央
                </span>
                {session?.camera_connected && (
                  <button
                    type="button"
                    onClick={() => {
                      const cur = session.camera_settings?.rotation ?? 0
                      const next = (((cur + 90) % 360) as 0 | 90 | 180 | 270)
                      void handleUpdateCameraSettings(
                        { rotation: next },
                        !session.camera_settings?.live_view
                      )
                    }}
                    className="rounded-lg border border-amber-400/45 bg-amber-900/40 px-2.5 py-1 font-medium text-amber-100 hover:bg-amber-900/60"
                  >
                    🔄 旋转画面
                  </button>
                )}
              </div>
            )}

            {/* 草稿防呆静默哨兵顶部轻胶囊（仅抓高置信度低级算错/抄错，不占提示次数） */}
            {problem.slip_alert && !session?.paused && (
              <div className="mt-4 rounded-2xl border border-amber-400/45 bg-amber-950/35 px-4 py-3 text-left space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1 text-xs sm:text-sm font-medium text-amber-100">
                    <MathText text={`💡 ${problem.slip_alert.message}`} />
                  </div>
                  <div className="flex items-center gap-2 text-xs">
                    {problem.draft_frame_count > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowSlipDraftOverlay((v) => !v)}
                        className="rounded-lg border border-amber-400/40 bg-amber-900/40 px-2.5 py-1 text-amber-100 hover:bg-amber-900/60"
                      >
                        {showSlipDraftOverlay ? '收起该行' : '🎯 看该行'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleDismissSlipAlert()}
                      className="rounded-lg border border-[#3a6357] px-2.5 py-1 text-[#d4e8dd] hover:bg-[#183d35]"
                    >
                      知道了
                    </button>
                  </div>
                </div>
                {showSlipDraftOverlay && problem.draft_frame_count > 0 && (
                  <div className="relative mx-auto max-w-md overflow-hidden rounded-xl border border-amber-400/40 bg-black/45">
                    <img
                      src={`/api/desk/sessions/${session?.session_id}/draft-frame?rev=${problem.draft_revision}`}
                      alt="草稿防呆疑点行"
                      className="max-h-52 w-full object-contain"
                    />
                    {problem.slip_alert.focus_bbox && (
                      <div
                        title={problem.slip_alert.line_ref || '复核此处'}
                        style={{
                          left: `${problem.slip_alert.focus_bbox[0] * 100}%`,
                          top: `${problem.slip_alert.focus_bbox[1] * 100}%`,
                          width: `${(problem.slip_alert.focus_bbox[2] - problem.slip_alert.focus_bbox[0]) * 100}%`,
                          height: `${(problem.slip_alert.focus_bbox[3] - problem.slip_alert.focus_bbox[1]) * 100}%`,
                        }}
                        className="pointer-events-none absolute rounded-lg border-2 border-amber-300 bg-amber-300/15 shadow-[0_0_16px_rgba(251,191,36,0.45)]"
                      />
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 写完秒核对解答结果横幅（不扣提示次数 · 绝不剧透答案） */}
            {displayedVerification && !session?.paused && (
              <div
                className={`mt-4 rounded-2xl border p-4 text-left space-y-2 ${
                  displayedVerification.verdict === 'correct'
                    ? 'border-emerald-400/50 bg-emerald-950/45'
                    : displayedVerification.verdict === 'minor_slip' ||
                        displayedVerification.verdict === 'needs_rethink'
                      ? 'border-amber-400/50 bg-amber-950/35'
                      : 'border-[#2c5b50] bg-[#102924]'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-[#e6f5ed]">
                    {displayedVerification.verdict === 'correct'
                      ? '✅ 推导与结论核对正确！'
                      : displayedVerification.verdict === 'minor_slip'
                        ? '🔍 思路对，但有一处小瑕疵待核对'
                        : displayedVerification.verdict === 'needs_rethink'
                          ? '🧭 这一步方向可以再检视一下'
                          : '📝 核对结果'}
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="rounded-md bg-black/30 px-2 py-0.5 text-[11px] text-[#91b9a9]">
                      不扣提示次数 · 无剧透
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveVerification(null)
                        setDismissedVerifyTs(displayedVerification.ts)
                      }}
                      className="text-[#9ab9ac] hover:underline"
                    >
                      收起
                    </button>
                  </div>
                </div>
                <div className="text-sm text-[#f3f7f2]">
                  <MathText text={displayedVerification.feedback} />
                </div>
                {displayedVerification.first_issue_line &&
                  displayedVerification.verdict !== 'correct' && (
                    <div className="text-xs font-medium text-amber-200">
                      重点复核：<MathText text={displayedVerification.first_issue_line} />
                    </div>
                  )}
              </div>
            )}

            {/* 可折叠：核对已识题干与原图构图（纯题目核对，绝不含解答/蓝图） */}
            {showExtractPreview && (
              <div className="mt-4 rounded-2xl border border-[#285449] bg-[#0e231f] p-4 text-left space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#91b8a8]">
                  <span>已识别的原题内容（仅用于核对是否拍清，不含解答）</span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {problem.has_clean_frame && !session?.paused && (
                      <button
                        type="button"
                        disabled={rotateCleanBusy}
                        onClick={() => void handleRotateCleanProblem(90)}
                        className="rounded-lg border border-[#34695c] px-2.5 py-1 text-[#d7efe2] hover:bg-[#194037] disabled:opacity-50"
                      >
                        {rotateCleanBusy ? '旋转重识中…' : '🔄 旋转原题 90°'}
                      </button>
                    )}
                    {session?.camera_connected && (
                      <button
                        type="button"
                        disabled={remoteShutterBusy}
                        onClick={() => {
                          setShowExtractPreview(false)
                          void handleRemoteCameraCapture('capture_clean')
                        }}
                        className="rounded-lg border border-[#34695c] px-2.5 py-1 text-[#d7efe2] hover:bg-[#194037] disabled:opacity-50"
                      >
                        拍歪了，远程重拍原题
                      </button>
                    )}
                  </div>
                </div>
                {problem.problem_extract?.problem_text && (
                  <div className="text-sm leading-relaxed text-[#ecf4ee]">
                    <MathText text={problem.problem_extract.problem_text} />
                  </div>
                )}
                {problem.problem_extract?.given_conditions &&
                  problem.problem_extract.given_conditions.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 text-xs">
                      {problem.problem_extract.given_conditions.map((c, idx) => (
                          <span
                            key={idx}
                            className="rounded-lg bg-[#16362f] px-2 py-0.5 text-[#c0dfd0]"
                          >
                            <MathText text={c} />
                          </span>
                      ))}
                    </div>
                  )}
                {problem.has_clean_frame && (() => {
                  const cropBox = cleanCropCenter
                    ? computeWebCleanCropBox(cleanCropCenter, cleanCropPreset)
                    : null
                  return (
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#8eb8a7]">
                        <span>✂️ 整页有多题时，轻点原题图上对应题目即可框选单题重识</span>
                        <div className="flex flex-wrap items-center gap-1">
                          {(['compact', 'standard', 'tall'] as const).map((k) => (
                            <button
                              key={k}
                              type="button"
                              onClick={() => setCleanCropPreset(k)}
                              className={`rounded-lg px-2 py-0.5 text-[11px] transition ${
                                cleanCropPreset === k
                                  ? 'bg-[#daf1ce] font-semibold text-[#11392e]'
                                  : 'border border-[#2b584d] text-[#a7ccb9] hover:bg-[#173c33]'
                              }`}
                            >
                              {WEB_CLEAN_CROP_PRESETS[k].label}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div
                        onClick={(e) => {
                          if (session?.paused) return
                          const rect = e.currentTarget.getBoundingClientRect()
                          if (!rect.width || !rect.height) return
                          const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
                          const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))
                          setCleanCropCenter({ x, y })
                        }}
                        className="relative inline-block max-w-full cursor-crosshair overflow-hidden rounded-xl border border-[#244a41] bg-black/40"
                      >
                        <img
                          src={`/api/desk/sessions/${session?.session_id}/clean-frame?rev=${problem.clean_revision ?? problem.draft_revision}&thumb=1`}
                          alt="已定格原题预览"
                          className="block max-h-60 h-auto w-auto max-w-full select-none"
                        />
                        {cropBox && (
                          <div
                            style={{
                              left: `${cropBox[0] * 100}%`,
                              top: `${cropBox[1] * 100}%`,
                              width: `${(cropBox[2] - cropBox[0]) * 100}%`,
                              height: `${(cropBox[3] - cropBox[1]) * 100}%`,
                            }}
                            className="pointer-events-none absolute rounded-lg border-2 border-emerald-300 bg-emerald-400/15 shadow-[0_0_16px_rgba(52,211,153,0.4)]"
                          />
                        )}
                      </div>
                      {cropBox && !session?.paused && (
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <button
                            type="button"
                            disabled={cropCleanBusy}
                            onClick={() => void handleCropCleanProblem()}
                            className="rounded-xl bg-[#daf1ce] px-3 py-1.5 font-semibold text-[#11392e] disabled:opacity-50"
                          >
                            {cropCleanBusy ? '裁剪重识中…' : '✂️ 只裁出框中这题重识'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setCleanCropCenter(null)}
                            className="rounded-xl border border-[#2d5b4f] px-2.5 py-1.5 text-[#b5d4c5] hover:bg-[#173c33]"
                          >
                            取消框选
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })()}
              </div>
            )}

            {/* 卡片中央核心区 */}
            <div className="my-auto py-8 flex flex-col items-center justify-center">
              {session?.paused ? (
                <div className="space-y-3">
                  <div className="text-xs tracking-[0.16em] text-[#9ebfb1]">已暂停 · 待处理草稿图已清空</div>
                  <h2 className="text-2xl sm:text-3xl font-medium text-[#f4f5ec]">回来时再继续。</h2>
                </div>
              ) : hintLoading ? (
                <div className="space-y-3">
                  <div className="text-xs tracking-[0.16em] text-[#9ebfb1]">
                    {problem.draft_analysis_warm ? '已命中草稿缓存 · 快速拟一句提示' : '正在读你的草稿 · 拟一句短问句'}
                  </div>
                  <h2 className="text-xl sm:text-2xl font-medium animate-pulse text-[#daf1ce]">
                    正在轻声读你刚写的一步…
                  </h2>
                </div>
              ) : showCorrection ? (
                /* 点「看错了」后的局部框选 + 一句话纠偏视图 */
                <div className="w-full max-w-lg space-y-4">
                  <div className="text-xs tracking-[0.16em] text-amber-200/90">
                    已撤回旧提示 · 告诉我应该看哪一行
                  </div>
                  {problem.draft_frame_count > 0 && (
                    <div className="space-y-1.5">
                      <p className="text-xs text-[#a5c5b8]">轻点草稿图上的对应位置，让系统放大重读该局部：</p>
                      <div
                        onClick={handleTapDraftForFocus}
                        className="relative mx-auto max-w-md cursor-crosshair overflow-hidden rounded-2xl border border-[#316356] bg-black/40"
                      >
                        <img
                          src={`/api/desk/sessions/${session?.session_id}/draft-frame?rev=${problem.draft_revision}`}
                          alt="最新草稿局部"
                          className="w-full max-h-56 object-contain"
                        />
                        {focusBox && (
                          <div
                            style={{
                              left: `${focusBox.x1 * 100}%`,
                              top: `${focusBox.y1 * 100}%`,
                              width: `${(focusBox.x2 - focusBox.x1) * 100}%`,
                              height: `${(focusBox.y2 - focusBox.y1) * 100}%`,
                            }}
                            className="pointer-events-none absolute rounded-lg border-2 border-emerald-300 bg-emerald-300/15"
                          />
                        )}
                      </div>
                    </div>
                  )}
                  <input
                    type="text"
                    value={correctionNote}
                    onChange={(e) => setCorrectionNote(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !hintLoading) {
                        void handleRequestHint({
                          focusRegion: focusBox || undefined,
                          studentNote: correctionNote.trim() || undefined,
                        })
                      }
                    }}
                    placeholder="可选补充：例如“这一行写的是 DB，不是 AB”"
                    maxLength={80}
                    className="w-full min-h-11 rounded-2xl border border-[#2c584e] bg-[#0c201c] px-4 text-sm text-[#f3f5ec] placeholder-[#68897d]"
                  />
                </div>
              ) : activeHint ? (
                <div className="max-w-xl space-y-4">
                  <div className="flex flex-wrap items-center justify-center gap-2 text-xs tracking-[0.16em] text-[#bfe0cc]">
                    <span>
                      {activeHint.action === 'clarify_reading'
                        ? '先确认一下笔迹（不计入提示次数）'
                        : activeHint.action === 'micro_check'
                          ? '先做个 1 秒微判断（答完给更准线索）'
                          : activeHint.action === 'hold'
                            ? '快做出来啦'
                            : `线索 ${activeHint.hint_level || hintsUsed} / ${maxHints}`}
                    </span>
                    {speechAvailable &&
                      (activeHint.action === 'ask_question' ||
                        activeHint.action === 'clarify_reading') &&
                      activeHint.question && (
                        <button
                          type="button"
                          onClick={() => speakDeskText(activeHint.question || '')}
                          className="rounded-full border border-[#3a7566] bg-[#163f35] px-2.5 py-0.5 text-[11px] tracking-normal text-[#dcf7e7] hover:bg-[#1f5547]"
                        >
                          🔊 听这句
                        </button>
                      )}
                  </div>
                  {activeHint.action === 'micro_check' ? (
                    <div className="space-y-4">
                      <h2 className="text-xl sm:text-2xl font-semibold leading-relaxed text-[#f7f8f0]">
                        <MathText
                          text={activeHint.micro_check?.prompt || activeHint.question || ''}
                        />
                      </h2>
                      <div className="flex flex-col gap-2.5">
                        {(activeHint.micro_check?.options || []).map((opt) => (
                          <button
                            key={opt}
                            type="button"
                            disabled={hintLoading}
                            onClick={() => void handleRequestHint({ microCheckChoice: opt })}
                            className="min-h-12 w-full rounded-2xl border border-[#48997e] bg-[#163f35] px-4 py-2.5 text-sm sm:text-base font-semibold text-[#eefbf3] transition hover:bg-[#1f5447] disabled:opacity-50"
                          >
                            <MathText text={`👉 ${opt}`} />
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        disabled={hintLoading}
                        onClick={() => void handleRequestHint({ skipMicroCheck: true })}
                        className="text-xs text-[#a5c5b8] underline hover:text-[#dcf1e5] disabled:opacity-50"
                      >
                        我真卡住了，直接看下一条线索 →
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <h2 className="text-2xl sm:text-3xl font-semibold leading-relaxed text-[#f7f8f0]">
                        {activeHint.action === 'hold' ? (
                          '方向已经对了，最后一步留给你自己写完。'
                        ) : (
                          <MathText text={activeHint.question || ''} />
                        )}
                      </h2>
                      {activeHint.action === 'hold' && hintsUsed < maxHints && (
                        <button
                          type="button"
                          disabled={hintLoading}
                          onClick={() =>
                            void handleRequestHint({
                              forceHint: true,
                              studentNote: '我其实还没做出来，卡住了',
                            })
                          }
                          className="text-xs text-[#a5c5b8] underline hover:text-[#dcf1e5] disabled:opacity-50"
                        >
                          我其实还卡着，请给我一句提示 →
                        </button>
                      )}
                    </div>
                  )}

                  {/* SVG 动态示意微板书 */}
                  {activeHint.micro_board && (
                    <DeskWebMicroBoard
                      board={activeHint.micro_board}
                      onSpeakCaption={speechAvailable ? speakDeskText : undefined}
                    />
                  )}

                  {/* 笔迹澄清时提供一句话快速回复框 */}
                  {activeHint.action === 'clarify_reading' && (
                    <div className="mx-auto flex max-w-md gap-2 pt-2">
                      <input
                        type="text"
                        value={clarifyReply}
                        onChange={(e) => setClarifyReply(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && clarifyReply.trim() && !hintLoading) {
                            void handleRequestHint({ studentNote: clarifyReply.trim() })
                          }
                        }}
                        placeholder="比如：这里写的是 DB"
                        maxLength={60}
                        className="flex-1 min-h-11 rounded-2xl border border-[#306356] bg-[#0c201c] px-3.5 text-sm text-[#f3f5ec]"
                      />
                      <button
                        type="button"
                        disabled={!clarifyReply.trim() || hintLoading}
                        onClick={() => void handleRequestHint({ studentNote: clarifyReply.trim() })}
                        className="min-h-11 rounded-2xl bg-[#daf1ce] px-4 text-xs font-semibold text-[#11392e] disabled:opacity-40"
                      >
                        继续看
                      </button>
                    </div>
                  )}

                  {/* 线索可展开: 干净原图条件框 + 草稿疑点行定位 */}
                  {((activeHint.show_clean_diagram || activeHint.region) && problem.has_clean_frame) ||
                  (activeHint.draft_region && problem.draft_frame_count > 0) ? (
                    <div className="space-y-3 pt-2">
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        {(activeHint.show_clean_diagram || activeHint.region) &&
                          problem.has_clean_frame && (
                            <button
                              type="button"
                              onClick={() => setShowCleanOverlay((v) => !v)}
                              className="rounded-xl border border-[#3b6e61] bg-[#184138] px-4 py-2 text-xs text-[#d8efe2]"
                            >
                              {showCleanOverlay ? '收起干净原图' : '对照干净原图看条件'}
                            </button>
                          )}
                        {activeHint.draft_region && problem.draft_frame_count > 0 && (
                          <button
                            type="button"
                            onClick={() => setShowDraftHintOverlay((v) => !v)}
                            className="rounded-xl border border-amber-400/45 bg-amber-950/35 px-4 py-2 text-xs text-amber-100"
                          >
                            {showDraftHintOverlay
                              ? '收起草稿疑点行'
                              : `🎯 查看草稿疑点行（${activeHint.draft_region.label}）`}
                          </button>
                        )}
                      </div>
                      {showCleanOverlay && problem.has_clean_frame && (
                        <div className="relative mx-auto max-w-md overflow-hidden rounded-2xl border border-[#316356] bg-black/40">
                          <img
                            src={`/api/desk/sessions/${session?.session_id}/clean-frame?rev=${problem.clean_revision ?? problem.draft_revision}`}
                            alt="干净原题图"
                            className="w-full object-contain"
                          />
                          {activeHint.region?.bbox && (
                            <div
                              title={activeHint.region.label}
                              style={{
                                left: `${activeHint.region.bbox[0] * 100}%`,
                                top: `${activeHint.region.bbox[1] * 100}%`,
                                width: `${(activeHint.region.bbox[2] - activeHint.region.bbox[0]) * 100}%`,
                                height: `${(activeHint.region.bbox[3] - activeHint.region.bbox[1]) * 100}%`,
                              }}
                              className="pointer-events-none absolute rounded-lg border-2 border-amber-300 bg-amber-300/15 shadow-[0_0_16px_rgba(251,191,36,0.45)]"
                            />
                          )}
                        </div>
                      )}
                      {showDraftHintOverlay && activeHint.draft_region && problem.draft_frame_count > 0 && (
                        <div className="relative mx-auto max-w-md overflow-hidden rounded-2xl border border-amber-400/45 bg-black/40">
                          <img
                            src={`/api/desk/sessions/${session?.session_id}/draft-frame?rev=${problem.draft_revision}`}
                            alt="草稿疑点行定位"
                            className="w-full object-contain"
                          />
                          <div
                            title={activeHint.draft_region.label}
                            style={{
                              left: `${activeHint.draft_region.bbox[0] * 100}%`,
                              top: `${activeHint.draft_region.bbox[1] * 100}%`,
                              width: `${(activeHint.draft_region.bbox[2] - activeHint.draft_region.bbox[0]) * 100}%`,
                              height: `${(activeHint.draft_region.bbox[3] - activeHint.draft_region.bbox[1]) * 100}%`,
                            }}
                            className="pointer-events-none absolute rounded-lg border-2 border-amber-300 bg-amber-300/15 shadow-[0_0_16px_rgba(251,191,36,0.45)]"
                          />
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              ) : pendingInvite ? (
                <div className="max-w-lg space-y-3">
                  <div className="text-xs tracking-[0.16em] text-amber-200/90">
                    {pendingInvite.kind === 'time_check'
                      ? '留一点时间给后面的题'
                      : pendingInvite.kind === 'copy_slip'
                        ? '前面有个小细节'
                        : '给自己选一下'}
                  </div>
                  <h2 className="text-2xl sm:text-3xl font-medium text-[#f7f8f0]">
                    <MathText text={pendingInvite.message} />
                  </h2>
                  <p className="text-xs text-[#a5c5b8]">
                    正在有思路的话直接继续写，无需理会。
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  <svg
                    viewBox="0 0 80 60"
                    className="mx-auto h-14 w-16 opacity-80"
                    aria-hidden="true"
                  >
                    <path
                      d="M10 45C24 44 23 21 40 20S63 9 65 7C66 38 49 53 25 43M22 48Q37 40 52 25"
                      fill="none"
                      stroke="#b8dfc4"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <p className="text-sm text-[#a6c4b7]">
                    {hintsUsed >= maxHints
                      ? '两条线索都给过啦，试着写下最想问老师的那一步。'
                      : session?.occluded
                        ? '手挡住了纸面，已暂停停滞判断，移开后自动恢复。'
                        : '安静陪练中，放心在纸上推演。'}
                  </p>
                </div>
              )}
            </div>

            {/* 压轴多问可选聚焦标签 (帮模型直接对准卡住的小问) */}
            {!session?.paused && !activeHint && !showCorrection && !pendingInvite && hintsUsed < maxHints && (
              <div className="mb-3 flex flex-wrap items-center justify-center gap-1.5 text-xs">
                <span className="text-[#7fa395]">求助聚焦：</span>
                {(['', '第(1)问', '第(2)问', '第(3)问'] as const).map((tag) => (
                  <button
                    key={tag || 'all'}
                    type="button"
                    onClick={() => setSubQuestionFocus(tag)}
                    className={`rounded-xl px-2.5 py-1 transition ${
                      subQuestionFocus === tag
                        ? 'bg-[#215749] text-[#eff7f1] border border-[#4c8f7b]'
                        : 'border border-[#244940] text-[#95b8aa] hover:bg-[#173932]'
                    }`}
                  >
                    {tag || '整题'}
                  </button>
                ))}
              </div>
            )}

            {/* 卡片底栏按钮 (克制、大触控区) */}
            <div className="flex flex-wrap items-center justify-center gap-3">
              {session?.paused ? (
                <>
                  <button
                    type="button"
                    onClick={handleTogglePause}
                    className="min-h-12 rounded-2xl bg-[#daf1ce] px-6 text-sm font-semibold text-[#11392e]"
                  >
                    继续写
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowParkModal(true)}
                    className="min-h-12 rounded-2xl border border-[#2d584d] px-5 text-sm text-[#c4ddd1]"
                  >
                    先跳过
                  </button>
                </>
              ) : showCorrection ? (
                <>
                  <button
                    type="button"
                    disabled={hintLoading}
                    onClick={() =>
                      void handleRequestHint({
                        focusRegion: focusBox || undefined,
                        studentNote: correctionNote.trim() || undefined,
                      })
                    }
                    className="min-h-12 rounded-2xl bg-[#daf1ce] px-6 text-sm font-semibold text-[#11392e]"
                  >
                    重新看这一行并给提示
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowCorrection(false)}
                    className="min-h-12 rounded-2xl border border-[#356357] px-5 text-sm text-[#c4ddd1]"
                  >
                    算了，我自己想想
                  </button>
                </>
              ) : activeHint ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveHint(null)
                      setShowCleanOverlay(false)
                    }}
                    className="min-h-12 rounded-2xl bg-[#daf1ce] px-6 text-sm font-semibold text-[#11392e]"
                  >
                    我来试试
                  </button>
                  {activeHint.action === 'ask_question' && (
                    <button
                      type="button"
                      onClick={handleMisread}
                      className="min-h-12 rounded-2xl border border-[#356357] px-5 text-sm text-[#c4ddd1] hover:bg-[#1a433a]"
                    >
                      看错了
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setShowParkModal(true)}
                    className="min-h-12 rounded-2xl px-4 text-sm text-[#a5c5b8] hover:bg-[#1a433a]"
                  >
                    先跳过
                  </button>
                </>
              ) : pendingInvite ? (
                <>
                  {(pendingInvite.kind === 'hint_invite' || pendingInvite.kind === 'copy_slip') &&
                    hintsUsed < maxHints && (
                      <button
                        type="button"
                        onClick={() => void handleRequestHint()}
                        className="min-h-12 rounded-2xl bg-[#daf1ce] px-6 text-sm font-semibold text-[#11392e]"
                      >
                        {pendingInvite.kind === 'copy_slip' ? '指一下哪一行' : '给我一点提示'}
                      </button>
                    )}
                  {pendingInvite.kind === 'time_check' && (
                    <button
                      type="button"
                      onClick={() => setShowParkModal(true)}
                      className="min-h-12 rounded-2xl bg-[#daf1ce] px-6 text-sm font-semibold text-[#11392e]"
                    >
                      留个记号，先往下做
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleDismissInvite}
                    className="min-h-12 rounded-2xl border border-[#356357] px-5 text-sm text-[#e4f2e8] hover:bg-[#1a433a]"
                  >
                    {pendingInvite.kind === 'time_check'
                      ? '有思路，我想继续'
                      : pendingInvite.kind === 'copy_slip'
                        ? '我自己核对一下'
                        : '我再想想'}
                  </button>
                  {pendingInvite.kind !== 'time_check' && (
                    <button
                      type="button"
                      onClick={() => setShowParkModal(true)}
                      className="min-h-12 rounded-2xl px-4 text-sm text-[#a5c5b8] hover:bg-[#1a433a]"
                    >
                      先跳过
                    </button>
                  )}
                </>
              ) : (
                <>
                  {hintsUsed < maxHints && (
                    <button
                      type="button"
                      disabled={hintLoading}
                      onClick={() => void handleRequestHint()}
                      className="min-h-12 rounded-2xl border border-[#3c7465] bg-[#18443a] px-6 text-sm font-medium text-[#eaf5ed] hover:bg-[#20574a]"
                    >
                      {hintsUsed === 0 ? '我需要提示' : '试过了，再给一句'}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={verifyLoading || hintLoading}
                    onClick={() => void handleVerifySolution()}
                    className="min-h-12 rounded-2xl border border-emerald-500/40 bg-emerald-950/40 px-5 text-sm font-medium text-emerald-100 hover:bg-emerald-900/50 disabled:opacity-45"
                  >
                    {verifyLoading ? '核对中…' : '✓ 核对解答'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleFinish(false)}
                    className="min-h-12 rounded-2xl border border-[#2d584d] px-5 text-sm text-[#d6eae0] hover:bg-[#1a433a]"
                  >
                    写完了
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowParkModal(true)}
                    className="min-h-12 rounded-2xl px-4 text-sm text-[#a5c5b8] hover:bg-[#1a433a]"
                  >
                    先跳过
                  </button>
                </>
              )}
            </div>

            {/* 已连 iPhone 时的远程快门控制条 (免起身、不碰灯杆) */}
            {session?.camera_connected && !session?.paused && !showCorrection && (
              <div className="mt-5 flex flex-wrap items-center justify-center gap-3 border-t border-[#1c4038] pt-4 text-xs">
                <button
                  type="button"
                  disabled={remoteShutterBusy}
                  onClick={() => void handleRemoteCameraCapture('capture_clean')}
                  className={`rounded-xl px-3.5 py-2 font-medium transition disabled:opacity-50 ${
                    !problem.has_clean_frame
                      ? 'bg-[#215749] text-[#e7f6ec] border border-[#4d937e]'
                      : 'border border-[#2b584d] text-[#b4d4c6] hover:bg-[#183d35]'
                  }`}
                >
                  {problem.has_clean_frame ? '📸 远程重拍原题 (T0)' : '📸 远程拍原题 (T0)'}
                </button>
                <button
                  type="button"
                  disabled={remoteShutterBusy}
                  onClick={() => void handleRemoteCameraCapture('capture_draft')}
                  className="rounded-xl border border-[#2b584d] px-3.5 py-2 text-[#b4d4c6] hover:bg-[#183d35] disabled:opacity-50"
                >
                  📝 远程同步草稿
                </button>
              </div>
            )}

            {/* 未连 iPhone 或相机失联时的单机补救入口 */}
            {(!session?.camera_connected || cameraStale) && !session?.paused && !showCorrection && (
              <div className="mt-5 flex flex-wrap items-center justify-center gap-4 border-t border-[#1c4038] pt-4 text-xs text-[#83a99a]">
                <input
                  ref={cleanFileInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    if (f) void handleSingleDeviceFile('clean', f)
                    e.target.value = ''
                  }}
                />
                <input
                  ref={draftFileInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    if (f) void handleSingleDeviceFile('draft', f)
                    e.target.value = ''
                  }}
                />
                <button
                  type="button"
                  onClick={() => cleanFileInputRef.current?.click()}
                  className="underline hover:text-[#cde6d8]"
                >
                  {problem.has_clean_frame ? '重拍干净原题' : '单机拍原题(T0预解)'}
                </button>
                {hintsUsed < maxHints && (
                  <button
                    type="button"
                    onClick={() => draftFileInputRef.current?.click()}
                    className="underline hover:text-[#cde6d8]"
                  >
                    单机拍当前草稿求助
                  </button>
                )}
              </div>
            )}
          </section>
        )}

        {/* 体面止损弹窗: 写一句 "我已知道___, 还没弄懂___" 再跳过 */}
        {showParkModal && problem && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
            <div className="w-full max-w-lg rounded-3xl border border-[#2c5e52] bg-[#122e28] p-6 sm:p-7 space-y-4 text-left">
              <div>
                <div className="text-xs uppercase tracking-[0.16em] text-[#8db8a6]">体面收笔 · 留到回看</div>
                <h3 className="mt-1 text-xl font-semibold text-[#f5f6ee]">在纸上或这里留一句</h3>
                <p className="mt-1 text-xs text-[#a5c5b8]">
                  记录下卡在哪一步，明天盖住旧稿独立写第一步，或带着这句话直接问老师。
                </p>
              </div>
              <div className="space-y-3 text-sm">
                <label className="block space-y-1">
                  <span className="text-[#b3cfc3]">我已知道…</span>
                  <input
                    type="text"
                    value={parkKnown}
                    onChange={(e) => setParkKnown(e.target.value)}
                    placeholder="例如：两个三角形相似 / 已经配完方"
                    className="w-full min-h-11 rounded-2xl border border-[#2c584e] bg-[#0c201c] px-3.5 text-[#f3f5ec]"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[#b3cfc3]">还没弄懂…</span>
                  <input
                    type="text"
                    value={parkStuck}
                    onChange={(e) => setParkStuck(e.target.value)}
                    placeholder="例如：怎样用上梯形面积 / 怎么用取值范围"
                    className="w-full min-h-11 rounded-2xl border border-[#2c584e] bg-[#0c201c] px-3.5 text-[#f3f5ec]"
                  />
                </label>
                <label className="flex items-center gap-2.5 pt-1 text-xs text-[#cde2d7]">
                  <input
                    type="checkbox"
                    checked={saveToMistakes}
                    onChange={(e) => setSaveToMistakes(e.target.checked)}
                    className="accent-emerald-400"
                  />
                  <span>同时收入错题本（不写入答案，留给明早独立突破）</span>
                </label>
              </div>
              <div className="flex justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setShowParkModal(false)}
                  className="min-h-11 rounded-2xl border border-[#2b544b] px-4 text-sm text-[#b9d3c7]"
                >
                  返回继续
                </button>
                <button
                  type="button"
                  onClick={() => void handleFinish(true)}
                  className="min-h-11 rounded-2xl bg-[#daf1ce] px-5 text-sm font-semibold text-[#11392e]"
                >
                  留好记号，做下一题
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 昨晚 2 分钟微复盘 & 错题本待攻克（支持一键上灯杆重做与零提示挑战） */}
        {!problem &&
          yesterdayReview &&
          (yesterdayReview.items.length > 0 ||
            (yesterdayReview.errorbook_suggestions?.length || 0) > 0) && (
          <section className="rounded-3xl border border-[#28564a] bg-[#112c26] p-6 space-y-5">
            {yesterdayReview.items.length > 0 && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-base font-semibold text-[#eaf5ee]">
                      🌙 昨晚 2 分钟微复盘（待巩固 {yesterdayReview.total_pending} 题）
                    </h2>
                    <p className="text-xs text-[#8cb4a3]">
                      盖住旧稿独立写出第一步
                      {(yesterdayReview.fire_compressed_count || 0) > 0
                        ? ` · FIRe 已合并免练 ${yesterdayReview.fire_compressed_count} 道基础前驱题`
                        : ''}
                    </p>
                  </div>
                </div>
                <div className="space-y-3">
                  {yesterdayReview.items.map((item) => {
                    const isBusy = reviewBusyId === item.id
                    return (
                      <div
                        key={item.id}
                        className="rounded-2xl border border-[#1f483e] bg-[#0d221d] p-4 space-y-2.5"
                      >
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-semibold text-[#eef6f0]">
                            {item.subject === '科学' ? '🔬 ' : ''}
                            {item.problem_label}
                          </span>
                          {item.topic_tag && (
                            <span className="rounded-lg bg-[#193f36] px-2 py-0.5 text-[#a9d1be]">
                              {item.topic_tag}
                            </span>
                          )}
                          {item.stuck_reason_label && (
                            <span className="rounded-lg bg-amber-950/60 px-2 py-0.5 text-amber-200">
                              {item.stuck_reason_label}
                            </span>
                          )}
                        </div>
                        <div className="text-sm text-[#e6f3ea]">
                          <MathText text={item.transfer_prompt} />
                        </div>
                        {item.park_note && (
                          <div className="text-xs text-[#a5c5b8]">
                            <MathText text={`昨晚记号：${item.park_note}`} />
                          </div>
                        )}
                        <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleStartRedoFromMistake(item, 'fading_1')}
                            className="rounded-xl bg-[#daf1ce] px-3 py-1.5 font-semibold text-[#11392e] disabled:opacity-50"
                          >
                            上灯杆重做
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleStartRedoFromMistake(item, 'solo_0')}
                            className="rounded-xl border border-amber-400/45 bg-amber-950/35 px-3 py-1.5 text-amber-100 disabled:opacity-50"
                          >
                            零提示挑战
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleTransferUpdate(item.id, 'step1_ok')}
                            className="rounded-xl border border-[#2c5e52] px-2.5 py-1.5 text-[#cde6d8] hover:bg-[#194339] disabled:opacity-50"
                          >
                            第一步独立 ✓
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleTransferUpdate(item.id, 'full_ok')}
                            className="rounded-xl border border-[#3c7465] px-2.5 py-1.5 text-[#c8edd9] hover:bg-[#194339] disabled:opacity-50"
                          >
                            整题做对 ✓
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {(yesterdayReview.errorbook_suggestions?.length || 0) > 0 && (
              <div className="space-y-3">
                <div>
                  <h2 className="text-base font-semibold text-[#eaf5ee]">
                    🔥 错题本待攻克（一键上灯杆重做，做对自动标掌握）
                  </h2>
                  <p className="text-xs text-[#8cb4a3]">
                    直接从历史未掌握错题挑 1 题在纸上独立攻克，做对后自动同步标记已掌握
                  </p>
                </div>
                <div className="space-y-2.5">
                  {yesterdayReview.errorbook_suggestions!.map((eb) => {
                    const isBusy = errorbookBusyId === eb.mistake_id
                    return (
                      <div
                        key={eb.mistake_id}
                        className="rounded-2xl border border-[#245246] bg-[#0d221d] p-4 space-y-2"
                      >
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="rounded-lg bg-[#193f36] px-2 py-0.5 text-[#b7decb]">
                            {eb.subject === '科学' ? '🔬 科学' : `📐 ${eb.subject || '数学'}`}
                          </span>
                          <span className="font-semibold text-[#eef6f0]">
                            <MathText text={eb.title} />
                          </span>
                        </div>
                        {eb.reason && (
                          <div className="text-xs text-[#9ac0b0]">
                            <MathText text={eb.reason} />
                          </div>
                        )}
                        <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleStartRedoFromErrorbook(eb, 'fading_1')}
                            className="rounded-xl bg-[#daf1ce] px-3 py-1.5 font-semibold text-[#11392e] disabled:opacity-50"
                          >
                            {isBusy ? '启动中…' : '上灯杆重做'}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleStartRedoFromErrorbook(eb, 'solo_0')}
                            className="rounded-xl border border-amber-400/45 bg-amber-950/35 px-3 py-1.5 text-amber-100 disabled:opacity-50"
                          >
                            零提示挑战
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </section>
        )}

        {/* 最近 14 天陪练、A/B 家庭实验统计、周末微练与纯净 PDF 导出 */}
        {!problem && logs.length > 0 && (
          <section className="rounded-3xl border border-[#1d3e37] bg-[#102621] p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-[#e6f0e9]">近 14 天陪练与次日复查</h2>
                <span className="text-xs text-[#82a697]">
                  次日盖住旧稿，检验能否独立写出第一步
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {(['all', '数学', '科学'] as const).map((sub) => (
                  <button
                    key={sub}
                    type="button"
                    onClick={() => setHistorySubject(sub)}
                    className={`rounded-xl px-2.5 py-1.5 transition ${
                      historySubject === sub
                        ? 'bg-[#daf1ce] font-semibold text-[#11392e]'
                        : 'border border-[#2a544b] text-[#b7d6c8] hover:bg-[#173a32]'
                    }`}
                  >
                    {sub === 'all' ? '全部' : sub === '科学' ? '🔬 科学' : '📐 数学'}
                  </button>
                ))}
                <button
                  type="button"
                  disabled={weekendDrillBusy}
                  onClick={() => void handleGenerateWeekendDrill()}
                  className="rounded-xl border border-[#3c7465] bg-[#163f35] px-3 py-1.5 text-[#d8f3e4] hover:bg-[#1f5447] disabled:opacity-50"
                >
                  {weekendDrillBusy ? '生成中…' : '🎯 生成周末第一步微练'}
                </button>
                <a
                  href={api.getDeskWorksheetPdfUrl({ days: 14, subject: historySubject })}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded-xl border border-[#2a544b] px-3 py-1.5 text-[#cde6d8] hover:bg-[#173a32]"
                >
                  🖨️ 导出 A4 纯净错题卷 PDF
                </a>
                {stats && stats.overall.count > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowStats((v) => !v)}
                    className="rounded-xl border border-[#2a544b] px-3 py-1.5 text-[#b7d6c8] hover:bg-[#173a32]"
                  >
                    {showStats ? '收起 A/B 对照' : '查看两周 A/B 对照'}
                  </button>
                )}
              </div>
            </div>

            {weekendDrill && weekendDrill.drills.length > 0 && (
              <div className="space-y-3 rounded-2xl border border-[#2c5e52] bg-[#0d201c] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-[#e6f5ed]">
                    🎯 周末第一步突破微练 · 专攻「{weekendDrill.focus_label}」
                  </span>
                  <button
                    type="button"
                    onClick={() => setWeekendDrill(null)}
                    className="text-[#9ec2b2] hover:underline"
                  >
                    收起
                  </button>
                </div>
                <div className="grid gap-3 md:grid-cols-2">
                  {weekendDrill.drills.map((d, idx) => (
                    <div
                      key={`${d.title}_${idx}`}
                      className="rounded-xl border border-[#1f483e] bg-[#122b26] p-3.5 space-y-2 text-xs"
                    >
                      <div className="font-semibold text-[#eef6f0]">
                        {idx + 1}. {d.title}（{d.topic_tag}）
                      </div>
                      <div className="text-sm leading-relaxed text-[#ecf4ee]">
                        <MathText text={d.problem_text} />
                      </div>
                      <div className="text-amber-200">
                        <MathText text={`目标：${d.first_step_goal}`} />
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setRevealedDrillIdx((prev) => ({ ...prev, [idx]: !prev[idx] }))
                        }
                        className="rounded-lg border border-[#2f6255] px-2.5 py-1 text-[#c6e4d5] hover:bg-[#194339]"
                      >
                        {revealedDrillIdx[idx] ? '收起核对线索' : '写完第一步后点此核对线索'}
                      </button>
                      {revealedDrillIdx[idx] && (
                        <div className="text-emerald-200">
                          <MathText text={`线索：${d.self_check_clue}`} />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {showStats && stats && (
              <div className="grid gap-3 sm:grid-cols-2 rounded-2xl border border-[#1f443c] bg-[#0d201c] p-4 text-xs">
                {[
                  { title: 'A 组 · 固定时间轻提醒', bucket: stats.A_timer },
                  { title: 'B 组 · 纸面进度感知', bucket: stats.B_vision },
                ].map(({ title, bucket }) => (
                  <div key={title} className="space-y-1.5 rounded-xl bg-[#122b26] p-3">
                    <div className="font-semibold text-[#dceee3]">{title}</div>
                    {bucket.count === 0 ? (
                      <div className="text-[#789b8d]">暂无记录</div>
                    ) : (
                      <div className="grid grid-cols-2 gap-1 text-[#a5c5b8]">
                        <span>题数：{bucket.count}</span>
                        <span>均耗：{formatDuration(bucket.avg_duration_sec)}</span>
                        <span>最长：{formatDuration(bucket.max_duration_sec)}</span>
                        <span>均提示：{bucket.avg_hints} 条</span>
                        <span>认错撤回：{bucket.misread_total} 次</span>
                        <span>
                          次日通过：
                          {bucket.transfer_pass_rate !== null
                            ? `${Math.round(bucket.transfer_pass_rate * 100)}%`
                            : '待测'}
                        </span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            <div className="divide-y divide-[#1b3a33]">
              {visibleLogs.slice(0, 10).map((item) => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"
                >
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-[#eef4ec]">{item.problem_label}</span>
                      {item.topic_tag && (
                        <span className="rounded-lg bg-[#183b33] px-2 py-0.5 text-xs text-[#a9d1be]">
                          {item.topic_tag}
                        </span>
                      )}
                      <span className="text-xs text-[#7fa395]">
                        {item.study_date} · {item.experiment_mode === 'B_vision' ? 'B 纸面' : 'A 计时'} ·{' '}
                        {formatDuration(item.duration_sec)} · {item.hints_count} 条提示
                      </span>
                    </div>
                    {item.park_note && (
                      <div className="text-xs text-[#b5d0c4]">
                        <MathText text={item.park_note} />
                      </div>
                    )}
                    {item.transfer_prompt && (
                      <div className="text-xs text-amber-200/80">
                        <MathText text={item.transfer_prompt} />
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 text-xs">
                    {item.transfer_status === 'pending' ? (
                      <>
                        <button
                          type="button"
                          onClick={() => void handleTransferUpdate(item.id, 'step1_ok')}
                          className="rounded-xl border border-[#2c5e52] px-2.5 py-1 text-[#cde6d8] hover:bg-[#194339]"
                        >
                          第一步独立 ✓
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleTransferUpdate(item.id, 'full_ok')}
                          className="rounded-xl bg-[#daf1ce] px-2.5 py-1 font-medium text-[#11392e]"
                        >
                          整题做对 ✓
                        </button>
                      </>
                    ) : (
                      <span className="rounded-xl bg-[#183f35] px-2.5 py-1 text-[#9cd6b8]">
                        {item.transfer_status === 'full_ok'
                          ? '次日整题通过 ✓'
                          : item.transfer_status === 'step1_ok'
                            ? '次日第一步通过 ✓'
                            : '已跳过复查'}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
      </main>

      {session && (
        <DeskWebSheetMapModal
          visible={sheetModalOpen}
          sessionId={session.session_id}
          sheetRevision={session.sheet_revision || 0}
          items={session.sheet_items || []}
          busy={sheetBusy}
          onClose={() => setSheetModalOpen(false)}
          onRescan={() => void handleRescanSheet()}
          onSelectItem={(it) => void handleSelectSheetItem(it)}
          onSelectCustomBox={(box) => void handleSelectCustomSheetBox(box)}
        />
      )}
    </div>
  )
}
