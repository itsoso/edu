import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import AsyncStorage from '@react-native-async-storage/async-storage'
import {
  ActivityIndicator,
  Alert,
  AppState,
  AppStateStatus,
  Image,
  ImageSourcePropType,
  LayoutChangeEvent,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { launchCamera } from 'react-native-image-picker'
import {
  api,
  authedImageSource,
  DeskCameraSettings,
  DeskConfig,
  DeskErrorbookSuggestion,
  DeskEveningPacing,
  DeskEveningPlan,
  DeskEveningPlanItem,
  DeskExperimentStats,
  DeskFinishResponse,
  DeskHintResponse,
  deskImageSource,
  DeskLogItem,
  DeskPrereqGap,
  DeskRegion,
  DeskSessionState,
  DeskSheetItem,
  DeskStuckReason,
  DeskSubject,
  DeskTrustedCameraItem,
  DeskVerificationResult,
  DeskWeekendDrillResponse,
  DeskYesterdayReviewItem,
  getCachedToken,
  loadToken,
  Mistake,
} from '../lib/api'
import {
  buildDeskStartProblemPayload,
  DEFAULT_DESK_PACING_PREFS,
  DeskRhythmKey,
  DeskSleepGuardHour,
  expandBoxToProblemCrop,
  isDeskSessionVisuallyEqual,
  loadDeskPacingPrefs,
  saveDeskPacingPrefs,
} from '../lib/deskPacing'
import { API_BASE_URL } from '../lib/config'
import { useAuth } from '../lib/auth'
import { useResponsive } from '../lib/responsive'
import { deskCameraNative } from '../lib/deskCameraNative'
import {
  DESK_EXPOSURE_LABELS,
  nextDeskExposure,
  normalizeDeskExposure,
  saveDeskDeviceRole,
} from '../lib/deskDeviceRole'
import { exportPrintableWorksheetPdf } from '../lib/deskWorksheetExport'
import {
  DEFAULT_DESK_VOICE_PREFS,
  DeskVoiceCapabilities,
  deskVoiceNative,
  DeskVoicePrefs,
  loadDeskVoicePrefs,
  saveDeskVoicePrefs,
  subscribeDeskVoicePrefs,
} from '../lib/deskVoice'
import DeskCameraPairingPanel from '../components/DeskCameraPairingPanel'
import DeskCleanCropModal from '../components/DeskCleanCropModal'
import DeskEveningPlanCard from '../components/DeskEveningPlanCard'
import DeskFinishSummaryCard from '../components/DeskFinishSummaryCard'
import DeskFirstStepDrillModal from '../components/DeskFirstStepDrillModal'
import DeskHistorySection from '../components/DeskHistorySection'
import DeskLiveCameraView from '../components/DeskLiveCameraView'
import DeskLiveStatusStrip from '../components/DeskLiveStatusStrip'
import DeskMicroBoardCard from '../components/DeskMicroBoardCard'
import DeskParentWeeklyCard from '../components/DeskParentWeeklyCard'
import DeskParkModal, { DeskParkSubmitPayload } from '../components/DeskParkModal'
import DeskPhoneThumbBar from '../components/DeskPhoneThumbBar'
import DeskSheetMapModal from '../components/DeskSheetMapModal'
import DeskSplitRailPanel from '../components/DeskSplitRailPanel'
import DeskStartCard from '../components/DeskStartCard'
import DeskTranslatePanel, {
  DeskLastCheckSummary,
  MobileTranslateCropRequest,
} from '../components/DeskTranslatePanel'
import DeskVerifyBanner from '../components/DeskVerifyBanner'
import DeskYesterdayReviewCard from '../components/DeskYesterdayReviewCard'
import ImageLightboxModal from '../components/ImageLightboxModal'
import MathText from '../components/MathText'

type FocusBox = { x1: number; y1: number; x2: number; y2: number }
type SubQuestionTag = '' | '第(1)问' | '第(2)问' | '第(3)问'
type DeskRoutedVoiceCmd = {
  matched: boolean
  intent:
    | 'check_work'
    | 'translate'
    | 'ask_followup'
    | 'verify'
    | 'hint'
    | 'misread'
    | 'capture_clean'
    | 'park'
    | 'finish'
    | 'pause'
    | 'none'
  studentNote: string
  question: string
}

function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
}

export default function DeskScreen({ navigation, route }: any) {
  const { user } = useAuth()
  const { usableWidth, isTablet, isLandscape } = useResponsive()
  const isStudent = user?.role === 'student'
  // 动态按扣除不对称安全区后的实际可用宽度决定是否启用横屏双栏（自动兼容 iPhone Duo 951×669 展开态与 iPad Pro）
  const isWideSplit = usableWidth >= 820 && isLandscape
  const deskMaxWidth = isWideSplit ? 1160 : isTablet ? 780 : undefined
  const deskHPadding = deskMaxWidth ? Math.max(16, Math.round((usableWidth - deskMaxWidth) / 2)) : 16

  const [authToken, setAuthToken] = useState<string | null>(() => getCachedToken())
  const [config, setConfig] = useState<DeskConfig | null>(null)
  const [session, setSession] = useState<DeskSessionState | null>(null)
  const [logs, setLogs] = useState<DeskLogItem[]>([])
  const [stats, setStats] = useState<DeskExperimentStats | null>(null)
  const [trustedCameras, setTrustedCameras] = useState<DeskTrustedCameraItem[]>([])
  const [yesterdayReview, setYesterdayReview] = useState<DeskYesterdayReviewItem[]>([])
  const [yesterdayPendingTotal, setYesterdayPendingTotal] = useState(0)
  const [yesterdayFireCompressed, setYesterdayFireCompressed] = useState(0)
  const [yesterdayPrereqGaps, setYesterdayPrereqGaps] = useState<DeskPrereqGap[]>([])
  const [errorbookSuggestions, setErrorbookSuggestions] = useState<DeskErrorbookSuggestion[]>([])
  const [reviewBusyId, setReviewBusyId] = useState<number | null>(null)
  const [eveningPlan, setEveningPlan] = useState<DeskEveningPlan | null>(null)
  const [eveningPacing, setEveningPacing] = useState<DeskEveningPacing | null>(null)
  const [eveningPlanBusy, setEveningPlanBusy] = useState(false)
  const [eveningPhotoBusy, setEveningPhotoBusy] = useState(false)
  const [sheetScanBusy, setSheetScanBusy] = useState(false)
  const [sheetMapOpen, setSheetMapOpen] = useState(false)
  const [lastFinishSummary, setLastFinishSummary] = useState<DeskFinishResponse | null>(null)
  const [eveningPlanLoadError, setEveningPlanLoadError] = useState<string | null>(null)
  // 轻语音伴学（默认静默，按需开启，绝不保存录音）
  const [voicePrefs, setVoicePrefs] = useState<DeskVoicePrefs>(DEFAULT_DESK_VOICE_PREFS)
  const [voiceCaps, setVoiceCaps] = useState<DeskVoiceCapabilities>({
    ttsSupported: deskVoiceNative.isSupported,
    speechAvailable: false,
    onDeviceSupported: false,
  })
  const [voiceSpeaking, setVoiceSpeaking] = useState(false)
  const [voiceListeningMode, setVoiceListeningMode] = useState<'oneshot' | 'wake' | null>(null)
  const [voicePartialText, setVoicePartialText] = useState('')
  const [weekendDrill, setWeekendDrill] = useState<DeskWeekendDrillResponse | null>(null)
  const [drillModalOpen, setDrillModalOpen] = useState(false)
  const [drillLoading, setDrillLoading] = useState(false)
  const [revealedDrillIdx, setRevealedDrillIdx] = useState<Record<number, boolean>>({})
  const [showStats, setShowStats] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)

  // 开题表单状态（双机原生默认 B 纸面进度，节奏与睡眠守护时间自动持久化）
  const [experimentMode, setExperimentMode] = useState<'A_timer' | 'B_vision'>('B_vision')
  const [sleepGuard, setSleepGuard] = useState(DEFAULT_DESK_PACING_PREFS.sleepGuardEnabled)
  const [sleepGuardHour, setSleepGuardHour] = useState<DeskSleepGuardHour>(
    DEFAULT_DESK_PACING_PREFS.sleepGuardHour
  )
  const [slipSentinelEnabled, setSlipSentinelEnabled] = useState<boolean>(
    DEFAULT_DESK_PACING_PREFS.slipSentinelEnabled ?? true
  )
  const [defaultSubject, setDefaultSubject] = useState<DeskSubject>(
    DEFAULT_DESK_PACING_PREFS.defaultSubject ?? '数学'
  )
  const [rhythmKey, setRhythmKey] = useState<DeskRhythmKey>(DEFAULT_DESK_PACING_PREFS.rhythmKey)
  const [startingProblem, setStartingProblem] = useState(false)
  const [cropBusy, setCropBusy] = useState(false)
  const [rotateCleanBusy, setRotateCleanBusy] = useState(false)
  const [retryPresolveBusy, setRetryPresolveBusy] = useState(false)
  const [verifyLoading, setVerifyLoading] = useState(false)
  const [activeVerification, setActiveVerification] = useState<DeskVerificationResult | null>(null)
  const [dismissedVerifyTs, setDismissedVerifyTs] = useState<number | null>(null)
  const [exportingPdf, setExportingPdf] = useState(false)
  const [netDegraded, setNetDegraded] = useState(false)

  // 运行态视图状态
  const [showClock, setShowClock] = useState(false)
  const [localElapsed, setLocalElapsed] = useState(0)
  const [activeHint, setActiveHint] = useState<DeskHintResponse | null>(null)
  const [hintLoading, setHintLoading] = useState(false)
  const [hintStatusText, setHintStatusText] = useState('')
  const [showCleanOverlay, setShowCleanOverlay] = useState(false)
  const [cleanCropModalOpen, setCleanCropModalOpen] = useState(false)
  const [showExtractPreview, setShowExtractPreview] = useState(false)
  const [showMidCalibration, setShowMidCalibration] = useState(false)
  const [showSplitRail, setShowSplitRail] = useState(true)
  const [standaloneTranslateOpen, setStandaloneTranslateOpen] = useState(false)
  const [standaloneInitialVocab, setStandaloneInitialVocab] = useState(false)
  const [standaloneRestoreLatestCheck, setStandaloneRestoreLatestCheck] = useState(false)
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
  const [railTab, setRailTab] = useState<'clean' | 'draft' | 'preview' | 'extract'>('clean')
  const [railFocusBox, setRailFocusBox] = useState<FocusBox | null>(null)
  const [subQuestionFocus, setSubQuestionFocus] = useState<SubQuestionTag>('')
  const [remoteShutterBusy, setRemoteShutterBusy] = useState(false)

  // “看错了”局部框选 & 笔迹澄清
  const [showCorrection, setShowCorrection] = useState(false)
  const [focusBox, setFocusBox] = useState<FocusBox | null>(null)
  const [draftImgSize, setDraftImgSize] = useState({ width: 0, height: 0 })
  const [correctionNote, setCorrectionNote] = useState('')
  const [clarifyReply, setClarifyReply] = useState('')

  // 体面止损弹窗（输入状态由 DeskParkModal 独立持有，避免打字触发整页重绘）
  const [showParkModal, setShowParkModal] = useState(false)
  const [parkBusy, setParkBusy] = useState(false)
  const [lightbox, setLightbox] = useState<{
    source: ImageSourcePropType
    title: string
    subtitle?: string
    highlightRegion?: DeskRegion | null
    highlightTone?: 'clean' | 'draft'
  } | null>(null)

  const reqSeqRef = useRef(0)
  const hintShownAtRef = useRef(0)
  const lastDraftRevRef = useRef<number>(0)
  const lastDraftSyncedAtRef = useRef<number>(0)
  const showClockRef = useRef(false)
  const latestElapsedSecRef = useRef(0)
  const latestCameraAgeRef = useRef(0)
  const pollFailCountRef = useRef(0)
  const lastPollEtagRef = useRef<string | null>(null)
  const fastPollUntilRef = useRef(0)
  const triggerPollNowRef = useRef<(() => void) | null>(null)
  const optimisticInFlightRef = useRef(0)
  const settingsSeqRef = useRef(0)
  const pauseSeqRef = useRef(0)
  const startingProblemRef = useRef(false)
  const parkBusyRef = useRef(false)
  const drillLoadingRef = useRef(false)
  const remoteShutterBusyRef = useRef(false)
  const retryPresolveBusyRef = useRef(false)
  const verifyBusyRef = useRef(false)
  const exportPdfBusyRef = useRef(false)
  const consumedRedoKeyRef = useRef('')
  const transferInFlightRef = useRef<Set<number>>(new Set())
  const sessionRef = useRef<DeskSessionState | null>(null)
  sessionRef.current = session
  const yesterdayReviewRef = useRef<DeskYesterdayReviewItem[]>([])
  yesterdayReviewRef.current = yesterdayReview
  const logsRef = useRef<DeskLogItem[]>([])
  logsRef.current = logs
  const eveningPlanRef = useRef<DeskEveningPlan | null>(null)
  eveningPlanRef.current = eveningPlan
  const eveningPacingRef = useRef<DeskEveningPacing | null>(null)
  eveningPacingRef.current = eveningPacing
  const eveningPlanBusyRef = useRef(false)
  const eveningPhotoBusyRef = useRef(false)
  const sheetScanBusyRef = useRef(false)
  const spokenSlipIdRef = useRef<string>('')
  const eveningPlanSeqRef = useRef(0)
  const voicePrefsRef = useRef<DeskVoicePrefs>(DEFAULT_DESK_VOICE_PREFS)
  voicePrefsRef.current = voicePrefs
  const voiceSpeakingRef = useRef(false)
  voiceSpeakingRef.current = voiceSpeaking
  const voiceListeningModeRef = useRef<'oneshot' | 'wake' | null>(null)
  voiceListeningModeRef.current = voiceListeningMode
  const voiceStartingRef = useRef(false)
  const voiceWakeResumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeHintRef = useRef<DeskHintResponse | null>(null)
  activeHintRef.current = activeHint
  const hintLoadingRef = useRef(false)
  hintLoadingRef.current = hintLoading
  const handleVoiceCommandRef = useRef<(cmd: DeskRoutedVoiceCmd) => void>(() => {})
  const voiceRouteGenRef = useRef(0)
  const voicePanelSeqRef = useRef(0)
  const voicePanelCtxRef = useRef(false)
  const [voicePanelReq, setVoicePanelReq] = useState<MobileTranslateCropRequest | null>(null)
  useEffect(() => {
    voicePanelCtxRef.current = false
    setVoicePanelReq(null)
  }, [session?.session_id])
  const confirmedSettingsRef = useRef<DeskCameraSettings | null>(null)
  const confirmedPausedRef = useRef<boolean>(false)
  const pacingPrefsRef = useRef({
    rhythmKey: DEFAULT_DESK_PACING_PREFS.rhythmKey as DeskRhythmKey,
    sleepGuardEnabled: DEFAULT_DESK_PACING_PREFS.sleepGuardEnabled,
    sleepGuardHour: DEFAULT_DESK_PACING_PREFS.sleepGuardHour as DeskSleepGuardHour,
    slipSentinelEnabled: DEFAULT_DESK_PACING_PREFS.slipSentinelEnabled ?? true,
    defaultSubject: (DEFAULT_DESK_PACING_PREFS.defaultSubject ?? '数学') as DeskSubject,
  })
  const experimentModeRef = useRef<'A_timer' | 'B_vision'>('B_vision')
  experimentModeRef.current = experimentMode
  const [openingSession, setOpeningSession] = useState(false)
  const openingSessionRef = useRef(false)
  const [refreshingPair, setRefreshingPair] = useState(false)
  const refreshingPairRef = useRef(false)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const inviteAutoHideRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    showClockRef.current = showClock
    if (showClock) {
      setLocalElapsed(latestElapsedSecRef.current)
    }
  }, [showClock])

  const showToastNotice = useCallback((msg: string, ms = 3200) => {
    setStatusNotice(msg)
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => setStatusNotice(null), ms)
  }, [])

  const loadHistory = useCallback(async () => {
    try {
      const [items, st, rev] = await Promise.all([
        api.listDeskLogs(14),
        api.getDeskStats(14),
        api.getDeskYesterdayReview(2, 3).catch(() => null),
      ])
      setLogs(items)
      setStats(st)
      if (rev !== null) {
        setYesterdayReview(rev.items || [])
        setYesterdayPendingTotal(rev.total_pending || 0)
        setYesterdayFireCompressed(rev.fire_compressed_count || 0)
        setYesterdayPrereqGaps(rev.top_prereq_gaps || [])
        setErrorbookSuggestions(rev.errorbook_suggestions || [])
      }
    } catch {
      /* ignore */
    }
  }, [])

  const parseMobileSubjectStats = (
    st?: { by_subject?: Array<{ subject?: string; n?: number; mastered_n?: number }> } | null
  ) => {
    if (!st || !Array.isArray(st.by_subject)) return []
    return st.by_subject
      .map((row) => ({
        subject: String(row?.subject || '').trim(),
        open: Math.max(0, Number(row?.n || 0) - Number(row?.mastered_n || 0)),
      }))
      .filter((r) => Boolean(r.subject) && r.open > 0)
      .sort((a, b) => b.open - a.open)
  }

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
      const subjList = parseMobileSubjectStats(mkStats)
      if (mkStats) {
        setUnmasteredBySubject(subjList)
      }
      if (mkRes && Array.isArray(mkRes.items)) {
        setRecentMistakes(mkRes.items.slice(0, 3))
        if (!targetSubj) {
          setOpenMistakeTotal(Number(mkRes.total ?? mkRes.items.length))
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
    if (!user?.id) {
      setTodayCheckSummaries([])
      return
    }
    let cancelled = false
    const formatDateKey = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const todayKey = formatDateKey(new Date())
    const isValidSummary = (parsed: unknown): parsed is DeskLastCheckSummary => {
      if (!parsed || typeof parsed !== 'object') return false
      const p = parsed as Partial<DeskLastCheckSummary>
      const now = Date.now()
      return (
        typeof p.ts === 'number' &&
        now - p.ts >= -60_000 &&
        now - p.ts <= 12 * 3600 * 1000 &&
        formatDateKey(new Date(p.ts)) === todayKey &&
        typeof p.subject === 'string' &&
        typeof p.correct === 'number' &&
        typeof p.incorrect === 'number' &&
        typeof p.partial === 'number' &&
        typeof p.total === 'number' &&
        Array.isArray(p.wrongRefs)
      )
    }
    void Promise.all([
      AsyncStorage.getItem(`edu.desk.todayChecks.v1:u${user.id}`).catch(() => null),
      AsyncStorage.getItem(`edu.desk.lastCheck.v1:u${user.id}`).catch(() => null),
    ]).then(([rawList, rawLegacy]) => {
      if (cancelled) return
      if (rawList) {
        try {
          const parsed = JSON.parse(rawList)
          if (parsed && parsed.date === todayKey && Array.isArray(parsed.items)) {
            const valid = parsed.items.filter(isValidSummary).slice(0, 10)
            if (valid.length > 0) {
              setTodayCheckSummaries(valid)
              return
            }
          }
        } catch {
          /* ignore */
        }
      }
      if (rawLegacy) {
        try {
          const parsed = JSON.parse(rawLegacy)
          if (isValidSummary(parsed)) {
            setTodayCheckSummaries([parsed])
            return
          }
        } catch {
          /* ignore */
        }
      }
      setTodayCheckSummaries([])
    })
    return () => {
      cancelled = true
    }
  }, [user?.id])

  useEffect(() => {
    if (!isStudent || typeof navigation?.addListener !== 'function') return
    const unsub = navigation.addListener('focus', () => {
      void refreshFocusData()
    })
    return unsub
  }, [isStudent, navigation, refreshFocusData])

  const handleCheckCompleted = useCallback(
    (summary: DeskLastCheckSummary) => {
      const formatDateKey = (d: Date) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      const todayKey = formatDateKey(new Date())
      setTodayCheckSummaries((prev) => {
        const sameDayPrev = prev.filter((s) => formatDateKey(new Date(s.ts)) === todayKey)
        const next = [summary, ...sameDayPrev].slice(0, 10)
        if (user?.id) {
          void AsyncStorage.setItem(
            `edu.desk.todayChecks.v1:u${user.id}`,
            JSON.stringify({ date: todayKey, items: next })
          ).catch(() => {})
          void AsyncStorage.setItem(
            `edu.desk.lastCheck.v1:u${user.id}`,
            JSON.stringify(summary)
          ).catch(() => {})
        }
        return next
      })
    },
    [user?.id]
  )

  const handlePracticeMistakeDirect = useCallback(
    async (mistakeId: number) => {
      if (practiceBusyRef.current) return
      practiceBusyRef.current = true
      setPracticeBusyId(mistakeId)
      setError(null)
      try {
        const created = await api.generatePractice(mistakeId, 3)
        showToastNotice('🏋️ 已生成 3 道同款变式题，正在前往刷题巩固…', 2400)
        navigation.navigate('Practice', created?.id ? { openSetId: created.id } : undefined)
      } catch (e: any) {
        setError(e?.message || '生成同款变式题失败，请稍后重试')
      } finally {
        practiceBusyRef.current = false
        setPracticeBusyId(null)
      }
    },
    [navigation, showToastNotice]
  )

  const handleMarkFocusMistakeMastered = useCallback(
    async (m: Mistake) => {
      if (focusMistakeBusyId !== null || startingProblemRef.current) return
      setFocusMistakeBusyId(m.id)
      setError(null)
      try {
        await api.updateMistake(m.id, { mastered: 1 })
        setRecentMistakes((prev) => prev.filter((item) => item.id !== m.id))
        setOpenMistakeTotal((prev) => Math.max(0, prev - 1))
        setExpandedFocusMistakeId((cur) => (cur === m.id ? null : cur))
        showToastNotice(`✅ 已标记掌握：${m.knowledge_point || m.subject || `错题 #${m.id}`}`, 2600)
        void refreshFocusData()
      } catch (e: any) {
        setError(e?.message || '标记掌握失败，请重试')
      } finally {
        setFocusMistakeBusyId(null)
      }
    },
    [focusMistakeBusyId, refreshFocusData, showToastNotice]
  )

  // 初始化：加载鉴权 token（用于原生 <Image> 带 Bearer Header）、配置、自动续接活跃会话及近 14 天记录
  useEffect(() => {
    if (!isStudent) return
    let active = true
    void (async () => {
      try {
        const [tok, cfg, activeRes, recent, st, trusted, mkRes, mkStats, vcRes] = await Promise.all([
          loadToken(),
          api.getDeskConfig(),
          api.getActiveDeskSession().catch(() => ({ session: null })),
          api.listDeskLogs(14),
          api.getDeskStats(14).catch(() => null),
          api.listDeskTrustedCameras().catch(() => []),
          api.listMistakesPaged
            ? api.listMistakesPaged({ mastered: 0, limit: 3 }).catch(() => null)
            : Promise.resolve(null),
          api.mistakeStats ? api.mistakeStats().catch(() => null) : Promise.resolve(null),
          api.listDeskVocab ? api.listDeskVocab('due', 1).catch(() => null) : Promise.resolve(null),
        ])
        if (!active) return
        setAuthToken(tok)
        setConfig(cfg)
        if (activeRes?.session && !activeRes.session.ended) {
          setSession(activeRes.session)
          confirmedSettingsRef.current = activeRes.session.camera_settings ?? null
          confirmedPausedRef.current = activeRes.session.paused
          latestElapsedSecRef.current = activeRes.session.problem?.elapsed_sec ?? 0
          latestCameraAgeRef.current = activeRes.session.camera_last_seen_age_sec ?? 0
          lastDraftRevRef.current = activeRes.session.problem?.draft_revision || 0
          lastDraftSyncedAtRef.current =
            (activeRes.session.problem?.draft_frame_count || 0) > 0 ? Date.now() : 0
        }
        setLogs(recent)
        setStats(st)
        setTrustedCameras(trusted)
        if (mkStats) {
          setUnmasteredBySubject(parseMobileSubjectStats(mkStats))
        }
        if (mkRes && Array.isArray(mkRes.items)) {
          setOpenMistakeTotal(Number(mkRes.total ?? mkRes.items.length))
          setRecentMistakes(mkRes.items.slice(0, 3))
        }
        if (vcRes) {
          setDueVocabCount(Number(vcRes.due_count ?? vcRes.active_count ?? 0))
        }
      } catch (e: any) {
        if (active) setError(e?.message || '初始化失败')
      }
    })()
    // 个人节奏偏好与「昨晚 2 分钟微复盘」独立非阻塞加载，绝不拖慢活跃会话首屏展示
    void loadDeskPacingPrefs()
      .then((savedPrefs) => {
        if (!active) return
        const slipOn = savedPrefs.slipSentinelEnabled ?? true
        const subj: DeskSubject = savedPrefs.defaultSubject === '科学' ? '科学' : '数学'
        pacingPrefsRef.current = { ...savedPrefs, slipSentinelEnabled: slipOn, defaultSubject: subj }
        setRhythmKey(savedPrefs.rhythmKey)
        setSleepGuard(savedPrefs.sleepGuardEnabled)
        setSleepGuardHour(savedPrefs.sleepGuardHour)
        setSlipSentinelEnabled(slipOn)
        setDefaultSubject(subj)
      })
      .catch(() => {})
    void loadDeskVoicePrefs()
      .then((savedVoice) => {
        if (!active) return
        voicePrefsRef.current = savedVoice
        setVoicePrefs(savedVoice)
      })
      .catch(() => {})
    if (deskVoiceNative.isSupported) {
      void deskVoiceNative
        .getCapabilities()
        .then((caps) => {
          if (active) setVoiceCaps(caps)
        })
        .catch(() => {})
    }
    void api
      .getDeskYesterdayReview(2, 3)
      .then((rev) => {
        if (!active) return
        setYesterdayReview(rev?.items || [])
        setYesterdayPendingTotal(rev?.total_pending || 0)
        setYesterdayFireCompressed(rev?.fire_compressed_count || 0)
        setYesterdayPrereqGaps(rev?.top_prereq_gaps || [])
        setErrorbookSuggestions(rev?.errorbook_suggestions || [])
      })
      .catch(() => {})
    if (typeof api.getDeskEveningPlan === 'function') {
      void api
        .getDeskEveningPlan()
        .then((res) => {
          if (!active || !res) return
          setEveningPlanLoadError(null)
          setEveningPlan(res.plan ?? null)
          setEveningPacing(res.pacing ?? null)
        })
        .catch((e: any) => {
          if (!active) return
          console.warn('[DeskScreen] getDeskEveningPlan failed:', e)
          setEveningPlanLoadError('今晚作业编排暂时未能加载，点重试防覆盖原清单')
        })
    }
    return () => {
      active = false
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    }
  }, [isStudent])

  // 原生防息屏常亮（做题或等待取景期间保持常亮，暂停/离开自动恢复系统锁屏）
  useEffect(() => {
    const shouldKeepAwake = Boolean(session && !session.ended && !session.paused)
    deskCameraNative.setIdleTimerDisabled(shouldKeepAwake)
    return () => {
      deskCameraNative.setIdleTimerDisabled(false)
    }
  }, [session?.session_id, session?.ended, session?.paused])

  const updateVoicePrefs = useCallback((patch: Partial<DeskVoicePrefs>) => {
    const next: DeskVoicePrefs = { ...voicePrefsRef.current, ...patch }
    voicePrefsRef.current = next
    setVoicePrefs(next)
    void saveDeskVoicePrefs(next)
  }, [])

  useEffect(() => {
    return subscribeDeskVoicePrefs((next) => {
      voicePrefsRef.current = next
      setVoicePrefs(next)
    })
  }, [])

  const startWakeListeningIfEligible = useCallback(async () => {
    if (!deskVoiceNative.isSupported || voiceStartingRef.current) return
    const cur = sessionRef.current
    const canListenSession = Boolean(
      cur &&
        !cur.ended &&
        !cur.paused &&
        ((cur.problem && (cur.problem.max_hints ?? 2) > 0) || (!cur.problem && cur.camera_connected))
    )
    if (
      !voicePrefsRef.current.wakeListeningEnabled ||
      !canListenSession ||
      voiceSpeakingRef.current ||
      hintLoadingRef.current ||
      voiceListeningModeRef.current !== null ||
      AppState.currentState !== 'active'
    ) {
      return
    }
    voiceStartingRef.current = true
    try {
      await deskVoiceNative.startListening({
        mode: 'wake',
        silenceTimeoutMs: 1400,
        onDeviceOnly: true,
      })
    } catch (e: any) {
      const code = String(e?.code || e?.message || '')
      if (
        code.includes('on_device_speech_unavailable') ||
        code.includes('permission_denied') ||
        code.includes('speech_unavailable')
      ) {
        updateVoicePrefs({ wakeListeningEnabled: false })
        showToastNotice(
          code.includes('on_device')
            ? '当前设备不支持纯本地免唤醒，可随时点「🎙️ 轻声问卡点」'
            : '未开启麦克风/语音识别权限，已自动关闭免唤醒监听',
          3600
        )
      }
    } finally {
      voiceStartingRef.current = false
    }
  }, [showToastNotice, updateVoicePrefs])

  // 订阅原生轻语音事件（TTS 朗读 + 端侧语音识别）并做好卸载清理与防自激回声缓冲
  useEffect(() => {
    if (!deskVoiceNative.isSupported) return
    const unsub = deskVoiceNative.subscribe((ev) => {
      if (ev.type === 'tts_start') {
        if (voiceWakeResumeTimerRef.current) {
          clearTimeout(voiceWakeResumeTimerRef.current)
          voiceWakeResumeTimerRef.current = null
        }
        setVoiceSpeaking(true)
      } else if (ev.type === 'tts_finish') {
        setVoiceSpeaking(false)
        if (!ev.cancelled && voicePrefsRef.current.wakeListeningEnabled && !voiceStartingRef.current) {
          if (voiceWakeResumeTimerRef.current) clearTimeout(voiceWakeResumeTimerRef.current)
          voiceWakeResumeTimerRef.current = setTimeout(() => {
            voiceWakeResumeTimerRef.current = null
            void startWakeListeningIfEligible()
          }, 480)
        }
      } else if (ev.type === 'listening_start') {
        if (deskVoiceNative.getDictationOwner() === 'translate_panel') return
        if (voiceWakeResumeTimerRef.current) {
          clearTimeout(voiceWakeResumeTimerRef.current)
          voiceWakeResumeTimerRef.current = null
        }
        setVoiceListeningMode(ev.mode)
        setVoicePartialText('')
      } else if (ev.type === 'partial') {
        if (deskVoiceNative.getDictationOwner() === 'translate_panel') return
        setVoicePartialText(ev.text)
      } else if (ev.type === 'final') {
        if (deskVoiceNative.getDictationOwner() === 'translate_panel') return
        setVoicePartialText('')
        const spokenText = String(ev.text || '').trim()
        if (spokenText.length < 2) return
        const routeGen = ++voiceRouteGenRef.current
        const cur = sessionRef.current
        void api
          .routeDeskVoiceCommand({
            transcript: spokenText,
            has_problem: Boolean(cur?.problem),
            has_context: Boolean(voicePanelCtxRef.current),
            require_wake_word: ev.mode === 'wake',
          })
          .then((res) => {
            if (routeGen !== voiceRouteGenRef.current) return
            if (res?.ok && res.matched && res.intent !== 'none') {
              handleVoiceCommandRef.current({
                matched: true,
                intent: res.intent,
                studentNote: res.student_note || '',
                question: res.question || '',
              })
            } else if (ev.mode === 'oneshot') {
              showToastNotice('没听清刚才那句，可以再轻点一次慢慢说', 2600)
            }
          })
          .catch(() => {
            if (routeGen === voiceRouteGenRef.current && ev.mode === 'oneshot') {
              showToastNotice('语音路由网络波动，请稍后再试', 2600)
            }
          })
      } else if (ev.type === 'listening_stop') {
        if (deskVoiceNative.getDictationOwner() === 'translate_panel') return
        setVoiceListeningMode(null)
        setVoicePartialText('')
      } else if (ev.type === 'error') {
        if (deskVoiceNative.getDictationOwner() === 'translate_panel') return
        setVoiceListeningMode(null)
        setVoicePartialText('')
        if (ev.message) {
          showToastNotice(ev.message, 3000)
        }
      }
    })
    return () => {
      unsub()
      if (voiceWakeResumeTimerRef.current) {
        clearTimeout(voiceWakeResumeTimerRef.current)
        voiceWakeResumeTimerRef.current = null
      }
      deskVoiceNative.stopSpeaking()
      deskVoiceNative.stopListening()
    }
  }, [showToastNotice, startWakeListeningIfEligible])

  // 严格隐私守卫：仅当真正暂停或结束会话时立刻静音并释放麦克风（绝不因未开题/免开题查作业而打断正在朗读的语音播报！）
  useEffect(() => {
    if (!deskVoiceNative.isSupported) return
    if (session?.paused || session?.ended) {
      if (voiceWakeResumeTimerRef.current) {
        clearTimeout(voiceWakeResumeTimerRef.current)
        voiceWakeResumeTimerRef.current = null
      }
      deskVoiceNative.stopSpeaking()
      deskVoiceNative.stopListening()
      deskVoiceNative.setDictationOwner(null)
    }
  }, [session?.paused, session?.ended])

  // 免唤醒监听心流守卫：仅管理麦克风唤醒监听（支持做题中 & 已连相机免开题伴读/核对），不误杀播报
  useEffect(() => {
    if (!deskVoiceNative.isSupported) return
    const canListen = Boolean(
      session &&
        !session.ended &&
        !session.paused &&
        ((session.problem && (session.problem.max_hints ?? 2) > 0) ||
          (!session.problem && session.camera_connected))
    )
    if (!canListen) {
      if (voiceWakeResumeTimerRef.current) {
        clearTimeout(voiceWakeResumeTimerRef.current)
        voiceWakeResumeTimerRef.current = null
      }
      if (deskVoiceNative.getDictationOwner() !== 'translate_panel') {
        deskVoiceNative.stopListening()
      }
      return
    }
    if (voicePrefs.wakeListeningEnabled && !voiceSpeaking && !hintLoading) {
      void startWakeListeningIfEligible()
    } else if (!voicePrefs.wakeListeningEnabled && voiceListeningModeRef.current === 'wake') {
      deskVoiceNative.stopListening()
    }
  }, [
    session?.session_id,
    session?.ended,
    session?.paused,
    session?.camera_connected,
    session?.problem?.problem_id,
    session?.problem?.max_hints,
    voicePrefs.wakeListeningEnabled,
    voiceSpeaking,
    hintLoading,
    startWakeListeningIfEligible,
  ])

  const handleToggleTts = useCallback(() => {
    const next = !voicePrefsRef.current.ttsEnabled
    updateVoicePrefs({ ttsEnabled: next })
    if (!next) {
      deskVoiceNative.stopSpeaking()
      showToastNotice('🔇 已切回静默模式', 2000)
    } else {
      deskVoiceNative.speak('语音播报已开启', { rate: 0.48, volume: 0.9 })
      showToastNotice('🔊 轻语音已开启：收到提示或作业核对会轻声读给你听', 2600)
    }
  }, [showToastNotice, updateVoicePrefs])

  const handleToggleWakeListening = useCallback(() => {
    const next = !voicePrefsRef.current.wakeListeningEnabled
    if (next) {
      updateVoicePrefs({ wakeListeningEnabled: true, ttsEnabled: true })
      showToastNotice('👂 免唤醒已开启：轻说“下一笔，这里推不动”即可不抬头求助', 3400)
    } else {
      updateVoicePrefs({ wakeListeningEnabled: false })
      if (voiceListeningModeRef.current === 'wake') {
        deskVoiceNative.stopListening()
      }
      showToastNotice('已关闭免唤醒监听，麦克风已释放', 2200)
    }
  }, [showToastNotice, updateVoicePrefs])

  const handleTapOneShotVoice = useCallback(async () => {
    if (!deskVoiceNative.isSupported) return
    if (voiceListeningModeRef.current === 'oneshot') {
      deskVoiceNative.stopListening()
      return
    }
    if (voiceStartingRef.current || hintLoadingRef.current) return
    if (voiceWakeResumeTimerRef.current) {
      clearTimeout(voiceWakeResumeTimerRef.current)
      voiceWakeResumeTimerRef.current = null
    }
    voiceStartingRef.current = true
    try {
      deskVoiceNative.stopSpeaking()
      if (voiceListeningModeRef.current === 'wake') {
        deskVoiceNative.stopListening()
      }
      await deskVoiceNative.startListening({
        mode: 'oneshot',
        silenceTimeoutMs: 1600,
        maxDurationMs: 12000,
        onDeviceOnly: false,
      })
    } catch (e: any) {
      showToastNotice(e?.message || '麦克风暂不可用，请检查系统语音识别权限', 3200)
    } finally {
      voiceStartingRef.current = false
    }
  }, [showToastNotice])

  // 自适应轻量状态轮询：ETag/304 零字节空转 + 正常 2.5s + 远程快门后 700ms 快刷突发期 + 后台自动休眠、切回前台 0ms 刷新
  useEffect(() => {
    lastPollEtagRef.current = null
    if (!session?.session_id || session.ended) {
      pollFailCountRef.current = 0
      fastPollUntilRef.current = 0
      triggerPollNowRef.current = null
      setNetDegraded(false)
      return
    }
    const sid = session.session_id
    let inFlight = false
    let cancelled = false
    let appActive = AppState.currentState === 'active'
    let timerId: ReturnType<typeof setTimeout> | null = null

    const scheduleNext = (delayMs?: number) => {
      if (cancelled) return
      if (timerId) {
        clearTimeout(timerId)
        timerId = null
      }
      if (!appActive) return
      const isBurst = Date.now() < fastPollUntilRef.current
      const wait = delayMs !== undefined ? delayMs : isBurst ? 700 : 2500
      timerId = setTimeout(() => {
        void runPoll()
      }, wait)
    }

    const runPoll = async () => {
      if (cancelled || !appActive) return
      if (inFlight || optimisticInFlightRef.current > 0) {
        scheduleNext()
        return
      }
      inFlight = true
      try {
        const res = await api.pollDeskSession(
          sid,
          showClockRef.current ? null : lastPollEtagRef.current
        )
        if (cancelled) return
        if (sessionRef.current && sessionRef.current.session_id !== sid) return
        pollFailCountRef.current = 0
        setNetDegraded((prev) => (prev ? false : prev))
        if (res.notModified) {
          return
        }
        lastPollEtagRef.current = res.etag
        const next = res.data
        if (optimisticInFlightRef.current > 0) return
        if (sessionRef.current && sessionRef.current.session_id !== sid) return
        confirmedSettingsRef.current = next.camera_settings ?? confirmedSettingsRef.current
        confirmedPausedRef.current = next.paused
        latestElapsedSecRef.current = next.problem?.elapsed_sec ?? 0
        latestCameraAgeRef.current = next.camera_last_seen_age_sec ?? 0
        setSession((prev) => {
          // 远程取景/原题/草稿一有新帧落盘，立刻结束快刷突发期，回归 2.5s 省电节拍
          if (
            prev &&
            ((next.preview_revision ?? 0) > (prev.preview_revision ?? 0) ||
              (next.problem?.clean_revision ?? 0) > (prev.problem?.clean_revision ?? 0) ||
              (next.problem?.draft_revision ?? 0) > (prev.problem?.draft_revision ?? 0))
          ) {
            fastPollUntilRef.current = 0
          }
          if (prev && !prev.camera_connected && next.camera_connected) {
            showToastNotice('✓ iPhone 观察眼已连接', 3000)
            void api.listDeskTrustedCameras().then(setTrustedCameras).catch(() => {})
          }
          if (
            prev?.problem &&
            next.problem &&
            !prev.problem.has_clean_frame &&
            next.problem.has_clean_frame
          ) {
            showToastNotice('✓ 摄像头已定格干净原题，正在后台识题预解', 3000)
          }
          if (isDeskSessionVisuallyEqual(prev, next, showClockRef.current)) {
            return prev
          }
          return next
        })
        const nextRev = next.problem?.draft_revision || 0
        if (nextRev > lastDraftRevRef.current) {
          lastDraftRevRef.current = nextRev
          lastDraftSyncedAtRef.current = Date.now()
          setActiveVerification(null)
          if (Date.now() - hintShownAtRef.current >= 12000) {
            setActiveHint(null)
            setShowCleanOverlay(false)
            setShowCorrection(false)
          }
        }
      } catch {
        if (cancelled) return
        pollFailCountRef.current += 1
        if (pollFailCountRef.current >= 2) {
          setNetDegraded(true)
        }
      } finally {
        inFlight = false
        scheduleNext()
      }
    }

    triggerPollNowRef.current = () => {
      scheduleNext(700)
    }

    const appSub = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      appActive = nextState === 'active'
      if (appActive) {
        scheduleNext(50)
      } else if (timerId) {
        clearTimeout(timerId)
        timerId = null
      }
    })

    scheduleNext(2500)
    return () => {
      cancelled = true
      triggerPollNowRef.current = null
      appSub.remove()
      if (timerId) clearTimeout(timerId)
    }
  }, [session?.session_id, session?.ended, showToastNotice])

  // 本地平滑计时 + 15 秒 idle_tick（仅在用户展开「查看用时」时每秒刷新 UI，避免做题期间每秒重渲染整页）
  useEffect(() => {
    const nextElapsed = session?.problem?.elapsed_sec ?? 0
    latestElapsedSecRef.current = nextElapsed
    if (!session?.problem) {
      setLocalElapsed(0)
      return
    }
    if (showClock) {
      setLocalElapsed(nextElapsed)
    }
  }, [session?.problem?.problem_id, session?.problem?.elapsed_sec, showClock])

  useEffect(() => {
    if (!showClock || !session?.problem || session.paused || session.occluded || session.ended) {
      return
    }
    const id = setInterval(() => setLocalElapsed((p) => p + 1), 1000)
    return () => clearInterval(id)
  }, [showClock, session?.problem?.problem_id, session?.paused, session?.occluded, session?.ended])

  useEffect(() => {
    if (!session?.session_id || !session.problem || session.paused || session.occluded || session.ended) {
      return
    }
    const sid = session.session_id
    const id = setInterval(() => {
      void api
        .postDeskObservation(sid, 'idle_tick')
        .then((res) => {
          if (!res?.state || optimisticInFlightRef.current > 0) return
          const next = res.state
          setSession((prev) => {
            if (!prev || prev.session_id !== sid) return prev
            if (isDeskSessionVisuallyEqual(prev, next, showClockRef.current)) return prev
            return next
          })
        })
        .catch(() => {})
    }, 15000)
    return () => clearInterval(id)
  }, [session?.session_id, session?.problem?.problem_id, session?.paused, session?.occluded, session?.ended])

  // 20 秒无视微光邀请自动淡出
  useEffect(() => {
    if (inviteAutoHideRef.current) {
      clearTimeout(inviteAutoHideRef.current)
      inviteAutoHideRef.current = null
    }
    const kind = session?.problem?.pending_invite?.kind
    if (session?.session_id && (kind === 'hint_invite' || kind === 'copy_slip')) {
      const sid = session.session_id
      inviteAutoHideRef.current = setTimeout(() => {
        void api.dismissDeskInvite(sid).then(setSession).catch(() => {})
      }, 20000)
    }
    return () => {
      if (inviteAutoHideRef.current) clearTimeout(inviteAutoHideRef.current)
    }
  }, [
    session?.session_id,
    session?.problem?.pending_invite?.created_at,
    session?.problem?.pending_invite?.kind,
  ])

  // 切后台自动暂停，保护计时与隐私帧
  useEffect(() => {
    if (!session?.session_id || !session.problem || session.paused || session.ended) return
    const sid = session.session_id
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      if (next === 'background') {
        void api.pauseDeskSession(sid, true).then(setSession).catch(() => {})
      }
    })
    return () => sub.remove()
  }, [session?.session_id, session?.problem?.problem_id, session?.paused, session?.ended])

  const pairUrl = useMemo(() => {
    if (!session?.pair_code) return ''
    return `${API_BASE_URL}/desk/camera?code=${session.pair_code}`
  }, [session?.pair_code])

  const previewImgSource = useMemo(() => {
    if (!authToken || !session?.session_id || !session?.has_preview_frame) return undefined
    return deskImageSource(
      session.session_id,
      'preview-frame',
      session.preview_revision || 0,
      authToken
    )
  }, [session?.session_id, session?.has_preview_frame, session?.preview_revision, authToken])

  const sheetImgSource = useMemo(() => {
    if (!authToken || !session?.session_id || !session?.has_sheet_frame) return undefined
    return deskImageSource(
      session.session_id,
      'sheet-frame',
      session.sheet_revision || 0,
      authToken
    )
  }, [session?.session_id, session?.has_sheet_frame, session?.sheet_revision, authToken])

  // 仅在 clean_revision 变化时更新原题图 URL（写草稿递增 draft_revision 时绝不重复下载原题大图）
  const cleanImgSource = useMemo(() => {
    if (!authToken || !session?.session_id || !session?.problem?.has_clean_frame) return undefined
    return deskImageSource(
      session.session_id,
      'clean-frame',
      session.problem.clean_revision ?? 0,
      authToken
    )
  }, [
    session?.session_id,
    session?.problem?.has_clean_frame,
    session?.problem?.clean_revision,
    authToken,
  ])

  const cleanThumbSource = useMemo(() => {
    if (!authToken || !session?.session_id || !session?.problem?.has_clean_frame) return undefined
    return deskImageSource(
      session.session_id,
      'clean-frame',
      session.problem.clean_revision ?? 0,
      authToken,
      { thumb: true }
    )
  }, [
    session?.session_id,
    session?.problem?.has_clean_frame,
    session?.problem?.clean_revision,
    authToken,
  ])

  const draftImgSource = useMemo(() => {
    if (!authToken || !session?.session_id || !(session?.problem?.draft_frame_count || 0))
      return undefined
    return deskImageSource(
      session.session_id,
      'draft-frame',
      session.problem?.draft_revision || 0,
      authToken
    )
  }, [
    session?.session_id,
    session?.problem?.draft_frame_count,
    session?.problem?.draft_revision,
    authToken,
  ])

  const draftThumbSource = useMemo(() => {
    if (!authToken || !session?.session_id || !(session?.problem?.draft_frame_count || 0))
      return undefined
    return deskImageSource(
      session.session_id,
      'draft-frame',
      session.problem?.draft_revision || 0,
      authToken,
      { thumb: true }
    )
  }, [
    session?.session_id,
    session?.problem?.draft_frame_count,
    session?.problem?.draft_revision,
    authToken,
  ])

  const updatePacingPrefs = useCallback(
    (patch: {
      rhythmKey?: DeskRhythmKey
      sleepGuardEnabled?: boolean
      sleepGuardHour?: DeskSleepGuardHour
      slipSentinelEnabled?: boolean
      defaultSubject?: DeskSubject
    }) => {
      const cur = pacingPrefsRef.current
      const next = {
        rhythmKey: patch.rhythmKey ?? cur.rhythmKey,
        sleepGuardEnabled: patch.sleepGuardEnabled ?? cur.sleepGuardEnabled,
        sleepGuardHour: patch.sleepGuardHour ?? cur.sleepGuardHour,
        slipSentinelEnabled: patch.slipSentinelEnabled ?? cur.slipSentinelEnabled,
        defaultSubject: patch.defaultSubject ?? cur.defaultSubject,
      }
      pacingPrefsRef.current = next
      if (patch.rhythmKey !== undefined) setRhythmKey(next.rhythmKey)
      if (patch.sleepGuardEnabled !== undefined) setSleepGuard(next.sleepGuardEnabled)
      if (patch.sleepGuardHour !== undefined) setSleepGuardHour(next.sleepGuardHour)
      if (patch.slipSentinelEnabled !== undefined) setSlipSentinelEnabled(next.slipSentinelEnabled)
      if (patch.defaultSubject !== undefined) setDefaultSubject(next.defaultSubject)
      void saveDeskPacingPrefs(next)
    },
    []
  )

  const handleToggleSlipSentinel = useCallback(async () => {
    const prevVal = pacingPrefsRef.current.slipSentinelEnabled
    const next = !prevVal
    updatePacingPrefs({ slipSentinelEnabled: next })
    const sid = sessionRef.current?.session_id
    if (sid && typeof api.updateDeskPreferences === 'function') {
      optimisticInFlightRef.current += 1
      try {
        const st = await api.updateDeskPreferences(sid, { slip_sentinel_enabled: next })
        setSession((prev) => (prev && prev.session_id === sid ? st : prev))
        showToastNotice(
          next
            ? '🛡️ 已开启草稿防算错轻提醒（仅抓高置信度符号/抄错）'
            : '已关闭草稿防算错轻提醒',
          2600
        )
      } catch (e: any) {
        updatePacingPrefs({ slipSentinelEnabled: prevVal })
        setError(e?.message || '同步防算错开关失败，请检查网络后重试')
      } finally {
        optimisticInFlightRef.current = Math.max(0, optimisticInFlightRef.current - 1)
      }
      return
    }
    showToastNotice(
      next
        ? '🛡️ 已开启草稿防算错轻提醒（将在下次开题生效）'
        : '已关闭草稿防算错轻提醒（将在下次开题生效）',
      2600
    )
  }, [showToastNotice, updatePacingPrefs])

  const handleDismissSlipAlert = useCallback(async () => {
    const cur = sessionRef.current
    if (!cur?.session_id) return
    const sid = cur.session_id
    const probId = cur.problem?.problem_id
    const prevAlert = cur.problem?.slip_alert ?? null
    setError(null)
    optimisticInFlightRef.current += 1
    setSession((prev) =>
      prev && prev.session_id === sid && prev.problem
        ? { ...prev, problem: { ...prev.problem, slip_alert: null } }
        : prev
    )
    if (typeof api.dismissDeskSlipAlert === 'function') {
      try {
        const st = await api.dismissDeskSlipAlert(sid)
        setSession((prev) => (prev && prev.session_id === sid ? st : prev))
      } catch (e: any) {
        if (
          sessionRef.current?.session_id === sid &&
          sessionRef.current?.problem?.problem_id === probId
        ) {
          setSession((prev) =>
            prev && prev.session_id === sid && prev.problem && prev.problem.problem_id === probId
              ? { ...prev, problem: { ...prev.problem, slip_alert: prevAlert } }
              : prev
          )
        }
        setError(e?.message || '关闭提醒失败，请重试')
      } finally {
        optimisticInFlightRef.current = Math.max(0, optimisticInFlightRef.current - 1)
      }
    } else {
      optimisticInFlightRef.current = Math.max(0, optimisticInFlightRef.current - 1)
    }
  }, [])

  // 防呆静默哨兵软语音提醒（每条 slip_alert 仅在实际播报后才标记已播，支持后开 TTS 与播完补播）
  useEffect(() => {
    const slip = session?.problem?.slip_alert
    if (!slip || session?.paused || session?.ended) return
    if (spokenSlipIdRef.current === slip.id) return
    if (!voicePrefs.ttsEnabled || !deskVoiceNative.isSupported || voiceSpeaking) return
    spokenSlipIdRef.current = slip.id
    deskVoiceNative.speak(slip.message || '轻提醒，草稿里有个符号细节可以复核一下。')
  }, [
    session?.problem?.slip_alert?.id,
    session?.problem?.slip_alert?.message,
    session?.paused,
    session?.ended,
    voicePrefs.ttsEnabled,
    voiceSpeaking,
  ])

  const handleChangeRhythm = useCallback(
    (key: DeskRhythmKey) => updatePacingPrefs({ rhythmKey: key }),
    [updatePacingPrefs]
  )
  const handleChangeSubject = useCallback(
    (subject: DeskSubject) => updatePacingPrefs({ defaultSubject: subject }),
    [updatePacingPrefs]
  )
  const handleChangeSleepGuard = useCallback(
    (enabled: boolean) => updatePacingPrefs({ sleepGuardEnabled: enabled }),
    [updatePacingPrefs]
  )
  const handleChangeSleepGuardHour = useCallback(
    (hour: DeskSleepGuardHour) => updatePacingPrefs({ sleepGuardHour: hour }),
    [updatePacingPrefs]
  )
  const handleChangeExperimentMode = useCallback((mode: 'A_timer' | 'B_vision') => {
    experimentModeRef.current = mode
    setExperimentMode(mode)
  }, [])

  const handleOpenSession = useCallback(async () => {
    if (openingSessionRef.current) return
    openingSessionRef.current = true
    setOpeningSession(true)
    setError(null)
    try {
      const st = await api.createDeskSession({
        experiment_mode: experimentModeRef.current,
        sleep_guard_enabled: pacingPrefsRef.current.sleepGuardEnabled,
        sleep_guard_hour: pacingPrefsRef.current.sleepGuardHour,
        slip_sentinel_enabled: pacingPrefsRef.current.slipSentinelEnabled,
        default_subject: pacingPrefsRef.current.defaultSubject,
      })
      sessionRef.current = st
      setSession(st)
      latestElapsedSecRef.current = st.problem?.elapsed_sec ?? 0
      latestCameraAgeRef.current = st.camera_last_seen_age_sec ?? 0
      setActiveHint(null)
      setActiveVerification(null)
      setShowCleanOverlay(false)
      setShowExtractPreview(false)
      setShowCorrection(false)
    } catch (e: any) {
      setError(e?.message || '无法开启伴学会话')
    } finally {
      openingSessionRef.current = false
      setOpeningSession(false)
    }
  }, [])

  const handleEndSession = async () => {
    if (!session?.session_id) return
    reqSeqRef.current += 1
    optimisticInFlightRef.current = 0
    try {
      await api.endDeskSession(session.session_id)
      setSession(null)
      setSheetMapOpen(false)
      setLastFinishSummary(null)
      setActiveVerification(null)
      latestElapsedSecRef.current = 0
      latestCameraAgeRef.current = 0
      setActiveHint(null)
      setShowCleanOverlay(false)
      setShowExtractPreview(false)
      setShowCorrection(false)
      showToastNotice('今晚伴学已结束，内存图片已清空，摄像头将自动停止', 4000)
    } catch (e: any) {
      setError(e?.message || '结束会话失败')
    }
  }

  const reloadEveningPlan = useCallback(async () => {
    if (typeof api.getDeskEveningPlan !== 'function') return
    try {
      const res = await api.getDeskEveningPlan()
      setEveningPlanLoadError(null)
      setEveningPlan(res?.plan ?? null)
      setEveningPacing(res?.pacing ?? null)
    } catch (e: any) {
      console.warn('[DeskScreen] reloadEveningPlan failed:', e)
      setEveningPlanLoadError(e?.message || '加载今晚作业编排失败，请重试')
    }
  }, [])

  const handleSaveEveningPlan = useCallback(
    async (payload: {
      target_finish_time: string
      items: DeskEveningPlanItem[]
      sort_easy_first?: boolean
    }): Promise<boolean> => {
      if (eveningPlanBusyRef.current) return false
      eveningPlanBusyRef.current = true
      const prevPlan = eveningPlanRef.current
      const prevPacing = eveningPacingRef.current
      const seq = ++eveningPlanSeqRef.current
      setError(null)
      setEveningPlanLoadError(null)
      setEveningPlanBusy(true)
      // 0ms 乐观更新，点击勾选/添题立刻响应不卡顿
      setEveningPlan({
        study_date: prevPlan?.study_date || new Date().toISOString().slice(0, 10),
        target_finish_time: payload.target_finish_time,
        items: payload.items,
      })
      try {
        const res = await api.saveDeskEveningPlan(payload)
        if (seq === eveningPlanSeqRef.current) {
          setEveningPlan(res.plan)
          setEveningPacing(res.pacing)
          if (payload.sort_easy_first) {
            showToastNotice('✨ 已按「基础优先 → 难题止损」排好今晚顺序', 2600)
          }
        }
        return true
      } catch (e: any) {
        if (seq === eveningPlanSeqRef.current) {
          setEveningPlan(prevPlan)
          setEveningPacing(prevPacing)
          setError(e?.message || '保存今晚作业编排失败，请重试')
        }
        return false
      } finally {
        eveningPlanBusyRef.current = false
        setEveningPlanBusy(false)
      }
    },
    [showToastNotice]
  )

  const handleParseEveningPhoto = useCallback(async () => {
    if (eveningPhotoBusyRef.current) return
    eveningPhotoBusyRef.current = true
    setEveningPhotoBusy(true)
    setError(null)
    try {
      const res = await launchCamera({
        mediaType: 'photo',
        cameraType: 'back',
        includeBase64: true,
        maxWidth: 1600,
        maxHeight: 1600,
        quality: 0.8,
      })
      if (res.didCancel) return
      const b64 = res.assets?.[0]?.base64
      if (!b64) return
      const parsed = await api.parseDeskEveningPlanPhoto(`data:image/jpeg;base64,${b64}`)
      const extracted = parsed?.items || []
      if (extracted.length === 0) {
        showToastNotice('照片里暂未识别到明确的作业条目，可手动添一项', 3200)
        return
      }
      const curPlan = eveningPlanRef.current
      const merged = [...(curPlan?.items || []), ...extracted].slice(0, 15)
      const ok = await handleSaveEveningPlan({
        target_finish_time: curPlan?.target_finish_time || '22:30',
        items: merged,
        sort_easy_first: true,
      })
      if (ok) {
        showToastNotice(`📷 已自动拆出 ${extracted.length} 项作业并按先易后难排好`, 3500)
      }
    } catch (e: any) {
      setError(e?.message || '识别作业清单照片失败，请重试或手动添加')
    } finally {
      eveningPhotoBusyRef.current = false
      setEveningPhotoBusy(false)
    }
  }, [handleSaveEveningPlan, showToastNotice])

  const handleScanSheet = useCallback(async () => {
    if (sheetScanBusyRef.current) return
    sheetScanBusyRef.current = true
    setSheetScanBusy(true)
    setError(null)
    try {
      let cur: DeskSessionState | null = sessionRef.current
      if (!cur || cur.ended) {
        cur = await api.createDeskSession({
          experiment_mode: experimentModeRef.current,
          sleep_guard_enabled: pacingPrefsRef.current.sleepGuardEnabled,
          sleep_guard_hour: pacingPrefsRef.current.sleepGuardHour,
          slip_sentinel_enabled: pacingPrefsRef.current.slipSentinelEnabled,
          default_subject: pacingPrefsRef.current.defaultSubject,
        })
        setSession(cur)
      }
      let activeSession: DeskSessionState = cur

      let res
      const camFresh = Boolean(
        activeSession.camera_connected && !activeSession.paused && latestCameraAgeRef.current <= 45
      )
      if (camFresh) {
        // 优先走 2200px 专用四点拉直高清快门 capture_sheet（避免 960px 预览图切题后上下标偏糊）
        const prevSheetRev = activeSession.sheet_revision || 0
        let sheetFresh = false
        try {
          await api.sendDeskCameraCommand(activeSession.session_id, 'capture_sheet')
          const deadline = Date.now() + 5200
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 450))
            const polled: DeskSessionState | null = await api
              .getDeskSession(activeSession.session_id)
              .catch(() => null)
            if (polled) {
              if (optimisticInFlightRef.current === 0) {
                setSession((prev) =>
                  prev && prev.session_id === activeSession.session_id ? polled : prev
                )
              }
              activeSession = polled
              if ((polled.sheet_revision || 0) > prevSheetRev && polled.has_sheet_frame) {
                sheetFresh = true
                break
              }
            }
          }
        } catch {
          /* fallback below */
        }
        if (sheetFresh) {
          res = await api.scanDeskSheet(activeSession.session_id, {
            use_sheet_frame: true,
            import_to_plan: true,
            subject: pacingPrefsRef.current.defaultSubject,
          })
        } else if (activeSession.has_preview_frame) {
          res = await api.scanDeskSheet(activeSession.session_id, {
            use_preview: true,
            import_to_plan: true,
            subject: pacingPrefsRef.current.defaultSubject,
          })
        }
      }

      if (!res) {
        const cap = await launchCamera({
          mediaType: 'photo',
          cameraType: 'back',
          includeBase64: true,
          maxWidth: 2200,
          maxHeight: 2200,
          quality: 0.9,
        })
        if (cap.didCancel) return
        const b64 = cap.assets?.[0]?.base64
        if (!b64) return
        res = await api.scanDeskSheet(activeSession.session_id, {
          image_b64: `data:image/jpeg;base64,${b64}`,
          import_to_plan: true,
          subject: pacingPrefsRef.current.defaultSubject,
        })
      }

      if (res.state) setSession(res.state)
      if (res.plan) setEveningPlan(res.plan)
      if (res.pacing) setEveningPacing(res.pacing)
      const cnt = res.sheet_items?.length || 0
      if (cnt > 0) {
        setSheetMapOpen(true)
      }
      showToastNotice(
        cnt > 0
          ? `📄 已高清切出整页 ${cnt} 道题并排入今晚清单，直接点题框即可开题`
          : '暂未识别出清晰题框，可在题框地图手动点选任意题',
        3800
      )
    } catch (e: any) {
      setError(e?.message || '整页俯拍切题失败，请重试')
    } finally {
      sheetScanBusyRef.current = false
      setSheetScanBusy(false)
    }
  }, [showToastNotice])

  const handleSelectSheetItem = useCallback(
    async (item: DeskSheetItem) => {
      const cur = sessionRef.current
      if (!cur?.session_id || startingProblemRef.current) return
      startingProblemRef.current = true
      setStartingProblem(true)
      setError(null)
      try {
        const base = buildDeskStartProblemPayload(pacingPrefsRef.current.rhythmKey, item.title || item.label)
        const selected = await api.selectDeskSheetProblem(cur.session_id, {
          item_id: item.id,
          label: item.label || item.title,
          kind: item.kind,
          bbox: item.sheet_bbox || undefined,
          plan_item_id: item.id,
          preset: item.kind === 'hard' ? 'challenge' : base.preset,
          early_min: base.early_min,
          late_min: base.late_min,
          subject: item.subject || pacingPrefsRef.current.defaultSubject,
        })
        reqSeqRef.current += 1
        lastDraftRevRef.current = selected.state.problem?.draft_revision || 0
        lastDraftSyncedAtRef.current = 0
        latestElapsedSecRef.current = selected.state.problem?.elapsed_sec ?? 0
        latestCameraAgeRef.current = selected.state.camera_last_seen_age_sec ?? 0
        setSession(selected.state)
        setSheetMapOpen(false)
        setLastFinishSummary(null)
        setActiveHint(null)
        setActiveVerification(null)
        setShowCleanOverlay(false)
        setShowExtractPreview(false)
        setShowCorrection(false)
        setFocusBox(null)
        setRailFocusBox(null)
        setRailTab('clean')
        showToastNotice(`✂️ 已从整页自动裁出「${item.label}」高清原题并后台预解`, 3500)
      } catch (e: any) {
        setError(e?.message || '整页切题失败，请重试')
      } finally {
        startingProblemRef.current = false
        setStartingProblem(false)
      }
    },
    [showToastNotice]
  )

  const handleSelectCustomSheetBox = useCallback(
    async (bbox: [number, number, number, number]) => {
      const cur = sessionRef.current
      if (!cur?.session_id || startingProblemRef.current) return
      startingProblemRef.current = true
      setStartingProblem(true)
      setError(null)
      try {
        const base = buildDeskStartProblemPayload(pacingPrefsRef.current.rhythmKey, '')
        const selected = await api.selectDeskSheetProblem(cur.session_id, {
          label: '点选题目',
          kind: 'hard',
          bbox,
          preset: base.preset,
          early_min: base.early_min,
          late_min: base.late_min,
          subject: pacingPrefsRef.current.defaultSubject,
        })
        reqSeqRef.current += 1
        lastDraftRevRef.current = selected.state.problem?.draft_revision || 0
        lastDraftSyncedAtRef.current = 0
        latestElapsedSecRef.current = selected.state.problem?.elapsed_sec ?? 0
        latestCameraAgeRef.current = selected.state.camera_last_seen_age_sec ?? 0
        setSession(selected.state)
        setSheetMapOpen(false)
        setLastFinishSummary(null)
        setActiveHint(null)
        setActiveVerification(null)
        setShowCleanOverlay(false)
        setShowExtractPreview(false)
        setShowCorrection(false)
        setFocusBox(null)
        setRailFocusBox(null)
        setRailTab('clean')
        showToastNotice('✂️ 已按你点选的区域裁出高清原题，正在后台识题预解', 3500)
      } catch (e: any) {
        setError(e?.message || '手动点选裁剪失败')
      } finally {
        startingProblemRef.current = false
        setStartingProblem(false)
      }
    },
    [showToastNotice]
  )

  const handleStartFromEveningPlan = useCallback(
    async (item: DeskEveningPlanItem) => {
      if (item.status !== 'pending' || startingProblemRef.current) return
      startingProblemRef.current = true
      setStartingProblem(true)
      setError(null)
      try {
        let current = sessionRef.current
        if (!current || current.ended) {
          current = await api.createDeskSession({
            experiment_mode: experimentModeRef.current,
            sleep_guard_enabled: pacingPrefsRef.current.sleepGuardEnabled,
            sleep_guard_hour: pacingPrefsRef.current.sleepGuardHour,
            slip_sentinel_enabled: pacingPrefsRef.current.slipSentinelEnabled,
            default_subject: pacingPrefsRef.current.defaultSubject,
          })
        }
        const effectiveItemSub = item.subject || pacingPrefsRef.current.defaultSubject
        const base = buildDeskStartProblemPayload(
          pacingPrefsRef.current.rhythmKey,
          item.title,
          effectiveItemSub
        )
        const pacingNow = eveningPacingRef.current
        const rawLate =
          pacingNow?.tone === 'tight'
            ? Math.min(base.late_min, pacingNow.recommended_hard_budget_min)
            : base.late_min
        const lateMin = Math.max(4, rawLate)
        const earlyMin = Math.max(2, Math.min(base.early_min, lateMin - 2))
        let st: DeskSessionState
        if (item.sheet_bbox && current.has_sheet_frame && typeof api.selectDeskSheetProblem === 'function') {
          const selected = await api.selectDeskSheetProblem(current.session_id, {
            item_id: item.id,
            label: item.title,
            kind: item.kind,
            bbox: item.sheet_bbox,
            plan_item_id: item.id,
            preset: base.preset,
            early_min: earlyMin,
            late_min: lateMin,
            subject: effectiveItemSub,
          })
          st = selected.state
          setRailTab('clean')
        } else {
          st = await api.startDeskProblem(current.session_id, {
            ...base,
            early_min: earlyMin,
            late_min: lateMin,
            plan_item_id: item.id,
          })
        }
        reqSeqRef.current += 1
        lastDraftRevRef.current = st.problem?.draft_revision || 0
        lastDraftSyncedAtRef.current = 0
        latestElapsedSecRef.current = st.problem?.elapsed_sec ?? 0
        latestCameraAgeRef.current = st.camera_last_seen_age_sec ?? 0
        setSession(st)
        setLastFinishSummary(null)
        setActiveHint(null)
        setActiveVerification(null)
        setShowCleanOverlay(false)
        setShowExtractPreview(false)
        setShowCorrection(false)
        setFocusBox(null)
        setRailFocusBox(null)
        setCorrectionNote('')
        setClarifyReply('')
        setSubQuestionFocus('')
        setShowParkModal(false)
        const shouldAutoCapture = Boolean(
          !(item.sheet_bbox && current.has_sheet_frame) &&
            !st.problem?.has_clean_frame &&
            st.camera_connected &&
            !st.paused &&
            (st.camera_last_seen_age_sec ?? 0) <= 45
        )
        if (shouldAutoCapture) {
          void api.sendDeskCameraCommand(st.session_id, 'capture_clean').catch(() => {})
          fastPollUntilRef.current = Date.now() + 6000
          triggerPollNowRef.current?.()
        }
        showToastNotice(
          item.sheet_bbox && current.has_sheet_frame
            ? `✂️ 已从整页自动裁出「${item.title}」原题并后台预解`
            : shouldAutoCapture
              ? `已开启「${item.title}」，正自动定格原题（请移开手约 2 秒）…`
              : pacingNow?.tone === 'tight'
                ? `已开启「${item.title}」（已温柔收紧止损为 ${lateMin} 分钟，守住今晚收笔时间）`
                : `已开启「${item.title}」，写完后会自动帮你勾选进度`,
          3500
        )
      } catch (e: any) {
        setError(e?.message || '开题失败')
      } finally {
        startingProblemRef.current = false
        setStartingProblem(false)
      }
    },
    [showToastNotice]
  )

  const handleStartProblem = useCallback(async (label: string) => {
    if (startingProblemRef.current) return
    startingProblemRef.current = true
    setStartingProblem(true)
    setError(null)
    try {
      let current = sessionRef.current
      if (!current || current.ended) {
        current = await api.createDeskSession({
          experiment_mode: experimentModeRef.current,
          sleep_guard_enabled: pacingPrefsRef.current.sleepGuardEnabled,
          sleep_guard_hour: pacingPrefsRef.current.sleepGuardHour,
          slip_sentinel_enabled: pacingPrefsRef.current.slipSentinelEnabled,
          default_subject: pacingPrefsRef.current.defaultSubject,
        })
      }
      const st = await api.startDeskProblem(
        current.session_id,
        buildDeskStartProblemPayload(
          pacingPrefsRef.current.rhythmKey,
          label,
          pacingPrefsRef.current.defaultSubject
        )
      )
      reqSeqRef.current += 1
      lastDraftRevRef.current = st.problem?.draft_revision || 0
      latestElapsedSecRef.current = st.problem?.elapsed_sec ?? 0
      latestCameraAgeRef.current = st.camera_last_seen_age_sec ?? 0
      setSession(st)
      setLastFinishSummary(null)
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
      if (
        !st.problem?.has_clean_frame &&
        st.camera_connected &&
        !st.paused &&
        (st.camera_last_seen_age_sec ?? 0) <= 45
      ) {
        void api.sendDeskCameraCommand(st.session_id, 'capture_clean').catch(() => {})
        fastPollUntilRef.current = Date.now() + 6000
        triggerPollNowRef.current?.()
        showToastNotice('已开题，正自动让摄像头定格原题（请移开手约 2 秒）…', 3200)
      }
    } catch (e: any) {
      setError(e?.message || '开题失败')
    } finally {
      startingProblemRef.current = false
      setStartingProblem(false)
    }
  }, [showToastNotice])

  const runStartRedoProblem = useCallback(
    async (opts: {
      mistakeId?: number
      reviewLogId?: number
      scaffoldMode: 'fading_1' | 'solo_0'
    }) => {
      if (startingProblemRef.current) return
      startingProblemRef.current = true
      setStartingProblem(true)
      setError(null)
      try {
        let current = sessionRef.current
        if (!current || current.ended) {
          current = await api.createDeskSession({
            experiment_mode: experimentModeRef.current,
            sleep_guard_enabled: pacingPrefsRef.current.sleepGuardEnabled,
            sleep_guard_hour: pacingPrefsRef.current.sleepGuardHour,
            slip_sentinel_enabled: pacingPrefsRef.current.slipSentinelEnabled,
            default_subject: pacingPrefsRef.current.defaultSubject,
          })
        }
        const st = await api.startDeskProblemFromMistake(current.session_id, {
          mistake_id: opts.mistakeId,
          review_log_id: opts.reviewLogId,
          scaffold_mode: opts.scaffoldMode,
        })
        reqSeqRef.current += 1
        lastDraftRevRef.current = st.problem?.draft_revision || 0
        lastDraftSyncedAtRef.current = 0
        latestElapsedSecRef.current = st.problem?.elapsed_sec ?? 0
        latestCameraAgeRef.current = st.camera_last_seen_age_sec ?? 0
        setSession(st)
        setLastFinishSummary(null)
        setActiveHint(null)
        setActiveVerification(null)
        setShowCleanOverlay(false)
        setShowExtractPreview(false)
        setShowCorrection(false)
        setFocusBox(null)
        setRailFocusBox(null)
        setCorrectionNote('')
        setClarifyReply('')
        setSubQuestionFocus('')
        setShowParkModal(false)
        const hasImg = Boolean(st.problem?.has_clean_frame)
        if (hasImg) {
          setRailTab('clean')
        } else if (st.problem?.problem_extract?.problem_text) {
          setRailTab('extract')
        }
        showToastNotice(
          opts.scaffoldMode === 'solo_0'
            ? hasImg
              ? '🏆 已载入错题原图，进入零提示独立挑战！写完点「写完了」自动打卡掌握'
              : '🏆 已载入错题题干，进入零提示独立挑战！盖住旧稿在纸上写完自动打卡掌握'
            : hasImg
              ? '🔁 已载入错题原图（撤脚手架：最多 1 条线索），放心在纸上独立重写第一步'
              : '🔁 已载入错题题干（撤脚手架：最多 1 条线索），直接在纸上独立重写第一步',
          4000
        )
      } catch (e: any) {
        setError(e?.message || '载入错题重做失败，请稍后重试')
      } finally {
        startingProblemRef.current = false
        setStartingProblem(false)
      }
    },
    [showToastNotice]
  )

  const handleStartRedoProblem = useCallback(
    (opts: {
      mistakeId?: number
      reviewLogId?: number
      scaffoldMode: 'fading_1' | 'solo_0'
    }) => {
      const cur = sessionRef.current
      if (cur && !cur.ended && cur.problem) {
        Alert.alert(
          '切换为错题重做？',
          `当前正在做「${cur.problem.label}」，切换后会清空当前草稿进度，确认现在开始重做这道错题吗？`,
          [
            { text: '继续做当前题', style: 'cancel' },
            {
              text: '确认切换',
              onPress: () => {
                void runStartRedoProblem(opts)
              },
            },
          ]
        )
        return
      }
      void runStartRedoProblem(opts)
    },
    [runStartRedoProblem]
  )

  // 支持从首页「⭐ 伴读生词待复习」一键直达生词本自测抽屉
  const openPanelParam = route?.params?.openPanel as string | undefined
  const openPanelNonce = route?.params?.panelNonce as number | undefined
  useEffect(() => {
    if (!openPanelParam) return
    if (openPanelParam === 'vocab' || openPanelParam === 'translate') {
      setStandaloneTranslateOpen(true)
      if (openPanelParam === 'vocab') setStandaloneInitialVocab(true)
      navigation?.setParams?.({ openPanel: undefined, panelNonce: undefined })
    }
  }, [openPanelParam, openPanelNonce, navigation])

  // 支持从错题本一键跳转「🔁 上灯杆重做」（幂等去重，防止 setParams 异步提交前重复触发）
  const redoParamMistakeId = route?.params?.redoMistakeId as number | undefined
  const redoParamLogId = route?.params?.redoLogId as number | undefined
  const redoParamMode = route?.params?.redoMode === 'solo_0' ? 'solo_0' : 'fading_1'
  const redoParamNonce = route?.params?.redoNonce as number | undefined
  useEffect(() => {
    if (!isStudent) return
    if (!redoParamMistakeId && !redoParamLogId) return
    const key = `${redoParamMistakeId ?? ''}|${redoParamLogId ?? ''}|${redoParamMode}|${redoParamNonce ?? ''}`
    if (consumedRedoKeyRef.current === key) return
    consumedRedoKeyRef.current = key
    navigation?.setParams?.({
      redoMistakeId: undefined,
      redoLogId: undefined,
      redoMode: undefined,
      redoNonce: undefined,
    })
    handleStartRedoProblem({
      mistakeId: redoParamMistakeId,
      reviewLogId: redoParamLogId,
      scaffoldMode: redoParamMode,
    })
  }, [
    isStudent,
    redoParamMistakeId,
    redoParamLogId,
    redoParamMode,
    redoParamNonce,
    handleStartRedoProblem,
  ])

  const handleRedoFromReviewCard = useCallback(
    (item: DeskYesterdayReviewItem, mode: 'fading_1' | 'solo_0') => {
      void handleStartRedoProblem({
        reviewLogId: item.id,
        mistakeId: item.saved_mistake_id ?? undefined,
        scaffoldMode: mode,
      })
    },
    [handleStartRedoProblem]
  )

  const handleRemoteCameraCapture = useCallback(
    async (
      action: 'capture_clean' | 'capture_draft' | 'capture_preview',
      cropRegion?: FocusBox
    ) => {
      const sid = sessionRef.current?.session_id
      if (!sid || remoteShutterBusyRef.current) return
      setError(null)
      remoteShutterBusyRef.current = true
      setRemoteShutterBusy(true)
      try {
        if (cropRegion) {
          await api.sendDeskCameraCommand(sid, action, { cropRegion })
        } else {
          await api.sendDeskCameraCommand(sid, action)
        }
        // 触发 6 秒 700ms 快刷突发期，缩短头顶相机出图回显延迟
        fastPollUntilRef.current = Date.now() + 6000
        triggerPollNowRef.current?.()
        showToastNotice(
          action === 'capture_clean'
            ? cropRegion
              ? '✂️ 已通知摄像头高分抓拍并自动裁出框中单题，请移开手静止约 2 秒…'
              : '已通知摄像头拍摄干净原题，请移开手静止约 2 秒…'
            : action === 'capture_preview'
              ? '正在让摄像头回传一张取景校准图（约 2 秒）…'
              : '已通知摄像头同步最新草稿…',
          3500
        )
      } catch (e: any) {
        setError(e?.message || '远程快门指令发送失败')
      } finally {
        setTimeout(() => {
          remoteShutterBusyRef.current = false
          setRemoteShutterBusy(false)
        }, 2000)
      }
    },
    [showToastNotice]
  )

  const handleCaptureCleanCropped = useCallback(
    (cropRegion: FocusBox) => {
      void handleRemoteCameraCapture('capture_clean', cropRegion)
    },
    [handleRemoteCameraCapture]
  )

  const handleRetryPresolve = useCallback(async () => {
    const cur = sessionRef.current
    if (!cur?.session_id || !cur.problem?.has_clean_frame || cur.paused || retryPresolveBusyRef.current) {
      return
    }
    retryPresolveBusyRef.current = true
    setRetryPresolveBusy(true)
    setError(null)
    try {
      const res = await api.retryDeskPresolve(cur.session_id)
      if (res?.state) {
        setSession(res.state)
      }
      fastPollUntilRef.current = Date.now() + 8000
      triggerPollNowRef.current?.()
      showToastNotice('🔄 已复用当前原题图重新识题预解（无需重拍）…', 3200)
    } catch (e: any) {
      setError(e?.message || '重新识题失败，可稍后再试或重拍原题')
    } finally {
      retryPresolveBusyRef.current = false
      setRetryPresolveBusy(false)
    }
  }, [showToastNotice])

  const handleUpdateCameraSettings = useCallback(
    async (
      patch: Partial<DeskCameraSettings>,
      triggerPreview = false
    ) => {
      const cur = sessionRef.current
      if (!cur?.session_id) return
      const sid = cur.session_id
      const fallbackSettings: DeskCameraSettings = confirmedSettingsRef.current ??
        cur.camera_settings ?? {
          zoom: 1 as const,
          rotation: 0 as const,
          dim_screen: false,
          exposure: 'standard' as const,
          live_view: false,
        }
      const seq = ++settingsSeqRef.current
      setError(null)
      // 0ms 乐观更新：点击变焦/旋转/曝光/实时画面/熄屏立刻切换视觉状态，无需苦等跨境往返
      optimisticInFlightRef.current += 1
      setSession((prev) =>
        prev && prev.session_id === sid
          ? {
              ...prev,
              camera_settings: {
                ...(prev.camera_settings ?? fallbackSettings),
                ...patch,
              },
            }
          : prev
      )
      if (triggerPreview) {
        setRailTab('preview')
      }
      try {
        const st = await api.updateDeskCameraSettings(sid, {
          ...patch,
          trigger_preview: triggerPreview,
        })
        if (seq === settingsSeqRef.current) {
          confirmedSettingsRef.current = st.camera_settings ?? fallbackSettings
          setSession(st)
        }
        if (triggerPreview) {
          fastPollUntilRef.current = Date.now() + 6000
          triggerPollNowRef.current?.()
          showToastNotice('已调整摄像头构图，约 2 秒后刷新取景图…', 2800)
        }
      } catch (e: any) {
        if (seq === settingsSeqRef.current) {
          setSession((prev) =>
            prev && prev.session_id === sid ? { ...prev, camera_settings: fallbackSettings } : prev
          )
          setError(e?.message || '远程调整相机参数失败')
        }
      } finally {
        optimisticInFlightRef.current = Math.max(0, optimisticInFlightRef.current - 1)
      }
    },
    [showToastNotice]
  )

  const handleRevokeTrustedCamera = useCallback(async (deviceId: number) => {
    setError(null)
    try {
      await api.revokeDeskTrustedCamera(deviceId)
      setTrustedCameras((prev) => prev.filter((c) => c.id !== deviceId))
      const sid = sessionRef.current?.session_id
      if (sid) {
        const st = await api.getDeskSession(sid).catch(() => null)
        if (st) setSession(st)
      }
      showToastNotice('已解绑该固定灯杆机位，如需重连请重新扫码', 3000)
    } catch (e: any) {
      setError(e?.message || '解绑失败')
    }
  }, [showToastNotice])

  const handleRefreshPairCode = useCallback(() => {
    const sid = sessionRef.current?.session_id
    if (!sid || refreshingPairRef.current) return
    refreshingPairRef.current = true
    setRefreshingPair(true)
    void api
      .refreshDeskPairCode(sid)
      .then((next) => {
        if (sessionRef.current?.session_id === sid) {
          setSession(next)
        }
      })
      .catch((e: any) => {
        setError(e?.message || '刷新配对码失败')
      })
      .finally(() => {
        refreshingPairRef.current = false
        setRefreshingPair(false)
      })
  }, [])

  const handleCapturePreviewFromPanel = useCallback(() => {
    void handleRemoteCameraCapture('capture_preview')
  }, [handleRemoteCameraCapture])

  const handleExportWorksheetPdf = useCallback(async (subject?: DeskSubject | '') => {
    if (exportPdfBusyRef.current) return
    exportPdfBusyRef.current = true
    setExportingPdf(true)
    setError(null)
    try {
      const res = await exportPrintableWorksheetPdf({
        days: 14,
        subject: subject || undefined,
        limit: 10,
      })
      if (!res.ok) {
        if (res.empty) {
          showToastNotice(res.message, 3200)
        } else {
          setError(res.message)
        }
      } else {
        showToastNotice(
          `🖨️ 已生成 ${res.count} 道题（共 ${res.pages} 页 A4）纯净重做卷，可直接 AirPrint 打印`,
          3800
        )
      }
    } catch (e: any) {
      setError(e?.message || '导出重做卷 PDF 失败，请稍后重试')
    } finally {
      exportPdfBusyRef.current = false
      setExportingPdf(false)
    }
  }, [showToastNotice])

  const handleVerifySolution = useCallback(async () => {
    const cur = sessionRef.current
    if (!cur?.session_id || !cur.problem || verifyBusyRef.current) return
    verifyBusyRef.current = true
    setVerifyLoading(true)
    setError(null)
    const sid = cur.session_id
    const probId = cur.problem.problem_id
    try {
      const camFresh =
        cur.camera_connected && !cur.paused && latestCameraAgeRef.current <= 45
      const draftStale =
        cur.problem.draft_frame_count === 0 ||
        Date.now() - lastDraftSyncedAtRef.current > 6000
      let inlineDraftB64: string | undefined
      if (camFresh && draftStale) {
        const prevRev = cur.problem.draft_revision || 0
        try {
          await api.sendDeskCameraCommand(sid, 'capture_draft')
          const deadline = Date.now() + 3500
          while (Date.now() < deadline && sessionRef.current?.problem?.problem_id === probId) {
            await new Promise((r) => setTimeout(r, 450))
            const polled = await api.getDeskSession(sid).catch(() => null)
            if (polled && sessionRef.current?.problem?.problem_id === probId) {
              setSession(polled)
              const revNow = polled.problem?.draft_revision || 0
              if (revNow > prevRev) {
                lastDraftRevRef.current = revNow
                lastDraftSyncedAtRef.current = Date.now()
                break
              }
            }
          }
        } catch {
          /* fallback to existing draft frame */
        }
      } else if (!camFresh && cur.problem.draft_frame_count === 0) {
        // 单机模式尚未同步草稿：直接唤起 iPad 后置相机拍下完整解答并原地核对
        const cap = await launchCamera({
          mediaType: 'photo',
          cameraType: 'back',
          includeBase64: true,
          maxWidth: 1400,
          maxHeight: 1400,
          quality: 0.8,
        })
        if (cap.didCancel) return
        const b64 = cap.assets?.[0]?.base64
        if (b64) {
          inlineDraftB64 = `data:image/jpeg;base64,${b64}`
        }
      }
      if (sessionRef.current?.problem?.problem_id !== probId) return
      const res = await api.verifyDeskSolution(
        sid,
        inlineDraftB64 ? { draft_image_b64: inlineDraftB64 } : {}
      )
      if (sessionRef.current?.problem?.problem_id !== probId) return
      const vObj: DeskVerificationResult = {
        verdict: res.verdict,
        feedback: res.feedback,
        first_issue_line: res.first_issue_line || '',
        draft_region: res.draft_region ?? null,
        ts: res.ts || Date.now(),
      }
      setActiveVerification(vObj)
      setDismissedVerifyTs(null)
      if (vObj.draft_region) {
        setRailTab('draft')
      }
      if (voicePrefsRef.current.ttsEnabled && deskVoiceNative.isSupported) {
        deskVoiceNative.speak(
          res.verdict === 'correct'
            ? '核对正确，推导和结论都很清楚，可以点写完了。'
            : res.feedback || '有一处细节可以再复核一下。'
        )
      }
      const st = await api.getDeskSession(sid).catch(() => null)
      if (st && sessionRef.current?.problem?.problem_id === probId) {
        setSession(st)
      }
    } catch (e: any) {
      setError(e?.message || '核对解答失败，请确认已拍原题和最新草稿后再试')
    } finally {
      verifyBusyRef.current = false
      setVerifyLoading(false)
    }
  }, [])

  const handleGenerateWeekendDrill = useCallback(
    async (focusReason?: DeskStuckReason | '', subject?: DeskSubject | '') => {
      if (drillLoadingRef.current) return
      drillLoadingRef.current = true
      setDrillLoading(true)
      setError(null)
      try {
        const res = await api.generateDeskWeekendDrill({
          days: 14,
          focus_reason: focusReason || '',
          count: 3,
          subject: subject || 'all',
        })
        setWeekendDrill(res)
        setRevealedDrillIdx({})
        if ((res.real_photo_cards?.length || 0) + (res.drills?.length || 0) > 0) {
          setDrillModalOpen(true)
        }
      } catch (e: any) {
        setError(e?.message || '生成周末破题卡失败，请稍后重试')
      } finally {
        drillLoadingRef.current = false
        setDrillLoading(false)
      }
    },
    []
  )

  const handleCloseWeekendDrill = useCallback(() => setWeekendDrill(null), [])
  const handleOpenDrillModal = useCallback(() => setDrillModalOpen(true), [])
  const handleToggleStats = useCallback(() => setShowStats((v) => !v), [])
  const handleToggleRevealDrill = useCallback((idx: number) => {
    setRevealedDrillIdx((prev) => ({ ...prev, [idx]: !prev[idx] }))
  }, [])
  const handleDismissFinishSummary = useCallback(() => setLastFinishSummary(null), [])
  const handleDismissVerification = useCallback(() => {
    const serverTs = sessionRef.current?.problem?.last_verification?.ts ?? null
    setActiveVerification(null)
    if (serverTs !== null) {
      setDismissedVerifyTs(serverTs)
    }
  }, [])
  const handleOpenSessionVoid = useCallback(() => {
    void handleOpenSession()
  }, [handleOpenSession])
  const handleUpdateCameraSettingsVoid = useCallback(
    (patch: Partial<DeskCameraSettings>, triggerPreview?: boolean) => {
      void handleUpdateCameraSettings(patch, triggerPreview)
    },
    [handleUpdateCameraSettings]
  )
  const handleToggleLiveView = useCallback(
    (enabled: boolean) => {
      void handleUpdateCameraSettings({ live_view: enabled }, false)
    },
    [handleUpdateCameraSettings]
  )
  const handleScanSheetVoid = useCallback(() => {
    void handleScanSheet()
  }, [handleScanSheet])
  const handleRevokeTrustedCameraVoid = useCallback(
    (id: number) => {
      void handleRevokeTrustedCamera(id)
    },
    [handleRevokeTrustedCamera]
  )
  const handleGenerateWeekendDrillVoid = useCallback(
    (r?: DeskStuckReason | '', subject?: DeskSubject | '') => {
      void handleGenerateWeekendDrill(r, subject)
    },
    [handleGenerateWeekendDrill]
  )
  const handleExportWorksheetPdfVoid = useCallback(
    (subject?: DeskSubject | '') => {
      void handleExportWorksheetPdf(subject)
    },
    [handleExportWorksheetPdf]
  )
  const handleCloseDrillModal = useCallback(() => setDrillModalOpen(false), [])
  const handleRedoFromDrillModal = useCallback(
    (mistakeId: number, logId: number | null) => {
      handleStartRedoProblem({
        mistakeId,
        reviewLogId: logId ?? undefined,
        scaffoldMode: 'fading_1',
      })
    },
    [handleStartRedoProblem]
  )

  const handleRedoFromErrorbook = useCallback(
    (mistakeId: number, mode: 'fading_1' | 'solo_0') => {
      handleStartRedoProblem({
        mistakeId,
        scaffoldMode: mode,
      })
    },
    [handleStartRedoProblem]
  )

  const handleRequestHint = async (opts?: {
    inlineDraftB64?: string
    studentNote?: string
    focusRegion?: FocusBox
    microCheckChoice?: string
    skipMicroCheck?: boolean
    forceHint?: boolean
    _skipPreCapture?: boolean
    _autoRetried?: boolean
  }) => {
    const curSession = sessionRef.current ?? session
    if (!curSession?.problem || (hintLoading && !opts?._autoRetried)) return
    setError(null)
    setHintLoading(true)
    const seq = ++reqSeqRef.current
    try {
      const effectiveFocus = opts?.focusRegion || railFocusBox || undefined
      const camFresh =
        curSession.camera_connected &&
        !curSession.paused &&
        latestCameraAgeRef.current <= 45
      const draftStale =
        curSession.problem.draft_frame_count === 0 ||
        Date.now() - lastDraftSyncedAtRef.current > 10000

      // 求助前若连着头顶相机且草稿已超过 10 秒未同步，自动静默拉一帧最新草稿（最多等 3.5 秒）
      if (
        camFresh &&
        draftStale &&
        !opts?._skipPreCapture &&
        !opts?.inlineDraftB64 &&
        !opts?.focusRegion &&
        !opts?.microCheckChoice &&
        !opts?.skipMicroCheck &&
        !opts?.forceHint
      ) {
        setHintStatusText('正在拍你刚写的一步草稿…')
        const prevRev = curSession.problem.draft_revision || 0
        try {
          await api.sendDeskCameraCommand(curSession.session_id, 'capture_draft')
          const deadline = Date.now() + 3500
          while (Date.now() < deadline && seq === reqSeqRef.current) {
            await new Promise((r) => setTimeout(r, 500))
            const polled = await api.getDeskSession(curSession.session_id).catch(() => null)
            if (polled && seq === reqSeqRef.current) {
              setSession(polled)
              const revNow = polled.problem?.draft_revision || 0
              if (revNow > prevRev) {
                lastDraftRevRef.current = revNow
                lastDraftSyncedAtRef.current = Date.now()
                break
              }
            }
          }
        } catch {
          /* 降级直接使用已有草稿帧 */
        }
      }
      if (seq !== reqSeqRef.current) return
      const activeSess = sessionRef.current ?? curSession
      const activeProb = activeSess.problem ?? curSession.problem
      setHintStatusText(
        opts?._autoRetried
          ? '刚捕获到新笔迹，正在基于最新草稿拟提示…'
          : activeProb.draft_analysis_warm
            ? '已命中草稿缓存 · 快速拟一句提示…'
            : '正在轻声读你刚写的一步…'
      )

      const nextLevel = (activeProb.hints_used >= 1 ? 2 : 1) as 1 | 2
      const composedNote =
        opts?.studentNote ||
        (railFocusBox
          ? `${subQuestionFocus ? `当前卡在${subQuestionFocus}，` : ''}请重点看我标出的位置`
          : subQuestionFocus
            ? `当前主要卡在${subQuestionFocus}`
            : undefined)
      const shouldAskMicroCheck =
        nextLevel >= 2 &&
        !opts?.microCheckChoice &&
        !opts?.skipMicroCheck &&
        !opts?.forceHint &&
        !composedNote &&
        !opts?.inlineDraftB64
      const res = await api.requestDeskHint({
        session_id: activeSess.session_id,
        problem_id: activeProb.problem_id,
        hint_level: nextLevel,
        request_seq: seq,
        draft_image_b64: opts?.inlineDraftB64,
        student_note: composedNote,
        focus_region: effectiveFocus,
        enable_micro_check: shouldAskMicroCheck || undefined,
        skip_micro_check: opts?.skipMicroCheck || undefined,
        force_hint: opts?.forceHint || undefined,
        micro_check_choice: opts?.microCheckChoice || undefined,
      })
      if (seq !== reqSeqRef.current) return
      if (res.action === 'stale_discarded') {
        if (!opts?._autoRetried) {
          await handleRequestHint({ ...opts, _skipPreCapture: true, _autoRetried: true })
          return
        }
        showToastNotice('检测到你刚落了新笔迹，已自动暂缓旧提示，需要时再轻点求助', 3000)
      } else {
        hintShownAtRef.current = Date.now()
        setActiveHint(res)
        setShowCleanOverlay(false)
        setShowCorrection(false)
        setClarifyReply('')
        if (res.draft_region) {
          setRailTab('draft')
        } else if (res.show_clean_diagram || res.region) {
          setRailTab('clean')
        }
        if (voicePrefsRef.current.ttsEnabled && deskVoiceNative.isSupported) {
          if (res.action === 'hold') {
            deskVoiceNative.speak('方向已经对了，最后一步留给你自己写完。')
          } else if (res.question) {
            deskVoiceNative.speak(res.question)
          }
        }
      }
      const st = await api.getDeskSession(activeSess.session_id)
      if (seq === reqSeqRef.current) setSession(st)
    } catch (e: any) {
      if (seq === reqSeqRef.current) {
        const msg = String(e?.message || '')
        const isStale409 =
          e?.status === 409 &&
          (msg.includes('stale_discarded') || msg.includes('draft_or_problem_changed'))
        if (isStale409 && !opts?._autoRetried) {
          await handleRequestHint({ ...opts, _skipPreCapture: true, _autoRetried: true })
          return
        }
        if (isStale409) {
          showToastNotice('检测到你刚写了新步骤，旧提示已自动退场，需要时再轻点求助', 3200)
        } else {
          setError(msg || '获取提示失败，稍后再试')
        }
      }
    } finally {
      if (seq === reqSeqRef.current) {
        setHintLoading(false)
        setHintStatusText('')
      }
    }
  }

  const handleMisread = async () => {
    if (!session?.session_id) return
    reqSeqRef.current += 1
    setHintLoading(false)
    setHintStatusText('')
    try {
      const st = await api.reportDeskMisread(session.session_id)
      setSession(st)
      latestElapsedSecRef.current = st.problem?.elapsed_sec ?? 0
      latestCameraAgeRef.current = st.camera_last_seen_age_sec ?? 0
      setActiveHint(null)
      setShowCleanOverlay(false)
      setFocusBox(null)
      setCorrectionNote('')
      setShowCorrection(true)
      showToastNotice('已撤回这条提示（不计入提示次数），轻点草稿对应行可放大重读', 3500)
    } catch (e: any) {
      setError(e?.message || '撤回失败')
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
      max_hints: session?.problem?.max_hints ?? 2,
      source: last.source,
    })
    setShowCorrection(false)
  }

  const handleTogglePause = async () => {
    const cur = sessionRef.current
    if (!cur?.session_id) return
    const sid = cur.session_id
    const rollbackPaused = confirmedPausedRef.current
    const nextPaused = !cur.paused
    const seq = ++pauseSeqRef.current
    setError(null)
    optimisticInFlightRef.current += 1
    setSession((prev) => (prev && prev.session_id === sid ? { ...prev, paused: nextPaused } : prev))
    if (nextPaused) {
      setActiveHint(null)
      setShowCleanOverlay(false)
      setShowCorrection(false)
    }
    try {
      const st = await api.pauseDeskSession(sid, nextPaused)
      if (seq === pauseSeqRef.current) {
        confirmedPausedRef.current = st.paused
        setSession(st)
      }
    } catch (e: any) {
      if (seq === pauseSeqRef.current) {
        setSession((prev) =>
          prev && prev.session_id === sid ? { ...prev, paused: rollbackPaused } : prev
        )
        setError(e?.message || '切换暂停失败')
      }
    } finally {
      optimisticInFlightRef.current = Math.max(0, optimisticInFlightRef.current - 1)
    }
  }

  const handleDismissInvite = async () => {
    const cur = sessionRef.current
    if (!cur?.session_id) return
    const sid = cur.session_id
    const probId = cur.problem?.problem_id
    const prevInvite = cur.problem?.pending_invite ?? null
    setError(null)
    optimisticInFlightRef.current += 1
    setSession((prev) =>
      prev && prev.session_id === sid && prev.problem
        ? { ...prev, problem: { ...prev.problem, pending_invite: null } }
        : prev
    )
    try {
      const st = await api.dismissDeskInvite(sid)
      setSession(st)
    } catch (e: any) {
      if (sessionRef.current?.session_id === sid && sessionRef.current?.problem?.problem_id === probId) {
        setSession((prev) =>
          prev && prev.session_id === sid && prev.problem && prev.problem.problem_id === probId
            ? { ...prev, problem: { ...prev.problem, pending_invite: prevInvite } }
            : prev
        )
        setError(e?.message || '忽略提示失败，请重试')
      }
    } finally {
      optimisticInFlightRef.current = Math.max(0, optimisticInFlightRef.current - 1)
    }
  }

  const handleFinish = useCallback(
    async (parked: boolean, parkPayload?: DeskParkSubmitPayload) => {
      const cur = sessionRef.current
      if (!cur?.session_id || parkBusyRef.current) return
      parkBusyRef.current = true
      setParkBusy(true)
      reqSeqRef.current += 1
      setHintLoading(false)
      setHintStatusText('')
      const known = parkPayload?.parkKnown?.trim() || ''
      const stuck = parkPayload?.parkStuck?.trim() || ''
      const note = parked
        ? [known ? `我已知道：${known}` : '', stuck ? `还没弄懂：${stuck}` : '']
            .filter(Boolean)
            .join('；')
        : ''
      try {
        const fin = await api.finishDeskProblem(cur.session_id, {
          parked,
          park_note: note,
          stuck_reason: parked ? parkPayload?.parkReason || '' : '',
          save_to_mistakes: Boolean(parked && parkPayload?.saveToMistakes),
        })
        const st = await api.getDeskSession(cur.session_id)
        setSession(st)
        setLastFinishSummary(fin)
        setActiveVerification(null)
        if (fin.evening_plan) setEveningPlan(fin.evening_plan)
        if (fin.evening_pacing) setEveningPacing(fin.evening_pacing)
        latestElapsedSecRef.current = st.problem?.elapsed_sec ?? 0
        latestCameraAgeRef.current = st.camera_last_seen_age_sec ?? 0
        setActiveHint(null)
        setShowCleanOverlay(false)
        setShowExtractPreview(false)
        setShowCorrection(false)
        setShowParkModal(false)
        setRailFocusBox(null)
        const pacingTail =
          fin.evening_pacing && fin.evening_pacing.total_count > 0
            ? fin.evening_pacing.remaining_count === 0
              ? ' · 今晚清单全部收笔啦 🌙'
              : ` · 预计 ${fin.evening_pacing.projected_finish_time} 收笔`
            : ''
        const fireCompressed = fin.fire_outcome?.compressed_review_count || 0
        const fireTail =
          fireCompressed > 0 ? ` · ✨ 隐式巩固已为复盘减负 ${fireCompressed} 道旧题` : ''
        const finishToast = parked
          ? `已留好记号，先做下一题吧${pacingTail}`
          : fin.auto_mastered_mistake_id
            ? `🎉 零提示独立重做成功！已自动标为已掌握${fireTail}${pacingTail}`
            : fin.auto_transfer_status === 'full_ok'
              ? `🎉 零提示独立重做通过！已自动完成复盘打卡${fireTail}${pacingTail}`
              : fin.auto_transfer_status === 'step1_ok'
                ? `✓ 重做完成，已自动记录第一步独立突破${pacingTail}`
                : `这一题完成啦，收笔很利落${fireTail}${pacingTail}`
        showToastNotice(finishToast, 4200)
        await loadHistory()
      } catch (e: any) {
        setError(e?.message || '结束本题失败')
      } finally {
        parkBusyRef.current = false
        setParkBusy(false)
      }
    },
    [loadHistory, showToastNotice]
  )

  const handleCloseParkModal = useCallback(() => setShowParkModal(false), [])
  const handleSubmitParkModal = useCallback(
    (payload: DeskParkSubmitPayload) => {
      void handleFinish(true, payload)
    },
    [handleFinish]
  )
  const openLightboxSource = useCallback(
    (
      source: ImageSourcePropType,
      title: string,
      subtitle?: string,
      highlightRegion?: DeskRegion | null,
      highlightTone?: 'clean' | 'draft'
    ) => {
      setLightbox({ source, title, subtitle, highlightRegion, highlightTone })
    },
    []
  )
  const openLightboxUrl = useCallback(
    (url: string, title: string, subtitle?: string) => {
      if (!authToken) return
      setLightbox({ source: authedImageSource(url, authToken), title, subtitle })
    },
    [authToken]
  )
  const closeLightbox = useCallback(() => setLightbox(null), [])
  const triggerCaptureCleanFromStrip = useCallback(() => {
    void handleRemoteCameraCapture('capture_clean')
  }, [handleRemoteCameraCapture])
  const triggerCaptureDraftFromStrip = useCallback(() => {
    void handleRemoteCameraCapture('capture_draft')
  }, [handleRemoteCameraCapture])

  const handleSingleDeviceCapture = async (kind: 'clean' | 'draft') => {
    if (!session?.session_id) return
    try {
      const res = await launchCamera({
        mediaType: 'photo',
        cameraType: 'back',
        includeBase64: true,
        maxWidth: kind === 'clean' ? 1800 : 1400,
        maxHeight: kind === 'clean' ? 1800 : 1400,
        quality: 0.8,
      })
      if (res.didCancel) return
      const b64 = res.assets?.[0]?.base64
      if (!b64) return
      const dataUrl = `data:image/jpeg;base64,${b64}`
      if (kind === 'clean') {
        await api.uploadDeskCleanFrame(session.session_id, dataUrl)
        showToastNotice('干净原题已定格，后台正在识题并预解蓝图', 3500)
        const st = await api.getDeskSession(session.session_id)
        setSession(st)
      } else {
        await handleRequestHint({ inlineDraftB64: dataUrl })
      }
    } catch (e: any) {
      setError(e?.message || '单机拍照失败')
    }
  }

  const handleDraftLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout
    setDraftImgSize({ width, height })
  }

  const handleTapDraft = (e: any) => {
    if (!draftImgSize.width || !draftImgSize.height) return
    const cx = Math.max(0, Math.min(1, e.nativeEvent.locationX / draftImgSize.width))
    const cy = Math.max(0, Math.min(1, e.nativeEvent.locationY / draftImgSize.height))
    setFocusBox({
      x1: Math.max(0, cx - 0.24),
      y1: Math.max(0, cy - 0.14),
      x2: Math.min(1, cx + 0.24),
      y2: Math.min(1, cy + 0.14),
    })
  }

  const handleTransferUpdate = useCallback(
    async (logId: number, status: 'step1_ok' | 'full_ok' | 'skipped') => {
      if (transferInFlightRef.current.has(logId)) return
      transferInFlightRef.current.add(logId)
      setReviewBusyId(logId)
      setError(null)
      // 同步从 ref 捕获快照，避免 React 18 并发批处理下 updater 延迟执行导致回滚变量为空
      const curReviews = yesterdayReviewRef.current
      const removedIdx = curReviews.findIndex((it) => it.id === logId)
      const removedItem = removedIdx >= 0 ? curReviews[removedIdx] : null
      const matchedLog = logsRef.current.find((it) => it.id === logId)
      const prevLogStatus = matchedLog ? matchedLog.transfer_status : null

      if (removedItem) {
        setYesterdayReview((prev) => prev.filter((it) => it.id !== logId))
        setYesterdayPendingTotal((prev) => Math.max(0, prev - 1))
      }
      if (prevLogStatus !== null) {
        setLogs((prev) =>
          prev.map((it) => (it.id === logId ? { ...it, transfer_status: status } : it))
        )
      }
      try {
        await api.updateDeskTransfer(logId, status)
        showToastNotice(
          status === 'skipped' ? '已留到周末同类微练' : '✓ 已记录独立突破，太棒了！',
          2600
        )
        void loadHistory()
      } catch (e: any) {
        if (removedItem) {
          setYesterdayReview((prev) => {
            if (prev.some((it) => it.id === removedItem.id)) return prev
            const copy = prev.slice()
            copy.splice(Math.min(removedIdx, copy.length), 0, removedItem)
            return copy
          })
          setYesterdayPendingTotal((prev) => prev + 1)
        }
        if (prevLogStatus !== null) {
          setLogs((prev) =>
            prev.map((it) => (it.id === logId ? { ...it, transfer_status: prevLogStatus } : it))
          )
        }
        setError(e?.message || '复盘打卡失败，请稍后重试')
      } finally {
        transferInFlightRef.current.delete(logId)
        setReviewBusyId((cur) => (cur === logId ? null : cur))
      }
    },
    [loadHistory, showToastNotice]
  )

  const handleReviewCardMark = useCallback(
    (id: number, status: 'step1_ok' | 'full_ok' | 'skipped') => {
      void handleTransferUpdate(id, status)
    },
    [handleTransferUpdate]
  )

  const handleCropCleanProblem = async (explicitBox?: FocusBox) => {
    const targetBox = explicitBox ?? railFocusBox
    if (!session?.session_id || !targetBox || cropBusy) return
    setCropBusy(true)
    setError(null)
    try {
      const cropBox = explicitBox ? explicitBox : expandBoxToProblemCrop(targetBox)
      await api.cropDeskCleanFrame(session.session_id, cropBox)
      setRailFocusBox(null)
      setCleanCropModalOpen(false)
      setActiveHint(null)
      const st = await api.getDeskSession(session.session_id)
      setSession(st)
      lastDraftRevRef.current = st.problem?.draft_revision || lastDraftRevRef.current
      fastPollUntilRef.current = Date.now() + 8000
      triggerPollNowRef.current?.()
      showToastNotice('✂️ 已裁出单题区域，正在重新识题与后台预解…', 3500)
    } catch (e: any) {
      setError(e?.message || '裁剪原题失败，请扩大或重新轻点题干区域')
    } finally {
      setCropBusy(false)
    }
  }

  const handleRotateCleanProblem = useCallback(
    async (degrees: 90 | 270 = 90) => {
      const cur = sessionRef.current
      if (!cur?.session_id || !cur.problem?.has_clean_frame || cur.paused || rotateCleanBusy) {
        return
      }
      setRotateCleanBusy(true)
      setError(null)
      try {
        const res = await api.rotateDeskCleanFrame(cur.session_id, degrees)
        setRailFocusBox(null)
        setActiveHint(null)
        if (res?.state) {
          setSession(res.state)
        } else {
          const st = await api.getDeskSession(cur.session_id)
          setSession(st)
        }
        fastPollUntilRef.current = Date.now() + 8000
        triggerPollNowRef.current?.()
        showToastNotice('🔄 已旋转原题图，正在重新识题与后台预解…', 3200)
      } catch (e: any) {
        setError(e?.message || '旋转原题失败，请稍后重试')
      } finally {
        setRotateCleanBusy(false)
      }
    },
    [rotateCleanBusy, showToastNotice]
  )

  // 实时绑定最新模型语音意图路由回调，避免事件订阅闭包陈旧（同时支持未开题伴读/核对与开题陪练）
  handleVoiceCommandRef.current = (cmd: DeskRoutedVoiceCmd) => {
    const cur = sessionRef.current
    if (!cur || cur.ended) return
    if (cmd.intent === 'pause') {
      if (!cur.paused) {
        showToastNotice('🎙️ 收到：先暂停休息一下', 2400)
        void handleTogglePause()
      }
      return
    }
    if (cur.paused) return

    const dispatchPanelVoice = (kind: 'check' | 'translate' | 'ask', note?: string) => {
      voicePanelSeqRef.current += 1
      voicePanelCtxRef.current = true
      const req: MobileTranslateCropRequest = {
        id: voicePanelSeqRef.current,
        kind,
        box: null,
        note: note || undefined,
      }
      setVoicePanelReq(req)
      if (!cur.camera_connected) {
        setStandaloneTranslateOpen(true)
      } else if (cur.problem) {
        setRailTab('preview')
      }
    }

    if (cmd.intent === 'check_work' || (cmd.intent === 'verify' && !cur.problem)) {
      showToastNotice(
        cmd.studentNote
          ? `🎙️ 收到：“${cmd.studentNote}” · 正在核对作答…`
          : '🎙️ 收到：正在核对当前画面作答…',
        2600
      )
      dispatchPanelVoice('check', cmd.studentNote)
      return
    }
    if (cmd.intent === 'translate') {
      showToastNotice('🎙️ 收到：正在实时翻译当前画面…', 2400)
      dispatchPanelVoice('translate')
      return
    }
    if (cmd.intent === 'ask_followup') {
      const q = cmd.question || cmd.studentNote
      if (q) {
        showToastNotice(`🎙️ 收到追问：“${q}”`, 2400)
        dispatchPanelVoice('ask', q)
        return
      }
    }

    if (!cur.problem) return
    if (cmd.intent === 'misread') {
      if (activeHintRef.current?.action === 'ask_question') {
        void handleMisread()
      }
      return
    }
    if (cmd.intent === 'verify') {
      if (!verifyBusyRef.current) {
        showToastNotice('🎙️ 收到：正在核对你的解答（不扣提示次数）…', 2600)
        void handleVerifySolution()
      }
      return
    }
    if (cmd.intent === 'capture_clean') {
      if (cur.camera_connected && !remoteShutterBusyRef.current) {
        showToastNotice('🎙️ 收到：正在拍干净原题，请移开手稍等 2 秒…', 2800)
        if (voicePrefsRef.current.ttsEnabled && deskVoiceNative.isSupported) {
          deskVoiceNative.speak('好的，正在拍干净原题，请移开手稍等两秒。')
        }
        void handleRemoteCameraCapture('capture_clean')
      }
      return
    }
    if (cmd.intent === 'park') {
      showToastNotice('🎙️ 收到：留个记号先做下一题，选一下卡点就好', 2600)
      setShowParkModal(true)
      return
    }
    if (cmd.intent === 'finish') {
      if (!parkBusyRef.current && !verifyBusyRef.current && !hintLoadingRef.current) {
        showToastNotice('🎙️ 收到：这一题收笔完成！', 2400)
        if (voicePrefsRef.current.ttsEnabled && deskVoiceNative.isSupported) {
          deskVoiceNative.speak('太棒了，这一题已收笔，准备下一题吧。')
        }
        void handleFinish(false)
      }
      return
    }
    if (cmd.intent === 'hint') {
      if (hintLoadingRef.current) return
      const isClarifying = activeHintRef.current?.action === 'clarify_reading'
      const used = cur.problem.hints_used || 0
      const limit = cur.problem.max_hints ?? 2
      if (!isClarifying && used >= limit) {
        if (voicePrefsRef.current.ttsEnabled && deskVoiceNative.isSupported) {
          deskVoiceNative.speak(
            limit === 0
              ? '当前是零提示独立挑战，试着自己写出第一步吧。'
              : '这道题的启发线索已经给齐了，试着写下最想问老师的那一步。'
          )
        }
        return
      }
      if (cmd.studentNote) {
        showToastNotice(`🎙️ 听到：“${cmd.studentNote}”`, 2600)
      }
      void handleRequestHint({ studentNote: cmd.studentNote || undefined })
    }
  }

  // 家长视角拦截（隐私契约）：不展示实时画面与逐分钟记录，仅呈现零监控 3 句话温和周报
  if (!isStudent) {
    return (
      <SafeAreaView style={styles.root} edges={['top', 'bottom', 'left', 'right']}>
        <StatusBar barStyle="light-content" backgroundColor="#0c1f1b" />
        <ScrollView contentContainerStyle={styles.guardBox}>
          <Text style={{ fontSize: 38 }}>🖋️</Text>
          <Text style={styles.guardTitle}>「下一笔」仅限学生本人使用</Text>
          <Text style={styles.guardDesc}>
            为了保护独立思考空间、消除被监控感，这里不展示实时纸面画面或单题记录。
            以下是孩子与家长所见一致的本周 3 句话温和节奏周报：
          </Text>
          <DeskParentWeeklyCard theme="dark" />
          <Pressable onPress={() => navigation.goBack()} style={styles.primaryBtn}>
            <Text style={styles.primaryBtnText}>返回学习系统</Text>
          </Pressable>
        </ScrollView>
      </SafeAreaView>
    )
  }

  const problem = session?.problem || null
  const pendingInvite = problem?.pending_invite || null
  const hintsUsed = problem?.hints_used || 0
  const maxHints = problem?.max_hints ?? 2
  const cameraStale = Boolean(
    session?.camera_connected && (session.camera_last_seen_age_sec ?? 0) > 45
  )
  const camTel = session?.camera_connected ? session?.camera_telemetry : null
  const camLowBattery = Boolean(
    camTel && typeof camTel.battery_pct === 'number' && camTel.battery_pct <= 20 && !camTel.charging
  )
  const camThermalHot = Boolean(
    camTel && (camTel.thermal === 'serious' || camTel.thermal === 'critical')
  )
  const rawVerification = activeVerification ?? problem?.last_verification ?? null
  const displayedVerification =
    rawVerification && rawVerification.ts !== dismissedVerifyTs ? rawVerification : null
  const effectiveDraftHighlight =
    activeHint?.draft_region ?? displayedVerification?.draft_region ?? null

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom', 'left', 'right']}>
      <StatusBar barStyle="light-content" backgroundColor="#0c1f1b" />

      {/* 极简暗色顶栏 */}
      <View style={[styles.header, { paddingHorizontal: deskHPadding }]}>
        <View style={styles.headerLeft}>
          <Pressable
            onPress={() => navigation.goBack()}
            style={({ pressed }) => [styles.outlineChip, pressed && styles.btnPressed]}
          >
            <Text style={styles.outlineChipText}>← 返回</Text>
          </Pressable>
          <Text style={styles.brandTitle}>下一笔</Text>
          {isTablet && (
            <Text style={styles.brandSub}>实时查错 · 伴读精译 · 高效攻克错题</Text>
          )}
        </View>

        <View style={styles.headerRight}>
          <Pressable
            onPress={() => setStandaloneTranslateOpen((v) => !v)}
            style={({ pressed }) => [
              styles.outlineChip,
              standaloneTranslateOpen && { backgroundColor: '#daf1ce', borderColor: '#daf1ce' },
              pressed && styles.btnPressed,
            ]}
          >
            <Text
              style={[
                styles.outlineChipText,
                standaloneTranslateOpen && { color: '#11392e', fontWeight: '700' },
              ]}
            >
              📖 实时翻译
            </Text>
          </Pressable>
          {!problem && session && !session.ended && session.camera_connected && deskVoiceNative.isSupported && (
            <>
              <Pressable
                onPress={() => void handleTapOneShotVoice()}
                style={({ pressed }) => [
                  styles.outlineChip,
                  voiceListeningMode === 'oneshot' && {
                    backgroundColor: '#daf1ce',
                    borderColor: '#daf1ce',
                  },
                  pressed && styles.btnPressed,
                ]}
              >
                <Text
                  style={[
                    styles.outlineChipText,
                    voiceListeningMode === 'oneshot' && { color: '#11392e', fontWeight: '700' },
                  ]}
                >
                  {voiceListeningMode === 'oneshot' ? '🎙️ 听写中…' : '🎙️ 轻声说'}
                </Text>
              </Pressable>
              {(voiceCaps.onDeviceSupported || voicePrefs.wakeListeningEnabled) && (
                <Pressable
                  onPress={handleToggleWakeListening}
                  style={({ pressed }) => [
                    styles.outlineChip,
                    voicePrefs.wakeListeningEnabled && {
                      backgroundColor: '#1a4a3c',
                      borderColor: '#6ee7b7',
                    },
                    pressed && styles.btnPressed,
                  ]}
                >
                  <Text style={styles.outlineChipText}>
                    {voicePrefs.wakeListeningEnabled ? '👂 免唤醒·开' : '👂 免唤醒'}
                  </Text>
                </Pressable>
              )}
            </>
          )}
          {!problem && (
            <Pressable
              onPress={() => {
                void saveDeskDeviceRole('camera')
                navigation.navigate('DeskCamera')
              }}
              style={({ pressed }) => [styles.outlineChip, pressed && styles.btnPressed]}
            >
              <Text style={styles.outlineChipText}>📷 切为摄像头</Text>
            </Pressable>
          )}
          {netDegraded && (
            <View style={[styles.statusPill, styles.statusPillWarn]}>
              <Text style={styles.statusPillText}>📡 网络波动，自动重连中…</Text>
            </View>
          )}
          {camLowBattery && (
            <View style={[styles.statusPill, styles.statusPillWarn]}>
              <Text style={styles.statusPillText}>
                🔋 灯杆手机低电量 ({camTel?.battery_pct}%)
              </Text>
            </View>
          )}
          {camThermalHot && (
            <View style={[styles.statusPill, styles.statusPillWarn]}>
              <Text style={styles.statusPillText}>🌡️ 灯杆手机略热已降频</Text>
            </View>
          )}
          {session && !session.ended && (
            <>
              <View
                style={[
                  styles.statusPill,
                  session.occluded || cameraStale
                    ? styles.statusPillWarn
                    : session.camera_connected
                      ? styles.statusPillOk
                      : styles.statusPillMuted,
                ]}
              >
                <Text style={styles.statusPillText}>
                  {session.occluded
                    ? '手部遮挡 · 冻结计时'
                    : cameraStale
                      ? '相机心跳延迟'
                      : session.camera_connected
                        ? `纸面已连 (${session.camera_client || 'cam'})`
                        : '未连相机'}
                </Text>
              </View>
              <Pressable
                onPress={() => void handleEndSession()}
                style={({ pressed }) => [styles.outlineChip, pressed && styles.btnPressed]}
              >
                <Text style={styles.outlineChipText}>结束今晚伴学</Text>
              </Pressable>
            </>
          )}
          {session?.sleep_guard_active && (
            <View style={styles.statusPillWarn}>
              <Text style={styles.statusPillText}>
                🌙 睡眠守护 ({problem?.effective_late_min || 9}分)
              </Text>
            </View>
          )}
          {problem && eveningPacing && eveningPacing.total_count > 0 && (
            <View
              style={[
                styles.statusPill,
                eveningPacing.tone === 'tight' ? styles.statusPillWarn : styles.statusPillOk,
              ]}
            >
              <Text style={styles.statusPillText}>
                {eveningPacing.remaining_count === 0
                  ? '🌙 今晚清单已收笔'
                  : `🌙 预计 ${eveningPacing.projected_finish_time} 收笔 · 剩 ${eveningPacing.remaining_count} 项`}
              </Text>
            </View>
          )}
        </View>
      </View>

      <ScrollView
        contentContainerStyle={[
          styles.body,
          { paddingHorizontal: deskHPadding },
        ]}
      >
        {error && (
          <View style={styles.errorBanner}>
            <Text style={styles.errorBannerText}>{error}</Text>
            <Pressable onPress={() => setError(null)}>
              <Text style={styles.errorDismiss}>关闭</Text>
            </Pressable>
          </View>
        )}
        {statusNotice && (
          <View style={styles.noticeBanner}>
            <Text style={styles.noticeBannerText}>{statusNotice}</Text>
          </View>
        )}
        {standaloneTranslateOpen && (
          <DeskTranslatePanel
            sessionId={session && !session.ended ? session.session_id : null}
            cameraConnected={Boolean(session && !session.ended && session.camera_connected)}
            paused={Boolean(session?.paused)}
            lanPreviewUrl={session?.camera_telemetry?.lan_preview_url}
            previewRevision={session?.preview_revision ?? 0}
            initialVocabOpen={standaloneInitialVocab}
            initialRestoreLatestCheck={standaloneRestoreLatestCheck}
            userId={user?.id}
            onOpenErrorBook={() => navigation.navigate('Mistakes', { status: '0' })}
            onMistakeSaved={() => void refreshFocusData()}
            onCheckCompleted={handleCheckCompleted}
            onRedoMistake={(mid) => {
              setStandaloneTranslateOpen(false)
              setStandaloneRestoreLatestCheck(false)
              void runStartRedoProblem({ mistakeId: mid, scaffoldMode: 'fading_1' })
            }}
            onPracticeMistake={(mid) => void handlePracticeMistakeDirect(mid)}
            pendingCropRequest={!session?.camera_connected ? voicePanelReq : null}
            onRequestHdPreview={
              session && !session.ended && session.camera_connected
                ? handleCapturePreviewFromPanel
                : undefined
            }
            onClose={() => {
              setStandaloneTranslateOpen(false)
              setStandaloneInitialVocab(false)
              setStandaloneRestoreLatestCheck(false)
            }}
          />
        )}

        {/* 场景 A: 尚未开题 -> 🎯 学习焦点控制台 + 实时画面窗 + 收笔/微复盘 + 极简开题与配对 + 折叠式晚间编排 */}
        {!problem && (
          <View style={{ gap: 16 }}>
            <View style={styles.focusCard}>
              <View style={styles.focusHeaderRow}>
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={styles.focusEyebrow}>🎯 学习焦点控制台</Text>
                  <Text style={styles.focusTitle}>
                    {openMistakeTotal > 0
                      ? `查清本次作业准确率，优先攻克 ${openMistakeTotal} 道未掌握错题`
                      : '拍照或对准桌面，3 秒看清做题准确率并锁定错题'}
                  </Text>
                </View>
                <View style={styles.focusBtnRow}>
                  <Pressable
                    onPress={() => {
                      setStandaloneInitialVocab(false)
                      setStandaloneRestoreLatestCheck(false)
                      setStandaloneTranslateOpen(true)
                    }}
                    style={({ pressed }) => [styles.focusPrimaryBtn, pressed && styles.btnPressed]}
                  >
                    <Text style={styles.focusPrimaryText}>✅ 立即查作业 · 找错题</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => navigation.navigate('Mistakes', { status: '0' })}
                    style={({ pressed }) => [
                      styles.focusSecBtn,
                      openMistakeTotal > 0 && styles.focusMistakeBtn,
                      pressed && styles.btnPressed,
                    ]}
                  >
                    <Text
                      style={[
                        styles.focusSecText,
                        openMistakeTotal > 0 && { color: '#ffe4e6', fontWeight: '700' },
                      ]}
                    >
                      ❌ 待攻克错题 ({openMistakeTotal})
                    </Text>
                  </Pressable>
                  {dueVocabCount > 0 && (
                    <Pressable
                      onPress={() => {
                        setStandaloneInitialVocab(true)
                        setStandaloneRestoreLatestCheck(false)
                        setStandaloneTranslateOpen(true)
                      }}
                      style={({ pressed }) => [styles.focusVocabBtn, pressed && styles.btnPressed]}
                    >
                      <Text style={styles.focusVocabText}>⭐ 到期生词 ({dueVocabCount})</Text>
                    </Pressable>
                  )}
                </View>
              </View>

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
                <View
                  style={[
                    styles.focusCheckPulse,
                    latestWrongCnt > 0
                      ? styles.focusCheckPulseWarn
                      : styles.focusCheckPulseOk,
                  ]}
                >
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text style={styles.focusCheckPulseTitle}>
                      {todayCheckSummaries.length > 1
                        ? `📊 今日 ${todayCheckSummaries.length} 次核对 · 最近 ${latest.subject}${displayAcc !== null ? ` · 综合准确率 ${displayAcc}%` : ''}`
                        : `📊 最近核对 · ${latest.subject}${displayAcc !== null ? ` · 准确率 ${displayAcc}%` : ''}`}
                    </Text>
                    <Text style={styles.focusCheckPulseMeta}>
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
                    </Text>
                  </View>
                  <Pressable
                    onPress={() => {
                      setStandaloneInitialVocab(false)
                      setStandaloneRestoreLatestCheck(true)
                      setStandaloneTranslateOpen(true)
                    }}
                    style={({ pressed }) => [styles.focusCheckJumpBtn, pressed && styles.btnPressed]}
                  >
                    <Text style={styles.focusCheckJumpText}>
                      {latestWrongCnt > 0 ? '🔥 直达错题 →' : '查看报告 →'}
                    </Text>
                  </Pressable>
                </View>
                )
              })()}

              {(recentMistakes.length > 0 || Boolean(focusMistakeSubject)) && (
                <View style={styles.focusMistakeStrip}>
                  <View style={styles.focusMistakeHeader}>
                    <Text style={styles.focusMistakeSub}>
                      🔥 最近待攻克错题（轻点看错因 · 重做 / 练同款 / 掌握）
                    </Text>
                    <Pressable
                      onPress={() =>
                        navigation.navigate('Mistakes', {
                          status: '0',
                          ...(focusMistakeSubject ? { subject: focusMistakeSubject } : {}),
                        })
                      }
                    >
                      <Text style={styles.focusLink}>查看全部 →</Text>
                    </Pressable>
                  </View>
                  {unmasteredBySubject.length >= 2 && (
                    <View style={styles.focusSubjFilterRow}>
                      <Pressable
                        onPress={() => {
                          setFocusMistakeSubject('')
                          setExpandedFocusMistakeId(null)
                          void refreshFocusData('')
                        }}
                        style={[
                          styles.focusSubjPill,
                          focusMistakeSubject === '' && styles.focusSubjPillActive,
                        ]}
                      >
                        <Text
                          style={[
                            styles.focusSubjPillText,
                            focusMistakeSubject === '' && { color: '#d1fae5', fontWeight: '700' },
                          ]}
                        >
                          全科 ({openMistakeTotal})
                        </Text>
                      </Pressable>
                      {unmasteredBySubject.map((item) => {
                        const active = focusMistakeSubject === item.subject
                        return (
                          <Pressable
                            key={item.subject}
                            onPress={() => {
                              setFocusMistakeSubject(item.subject)
                              setExpandedFocusMistakeId(null)
                              void refreshFocusData(item.subject)
                            }}
                            style={[
                              styles.focusSubjPill,
                              active && styles.focusSubjPillWarnActive,
                            ]}
                          >
                            <Text
                              style={[
                                styles.focusSubjPillText,
                                active && { color: '#ffe4e6', fontWeight: '700' },
                              ]}
                            >
                              {item.subject} ({item.open})
                            </Text>
                          </Pressable>
                        )
                      })}
                    </View>
                  )}
                  <View style={styles.focusMistakeList}>
                    {recentMistakes.map((m) => {
                      const isOpen = expandedFocusMistakeId === m.id
                      const isBusy = focusMistakeBusyId !== null || startingProblem
                      const isPracticeBusy = practiceBusyId === m.id
                      return (
                        <View
                          key={m.id}
                          style={[
                            styles.focusMistakeItem,
                            isOpen && styles.focusMistakeItemOpen,
                          ]}
                        >
                          <Pressable
                            onPress={() => setExpandedFocusMistakeId(isOpen ? null : m.id)}
                            style={{ gap: 4 }}
                          >
                            <View style={styles.focusMistakeTop}>
                              <Text style={styles.focusSubjTag}>{m.subject || '综合'}</Text>
                              <Text numberOfLines={1} style={styles.focusKpText}>
                                {m.knowledge_point || m.reason || '待复盘'}
                              </Text>
                            </View>
                            <Text numberOfLines={isOpen ? 4 : 2} style={styles.focusQText}>
                              {m.question_text || m.reason || `错题 #${m.id}`}
                            </Text>
                            {!!m.wrong_answer && (
                              <Text numberOfLines={1} style={styles.focusWrongAns}>
                                上次作答：{m.wrong_answer}
                              </Text>
                            )}
                          </Pressable>
                          {isOpen && (
                            <View style={styles.focusMistakeExpanded}>
                              {!!m.image_url && !!authToken && (
                                <Pressable
                                  onPress={() =>
                                    openLightboxSource(
                                      authedImageSource(m.image_url!, authToken),
                                      `${m.subject || '错题'} · ${m.knowledge_point || `#${m.id}`}`,
                                      '轻点左上/右上旋转看原题'
                                    )
                                  }
                                >
                                  <Image
                                    source={authedImageSource(m.image_url, authToken)}
                                    style={styles.focusMistakeThumb}
                                    resizeMode="contain"
                                  />
                                </Pressable>
                              )}
                              {!!m.reason && (
                                <Text style={styles.focusReasonText}>错因：{m.reason}</Text>
                              )}
                              {!!m.correct_answer && (
                                <Text style={styles.focusCorrectText}>正解：{m.correct_answer}</Text>
                              )}
                              <View style={styles.focusMistakeActions}>
                                <Pressable
                                  disabled={isBusy}
                                  onPress={() => {
                                    setExpandedFocusMistakeId(null)
                                    void runStartRedoProblem({
                                      mistakeId: m.id,
                                      scaffoldMode: 'fading_1',
                                    })
                                  }}
                                  style={({ pressed }) => [
                                    styles.focusRedoBtn,
                                    pressed && styles.btnPressed,
                                    isBusy && { opacity: 0.5 },
                                  ]}
                                >
                                  <Text style={styles.focusRedoText}>🔁 上灯杆重做</Text>
                                </Pressable>
                                <Pressable
                                  disabled={practiceBusyId !== null}
                                  onPress={() => void handlePracticeMistakeDirect(m.id)}
                                  style={({ pressed }) => [
                                    styles.focusPracticeBtn,
                                    pressed && styles.btnPressed,
                                    practiceBusyId !== null && { opacity: 0.5 },
                                  ]}
                                >
                                  <Text style={styles.focusPracticeText}>
                                    {isPracticeBusy ? '出题中…' : '🏋️ 练同款'}
                                  </Text>
                                </Pressable>
                                <Pressable
                                  disabled={isBusy}
                                  onPress={() => void handleMarkFocusMistakeMastered(m)}
                                  style={({ pressed }) => [
                                    styles.focusMasterBtn,
                                    pressed && styles.btnPressed,
                                    isBusy && { opacity: 0.5 },
                                  ]}
                                >
                                  <Text style={styles.focusMasterText}>✅ 标已掌握</Text>
                                </Pressable>
                                <Pressable
                                  onPress={() =>
                                    navigation.navigate('Mistakes', {
                                      status: '0',
                                      focusMistakeId: m.id,
                                    })
                                  }
                                  style={({ pressed }) => [
                                    styles.focusDetailBtn,
                                    pressed && styles.btnPressed,
                                  ]}
                                >
                                  <Text style={styles.focusDetailText}>📓 详情</Text>
                                </Pressable>
                              </View>
                            </View>
                          )}
                        </View>
                      )
                    })}
                  </View>
                </View>
              )}
            </View>

            {session && !session.ended && session.camera_connected && (
              <DeskLiveCameraView
                sessionId={session.session_id}
                authToken={authToken}
                cameraConnected={session.camera_connected}
                paused={session.paused}
                cameraSettings={session.camera_settings}
                lanPreviewUrl={session.camera_telemetry?.lan_preview_url}
                previewRevision={session.preview_revision ?? 0}
                remoteShutterBusy={remoteShutterBusy}
                onToggleLiveView={handleToggleLiveView}
                onUpdateCameraSettings={handleUpdateCameraSettingsVoid}
                onCaptureClean={triggerCaptureCleanFromStrip}
                onCaptureCleanCropped={handleCaptureCleanCropped}
                onScanSheet={handleScanSheetVoid}
                onRequestHdPreview={handleCapturePreviewFromPanel}
                onOpenLightbox={openLightboxSource}
                userId={user?.id}
                onOpenErrorBook={() => navigation.navigate('Mistakes', { status: '0' })}
                onMistakeSaved={() => void refreshFocusData()}
                onCheckCompleted={handleCheckCompleted}
                onRedoMistake={(mid) =>
                  void runStartRedoProblem({ mistakeId: mid, scaffoldMode: 'fading_1' })
                }
                onPracticeMistake={(mid) => void handlePracticeMistakeDirect(mid)}
                externalPanelRequest={voicePanelReq}
              />
            )}
            {lastFinishSummary && (
              <DeskFinishSummaryCard
                summary={lastFinishSummary}
                formatDuration={formatDuration}
                nextPlanTitle={
                  eveningPlan?.items?.find((it) => it.status === 'pending')?.title ?? null
                }
                startingNext={startingProblem}
                onStartNextProblem={() => {
                  const nextPending = eveningPlan?.items?.find((it) => it.status === 'pending')
                  if (nextPending) {
                    void handleStartFromEveningPlan(nextPending)
                  } else {
                    void handleStartProblem('')
                  }
                }}
                onDismiss={handleDismissFinishSummary}
              />
            )}
            <DeskYesterdayReviewCard
              items={yesterdayReview}
              totalPending={yesterdayPendingTotal}
              fireCompressedCount={yesterdayFireCompressed}
              topPrereqGaps={yesterdayPrereqGaps}
              errorbookSuggestions={errorbookSuggestions}
              busyId={reviewBusyId}
              authToken={authToken}
              onMarkTransfer={handleReviewCardMark}
              onRedo={handleRedoFromReviewCard}
              onRedoErrorbook={handleRedoFromErrorbook}
              onOpenImage={openLightboxUrl}
            />
            <View style={[styles.sceneGrid, isTablet && styles.sceneGridRow]}>
              <DeskStartCard
                isTablet={isTablet}
                subject={defaultSubject}
                rhythmKey={rhythmKey}
                experimentMode={experimentMode}
                sleepGuard={sleepGuard}
                sleepGuardHour={sleepGuardHour}
                starting={startingProblem}
                onChangeSubject={handleChangeSubject}
                onChangeRhythm={handleChangeRhythm}
                onChangeExperimentMode={handleChangeExperimentMode}
                onChangeSleepGuard={handleChangeSleepGuard}
                onChangeSleepGuardHour={handleChangeSleepGuardHour}
                onStartProblem={handleStartProblem}
              />

              <DeskCameraPairingPanel
                isTablet={isTablet}
                session={session}
                config={config}
                pairUrl={pairUrl}
                previewImgSource={previewImgSource}
                trustedCameras={trustedCameras}
                remoteShutterBusy={remoteShutterBusy}
                openingSession={openingSession}
                refreshingPair={refreshingPair}
                onOpenSession={handleOpenSessionVoid}
                onCapturePreview={handleCapturePreviewFromPanel}
                onUpdateCameraSettings={handleUpdateCameraSettingsVoid}
                onRefreshPairCode={handleRefreshPairCode}
                onRevokeTrustedCamera={handleRevokeTrustedCameraVoid}
              />
            </View>
            <DeskEveningPlanCard
              plan={eveningPlan}
              pacing={eveningPacing}
              defaultSubject={defaultSubject}
              busy={eveningPlanBusy}
              photoBusy={eveningPhotoBusy}
              sheetBusy={sheetScanBusy}
              hasSheetFrame={Boolean(session?.has_sheet_frame && !session?.ended)}
              cameraConnected={Boolean(session?.camera_connected && !session?.ended)}
              loadError={eveningPlanLoadError}
              onRetryLoad={reloadEveningPlan}
              onSavePlan={handleSaveEveningPlan}
              onParsePhoto={handleParseEveningPhoto}
              onScanSheet={handleScanSheet}
              onOpenSheetMap={() => setSheetMapOpen(true)}
              onStartItemInDesk={handleStartFromEveningPlan}
            />
          </View>
        )}

        {/* 场景 B: 做题中的 OLED 深色副屏大卡片（iPad 横屏 / Duo 展开态自动启用左右分屏） */}
        {problem && (
          <View style={[styles.activeSplitGrid, isWideSplit && showSplitRail && styles.activeSplitGridRow]}>
            <View
              style={[
                styles.stageCard,
                isWideSplit && showSplitRail && { flex: 3 },
                pendingInvite && styles.stageCardInvite,
              ]}
            >
              {/* 顶栏 */}
              <View style={styles.stageHeader}>
                <View style={styles.stageMeta}>
                  <Text style={styles.problemTitle}>{problem.label}</Text>
                  {problem.subject === '科学' ? (
                    <View style={styles.subjectChipScience}>
                      <Text style={styles.topicChipText}>🔬 科学</Text>
                    </View>
                  ) : null}
                  {problem.problem_extract?.topic_tag ? (
                    <View style={styles.topicChip}>
                      <Text style={styles.topicChipText}>{problem.problem_extract.topic_tag}</Text>
                    </View>
                  ) : null}
                  {problem.blueprint_status === 'extracting' && (
                    <Text style={styles.amberText}>识题中…</Text>
                  )}
                  {problem.blueprint_status === 'solving' && (
                    <Text style={styles.emeraldText}>✓ 题干已识 · 可随时求助</Text>
                  )}
                  {problem.blueprint_status === 'ready' &&
                    problem.problem_extract?.legible !== false && (
                      <Text style={styles.emeraldText}>
                        ● 预解就绪{problem.draft_analysis_warm ? ' · 草稿已预热' : ''}
                      </Text>
                    )}
                  {(problem.blueprint_status === 'failed' ||
                    problem.problem_extract?.legible === false) && (
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                      <Text style={styles.amberText}>
                        {problem.blueprint_status === 'failed'
                          ? '⚠️ 识题波动'
                          : '⚠️ 原题偏斜或偏糊 · 可旋转/重拍'}
                      </Text>
                      {problem.has_clean_frame && !session?.paused && (
                        <Pressable
                          disabled={rotateCleanBusy}
                          onPress={() => void handleRotateCleanProblem(90)}
                          style={({ pressed }) => [
                            styles.outlineChip,
                            rotateCleanBusy && { opacity: 0.5 },
                            pressed && styles.btnPressed,
                          ]}
                        >
                          <Text style={styles.outlineChipText}>
                            {rotateCleanBusy ? '旋转中…' : '🔄 旋转原题'}
                          </Text>
                        </Pressable>
                      )}
                      {problem.blueprint_status === 'failed' &&
                        problem.has_clean_frame &&
                        !session?.paused && (
                          <Pressable
                            disabled={retryPresolveBusy}
                            onPress={() => void handleRetryPresolve()}
                            style={({ pressed }) => [
                              styles.outlineChip,
                              retryPresolveBusy && { opacity: 0.5 },
                              pressed && styles.btnPressed,
                            ]}
                          >
                            <Text style={styles.outlineChipText}>
                              {retryPresolveBusy ? '重试中…' : '🔄 重试识题'}
                            </Text>
                          </Pressable>
                        )}
                    </View>
                  )}
                </View>

                <View style={styles.stageTools}>
                  {isWideSplit && (
                    <Pressable
                      onPress={() => setShowSplitRail((v) => !v)}
                      style={styles.outlineChip}
                    >
                      <Text style={styles.outlineChipText}>
                        {showSplitRail ? '单栏专注' : '展开侧栏'}
                      </Text>
                    </Pressable>
                  )}
                  {!(isWideSplit && showSplitRail) &&
                    (problem.problem_extract?.problem_text || problem.has_clean_frame) && (
                      <Pressable
                        onPress={() => setShowExtractPreview((v) => !v)}
                        style={styles.outlineChip}
                      >
                        <Text style={styles.outlineChipText}>
                          {showExtractPreview ? '收起题干核对' : '核对已识题干'}
                        </Text>
                      </Pressable>
                    )}
                {!activeHint && !showCorrection && (problem.hints_given?.length || 0) > 0 && (
                  <Pressable onPress={handleReopenLastHint} style={styles.outlineChip}>
                    <Text style={styles.outlineChipText}>回顾上次线索</Text>
                  </Pressable>
                )}
                {deskVoiceNative.isSupported && (
                  <>
                    <Pressable
                      onPress={handleToggleTts}
                      style={[
                        styles.outlineChip,
                        voicePrefs.ttsEnabled && styles.voiceChipActive,
                      ]}
                    >
                      <Text style={styles.outlineChipText}>
                        {voiceSpeaking
                          ? '🔊 朗读中'
                          : voicePrefs.ttsEnabled
                            ? '🔊 轻语音'
                            : '🔇 静音'}
                      </Text>
                    </Pressable>
                    {maxHints > 0 && (voiceCaps.onDeviceSupported || voicePrefs.wakeListeningEnabled) && (
                      <Pressable
                        onPress={handleToggleWakeListening}
                        style={[
                          styles.outlineChip,
                          voicePrefs.wakeListeningEnabled && styles.voiceChipWake,
                        ]}
                      >
                        <Text style={styles.outlineChipText}>
                          {voicePrefs.wakeListeningEnabled
                            ? voiceListeningMode === 'wake'
                              ? '👂 听“下一笔”中'
                              : '👂 免唤醒已开'
                            : '👂 免唤醒'}
                        </Text>
                      </Pressable>
                    )}
                  </>
                )}
                <Pressable
                  onPress={() => void handleToggleSlipSentinel()}
                  style={[
                    styles.outlineChip,
                    (session?.slip_sentinel_enabled ?? slipSentinelEnabled) && styles.voiceChipActive,
                  ]}
                >
                  <Text style={styles.outlineChipText}>
                    {(session?.slip_sentinel_enabled ?? slipSentinelEnabled)
                      ? '🛡️ 防算错开'
                      : '🛡️ 防算错关'}
                  </Text>
                </Pressable>
                <Pressable onPress={() => setShowClock((v) => !v)} style={styles.outlineChip}>
                  <Text style={styles.outlineChipText}>
                    {showClock ? formatDuration(localElapsed) : '查看用时'}
                  </Text>
                </Pressable>
                <Pressable onPress={() => void handleTogglePause()} style={styles.outlineChip}>
                  <Text style={styles.outlineChipText}>{session?.paused ? '继续写' : '暂停'}</Text>
                </Pressable>
              </View>
            </View>

            {/* 手机优先立式观测台：实时摄像头画面窗（一键在实时画面与🌿专注隐屏间切换） */}
            {!(isWideSplit && showSplitRail) &&
              session &&
              !session.ended &&
              session.camera_connected && (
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
                  onToggleLiveView={handleToggleLiveView}
                  onUpdateCameraSettings={handleUpdateCameraSettingsVoid}
                  onCaptureClean={triggerCaptureCleanFromStrip}
                  onCaptureCleanCropped={handleCaptureCleanCropped}
                  onCaptureDraft={triggerCaptureDraftFromStrip}
                  onRequestHdPreview={handleCapturePreviewFromPanel}
                  onOpenLightbox={openLightboxSource}
                  userId={user?.id}
                  onOpenErrorBook={() => navigation.navigate('Mistakes', { status: '0' })}
                  onMistakeSaved={() => void refreshFocusData()}
                  onCheckCompleted={handleCheckCompleted}
                  onRedoMistake={(mid) =>
                    void runStartRedoProblem({ mistakeId: mid, scaffoldMode: 'fading_1' })
                  }
                  externalPanelRequest={voicePanelReq}
                />
              )}

            {/* 实时答题管道态势条 + 关键画面缩略图（竖屏/单栏时常驻显示原题与最新草稿，轻点全屏放大） */}
            <DeskLiveStatusStrip
              hasCleanFrame={problem.has_clean_frame}
              hasTextExtract={Boolean(problem.problem_extract?.problem_text)}
              blueprintStatus={problem.blueprint_status}
              legible={problem.problem_extract?.legible !== false}
              draftFrameCount={problem.draft_frame_count}
              draftAnalysisWarm={Boolean(problem.draft_analysis_warm)}
              hintsUsed={hintsUsed}
              maxHints={maxHints}
              redoMode={problem.redo_mode}
              paused={Boolean(session?.paused)}
              occluded={Boolean(session?.occluded)}
              cameraConnected={Boolean(session?.camera_connected)}
              showThumbnails={!(isWideSplit && showSplitRail)}
              cleanImgSource={cleanImgSource}
              draftImgSource={draftImgSource}
              cleanThumbSource={cleanThumbSource}
              draftThumbSource={draftThumbSource}
              previewImgSource={previewImgSource}
              cleanHighlightRegion={activeHint?.region ?? null}
              draftHighlightRegion={effectiveDraftHighlight}
              onOpenImage={openLightboxSource}
              onTriggerCaptureClean={triggerCaptureCleanFromStrip}
              onTriggerCaptureDraft={triggerCaptureDraftFromStrip}
              onOpenCropClean={() => setCleanCropModalOpen(true)}
              onRetryPresolve={handleRetryPresolve}
              retryPresolveBusy={retryPresolveBusy}
              remoteBusy={remoteShutterBusy}
            />

            {/* 无原图旧错题重做时常驻展示文字题干卡片（支持 LaTeX 数学/化学式），无需手动点开抽屉 */}
            {Boolean(problem.redo_mode) &&
              !problem.has_clean_frame &&
              Boolean(problem.problem_extract?.problem_text) &&
              !session?.paused && (
                <View style={styles.extractDrawer}>
                  <View style={styles.calibHeader}>
                    <Text style={styles.calibOkTitle}>
                      📄 本次重做错题（盖住旧稿 · 在纸上独立写出步骤）
                    </Text>
                  </View>
                  <MathText
                    text={problem.problem_extract!.problem_text}
                    style={{ fontSize: 15, color: '#ecf4ee', lineHeight: 23 }}
                  />
                </View>
              )}

            {/* 镜头草稿看不清提示条（防止横拍/反光导致连续多次草稿识别失败却毫无提示） */}
            {problem.draft_legible === false && !session?.paused && (
              <View style={styles.slipCapsule}>
                <View style={{ flex: 1, minWidth: 180 }}>
                  <Text style={styles.slipCapsuleText}>
                    ⚠️ 当前镜头画面偏斜或偏暗，AI 暂时看不清草稿；可先旋转画面或把当前题移到镜头中央
                  </Text>
                </View>
                {session?.camera_connected && (
                  <Pressable
                    onPress={() => {
                      const cur = session.camera_settings?.rotation ?? 0
                      const next = (((cur + 90) % 360) as 0 | 90 | 180 | 270)
                      void handleUpdateCameraSettings({ rotation: next }, !session.camera_settings?.live_view)
                    }}
                    style={({ pressed }) => [styles.slipFocusBtn, pressed && styles.btnPressed]}
                  >
                    <Text style={styles.slipFocusBtnText}>🔄 旋转画面</Text>
                  </Pressable>
                )}
              </View>
            )}

            {/* 草稿防呆静默哨兵顶部轻胶囊（仅抓高置信度低级算错/抄错，不打断思路、不占提示次数） */}
            {problem.slip_alert && !session?.paused && (
              <View style={styles.slipCapsule}>
                <View style={{ flex: 1, minWidth: 180 }}>
                  <MathText
                    text={`💡 ${problem.slip_alert.message}`}
                    style={styles.slipCapsuleText}
                  />
                </View>
                <View style={styles.slipCapsuleBtns}>
                  {draftImgSource && (
                    <Pressable
                      onPress={() =>
                        openLightboxSource(
                          draftImgSource,
                          `草稿轻复核 · ${problem.slip_alert?.line_ref || '疑点行'}`,
                          '仅提醒核对低级符号或抄题细节，不涉及解法剧透',
                          problem.slip_alert?.focus_bbox
                            ? {
                                label: problem.slip_alert.line_ref || '复核此处',
                                bbox: problem.slip_alert.focus_bbox,
                              }
                            : null,
                          'draft'
                        )
                      }
                      style={({ pressed }) => [styles.slipFocusBtn, pressed && styles.btnPressed]}
                    >
                      <Text style={styles.slipFocusBtnText}>🎯 看该行</Text>
                    </Pressable>
                  )}
                  <Pressable
                    onPress={() => void handleDismissSlipAlert()}
                    style={({ pressed }) => [styles.slipDismissBtn, pressed && styles.btnPressed]}
                  >
                    <Text style={styles.slipDismissBtnText}>✓ 知道了</Text>
                  </Pressable>
                </View>
              </View>
            )}

            {/* 无剧透题干核对抽屉 */}
            {showExtractPreview && (
              <View style={styles.extractDrawer}>
                <View style={styles.calibHeader}>
                  <Text style={styles.mutedSmall}>已识别原题（仅核对是否拍清，不含解答）</Text>
                  <View style={styles.zoomRow}>
                    {problem.has_clean_frame && !session?.paused && (
                      <>
                        <Pressable
                          disabled={cropBusy}
                          onPress={() => setCleanCropModalOpen(true)}
                          style={[styles.outlineChip, cropBusy && { opacity: 0.5 }]}
                        >
                          <Text style={styles.outlineChipText}>✂️ 框选单题重识</Text>
                        </Pressable>
                        <Pressable
                          disabled={rotateCleanBusy}
                          onPress={() => void handleRotateCleanProblem(90)}
                          style={[styles.outlineChip, rotateCleanBusy && { opacity: 0.5 }]}
                        >
                          <Text style={styles.outlineChipText}>
                            {rotateCleanBusy ? '旋转重识中…' : '🔄 旋转原题 90°'}
                          </Text>
                        </Pressable>
                      </>
                    )}
                    {session?.camera_connected && (
                      <Pressable
                        disabled={remoteShutterBusy}
                        onPress={() => {
                          setShowExtractPreview(false)
                          void handleRemoteCameraCapture('capture_clean')
                        }}
                        style={styles.outlineChip}
                      >
                        <Text style={styles.outlineChipText}>拍歪了，远程重拍原题</Text>
                      </Pressable>
                    )}
                  </View>
                </View>
                {problem.problem_extract?.problem_text ? (
                  <MathText
                    text={problem.problem_extract.problem_text}
                    style={{ fontSize: 15, color: '#ecf4ee', lineHeight: 22 }}
                  />
                ) : null}
                {cleanImgSource && (
                  <Image
                    source={cleanImgSource}
                    style={styles.extractImg}
                    resizeMode="contain"
                  />
                )}
              </View>
            )}

            {/* 实时语音听写浮动状态条（仅在轻声说话或识别出文字时显示） */}
            {(voiceListeningMode === 'oneshot' || Boolean(voicePartialText)) && !session?.paused && (
              <View style={styles.voiceLiveBar}>
                <Text style={styles.voiceLiveText} numberOfLines={2}>
                  {voiceListeningMode === 'oneshot'
                    ? voicePartialText
                      ? `🎙️ 正在听：“${voicePartialText}”`
                      : '🎙️ 轻声说出你的卡点（说完停顿 1.5 秒自动发问）…'
                    : `👂 听到：“${voicePartialText}”`}
                </Text>
                {voiceListeningMode === 'oneshot' && (
                  <Pressable
                    onPress={() => deskVoiceNative.stopListening()}
                    style={styles.voiceStopChip}
                  >
                    <Text style={styles.voiceStopText}>停止</Text>
                  </Pressable>
                )}
              </View>
            )}

            {/* 写完秒核对解答结果卡（不消耗提示次数 · 绝不剧透答案） */}
            {displayedVerification && !session?.paused && (
              <DeskVerifyBanner
                verification={displayedVerification}
                hasDraftImage={Boolean(draftImgSource)}
                canRequestHint={hintsUsed < maxHints && !hintLoading}
                verifying={verifyLoading}
                finishBusy={parkBusy}
                onInspectRegion={(region) => {
                  if (!draftImgSource) return
                  openLightboxSource(
                    draftImgSource,
                    `草稿核对定位 · ${region.label || '待复核行'}`,
                    '仅标出可疑推演位置，绝不剧透最终答案',
                    region,
                    'draft'
                  )
                }}
                onRetryVerify={() => void handleVerifySolution()}
                onAskHint={() => {
                  handleDismissVerification()
                  void handleRequestHint({
                    studentNote: displayedVerification.first_issue_line
                      ? `刚核对提示复核「${displayedVerification.first_issue_line}」，我卡住了`
                      : undefined,
                  })
                }}
                onFinishSolved={() => void handleFinish(false)}
                onDismiss={handleDismissVerification}
              />
            )}

            {/* 中央核心区 */}
            <View style={styles.stageCenter}>
              {session?.paused ? (
                <View style={styles.centerStack}>
                  <Text style={styles.eyebrow}>已暂停 · 待处理草稿图已清空</Text>
                  <Text style={styles.bigHeadline}>回来时再继续。</Text>
                </View>
              ) : hintLoading ? (
                <View style={styles.centerStack}>
                  <ActivityIndicator size="large" color="#daf1ce" />
                  <Text style={styles.bigHeadline}>
                    {hintStatusText ||
                      (problem.draft_analysis_warm
                        ? '已命中草稿缓存 · 快速拟一句提示…'
                        : '正在轻声读你刚写的一步…')}
                  </Text>
                </View>
              ) : showCorrection ? (
                <View style={styles.correctionWrap}>
                  <Text style={styles.amberText}>已撤回旧提示 · 轻点草稿对应行放大重读</Text>
                  {draftImgSource && (
                    <Pressable
                      onLayout={handleDraftLayout}
                      onPress={handleTapDraft}
                      style={styles.draftTapBox}
                    >
                      <Image
                        source={draftImgSource}
                        style={styles.draftTapImg}
                        resizeMode="contain"
                      />
                      {focusBox && (
                        <View
                          pointerEvents="none"
                          style={[
                            styles.focusOverlay,
                            {
                              left: `${focusBox.x1 * 100}%`,
                              top: `${focusBox.y1 * 100}%`,
                              width: `${(focusBox.x2 - focusBox.x1) * 100}%`,
                              height: `${(focusBox.y2 - focusBox.y1) * 100}%`,
                            },
                          ]}
                        />
                      )}
                    </Pressable>
                  )}
                  <TextInput
                    value={correctionNote}
                    onChangeText={setCorrectionNote}
                    placeholder="可选补充：例如“这一行写的是 DB，不是 AB”"
                    placeholderTextColor="#68897d"
                    maxLength={80}
                    style={styles.input}
                  />
                </View>
              ) : activeHint ? (
                <View style={styles.hintWrap}>
                  <View
                    style={{
                      flexDirection: 'row',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                    }}
                  >
                    <Text style={styles.eyebrow}>
                      {activeHint.action === 'micro_check'
                        ? '真苏格拉底 · 先花 5 秒选一个方向（不占提示次数）'
                        : activeHint.action === 'clarify_reading'
                          ? '先确认一下笔迹（不计入提示次数）'
                          : activeHint.action === 'hold'
                            ? '快做出来啦'
                            : `线索 ${activeHint.hint_level || hintsUsed} / ${maxHints}`}
                    </Text>
                    {deskVoiceNative.isSupported &&
                      (activeHint.action === 'ask_question' ||
                        activeHint.action === 'clarify_reading') &&
                      Boolean(activeHint.question) && (
                        <Pressable
                          onPress={() => deskVoiceNative.speak(activeHint.question || '')}
                          style={({ pressed }) => [styles.outlineChip, pressed && styles.btnPressed]}
                        >
                          <Text style={styles.outlineChipText}>🔊 听这句</Text>
                        </Pressable>
                      )}
                  </View>
                  {activeHint.action === 'micro_check' ? (
                    <View style={styles.microCheckWrap}>
                      <MathText
                        text={activeHint.micro_check?.prompt || activeHint.question || ''}
                        style={styles.microCheckPrompt}
                      />
                      <View style={styles.microCheckOptions}>
                        {(activeHint.micro_check?.options || []).map((opt) => (
                          <Pressable
                            key={opt}
                            disabled={hintLoading}
                            onPress={() => void handleRequestHint({ microCheckChoice: opt })}
                            style={({ pressed }) => [
                              styles.microCheckBtn,
                              pressed && styles.btnPressed,
                            ]}
                          >
                            <MathText text={`👉 ${opt}`} style={styles.microCheckBtnText} />
                          </Pressable>
                        ))}
                      </View>
                      <Pressable
                        disabled={hintLoading}
                        onPress={() => void handleRequestHint({ skipMicroCheck: true })}
                        style={({ pressed }) => [styles.microCheckSkip, pressed && styles.btnPressed]}
                      >
                        <Text style={styles.microCheckSkipText}>我真卡住了，直接看下一条线索 →</Text>
                      </Pressable>
                    </View>
                  ) : activeHint.action === 'hold' ? (
                    <View style={{ alignItems: 'center', gap: 10 }}>
                      <Text style={styles.bigHeadline}>
                        方向已经对了，最后一步留给你自己写完。
                      </Text>
                      {hintsUsed < maxHints && (
                        <Pressable
                          disabled={hintLoading}
                          onPress={() =>
                            void handleRequestHint({
                              forceHint: true,
                              studentNote: '我其实还没做出来，卡住了',
                            })
                          }
                          style={({ pressed }) => [styles.microCheckSkip, pressed && styles.btnPressed]}
                        >
                          <Text style={styles.microCheckSkipText}>
                            我其实还卡着，请给我一句提示 →
                          </Text>
                        </Pressable>
                      )}
                    </View>
                  ) : (
                    <MathText
                      text={activeHint.question || ''}
                      style={{
                        fontSize: isTablet ? 26 : 21,
                        fontWeight: '600',
                        color: '#f7f8f0',
                        textAlign: 'center',
                      }}
                    />
                  )}

                  {activeHint.action === 'ask_question' && activeHint.micro_board ? (
                    <DeskMicroBoardCard
                      board={activeHint.micro_board}
                      onSpeakCaption={(cap) => {
                        if (voicePrefsRef.current.ttsEnabled && deskVoiceNative.isSupported) {
                          deskVoiceNative.speak(cap)
                        }
                      }}
                    />
                  ) : null}

                  {activeHint.action === 'clarify_reading' && (
                    <View style={styles.clarifyRow}>
                      <TextInput
                        value={clarifyReply}
                        onChangeText={setClarifyReply}
                        placeholder="比如：这里写的是 DB"
                        placeholderTextColor="#68897d"
                        maxLength={60}
                        style={[styles.input, { flex: 1 }]}
                      />
                      {deskVoiceNative.isSupported && (
                        <Pressable
                          disabled={hintLoading}
                          onPress={() => void handleTapOneShotVoice()}
                          style={[
                            styles.outlineChip,
                            voiceListeningMode === 'oneshot' && styles.voiceChipActive,
                          ]}
                        >
                          <Text style={styles.outlineChipText}>
                            {voiceListeningMode === 'oneshot' ? '⏹ 说完' : '🎙️ 语音说'}
                          </Text>
                        </Pressable>
                      )}
                      <Pressable
                        disabled={!clarifyReply.trim() || hintLoading}
                        onPress={() => void handleRequestHint({ studentNote: clarifyReply.trim() })}
                        style={[
                          styles.primarySmallBtn,
                          (!clarifyReply.trim() || hintLoading) && { opacity: 0.45 },
                        ]}
                      >
                        <Text style={styles.primarySmallBtnText}>继续看</Text>
                      </Pressable>
                    </View>
                  )}

                  {deskVoiceNative.isSupported &&
                    (activeHint.question || activeHint.action === 'hold') && (
                      <Pressable
                        onPress={() => {
                          if (voiceSpeaking) {
                            deskVoiceNative.stopSpeaking()
                          } else {
                            deskVoiceNative.speak(
                              activeHint.action === 'hold'
                                ? '方向已经对了，最后一步留给你自己写完。'
                                : activeHint.question || ''
                            )
                          }
                        }}
                        style={({ pressed }) => [styles.outlineChip, pressed && styles.btnPressed]}
                      >
                        <Text style={styles.outlineChipText}>
                          {voiceSpeaking ? '⏹ 停止朗读' : '🔊 轻声听一遍'}
                        </Text>
                      </Pressable>
                    )}

                  {((activeHint.show_clean_diagram || activeHint.region) &&
                    problem.has_clean_frame &&
                    cleanImgSource) ||
                  (activeHint.draft_region && draftImgSource) ? (
                    <View style={styles.highlightActionsRow}>
                      {(activeHint.show_clean_diagram || activeHint.region) &&
                        problem.has_clean_frame &&
                        cleanImgSource && (
                          <Pressable
                            onPress={() =>
                              openLightboxSource(
                                cleanImgSource,
                                '干净原题 (T0) · 条件聚焦',
                                activeHint.region?.label
                                  ? `柔光框仅标出漏用已知条件：${activeHint.region.label}`
                                  : '仅核对原题已知条件与图形，不含解答',
                                activeHint.region ?? null,
                                'clean'
                              )
                            }
                            style={({ pressed }) => [styles.highlightBtn, pressed && styles.btnPressed]}
                          >
                            <Text style={styles.highlightBtnText}>
                              🎯 对照原图标出条件
                              {activeHint.region?.label ? `（${activeHint.region.label}）` : ''}
                            </Text>
                          </Pressable>
                        )}
                      {activeHint.draft_region && draftImgSource && (
                        <Pressable
                          onPress={() =>
                            openLightboxSource(
                              draftImgSource,
                              '最新草稿 · 疑点行定位',
                              `柔光框仅标出待核对行：${activeHint.draft_region?.label || '当前推演行'}`,
                              activeHint.draft_region,
                              'draft'
                            )
                          }
                          style={({ pressed }) => [
                            styles.highlightBtn,
                            styles.highlightBtnDraft,
                            pressed && styles.btnPressed,
                          ]}
                        >
                          <Text style={styles.highlightBtnText}>
                            🎯 查看草稿疑点行（{activeHint.draft_region.label}）
                          </Text>
                        </Pressable>
                      )}
                    </View>
                  ) : null}
                </View>
              ) : pendingInvite ? (
                <View style={styles.centerStack}>
                  <Text style={styles.amberText}>
                    {pendingInvite.kind === 'time_check'
                      ? '留一点时间给后面的题'
                      : pendingInvite.kind === 'copy_slip'
                        ? '前面有个小细节'
                        : '给自己选一下'}
                  </Text>
                  <MathText text={pendingInvite.message} style={styles.bigHeadline} />
                  <Text style={styles.mutedSmall}>正在有思路的话直接继续写，无需理会。</Text>
                </View>
              ) : (
                <View style={styles.centerStack}>
                  <Text style={{ fontSize: 36, opacity: 0.85 }}>
                    {maxHints === 0 ? '🏆' : '🌿'}
                  </Text>
                  <Text style={styles.quietText}>
                    {maxHints === 0
                      ? '零提示独立挑战中 · 盖住旧稿在纸上独立推演，写完直接点「写完了」。'
                      : hintsUsed >= maxHints
                        ? maxHints === 1
                          ? '重做题的唯一线索已给过，试着把这一步写出来或留记号复盘。'
                          : '两条线索都给过啦，试着写下最想问老师的那一步。'
                        : session?.occluded
                          ? '手挡住了纸面，已暂停停滞判断，移开后自动恢复。'
                          : '安静陪练中，放心在纸上推演。'}
                  </Text>
                </View>
              )}
            </View>

            {/* 压轴多问可选聚焦标签 */}
            {!session?.paused &&
              !activeHint &&
              !showCorrection &&
              !pendingInvite &&
              hintsUsed < maxHints && (
                <View style={styles.subQRow}>
                  <Text style={styles.mutedSmall}>求助聚焦：</Text>
                  {(['', '第(1)问', '第(2)问', '第(3)问'] as SubQuestionTag[]).map((tag) => (
                    <Pressable
                      key={tag || 'all'}
                      onPress={() => setSubQuestionFocus(tag)}
                      style={[
                        styles.miniTab,
                        subQuestionFocus === tag && styles.miniTabActive,
                      ]}
                    >
                      <Text style={styles.miniTabText}>{tag || '整题'}</Text>
                    </Pressable>
                  ))}
                </View>
              )}

            {/* 主底栏按钮 */}
            <View style={styles.footerBtns}>
              {session?.paused ? (
                <>
                  <Pressable onPress={() => void handleTogglePause()} style={styles.primaryBtn}>
                    <Text style={styles.primaryBtnText}>继续写</Text>
                  </Pressable>
                  <Pressable onPress={() => setShowParkModal(true)} style={styles.secondaryBtn}>
                    <Text style={styles.secondaryBtnText}>先跳过</Text>
                  </Pressable>
                </>
              ) : showCorrection ? (
                <>
                  <Pressable
                    disabled={hintLoading}
                    onPress={() =>
                      void handleRequestHint({
                        focusRegion: focusBox || undefined,
                        studentNote: correctionNote.trim() || undefined,
                      })
                    }
                    style={styles.primaryBtn}
                  >
                    <Text style={styles.primaryBtnText}>重新看这一行并给提示</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => setShowCorrection(false)}
                    style={styles.secondaryBtn}
                  >
                    <Text style={styles.secondaryBtnText}>算了，我自己想想</Text>
                  </Pressable>
                </>
              ) : activeHint ? (
                <>
                  <Pressable
                    onPress={() => {
                      setActiveHint(null)
                      setShowCleanOverlay(false)
                    }}
                    style={styles.primaryBtn}
                  >
                    <Text style={styles.primaryBtnText}>我来试试</Text>
                  </Pressable>
                  {activeHint.action === 'ask_question' && (
                    <Pressable onPress={() => void handleMisread()} style={styles.secondaryBtn}>
                      <Text style={styles.secondaryBtnText}>看错了</Text>
                    </Pressable>
                  )}
                  <Pressable onPress={() => setShowParkModal(true)} style={styles.ghostBtn}>
                    <Text style={styles.ghostBtnText}>先跳过</Text>
                  </Pressable>
                </>
              ) : pendingInvite ? (
                <>
                  {(pendingInvite.kind === 'hint_invite' || pendingInvite.kind === 'copy_slip') &&
                    hintsUsed < maxHints && (
                      <Pressable onPress={() => void handleRequestHint()} style={styles.primaryBtn}>
                        <Text style={styles.primaryBtnText}>
                          {pendingInvite.kind === 'copy_slip' ? '指一下哪一行' : '给我一点提示'}
                        </Text>
                      </Pressable>
                    )}
                  {pendingInvite.kind === 'time_check' && (
                    <Pressable onPress={() => setShowParkModal(true)} style={styles.primaryBtn}>
                      <Text style={styles.primaryBtnText}>留个记号，先往下做</Text>
                    </Pressable>
                  )}
                  <Pressable
                    onPress={() => void handleDismissInvite()}
                    style={({ pressed }) => [styles.secondaryBtn, pressed && styles.btnPressed]}
                  >
                    <Text style={styles.secondaryBtnText}>
                      {pendingInvite.kind === 'time_check'
                        ? '有思路，我想继续'
                        : pendingInvite.kind === 'copy_slip'
                          ? '我自己核对一下'
                          : '我再想想'}
                    </Text>
                  </Pressable>
                </>
              ) : (
                <>
                  {hintsUsed < maxHints && (
                    <>
                      <Pressable
                        disabled={hintLoading}
                        onPress={() => void handleRequestHint()}
                        style={({ pressed }) => [
                          styles.secondaryBtn,
                          pressed && styles.btnPressed,
                        ]}
                      >
                        <Text style={styles.secondaryBtnText}>
                          {hintsUsed === 0 ? '我需要提示' : '试过了，再给一句'}
                        </Text>
                      </Pressable>
                      {deskVoiceNative.isSupported && (
                        <Pressable
                          disabled={hintLoading}
                          onPress={() => void handleTapOneShotVoice()}
                          style={({ pressed }) => [
                            styles.voiceAskBtn,
                            voiceListeningMode === 'oneshot' && styles.voiceAskBtnActive,
                            pressed && styles.btnPressed,
                          ]}
                        >
                          <Text style={styles.voiceAskBtnText}>
                            {voiceListeningMode === 'oneshot' ? '⏹ 说完了' : '🎙️ 轻声问卡点'}
                          </Text>
                        </Pressable>
                      )}
                    </>
                  )}
                  <Pressable
                    disabled={verifyLoading || hintLoading || parkBusy}
                    onPress={() => void handleVerifySolution()}
                    style={({ pressed }) => [
                      styles.verifyBtn,
                      (verifyLoading || hintLoading || parkBusy) && { opacity: 0.5 },
                      pressed && styles.btnPressed,
                    ]}
                  >
                    <Text style={styles.verifyBtnText}>
                      {verifyLoading ? '核对草稿中…' : '✓ 核对解答'}
                    </Text>
                  </Pressable>
                  <Pressable
                    disabled={parkBusy}
                    onPress={() => void handleFinish(false)}
                    style={({ pressed }) => [
                      styles.outlineBtn,
                      parkBusy && { opacity: 0.5 },
                      pressed && styles.btnPressed,
                    ]}
                  >
                    <Text style={styles.outlineBtnText}>写完了</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => setShowParkModal(true)}
                    style={({ pressed }) => [styles.ghostBtn, pressed && styles.btnPressed]}
                  >
                    <Text style={styles.ghostBtnText}>先跳过</Text>
                  </Pressable>
                </>
              )}
            </View>

            {/* 远程快门条（连上头顶 iPhone 时免起身） */}
            {session?.camera_connected && !session?.paused && !showCorrection && (
              <View style={styles.remoteBar}>
                <Pressable
                  disabled={remoteShutterBusy}
                  onPress={() => void handleRemoteCameraCapture('capture_clean')}
                  style={[
                    !problem.has_clean_frame ? styles.secondaryBtn : styles.outlineChip,
                    remoteShutterBusy && { opacity: 0.5 },
                  ]}
                >
                  <Text style={styles.outlineChipText}>
                    {problem.has_clean_frame ? '📸 远程重拍原题 (T0)' : '📸 远程拍原题 (T0)'}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={remoteShutterBusy}
                  onPress={() => void handleRemoteCameraCapture('capture_draft')}
                  style={[styles.outlineChip, remoteShutterBusy && { opacity: 0.5 }]}
                >
                  <Text style={styles.outlineChipText}>📝 远程同步草稿</Text>
                </Pressable>
                {!(isWideSplit && showSplitRail) && (
                  <Pressable
                    onPress={() => setShowMidCalibration((v) => !v)}
                    style={styles.outlineChip}
                  >
                    <Text style={styles.outlineChipText}>
                      {showMidCalibration ? '收起机位校准' : '📷 机位校准'}
                    </Text>
                  </Pressable>
                )}
              </View>
            )}

            {/* 竖屏 / 手机题中折叠式远程机位校准 */}
            {!(isWideSplit && showSplitRail) &&
              showMidCalibration &&
              session?.camera_connected &&
              !session?.paused && (
                <View style={styles.calibBox}>
                  <View style={styles.calibHeader}>
                    <Text style={styles.calibOkTitle}>题中远程机位校准（零 AI 费用）</Text>
                    <Pressable
                      disabled={remoteShutterBusy}
                      onPress={() => void handleRemoteCameraCapture('capture_preview')}
                      style={[styles.primarySmallBtn, remoteShutterBusy && { opacity: 0.5 }]}
                    >
                      <Text style={styles.primarySmallBtnText}>🔭 看一眼取景</Text>
                    </Pressable>
                  </View>
                  {previewImgSource && (
                    <View style={styles.previewFrameBox}>
                      <Image
                        source={previewImgSource}
                        style={styles.previewImg}
                        resizeMode="contain"
                      />
                    </View>
                  )}
                  <View style={styles.calibControls}>
                    <View style={styles.zoomRow}>
                      <Text style={styles.mutedSmall}>远程变焦:</Text>
                      {([1, 1.5, 2] as const).map((z) => {
                        const active = (session.camera_settings?.zoom ?? 1) === z
                        return (
                          <Pressable
                            key={z}
                            onPress={() => void handleUpdateCameraSettings({ zoom: z }, true)}
                            style={[styles.zoomChip, active && styles.zoomChipActive]}
                          >
                            <Text style={[styles.zoomChipText, active && styles.zoomChipTextActive]}>
                              {z}×
                            </Text>
                          </Pressable>
                        )
                      })}
                      <Pressable
                        onPress={() => {
                          const cur = session.camera_settings?.rotation ?? 0
                          const next = (((cur + 270) % 360) as 0 | 90 | 180 | 270)
                          void handleUpdateCameraSettings({ rotation: next }, !session.camera_settings?.live_view)
                        }}
                        style={styles.outlineChip}
                      >
                        <Text style={styles.outlineChipText}>↺ 左转</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => {
                          const cur = session.camera_settings?.rotation ?? 0
                          const next = (((cur + 90) % 360) as 0 | 90 | 180 | 270)
                          void handleUpdateCameraSettings({ rotation: next }, !session.camera_settings?.live_view)
                        }}
                        style={styles.outlineChip}
                      >
                        <Text style={styles.outlineChipText}>
                          ↻ 右转 {session.camera_settings?.rotation ?? 0}°
                        </Text>
                      </Pressable>
                      <Pressable
                        onPress={() => {
                          const curExp = normalizeDeskExposure(session.camera_settings?.exposure)
                          void handleUpdateCameraSettings(
                            { exposure: nextDeskExposure(curExp) },
                            !session.camera_settings?.live_view
                          )
                        }}
                        style={styles.outlineChip}
                      >
                        <Text style={styles.outlineChipText}>
                          {DESK_EXPOSURE_LABELS[normalizeDeskExposure(session.camera_settings?.exposure)]}
                        </Text>
                      </Pressable>
                      <Pressable
                        onPress={() =>
                          void handleUpdateCameraSettings(
                            { dim_screen: !session.camera_settings?.dim_screen },
                            false
                          )
                        }
                        style={styles.outlineChip}
                      >
                        <Text style={styles.outlineChipText}>
                          {session.camera_settings?.dim_screen ? '☀️ 亮屏' : '🌙 熄暗采集屏'}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                </View>
              )}

            {/* 单机兜底入口（未连 iPhone 或相机失联时用 iPad 本机相机直接拍） */}
            {(!session?.camera_connected || cameraStale) && !session?.paused && !showCorrection && (
              <View style={styles.remoteBar}>
                <Pressable onPress={() => void handleSingleDeviceCapture('clean')}>
                  <Text style={styles.linkText}>
                    {problem.has_clean_frame ? '重拍干净原题' : '单机拍原题 (T0 预解)'}
                  </Text>
                </Pressable>
                {hintsUsed < maxHints && (
                  <Pressable onPress={() => void handleSingleDeviceCapture('draft')}>
                    <Text style={styles.linkText}>单机拍当前草稿求助</Text>
                  </Pressable>
                )}
              </View>
            )}
          </View>

            {/* 右侧常驻参考与远程机位栏（iPad Pro 横屏 / iPhone Duo 展开态专属，React.memo 隔离渲染） */}
            {isWideSplit && showSplitRail && session && (
              <DeskSplitRailPanel
                problem={problem}
                session={session}
                authToken={authToken}
                railTab={railTab}
                userId={user?.id}
                onOpenErrorBook={() => navigation.navigate('Mistakes', { status: '0' })}
                onMistakeSaved={() => void refreshFocusData()}
                onCheckCompleted={handleCheckCompleted}
                onRedoMistake={(mid) =>
                  void runStartRedoProblem({ mistakeId: mid, scaffoldMode: 'fading_1' })
                }
                onPracticeMistake={(mid) => void handlePracticeMistakeDirect(mid)}
                externalPanelRequest={voicePanelReq}
                cleanImgSource={cleanImgSource}
                draftImgSource={draftImgSource}
                previewImgSource={previewImgSource}
                cleanHighlight={activeHint?.region ?? null}
                draftHighlight={effectiveDraftHighlight}
                railFocusBox={railFocusBox}
                cropBusy={cropBusy}
                rotateCleanBusy={rotateCleanBusy}
                hintLoading={hintLoading}
                remoteShutterBusy={remoteShutterBusy}
                hintsUsed={hintsUsed}
                maxHints={maxHints}
                onChangeRailTab={setRailTab}
                onChangeRailFocusBox={setRailFocusBox}
                onOpenLightbox={openLightboxSource}
                onCropCleanProblem={() => void handleCropCleanProblem()}
                onRotateCleanProblem={(deg) => void handleRotateCleanProblem(deg)}
                onRequestFocusedHint={(box) => void handleRequestHint({ focusRegion: box })}
                onCapturePreview={handleCapturePreviewFromPanel}
                onCaptureClean={triggerCaptureCleanFromStrip}
                onCaptureCleanCropped={handleCaptureCleanCropped}
                onUpdateCameraSettings={handleUpdateCameraSettingsVoid}
              />
            )}
          </View>
        )}

        {/* 近 14 天陪练、A/B 对照、周末微练与纯净重做卷 PDF 导出 */}
        {!problem && (logs.length > 0 || weekendDrill || (stats && stats.overall.count > 0)) && (
          <DeskHistorySection
            isTablet={isTablet}
            logs={logs}
            stats={stats}
            authToken={authToken}
            weekendDrill={weekendDrill}
            drillLoading={drillLoading}
            exportingPdf={exportingPdf}
            showStats={showStats}
            revealedDrillIdx={revealedDrillIdx}
            formatDuration={formatDuration}
            onGenerateWeekendDrill={handleGenerateWeekendDrillVoid}
            onOpenDrillModal={handleOpenDrillModal}
            onCloseWeekendDrill={handleCloseWeekendDrill}
            onToggleRevealDrill={handleToggleRevealDrill}
            onToggleStats={handleToggleStats}
            onExportWorksheetPdf={handleExportWorksheetPdfVoid}
            onOpenImage={openLightboxUrl}
            onTransferUpdate={handleReviewCardMark}
          />
        )}
      </ScrollView>

      {/* 单手机立式伴学底部固定拇指盲操栏（窄屏/竖屏做题态常驻，一指即达免滚屏） */}
      {!isWideSplit && problem && !showCorrection && (
        <DeskPhoneThumbBar
          paused={Boolean(session?.paused)}
          hasCleanFrame={Boolean(problem.has_clean_frame)}
          cameraConnected={Boolean(session?.camera_connected)}
          voiceSupported={deskVoiceNative.isSupported}
          voiceListening={voiceListeningMode === 'oneshot'}
          hintsUsed={hintsUsed}
          maxHints={maxHints}
          hintLoading={hintLoading}
          verifyLoading={verifyLoading}
          finishBusy={parkBusy}
          remoteBusy={remoteShutterBusy}
          onVoiceAsk={() => void handleTapOneShotVoice()}
          onCaptureClean={triggerCaptureCleanFromStrip}
          onCaptureDraft={triggerCaptureDraftFromStrip}
          onRequestHint={() => void handleRequestHint()}
          onVerifySolution={() => void handleVerifySolution()}
          onFinishSolved={() => void handleFinish(false)}
          onTogglePause={() => void handleTogglePause()}
          onOpenPark={() => setShowParkModal(true)}
        />
      )}

      {/* 体面止损弹窗（独立持有输入状态，打字不重绘整页） */}
      <DeskParkModal
        visible={showParkModal}
        subject={problem?.subject ?? defaultSubject}
        busy={parkBusy}
        onClose={handleCloseParkModal}
        onSubmit={handleSubmitParkModal}
      />

      {/* 周末 5 分钟「第一步破题卡」工作台（支持 iPad 原图 Apple Pencil/手指试画草线） */}
      <DeskFirstStepDrillModal
        visible={drillModalOpen}
        drill={weekendDrill}
        authToken={authToken}
        onClose={handleCloseDrillModal}
        onRedoMistake={handleRedoFromDrillModal}
      />

      {/* 整页试卷可视题框地图（点图直接切题 + 手动点选遗漏题） */}
      <DeskSheetMapModal
        visible={sheetMapOpen}
        imageSource={sheetImgSource}
        items={session?.sheet_items || []}
        busy={startingProblem}
        onClose={() => setSheetMapOpen(false)}
        onSelectItem={(item) => void handleSelectSheetItem(item)}
        onSelectCustomBox={(bbox) => void handleSelectCustomSheetBox(bbox)}
      />

      {/* 竖屏 iPad / iPhone 框选单题重识弹窗（支持一页多题点选裁题 + 原地旋转） */}
      <DeskCleanCropModal
        visible={cleanCropModalOpen && Boolean(cleanImgSource) && !session?.paused}
        source={cleanImgSource}
        cropBusy={cropBusy}
        rotateBusy={rotateCleanBusy}
        onConfirmCrop={(box) => void handleCropCleanProblem(box)}
        onRotateClean={(deg) => void handleRotateCleanProblem(deg)}
        onClose={() => setCleanCropModalOpen(false)}
      />

      {/* 全屏暗色原图/草稿/错题放大查看器（支持无剧透柔光聚焦框） */}
      <ImageLightboxModal
        visible={Boolean(lightbox)}
        source={lightbox?.source}
        title={lightbox?.title}
        subtitle={lightbox?.subtitle}
        highlightRegion={lightbox?.highlightRegion}
        highlightTone={lightbox?.highlightTone}
        onClose={closeLightbox}
      />
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0c1f1b' },
  guardBox: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
    gap: 14,
  },
  guardTitle: { color: '#f3f5ec', fontSize: 20, fontWeight: '700', textAlign: 'center' },
  guardDesc: { color: '#a8c5b8', fontSize: 14, textAlign: 'center', lineHeight: 22, maxWidth: 420 },
  header: {
    borderBottomWidth: 1,
    borderBottomColor: '#1d3e37',
    paddingVertical: 12,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  headerLeft: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  headerRight: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  brandTitle: { color: '#f3f5ec', fontSize: 18, fontWeight: '700' },
  brandSub: { color: '#8cb0a1', fontSize: 12 },
  outlineChip: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#2a544b',
    paddingHorizontal: 11,
    paddingVertical: 7,
  },
  outlineChipText: { color: '#cde2d7', fontSize: 12 },
  statusPill: { borderRadius: 99, borderWidth: 1, paddingHorizontal: 10, paddingVertical: 5 },
  statusPillOk: { backgroundColor: '#174237', borderColor: '#2c6b5a' },
  statusPillWarn: { backgroundColor: 'rgba(120,53,15,0.55)', borderColor: '#b45309' },
  statusPillMuted: { backgroundColor: '#142d28', borderColor: '#244740' },
  statusPillText: { color: '#dceee4', fontSize: 11, fontWeight: '600' },
  body: { paddingVertical: 18, gap: 16, paddingBottom: 40 },
  errorBanner: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(244,63,94,0.45)',
    backgroundColor: 'rgba(76,5,25,0.65)',
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  errorBannerText: { color: '#fecdd3', fontSize: 13, flex: 1 },
  errorDismiss: { color: '#fda4af', fontSize: 12, textDecorationLine: 'underline', marginLeft: 12 },
  noticeBanner: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(16,185,129,0.35)',
    backgroundColor: 'rgba(6,78,59,0.45)',
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  noticeBannerText: { color: '#a7f3d0', fontSize: 13, textAlign: 'center' },
  slipCapsule: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(251, 191, 36, 0.5)',
    backgroundColor: 'rgba(92, 56, 16, 0.45)',
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  slipCapsuleText: {
    color: '#fef3c7',
    fontSize: 13,
    fontWeight: '600',
    flex: 1,
    minWidth: 180,
  },
  slipCapsuleBtns: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  slipFocusBtn: {
    borderRadius: 9,
    borderWidth: 1,
    borderColor: '#f59e0b',
    backgroundColor: 'rgba(180, 83, 9, 0.55)',
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  slipFocusBtnText: { color: '#fef3c7', fontSize: 11, fontWeight: '700' },
  slipDismissBtn: {
    borderRadius: 9,
    borderWidth: 1,
    borderColor: '#4e6f63',
    backgroundColor: '#132d27',
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  slipDismissBtnText: { color: '#d7ebe2', fontSize: 11, fontWeight: '600' },
  microCheckWrap: {
    width: '100%',
    maxWidth: 460,
    alignItems: 'center',
    gap: 12,
  },
  microCheckPrompt: {
    color: '#f5f8f2',
    fontSize: 19,
    fontWeight: '700',
    textAlign: 'center',
    lineHeight: 27,
  },
  microCheckOptions: {
    width: '100%',
    gap: 10,
  },
  microCheckBtn: {
    width: '100%',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#48997e',
    backgroundColor: '#163f35',
    paddingHorizontal: 16,
    paddingVertical: 13,
    alignItems: 'center',
  },
  microCheckBtnText: {
    color: '#eefbf3',
    fontSize: 15,
    fontWeight: '700',
  },
  microCheckSkip: {
    paddingVertical: 6,
    paddingHorizontal: 12,
  },
  microCheckSkipText: {
    color: '#91b5a7',
    fontSize: 12,
    textDecorationLine: 'underline',
  },
  sceneGrid: { gap: 16 },
  sceneGridRow: { flexDirection: 'row', alignItems: 'flex-start' },
  activeSplitGrid: { gap: 16 },
  activeSplitGridRow: { flexDirection: 'row', alignItems: 'stretch' },
  eyebrow: { color: '#89b5a2', fontSize: 11, letterSpacing: 1.4, fontWeight: '600' },
  input: {
    minHeight: 44,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#2a544b',
    backgroundColor: '#0e231f',
    paddingHorizontal: 12,
    color: '#f3f5ec',
    fontSize: 14,
  },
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
  mutedSmall: { color: '#8db2a2', fontSize: 12 },
  primaryBtn: {
    minHeight: 46,
    borderRadius: 16,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtnText: { color: '#11392e', fontSize: 15, fontWeight: '700' },
  primarySmallBtn: {
    borderRadius: 10,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 11,
    paddingVertical: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primarySmallBtnText: { color: '#11392e', fontSize: 12, fontWeight: '700' },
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
  verifyBtn: {
    minHeight: 46,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#5cb896',
    backgroundColor: '#164b3d',
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  verifyBtnText: { color: '#dcfce7', fontSize: 14, fontWeight: '700' },
  outlineBtn: {
    minHeight: 46,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#2d584d',
    paddingHorizontal: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  outlineBtnText: { color: '#d6eae0', fontSize: 14 },
  ghostBtn: {
    minHeight: 46,
    paddingHorizontal: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ghostBtnText: { color: '#a5c5b8', fontSize: 14 },
  calibBox: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(16,185,129,0.32)',
    backgroundColor: 'rgba(6,78,59,0.28)',
    padding: 14,
    gap: 10,
  },
  calibHeader: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  calibOkTitle: { color: '#a7f3d0', fontSize: 14, fontWeight: '700' },
  previewFrameBox: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#2c5d51',
    backgroundColor: 'rgba(0,0,0,0.45)',
    overflow: 'hidden',
  },
  previewImg: { width: '100%', height: 170 },
  calibControls: {
    borderTopWidth: 1,
    borderTopColor: 'rgba(16,185,129,0.2)',
    paddingTop: 10,
    gap: 8,
  },
  zoomRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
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
  linkText: { color: '#8fd4b6', fontSize: 12, textDecorationLine: 'underline' },
  stageCard: {
    minHeight: 460,
    borderRadius: 28,
    borderWidth: 1,
    borderColor: '#21473f',
    backgroundColor: '#12302a',
    padding: 20,
    justifyContent: 'space-between',
    gap: 16,
  },
  stageCardInvite: {
    borderColor: 'rgba(251,191,36,0.75)',
    backgroundColor: '#14352f',
  },
  stageHeader: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  stageMeta: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  stageTools: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  problemTitle: { color: '#eaf3eb', fontSize: 16, fontWeight: '700' },
  topicChip: {
    borderRadius: 99,
    backgroundColor: '#1a433a',
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  subjectChipScience: {
    borderRadius: 99,
    borderWidth: 1,
    borderColor: '#3d8f7d',
    backgroundColor: '#133d38',
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  topicChipText: { color: '#c7e6d5', fontSize: 12 },
  amberText: { color: '#fde68a', fontSize: 12, fontWeight: '600' },
  amberSmall: { color: '#fcd34d', fontSize: 12 },
  emeraldText: { color: '#6ee7b7', fontSize: 12, fontWeight: '600' },
  extractDrawer: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#285449',
    backgroundColor: '#0e231f',
    padding: 14,
    gap: 10,
  },
  extractImg: { width: '100%', height: 165, borderRadius: 10, backgroundColor: 'rgba(0,0,0,0.4)' },
  stageCenter: {
    minHeight: 200,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 16,
  },
  centerStack: { alignItems: 'center', gap: 12, maxWidth: 520 },
  bigHeadline: {
    color: '#f7f8f0',
    fontSize: 22,
    fontWeight: '700',
    textAlign: 'center',
    lineHeight: 32,
  },
  quietText: { color: '#a6c4b7', fontSize: 14, textAlign: 'center' },
  hintWrap: { width: '100%', maxWidth: 560, alignItems: 'center', gap: 14 },
  clarifyRow: { flexDirection: 'row', width: '100%', gap: 8, alignItems: 'center' },
  highlightActionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 8,
    marginTop: 4,
  },
  highlightBtn: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(252,211,77,0.55)',
    backgroundColor: 'rgba(120,53,15,0.42)',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  highlightBtnDraft: {
    borderColor: 'rgba(251,146,60,0.6)',
    backgroundColor: 'rgba(154,52,18,0.42)',
  },
  highlightBtnText: { color: '#fef3c7', fontSize: 12, fontWeight: '700' },
  correctionWrap: { width: '100%', maxWidth: 480, gap: 10 },
  draftTapBox: {
    width: '100%',
    height: 210,
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#316356',
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  draftTapImg: { width: '100%', height: '100%' },
  focusOverlay: {
    position: 'absolute',
    borderRadius: 8,
    borderWidth: 2,
    borderColor: '#6ee7b7',
    backgroundColor: 'rgba(110,231,183,0.18)',
  },
  subQRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  footerBtns: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  remoteBar: {
    borderTopWidth: 1,
    borderTopColor: '#1c4038',
    paddingTop: 12,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  btnPressed: { opacity: 0.72, transform: [{ scale: 0.98 }] },
  voiceChipActive: {
    borderColor: '#6ee7b7',
    backgroundColor: 'rgba(16, 70, 56, 0.55)',
  },
  voiceChipWake: {
    borderColor: '#5eead4',
    backgroundColor: 'rgba(17, 74, 72, 0.58)',
  },
  voiceLiveBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(94, 234, 212, 0.4)',
    backgroundColor: 'rgba(13, 56, 52, 0.55)',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  voiceLiveText: {
    flex: 1,
    color: '#ccfbf1',
    fontSize: 12,
    fontWeight: '600',
  },
  voiceStopChip: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#5eead4',
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  voiceStopText: {
    color: '#e6fffa',
    fontSize: 11,
    fontWeight: '700',
  },
  voiceAskBtn: {
    minHeight: 46,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#377667',
    backgroundColor: '#13372f',
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  voiceAskBtnActive: {
    borderColor: '#5eead4',
    backgroundColor: '#16524b',
  },
  voiceAskBtnText: {
    color: '#dffaf0',
    fontSize: 14,
    fontWeight: '700',
  },
  focusCard: {
    borderRadius: 24,
    borderWidth: 1,
    borderColor: 'rgba(52,211,153,0.32)',
    backgroundColor: '#102b24',
    padding: 16,
    gap: 12,
  },
  focusHeaderRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  focusEyebrow: {
    color: '#6ee7b7',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1,
  },
  focusTitle: {
    color: '#f2f9f5',
    fontSize: 16,
    fontWeight: '700',
    lineHeight: 22,
  },
  focusBtnRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  focusPrimaryBtn: {
    borderRadius: 12,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  focusPrimaryText: {
    color: '#11392e',
    fontSize: 12,
    fontWeight: '700',
  },
  focusSecBtn: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#2c594e',
    backgroundColor: '#0e241f',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  focusMistakeBtn: {
    borderColor: 'rgba(251,113,133,0.55)',
    backgroundColor: 'rgba(136,19,55,0.45)',
  },
  focusSecText: {
    color: '#c5e2d5',
    fontSize: 12,
    fontWeight: '600',
  },
  focusVocabBtn: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(251,191,36,0.48)',
    backgroundColor: 'rgba(120,53,15,0.38)',
    paddingHorizontal: 11,
    paddingVertical: 8,
  },
  focusVocabText: {
    color: '#fde68a',
    fontSize: 12,
    fontWeight: '600',
  },
  focusMistakeStrip: {
    borderTopWidth: 1,
    borderTopColor: 'rgba(255,255,255,0.08)',
    paddingTop: 10,
    gap: 8,
  },
  focusMistakeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  focusMistakeSub: {
    color: '#9ec4b5',
    fontSize: 11,
    fontWeight: '600',
  },
  focusLink: {
    color: '#6ee7b7',
    fontSize: 11,
    fontWeight: '600',
  },
  focusMistakeList: {
    gap: 8,
  },
  focusMistakeItem: {
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(251,113,133,0.28)',
    backgroundColor: '#191d1f',
    padding: 11,
    gap: 4,
  },
  focusMistakeTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  focusSubjTag: {
    borderRadius: 6,
    backgroundColor: 'rgba(136,19,55,0.6)',
    color: '#fecdd3',
    fontSize: 10,
    fontWeight: '700',
    paddingHorizontal: 6,
    paddingVertical: 2,
    overflow: 'hidden',
  },
  focusKpText: {
    flex: 1,
    color: '#8fb6a6',
    fontSize: 11,
  },
  focusQText: {
    color: '#eef6f1',
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 18,
  },
  focusWrongAns: {
    color: '#fde68a',
    fontSize: 11,
  },
  focusCheckPulse: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  focusCheckPulseWarn: {
    borderColor: 'rgba(251,113,133,0.4)',
    backgroundColor: 'rgba(136,19,55,0.28)',
  },
  focusCheckPulseOk: {
    borderColor: 'rgba(52,211,153,0.4)',
    backgroundColor: 'rgba(6,78,59,0.32)',
  },
  focusCheckPulseTitle: {
    color: '#f3f8f4',
    fontSize: 12,
    fontWeight: '700',
  },
  focusCheckPulseMeta: {
    color: '#bcd8cc',
    fontSize: 11,
  },
  focusCheckJumpBtn: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.22)',
    backgroundColor: 'rgba(255,255,255,0.12)',
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  focusCheckJumpText: {
    color: '#ffffff',
    fontSize: 11,
    fontWeight: '700',
  },
  focusMistakeItemOpen: {
    borderColor: 'rgba(253,164,175,0.68)',
    backgroundColor: '#241f24',
  },
  focusMistakeExpanded: {
    marginTop: 6,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255,255,255,0.1)',
    gap: 6,
  },
  focusReasonText: {
    color: '#e5e7eb',
    fontSize: 11,
    lineHeight: 16,
  },
  focusCorrectText: {
    color: '#a7f3d0',
    fontSize: 11,
    lineHeight: 16,
  },
  focusMistakeActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 2,
  },
  focusRedoBtn: {
    borderRadius: 9,
    backgroundColor: '#daf1ce',
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  focusRedoText: {
    color: '#11392e',
    fontSize: 11,
    fontWeight: '700',
  },
  focusMasterBtn: {
    borderRadius: 9,
    borderWidth: 1,
    borderColor: 'rgba(52,211,153,0.55)',
    backgroundColor: 'rgba(6,78,59,0.6)',
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  focusMasterText: {
    color: '#a7f3d0',
    fontSize: 11,
    fontWeight: '600',
  },
  focusDetailBtn: {
    borderRadius: 9,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.18)',
    backgroundColor: 'rgba(0,0,0,0.28)',
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  focusDetailText: {
    color: '#c4dfd3',
    fontSize: 11,
    fontWeight: '600',
  },
  focusSubjFilterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  focusSubjPill: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.12)',
    backgroundColor: 'rgba(0,0,0,0.22)',
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  focusSubjPillActive: {
    borderColor: 'rgba(52,211,153,0.65)',
    backgroundColor: 'rgba(6,78,59,0.65)',
  },
  focusSubjPillWarnActive: {
    borderColor: 'rgba(251,113,133,0.65)',
    backgroundColor: 'rgba(136,19,55,0.65)',
  },
  focusSubjPillText: {
    color: '#9ec4b5',
    fontSize: 11,
  },
  focusMistakeThumb: {
    width: '100%',
    height: 120,
    borderRadius: 10,
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  focusPracticeBtn: {
    borderRadius: 9,
    borderWidth: 1,
    borderColor: 'rgba(192,132,252,0.55)',
    backgroundColor: 'rgba(88,28,135,0.45)',
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  focusPracticeText: {
    color: '#e9d5ff',
    fontSize: 11,
    fontWeight: '600',
  },
})
