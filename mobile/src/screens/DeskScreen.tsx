import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  DeskConfig,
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
  DeskTrustedCameraItem,
  DeskWeekendDrillResponse,
  DeskYesterdayReviewItem,
  getCachedToken,
  loadToken,
} from '../lib/api'
import {
  buildDeskStartProblemPayload,
  DEFAULT_DESK_PACING_PREFS,
  DeskRhythmKey,
  DeskSleepGuardHour,
  expandBoxToProblemCrop,
  isDeskSessionVisuallyEqual,
  isValidBbox,
  loadDeskPacingPrefs,
  saveDeskPacingPrefs,
} from '../lib/deskPacing'
import { API_BASE_URL } from '../lib/config'
import { useAuth } from '../lib/auth'
import { useResponsive } from '../lib/responsive'
import { deskCameraNative } from '../lib/deskCameraNative'
import {
  DEFAULT_DESK_VOICE_PREFS,
  DeskVoiceCapabilities,
  deskVoiceNative,
  DeskVoicePrefs,
  loadDeskVoicePrefs,
  ParsedVoiceCommand,
  parseVoiceCommand,
  saveDeskVoicePrefs,
} from '../lib/deskVoice'
import DeskEveningPlanCard from '../components/DeskEveningPlanCard'
import DeskFirstStepDrillModal from '../components/DeskFirstStepDrillModal'
import DeskLiveStatusStrip from '../components/DeskLiveStatusStrip'
import DeskMicroBoardCard from '../components/DeskMicroBoardCard'
import DeskParentWeeklyCard from '../components/DeskParentWeeklyCard'
import DeskParkModal, { DeskParkSubmitPayload } from '../components/DeskParkModal'
import DeskSheetMapModal from '../components/DeskSheetMapModal'
import DeskStartCard from '../components/DeskStartCard'
import DeskYesterdayReviewCard from '../components/DeskYesterdayReviewCard'
import ImageLightboxModal from '../components/ImageLightboxModal'
import MathText from '../components/MathText'
import QrCodeSvg from '../components/QrCodeSvg'

type FocusBox = { x1: number; y1: number; x2: number; y2: number }
type SubQuestionTag = '' | '第(1)问' | '第(2)问' | '第(3)问'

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
  const [rhythmKey, setRhythmKey] = useState<DeskRhythmKey>(DEFAULT_DESK_PACING_PREFS.rhythmKey)
  const [startingProblem, setStartingProblem] = useState(false)
  const [cropBusy, setCropBusy] = useState(false)
  const [netDegraded, setNetDegraded] = useState(false)

  // 运行态视图状态
  const [showClock, setShowClock] = useState(false)
  const [localElapsed, setLocalElapsed] = useState(0)
  const [activeHint, setActiveHint] = useState<DeskHintResponse | null>(null)
  const [hintLoading, setHintLoading] = useState(false)
  const [hintStatusText, setHintStatusText] = useState('')
  const [showCleanOverlay, setShowCleanOverlay] = useState(false)
  const [showExtractPreview, setShowExtractPreview] = useState(false)
  const [showMidCalibration, setShowMidCalibration] = useState(false)
  const [showSplitRail, setShowSplitRail] = useState(true)
  const [railTab, setRailTab] = useState<'clean' | 'draft' | 'preview' | 'extract'>('clean')
  const [railImgSize, setRailImgSize] = useState({ width: 0, height: 0 })
  const [cleanNaturalSize, setCleanNaturalSize] = useState({ width: 0, height: 0 })
  const [draftNaturalSize, setDraftNaturalSize] = useState({ width: 0, height: 0 })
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
  const handleVoiceCommandRef = useRef<(cmd: ParsedVoiceCommand) => void>(() => {})
  const confirmedSettingsRef = useRef<{
    zoom: 1 | 1.5 | 2
    rotation: 0 | 90 | 180 | 270
    dim_screen: boolean
  } | null>(null)
  const confirmedPausedRef = useRef<boolean>(false)
  const pacingPrefsRef = useRef({
    rhythmKey: DEFAULT_DESK_PACING_PREFS.rhythmKey as DeskRhythmKey,
    sleepGuardEnabled: DEFAULT_DESK_PACING_PREFS.sleepGuardEnabled,
    sleepGuardHour: DEFAULT_DESK_PACING_PREFS.sleepGuardHour as DeskSleepGuardHour,
    slipSentinelEnabled: DEFAULT_DESK_PACING_PREFS.slipSentinelEnabled ?? true,
  })
  const experimentModeRef = useRef<'A_timer' | 'B_vision'>('B_vision')
  experimentModeRef.current = experimentMode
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
      }
    } catch {
      /* ignore */
    }
  }, [])

  // 初始化：加载鉴权 token（用于原生 <Image> 带 Bearer Header）、配置、自动续接活跃会话及近 14 天记录
  useEffect(() => {
    if (!isStudent) return
    let active = true
    void (async () => {
      try {
        const [tok, cfg, activeRes, recent, st, trusted] = await Promise.all([
          loadToken(),
          api.getDeskConfig(),
          api.getActiveDeskSession().catch(() => ({ session: null })),
          api.listDeskLogs(14),
          api.getDeskStats(14).catch(() => null),
          api.listDeskTrustedCameras().catch(() => []),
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
      } catch (e: any) {
        if (active) setError(e?.message || '初始化失败')
      }
    })()
    // 个人节奏偏好与「昨晚 2 分钟微复盘」独立非阻塞加载，绝不拖慢活跃会话首屏展示
    void loadDeskPacingPrefs()
      .then((savedPrefs) => {
        if (!active) return
        const slipOn = savedPrefs.slipSentinelEnabled ?? true
        pacingPrefsRef.current = { ...savedPrefs, slipSentinelEnabled: slipOn }
        setRhythmKey(savedPrefs.rhythmKey)
        setSleepGuard(savedPrefs.sleepGuardEnabled)
        setSleepGuardHour(savedPrefs.sleepGuardHour)
        setSlipSentinelEnabled(slipOn)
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

  const startWakeListeningIfEligible = useCallback(async () => {
    if (!deskVoiceNative.isSupported || voiceStartingRef.current) return
    const cur = sessionRef.current
    if (
      !voicePrefsRef.current.wakeListeningEnabled ||
      !cur ||
      cur.ended ||
      cur.paused ||
      !cur.problem ||
      (cur.problem.max_hints ?? 2) <= 0 ||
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
        if (voiceWakeResumeTimerRef.current) {
          clearTimeout(voiceWakeResumeTimerRef.current)
          voiceWakeResumeTimerRef.current = null
        }
        setVoiceListeningMode(ev.mode)
        setVoicePartialText('')
      } else if (ev.type === 'partial') {
        setVoicePartialText(ev.text)
      } else if (ev.type === 'final') {
        setVoicePartialText('')
        const parsed = parseVoiceCommand(ev.text, ev.mode === 'wake')
        if (parsed.matched) {
          handleVoiceCommandRef.current(parsed)
        } else if (ev.mode === 'oneshot') {
          showToastNotice('没听清刚才那句，可以再轻点一次慢慢说', 2600)
        }
      } else if (ev.type === 'listening_stop') {
        setVoiceListeningMode(null)
        setVoicePartialText('')
      } else if (ev.type === 'error') {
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

  // 严格隐私与心流守卫：暂停/未开题/退后台立刻释放麦克风并静音；开启免唤醒且做题中自动挂起监听
  useEffect(() => {
    if (!deskVoiceNative.isSupported) return
    const canListen = Boolean(
      session &&
        !session.ended &&
        !session.paused &&
        session.problem &&
        (session.problem.max_hints ?? 2) > 0
    )
    if (!canListen) {
      if (voiceWakeResumeTimerRef.current) {
        clearTimeout(voiceWakeResumeTimerRef.current)
        voiceWakeResumeTimerRef.current = null
      }
      deskVoiceNative.stopSpeaking()
      deskVoiceNative.stopListening()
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
      showToastNotice('🔊 轻语音已开启：收到提示会轻声读给你听', 2600)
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
        pollFailCountRef.current = 0
        setNetDegraded((prev) => (prev ? false : prev))
        if (res.notModified) {
          return
        }
        lastPollEtagRef.current = res.etag
        const next = res.data
        if (optimisticInFlightRef.current > 0) return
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
            showToastNotice('✓ 头顶 iPhone 已定格干净原题，正在后台识题预解', 3000)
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

  const updatePacingPrefs = useCallback(
    (patch: {
      rhythmKey?: DeskRhythmKey
      sleepGuardEnabled?: boolean
      sleepGuardHour?: DeskSleepGuardHour
      slipSentinelEnabled?: boolean
    }) => {
      const cur = pacingPrefsRef.current
      const next = {
        rhythmKey: patch.rhythmKey ?? cur.rhythmKey,
        sleepGuardEnabled: patch.sleepGuardEnabled ?? cur.sleepGuardEnabled,
        sleepGuardHour: patch.sleepGuardHour ?? cur.sleepGuardHour,
        slipSentinelEnabled: patch.slipSentinelEnabled ?? cur.slipSentinelEnabled,
      }
      pacingPrefsRef.current = next
      if (patch.rhythmKey !== undefined) setRhythmKey(next.rhythmKey)
      if (patch.sleepGuardEnabled !== undefined) setSleepGuard(next.sleepGuardEnabled)
      if (patch.sleepGuardHour !== undefined) setSleepGuardHour(next.sleepGuardHour)
      if (patch.slipSentinelEnabled !== undefined) setSlipSentinelEnabled(next.slipSentinelEnabled)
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

  const handleOpenSession = async () => {
    setError(null)
    try {
      const st = await api.createDeskSession({
        experiment_mode: experimentModeRef.current,
        sleep_guard_enabled: pacingPrefsRef.current.sleepGuardEnabled,
        sleep_guard_hour: pacingPrefsRef.current.sleepGuardHour,
        slip_sentinel_enabled: pacingPrefsRef.current.slipSentinelEnabled,
      })
      setSession(st)
      latestElapsedSecRef.current = st.problem?.elapsed_sec ?? 0
      latestCameraAgeRef.current = st.camera_last_seen_age_sec ?? 0
      setActiveHint(null)
      setShowCleanOverlay(false)
      setShowExtractPreview(false)
      setShowCorrection(false)
    } catch (e: any) {
      setError(e?.message || '无法开启伴学会话')
    }
  }

  const handleEndSession = async () => {
    if (!session?.session_id) return
    reqSeqRef.current += 1
    optimisticInFlightRef.current = 0
    try {
      await api.endDeskSession(session.session_id)
      setSession(null)
      setSheetMapOpen(false)
      setLastFinishSummary(null)
      latestElapsedSecRef.current = 0
      latestCameraAgeRef.current = 0
      setActiveHint(null)
      setShowCleanOverlay(false)
      setShowExtractPreview(false)
      setShowCorrection(false)
      showToastNotice('今晚伴学已结束，内存图片已清空，iPhone 相机将自动停止', 4000)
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
          })
        } else if (activeSession.has_preview_frame) {
          res = await api.scanDeskSheet(activeSession.session_id, {
            use_preview: true,
            import_to_plan: true,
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
          })
        }
        const base = buildDeskStartProblemPayload(pacingPrefsRef.current.rhythmKey, item.title)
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
        setShowCleanOverlay(false)
        setShowExtractPreview(false)
        setShowCorrection(false)
        setFocusBox(null)
        setRailFocusBox(null)
        setCorrectionNote('')
        setClarifyReply('')
        setSubQuestionFocus('')
        setShowParkModal(false)
        showToastNotice(
          item.sheet_bbox && current.has_sheet_frame
            ? `✂️ 已从整页自动裁出「${item.title}」原题并后台预解`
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
        })
      }
      const st = await api.startDeskProblem(
        current.session_id,
        buildDeskStartProblemPayload(pacingPrefsRef.current.rhythmKey, label)
      )
      reqSeqRef.current += 1
      lastDraftRevRef.current = st.problem?.draft_revision || 0
      latestElapsedSecRef.current = st.problem?.elapsed_sec ?? 0
      latestCameraAgeRef.current = st.camera_last_seen_age_sec ?? 0
      setSession(st)
      setActiveHint(null)
      setShowCleanOverlay(false)
      setShowExtractPreview(false)
      setShowCorrection(false)
      setFocusBox(null)
      setCorrectionNote('')
      setClarifyReply('')
      setSubQuestionFocus('')
      setShowParkModal(false)
    } catch (e: any) {
      setError(e?.message || '开题失败')
    } finally {
      startingProblemRef.current = false
      setStartingProblem(false)
    }
  }, [])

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
        setShowCleanOverlay(false)
        setShowExtractPreview(false)
        setShowCorrection(false)
        setFocusBox(null)
        setRailFocusBox(null)
        setCorrectionNote('')
        setClarifyReply('')
        setSubQuestionFocus('')
        setShowParkModal(false)
        if (st.problem?.has_clean_frame) {
          setRailTab('clean')
        }
        showToastNotice(
          opts.scaffoldMode === 'solo_0'
            ? '🏆 已载入错题原图，进入零提示独立挑战！写完点「写完了」自动打卡掌握'
            : '🔁 已载入错题原图（撤脚手架：最多 1 条线索），放心在纸上独立重写第一步',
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
    async (action: 'capture_clean' | 'capture_draft' | 'capture_preview') => {
      const sid = sessionRef.current?.session_id
      if (!sid || remoteShutterBusyRef.current) return
      setError(null)
      remoteShutterBusyRef.current = true
      setRemoteShutterBusy(true)
      try {
        await api.sendDeskCameraCommand(sid, action)
        // 触发 6 秒 700ms 快刷突发期，缩短头顶相机出图回显延迟
        fastPollUntilRef.current = Date.now() + 6000
        triggerPollNowRef.current?.()
        showToastNotice(
          action === 'capture_clean'
            ? '已通知头顶 iPhone 拍摄干净原题，请移开手静止约 2 秒…'
            : action === 'capture_preview'
              ? '正在让头顶 iPhone 回传一张取景校准图（约 2 秒）…'
              : '已通知头顶 iPhone 同步最新草稿…',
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

  const handleUpdateCameraSettings = async (
    patch: { zoom?: 1 | 1.5 | 2; rotation?: 0 | 90 | 180 | 270; dim_screen?: boolean },
    triggerPreview = false
  ) => {
    const cur = sessionRef.current
    if (!cur?.session_id) return
    const sid = cur.session_id
    const fallbackSettings = confirmedSettingsRef.current ??
      cur.camera_settings ?? { zoom: 1 as const, rotation: 0 as const, dim_screen: false }
    const seq = ++settingsSeqRef.current
    setError(null)
    // 0ms 乐观更新：点击变焦/旋转/熄屏立刻切换视觉状态，无需苦等跨境往返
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
        showToastNotice('已调整头顶 iPhone 构图，约 2 秒后刷新取景图…', 2800)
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
  }

  const handleRevokeTrustedCamera = async (deviceId: number) => {
    setError(null)
    try {
      await api.revokeDeskTrustedCamera(deviceId)
      setTrustedCameras((prev) => prev.filter((c) => c.id !== deviceId))
      if (session?.session_id) {
        const st = await api.getDeskSession(session.session_id).catch(() => null)
        if (st) setSession(st)
      }
      showToastNotice('已解绑该固定灯杆机位，如需重连请重新扫码', 3000)
    } catch (e: any) {
      setError(e?.message || '解绑失败')
    }
  }

  const handleGenerateWeekendDrill = async (focusReason?: DeskStuckReason | '') => {
    if (drillLoadingRef.current) return
    drillLoadingRef.current = true
    setDrillLoading(true)
    setError(null)
    try {
      const res = await api.generateDeskWeekendDrill({
        days: 14,
        focus_reason: focusReason || '',
        count: 3,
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
  }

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

  const handleRequestHint = async (opts?: {
    inlineDraftB64?: string
    studentNote?: string
    focusRegion?: FocusBox
    microCheckChoice?: string
    skipMicroCheck?: boolean
  }) => {
    if (!session?.problem || hintLoading) return
    setError(null)
    setHintLoading(true)
    const seq = ++reqSeqRef.current
    try {
      const effectiveFocus = opts?.focusRegion || railFocusBox || undefined
      const camFresh =
        session.camera_connected &&
        !session.paused &&
        latestCameraAgeRef.current <= 45
      const draftStale =
        session.problem.draft_frame_count === 0 ||
        Date.now() - lastDraftSyncedAtRef.current > 10000

      // 求助前若连着头顶相机且草稿已超过 10 秒未同步，自动静默拉一帧最新草稿（最多等 3.5 秒）
      if (
        camFresh &&
        draftStale &&
        !opts?.inlineDraftB64 &&
        !opts?.focusRegion &&
        !opts?.microCheckChoice &&
        !opts?.skipMicroCheck
      ) {
        setHintStatusText('正在拍你刚写的一步草稿…')
        const prevRev = session.problem.draft_revision || 0
        try {
          await api.sendDeskCameraCommand(session.session_id, 'capture_draft')
          const deadline = Date.now() + 3500
          while (Date.now() < deadline && seq === reqSeqRef.current) {
            await new Promise((r) => setTimeout(r, 500))
            const polled = await api.getDeskSession(session.session_id).catch(() => null)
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
      setHintStatusText(
        session.problem.draft_analysis_warm
          ? '已命中草稿缓存 · 快速拟一句提示…'
          : '正在轻声读你刚写的一步…'
      )

      const nextLevel = (session.problem.hints_used >= 1 ? 2 : 1) as 1 | 2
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
        !composedNote &&
        !opts?.inlineDraftB64
      const res = await api.requestDeskHint({
        session_id: session.session_id,
        problem_id: session.problem.problem_id,
        hint_level: nextLevel,
        request_seq: seq,
        draft_image_b64: opts?.inlineDraftB64,
        student_note: composedNote,
        focus_region: effectiveFocus,
        enable_micro_check: shouldAskMicroCheck || undefined,
        skip_micro_check: opts?.skipMicroCheck || undefined,
        micro_check_choice: opts?.microCheckChoice || undefined,
      })
      if (seq !== reqSeqRef.current) return
      if (res.action === 'stale_discarded') {
        showToastNotice('检测到新笔迹，旧提示已自动退场', 2500)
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
      const st = await api.getDeskSession(session.session_id)
      if (seq === reqSeqRef.current) setSession(st)
    } catch (e: any) {
      if (seq === reqSeqRef.current) {
        setError(e?.message || '获取提示失败，稍后再试')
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

  const handleRailImgLayout = (e: LayoutChangeEvent) => {
    const { width: w, height: h } = e.nativeEvent.layout
    if (w > 0 && h > 0) {
      setRailImgSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }))
    }
  }

  // 计算 resizeMode="contain" 下图片在容器内的真实绘制矩形（按当前 Tab 独立取自然宽高，避免切栏错位）
  const activeRailNaturalSize = railTab === 'draft' ? draftNaturalSize : cleanNaturalSize
  const railRenderRect = useMemo(() => {
    const bw = railImgSize.width
    const bh = railImgSize.height
    if (!bw || !bh) return { offX: 0, offY: 0, renderW: 0, renderH: 0 }
    const nw = activeRailNaturalSize.width
    const nh = activeRailNaturalSize.height
    if (!nw || !nh) return { offX: 0, offY: 0, renderW: bw, renderH: bh }
    const imgAspect = nw / nh
    const boxAspect = bw / bh
    if (imgAspect > boxAspect) {
      const renderH = bw / imgAspect
      return { offX: 0, offY: (bh - renderH) / 2, renderW: bw, renderH }
    }
    const renderW = bh * imgAspect
    return { offX: (bw - renderW) / 2, offY: 0, renderW, renderH: bh }
  }, [railImgSize, activeRailNaturalSize])

  const handleTapRailImage = (e: any) => {
    const { offX, offY, renderW, renderH } = railRenderRect
    if (!renderW || !renderH) return
    const cx = Math.max(0, Math.min(1, (e.nativeEvent.locationX - offX) / renderW))
    const cy = Math.max(0, Math.min(1, (e.nativeEvent.locationY - offY) / renderH))
    setRailFocusBox({
      x1: Math.max(0, cx - 0.2),
      y1: Math.max(0, cy - 0.14),
      x2: Math.min(1, cx + 0.2),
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

  const handleCropCleanProblem = async () => {
    if (!session?.session_id || !railFocusBox || cropBusy) return
    setCropBusy(true)
    setError(null)
    try {
      const cropBox = expandBoxToProblemCrop(railFocusBox)
      await api.cropDeskCleanFrame(session.session_id, cropBox)
      setRailFocusBox(null)
      setActiveHint(null)
      const st = await api.getDeskSession(session.session_id)
      setSession(st)
      lastDraftRevRef.current = st.problem?.draft_revision || lastDraftRevRef.current
      showToastNotice('✂️ 已裁出单题区域，正在重新识题与后台预解…', 3500)
    } catch (e: any) {
      setError(e?.message || '裁剪原题失败，请扩大或重新轻点题干区域')
    } finally {
      setCropBusy(false)
    }
  }

  // 实时绑定最新语音命令回调，避免事件订阅闭包陈旧
  handleVoiceCommandRef.current = (cmd: ParsedVoiceCommand) => {
    const cur = sessionRef.current
    if (!cur || cur.ended || !cur.problem) return
    if (cmd.intent === 'pause') {
      if (!cur.paused) {
        showToastNotice('🎙️ 收到：先暂停休息一下', 2400)
        void handleTogglePause()
      }
      return
    }
    if (cur.paused) return
    if (cmd.intent === 'misread') {
      if (activeHintRef.current?.action === 'ask_question') {
        void handleMisread()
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
            <Text style={styles.brandSub}>初三数学纸笔陪练 · 把下一步留给自己</Text>
          )}
        </View>

        <View style={styles.headerRight}>
          {netDegraded && (
            <View style={[styles.statusPill, styles.statusPillWarn]}>
              <Text style={styles.statusPillText}>📡 网络波动，自动重连中…</Text>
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

        {/* 场景 A: 尚未开题 -> 上一题收笔小结 + 昨晚 2 分钟微复盘 + 今晚编排 + 开题表单 */}
        {!problem && (
          <View style={{ gap: 16 }}>
            {lastFinishSummary && (
              <View style={styles.finishCard}>
                <View style={styles.finishCardHeader}>
                  <Text style={styles.finishCardTitle}>
                    {lastFinishSummary.summary.parked
                      ? `🔖 已体面收笔：${lastFinishSummary.summary.problem_label}`
                      : `🎉 收笔利落：${lastFinishSummary.summary.problem_label}`}
                  </Text>
                  <Pressable onPress={() => setLastFinishSummary(null)} hitSlop={8}>
                    <Text style={styles.mutedSmall}>收起</Text>
                  </Pressable>
                </View>
                <Text style={styles.finishCardMeta}>
                  用时 {formatDuration(lastFinishSummary.summary.duration_sec)} · 用了{' '}
                  {lastFinishSummary.summary.hints_count} 条启发线索
                  {lastFinishSummary.knowledge_node
                    ? ` · 考点：${lastFinishSummary.knowledge_node.name}（${lastFinishSummary.knowledge_node.grade}）`
                    : ''}
                </Text>
                {(lastFinishSummary.fire_outcome?.credited_prereqs?.length || 0) > 0 && (
                  <Text style={styles.finishFireLine}>
                    ✨ FIRe 隐式巩固了前置知识：
                    {lastFinishSummary.fire_outcome!.credited_prereqs
                      .slice(0, 3)
                      .map((p) => `${p.grade}·${p.name}`)
                      .join('、')}
                    {lastFinishSummary.fire_outcome!.compressed_review_count > 0
                      ? `（已为复盘减负 ${lastFinishSummary.fire_outcome!.compressed_review_count} 道旧题）`
                      : ''}
                  </Text>
                )}
                {lastFinishSummary.summary.parked &&
                  (lastFinishSummary.knowledge_node?.prereqs?.length || 0) > 0 && (
                    <Text style={styles.finishPrereqLine}>
                      🔍 关联前置根基：
                      {lastFinishSummary.knowledge_node!.prereqs
                        .slice(0, 2)
                        .map((p) => `${p.grade}·${p.name}`)
                        .join(' + ')}
                      （已加入周末 5 分钟破题溯源）
                    </Text>
                  )}
              </View>
            )}
            <DeskYesterdayReviewCard
              items={yesterdayReview}
              totalPending={yesterdayPendingTotal}
              fireCompressedCount={yesterdayFireCompressed}
              topPrereqGaps={yesterdayPrereqGaps}
              busyId={reviewBusyId}
              authToken={authToken}
              onMarkTransfer={handleReviewCardMark}
              onRedo={handleRedoFromReviewCard}
              onOpenImage={openLightboxUrl}
            />
            <DeskEveningPlanCard
              plan={eveningPlan}
              pacing={eveningPacing}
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
            <View style={[styles.sceneGrid, isTablet && styles.sceneGridRow]}>
              <DeskStartCard
                isTablet={isTablet}
                rhythmKey={rhythmKey}
                experimentMode={experimentMode}
                sleepGuard={sleepGuard}
                sleepGuardHour={sleepGuardHour}
                starting={startingProblem}
                onChangeRhythm={handleChangeRhythm}
                onChangeExperimentMode={handleChangeExperimentMode}
                onChangeSleepGuard={handleChangeSleepGuard}
                onChangeSleepGuardHour={handleChangeSleepGuardHour}
                onStartProblem={handleStartProblem}
              />

            {/* 右侧：iPhone 观察眼配对与远程机位校准 */}
            <View style={[styles.sidePanel, isTablet && { flex: 2 }]}>
              <Text style={styles.eyebrow}>iPhone 观察眼配对</Text>

              {!session || session.ended ? (
                <View style={{ gap: 12 }}>
                  <Text style={styles.heroDesc}>
                    开启双机会话后生成一次性二维码。在 iPhone 打开 EduMobile →「📷 下一笔观察眼」对准一扫即连，原生 Vision 10fps 防发热。
                  </Text>
                  <Pressable onPress={() => void handleOpenSession()} style={styles.secondaryBtn}>
                    <Text style={styles.secondaryBtnText}>生成 iPhone 配对码</Text>
                  </Pressable>
                </View>
              ) : session.camera_connected ? (
                <View style={styles.calibBox}>
                  <View style={styles.calibHeader}>
                    <Text style={styles.calibOkTitle}>✓ iPhone 俯拍已就绪</Text>
                    <Pressable
                      disabled={remoteShutterBusy}
                      onPress={() => void handleRemoteCameraCapture('capture_preview')}
                      style={[styles.primarySmallBtn, remoteShutterBusy && { opacity: 0.5 }]}
                    >
                      <Text style={styles.primarySmallBtnText}>🔭 看一眼取景</Text>
                    </Pressable>
                  </View>
                  <Text style={styles.mutedSmall}>
                    手机挂在灯杆屏幕朝天花板，直接在 iPad 远程看取景、调硬件变焦与旋转（零 AI 费用）。
                  </Text>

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
                    </View>
                    <View style={styles.zoomRow}>
                      <Pressable
                        onPress={() => {
                          const cur = session.camera_settings?.rotation ?? 0
                          const next = (((cur + 90) % 360) as 0 | 90 | 180 | 270)
                          void handleUpdateCameraSettings({ rotation: next }, true)
                        }}
                        style={styles.outlineChip}
                      >
                        <Text style={styles.outlineChipText}>
                          🔄 旋转 90° ({session.camera_settings?.rotation ?? 0}°)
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
                          {session.camera_settings?.dim_screen ? '☀️ 亮起手机屏' : '🌙 熄暗手机屏'}
                        </Text>
                      </Pressable>
                    </View>
                  </View>

                  <Pressable
                    onPress={() => void api.refreshDeskPairCode(session.session_id).then(setSession)}
                  >
                    <Text style={styles.linkText}>重新生成配对码</Text>
                  </Pressable>
                </View>
              ) : (
                <View style={styles.qrBlock}>
                  {pairUrl ? <QrCodeSvg value={pairUrl} size={146} /> : null}
                  <View style={styles.codeCard}>
                    <Text style={styles.mutedSmall}>iPhone 原生观察眼扫码或输入 6 位码</Text>
                    <Text style={styles.bigPairCode}>{session.pair_code || '------'}</Text>
                  </View>
                  <Pressable
                    onPress={() => void api.refreshDeskPairCode(session.session_id).then(setSession)}
                    style={styles.outlineChip}
                  >
                    <Text style={styles.outlineChipText}>刷新配对码</Text>
                  </Pressable>
                </View>
              )}

              {trustedCameras.length > 0 && (
                <View style={styles.trustedBox}>
                  {trustedCameras.map((cam) => (
                    <View key={cam.id} style={styles.trustedRow}>
                      <Text style={styles.trustedText} numberOfLines={1}>
                        📌 已绑定固定机位：{cam.device_name}（开伴学免扫码自动连）
                      </Text>
                      <Pressable onPress={() => void handleRevokeTrustedCamera(cam.id)}>
                        <Text style={styles.trustedRevoke}>解绑</Text>
                      </Pressable>
                    </View>
                  ))}
                </View>
              )}

              <Text style={styles.privacyFoot}>
                只拍桌面纸笔，不拍人脸，不录视频文件，不向家长端推送实时画面。{config?.vision_configured ? `视觉:${config.vision_model}` : ''}{config?.solver_fallback_configured ? ` · 热备:${config.solver_fallback_model}` : ''}
              </Text>
            </View>
          </View>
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
                  {problem.problem_extract?.topic_tag ? (
                    <View style={styles.topicChip}>
                      <Text style={styles.topicChipText}>{problem.problem_extract.topic_tag}</Text>
                    </View>
                  ) : null}
                  {problem.blueprint_status === 'extracting' && (
                    <Text style={styles.amberText}>识题中…</Text>
                  )}
                  {problem.blueprint_status === 'solving' && (
                    <Text style={styles.emeraldText}>后台预解中…</Text>
                  )}
                  {problem.blueprint_status === 'ready' &&
                    problem.problem_extract?.legible !== false && (
                      <Text style={styles.emeraldText}>
                        ● 预解就绪{problem.draft_analysis_warm ? ' · 草稿已预热' : ''}
                      </Text>
                    )}
                  {(problem.blueprint_status === 'failed' ||
                    problem.problem_extract?.legible === false) && (
                    <Text style={styles.amberText}>⚠️ 原题偏糊 · 建议重拍</Text>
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

            {/* 实时答题管道态势条 + 关键画面缩略图（竖屏/单栏时常驻显示原题与最新草稿，轻点全屏放大） */}
            <DeskLiveStatusStrip
              hasCleanFrame={problem.has_clean_frame}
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
              previewImgSource={previewImgSource}
              cleanHighlightRegion={activeHint?.region ?? null}
              draftHighlightRegion={activeHint?.draft_region ?? null}
              onOpenImage={openLightboxSource}
              onTriggerCaptureClean={triggerCaptureCleanFromStrip}
              onTriggerCaptureDraft={triggerCaptureDraftFromStrip}
              remoteBusy={remoteShutterBusy}
            />

            {/* 草稿防呆静默哨兵顶部轻胶囊（仅抓高置信度低级算错/抄错，不打断思路、不占提示次数） */}
            {problem.slip_alert && !session?.paused && (
              <View style={styles.slipCapsule}>
                <Text style={styles.slipCapsuleText}>💡 {problem.slip_alert.message}</Text>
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
                  <Text style={styles.eyebrow}>
                    {activeHint.action === 'micro_check'
                      ? '真苏格拉底 · 先花 5 秒选一个方向（不占提示次数）'
                      : activeHint.action === 'clarify_reading'
                        ? '先确认一下笔迹（不计入提示次数）'
                        : activeHint.action === 'hold'
                          ? '快做出来啦'
                          : `线索 ${activeHint.hint_level || hintsUsed} / ${maxHints}`}
                  </Text>
                  {activeHint.action === 'micro_check' ? (
                    <View style={styles.microCheckWrap}>
                      <Text style={styles.microCheckPrompt}>
                        {activeHint.micro_check?.prompt || activeHint.question}
                      </Text>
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
                            <Text style={styles.microCheckBtnText}>👉 {opt}</Text>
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
                    <Text style={styles.bigHeadline}>
                      方向已经对了，最后一步留给你自己写完。
                    </Text>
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
                  <Text style={styles.bigHeadline}>{pendingInvite.message}</Text>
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
                          const next = (((cur + 90) % 360) as 0 | 90 | 180 | 270)
                          void handleUpdateCameraSettings({ rotation: next }, true)
                        }}
                        style={styles.outlineChip}
                      >
                        <Text style={styles.outlineChipText}>
                          🔄 {session.camera_settings?.rotation ?? 0}°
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
                          {session.camera_settings?.dim_screen ? '☀️ 亮屏' : '🌙 熄暗手机屏'}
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

            {/* 右侧常驻参考与远程机位栏（iPad Pro 横屏 / iPhone Duo 展开态专属） */}
            {isWideSplit && showSplitRail && (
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
                        onPress={() => setRailTab(tabKey)}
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
                            openLightboxSource(
                              cleanImgSource,
                              '干净原题 (T0)',
                              activeHint?.region?.label
                                ? `已标出待核对条件：${activeHint.region.label}`
                                : '仅核对题干与几何配图',
                              activeHint?.region ?? null,
                              'clean'
                            )
                          } else if (railTab === 'draft' && draftImgSource) {
                            openLightboxSource(
                              draftImgSource,
                              '最新纸面草稿 (Tn)',
                              activeHint?.draft_region?.label
                                ? `已标出草稿疑点行：${activeHint.draft_region.label}`
                                : '当前已同步的纸面推演',
                              activeHint?.draft_region ?? null,
                              'draft'
                            )
                          } else if (railTab === 'preview' && previewImgSource) {
                            openLightboxSource(previewImgSource, '头顶 iPhone 实时取景', '远程机位构图校准图')
                          }
                        }}
                        style={({ pressed }) => [styles.miniTab, pressed && styles.btnPressed]}
                      >
                        <Text style={styles.miniTabText}>🔍 放大</Text>
                      </Pressable>
                    )}
                  </View>
                </View>

                {/* 保活侧栏图像面板（display: none 切换，iPad Pro 切 Tab 0ms 零闪烁零重新下载） */}
                <View style={[styles.railPane, railTab !== 'clean' && styles.hiddenPane]}>
                  {cleanImgSource ? (
                    <Pressable
                      onLayout={handleRailImgLayout}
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
                      {activeHint?.region &&
                        isValidBbox(activeHint.region.bbox) &&
                        railRenderRect.renderW > 0 && (
                        <View
                          pointerEvents="none"
                          style={[
                            styles.amberHighlightBox,
                            {
                              left: railRenderRect.offX + activeHint.region.bbox[0] * railRenderRect.renderW,
                              top: railRenderRect.offY + activeHint.region.bbox[1] * railRenderRect.renderH,
                              width: Math.max(
                                24,
                                (activeHint.region.bbox[2] - activeHint.region.bbox[0]) *
                                  railRenderRect.renderW
                              ),
                              height: Math.max(
                                18,
                                (activeHint.region.bbox[3] - activeHint.region.bbox[1]) *
                                  railRenderRect.renderH
                              ),
                            },
                          ]}
                        >
                          {activeHint.region.label ? (
                            <View
                              style={[
                                styles.railHighlightTag,
                                railRenderRect.offY + activeHint.region.bbox[1] * railRenderRect.renderH <
                                  24 && { top: 4 },
                              ]}
                            >
                              <Text style={styles.railHighlightTagText} numberOfLines={1}>
                                🎯 {activeHint.region.label}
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
                        尚未定格干净原题（T0），点击下方「远程拍原题」后将常驻在此并支持轻点标卡点。
                      </Text>
                    </View>
                  )}
                </View>

                <View style={[styles.railPane, railTab !== 'draft' && styles.hiddenPane]}>
                  {draftImgSource ? (
                    <Pressable
                      onLayout={handleRailImgLayout}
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
                      {activeHint?.draft_region &&
                        isValidBbox(activeHint.draft_region.bbox) &&
                        railRenderRect.renderW > 0 && (
                        <View
                          pointerEvents="none"
                          style={[
                            styles.draftHighlightBox,
                            {
                              left:
                                railRenderRect.offX +
                                activeHint.draft_region.bbox[0] * railRenderRect.renderW,
                              top:
                                railRenderRect.offY +
                                activeHint.draft_region.bbox[1] * railRenderRect.renderH,
                              width: Math.max(
                                24,
                                (activeHint.draft_region.bbox[2] - activeHint.draft_region.bbox[0]) *
                                  railRenderRect.renderW
                              ),
                              height: Math.max(
                                18,
                                (activeHint.draft_region.bbox[3] - activeHint.draft_region.bbox[1]) *
                                  railRenderRect.renderH
                              ),
                            },
                          ]}
                        >
                          {activeHint.draft_region.label ? (
                            <View
                              style={[
                                styles.railHighlightTag,
                                styles.railHighlightTagDraft,
                                railRenderRect.offY +
                                  activeHint.draft_region.bbox[1] * railRenderRect.renderH <
                                  24 && { top: 4 },
                              ]}
                            >
                              <Text style={styles.railHighlightTagText} numberOfLines={1}>
                                🎯 {activeHint.draft_region.label}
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
                            onPress={() => void handleCropCleanProblem()}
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
                            onPress={() => void handleRequestHint({ focusRegion: railFocusBox })}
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
                          onPress={() => setRailFocusBox(null)}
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
                  {previewImgSource ? (
                    <View style={styles.railImageBox}>
                      <Image
                        source={previewImgSource}
                        style={styles.railImage}
                        resizeMode="contain"
                      />
                    </View>
                  ) : (
                    <View style={styles.railEmptyBox}>
                      <Text style={styles.mutedSmall}>
                        点下方「🔭 看一眼取景」实时检查头顶 iPhone 画面构图（零 AI 费用）。
                      </Text>
                    </View>
                  )}
                </View>

                <View style={[styles.extractDrawer, railTab !== 'extract' && styles.hiddenPane]}>
                  {problem.problem_extract?.problem_text ? (
                    <MathText
                      text={problem.problem_extract.problem_text}
                      style={{ fontSize: 15, color: '#ecf4ee', lineHeight: 22 }}
                    />
                  ) : (
                    <Text style={styles.mutedSmall}>定格原题后，此处将显示不剧透的已识别题干供核对。</Text>
                  )}
                </View>

                {session?.camera_connected && !session?.paused && (
                  <View style={styles.calibControls}>
                    <View style={styles.zoomRow}>
                      <Pressable
                        disabled={remoteShutterBusy}
                        onPress={() => {
                          setRailTab('preview')
                          void handleRemoteCameraCapture('capture_preview')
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
                            onPress={() => void handleUpdateCameraSettings({ zoom: z }, true)}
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
                          const next = (((cur + 90) % 360) as 0 | 90 | 180 | 270)
                          void handleUpdateCameraSettings({ rotation: next }, true)
                        }}
                        style={styles.outlineChip}
                      >
                        <Text style={styles.outlineChipText}>
                          🔄 旋转 90° ({session.camera_settings?.rotation ?? 0}°)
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
                          {session.camera_settings?.dim_screen ? '☀️ 亮起手机屏' : '🌙 熄暗手机屏'}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                )}
              </View>
            )}
          </View>
        )}

        {/* 近 14 天陪练、A/B 对照与次日迁移复查 */}
        {!problem && logs.length > 0 && (
          <View style={styles.historyPanel}>
            <View style={styles.calibHeader}>
              <View>
                <Text style={styles.historyTitle}>近 14 天陪练、错因与周末微练</Text>
                <Text style={styles.mutedSmall}>次日盖住旧稿检验第一步 · 周末专攻高频卡壳点</Text>
              </View>
              <View style={styles.modeBtns}>
                <Pressable
                  disabled={drillLoading}
                  onPress={() => void handleGenerateWeekendDrill()}
                  style={[styles.primarySmallBtn, drillLoading && { opacity: 0.5 }]}
                >
                  <Text style={styles.primarySmallBtnText}>
                    {drillLoading ? '组卡中…' : '⚡ 5 分钟第一步破题卡'}
                  </Text>
                </Pressable>
                {weekendDrill &&
                  (weekendDrill.real_photo_cards?.length || 0) + weekendDrill.drills.length > 0 && (
                    <Pressable
                      onPress={() => setDrillModalOpen(true)}
                      style={styles.outlineChip}
                    >
                      <Text style={styles.outlineChipText}>打开破题卡</Text>
                    </Pressable>
                  )}
                {stats && stats.overall.count > 0 && (
                  <Pressable onPress={() => setShowStats((v) => !v)} style={styles.outlineChip}>
                    <Text style={styles.outlineChipText}>
                      {showStats ? '收起 A/B 对照' : '两周 A/B 对照'}
                    </Text>
                  </Pressable>
                )}
              </View>
            </View>

            {stats?.stuck_breakdown && stats.stuck_breakdown.length > 0 && (
              <View style={styles.zoomRow}>
                <Text style={styles.mutedSmall}>高频卡壳点：</Text>
                {stats.stuck_breakdown.map((b) => (
                  <Pressable
                    key={b.reason}
                    onPress={() => void handleGenerateWeekendDrill(b.reason as DeskStuckReason)}
                    style={styles.miniTab}
                  >
                    <Text style={styles.miniTabText}>
                      {b.label} ({b.count})
                    </Text>
                  </Pressable>
                ))}
              </View>
            )}

            {weekendDrill && weekendDrill.drills.length > 0 && (
              <View style={styles.drillWrap}>
                <View style={styles.calibHeader}>
                  <Text style={styles.calibOkTitle}>
                    🎯 周末第一步突破微练 · 专攻「{weekendDrill.focus_label}」
                  </Text>
                  <Pressable onPress={() => setWeekendDrill(null)}>
                    <Text style={styles.linkText}>收起</Text>
                  </Pressable>
                </View>
                {weekendDrill.drills.map((d, idx) => (
                  <View key={`${d.title}_${idx}`} style={styles.drillCard}>
                    <Text style={styles.statTitle}>
                      {idx + 1}. {d.title}（{d.topic_tag}）
                    </Text>
                    <MathText
                      text={d.problem_text}
                      style={{ fontSize: 14, color: '#ecf4ee', lineHeight: 22 }}
                    />
                    <Text style={styles.amberSmall}>目标：{d.first_step_goal}</Text>
                    <Pressable
                      onPress={() =>
                        setRevealedDrillIdx((prev) => ({ ...prev, [idx]: !prev[idx] }))
                      }
                      style={styles.outlineChip}
                    >
                      <Text style={styles.outlineChipText}>
                        {revealedDrillIdx[idx] ? '收起核对线索' : '写完第一步后点此核对线索'}
                      </Text>
                    </Pressable>
                    {revealedDrillIdx[idx] && (
                      <Text style={styles.emeraldText}>线索：{d.self_check_clue}</Text>
                    )}
                  </View>
                ))}
              </View>
            )}

            {showStats && stats && (
              <View style={[styles.statsGrid, isTablet && { flexDirection: 'row' }]}>
                {[
                  { title: 'A 组 · 固定时间轻提醒', bucket: stats.A_timer },
                  { title: 'B 组 · 纸面进度感知', bucket: stats.B_vision },
                ].map(({ title, bucket }) => (
                  <View key={title} style={styles.statCard}>
                    <Text style={styles.statTitle}>{title}</Text>
                    {bucket.count === 0 ? (
                      <Text style={styles.mutedSmall}>暂无记录</Text>
                    ) : (
                      <Text style={styles.statLine}>
                        题数 {bucket.count} · 均耗 {formatDuration(bucket.avg_duration_sec)} · 最长{' '}
                        {formatDuration(bucket.max_duration_sec)} · 均提示 {bucket.avg_hints} ·
                        次日通过{' '}
                        {bucket.transfer_pass_rate !== null
                          ? `${Math.round(bucket.transfer_pass_rate * 100)}%`
                          : '待测'}
                      </Text>
                    )}
                  </View>
                ))}
              </View>
            )}

            {logs.slice(0, 10).map((item) => (
              <View key={item.id} style={styles.logItem}>
                {item.clean_image_url ? (
                  <Pressable
                    onPress={() =>
                      openLightboxUrl(
                        item.clean_image_url!,
                        `${item.problem_label}${item.topic_tag ? ` · ${item.topic_tag}` : ''}`,
                        `${item.study_date} 收入错题本的原题图`
                      )
                    }
                    style={({ pressed }) => [styles.logThumbWrap, pressed && styles.btnPressed]}
                  >
                    {authToken ? (
                      <Image
                        source={authedImageSource(item.clean_image_url, authToken)}
                        style={styles.logThumbImg}
                        resizeMode="cover"
                      />
                    ) : (
                      <View style={styles.logThumbImg} />
                    )}
                    <View style={styles.logThumbBadge}>
                      <Text style={styles.logThumbBadgeText}>原图</Text>
                    </View>
                  </Pressable>
                ) : null}
                <View style={{ flex: 1, gap: 3 }}>
                  <Text style={styles.logTitle}>
                    {item.problem_label}
                    {item.topic_tag ? ` · ${item.topic_tag}` : ''}
                    {item.stuck_reason_label ? ` · [${item.stuck_reason_label}]` : ''}
                  </Text>
                  <Text style={styles.mutedSmall}>
                    {item.study_date} · {item.experiment_mode === 'B_vision' ? 'B 纸面' : 'A 计时'} ·{' '}
                    {formatDuration(item.duration_sec)} · {item.hints_count} 条提示
                  </Text>
                  {item.park_note ? <Text style={styles.logNote}>{item.park_note}</Text> : null}
                  {item.transfer_prompt ? (
                    <Text style={styles.amberSmall}>{item.transfer_prompt}</Text>
                  ) : null}
                </View>

                <View style={styles.logActions}>
                  {item.transfer_status === 'pending' ? (
                    <>
                      <Pressable
                        onPress={() => void handleTransferUpdate(item.id, 'step1_ok')}
                        style={styles.outlineChip}
                      >
                        <Text style={styles.outlineChipText}>第一步独立 ✓</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => void handleTransferUpdate(item.id, 'full_ok')}
                        style={styles.primarySmallBtn}
                      >
                        <Text style={styles.primarySmallBtnText}>整题做对 ✓</Text>
                      </Pressable>
                    </>
                  ) : (
                    <Text style={styles.emeraldText}>
                      {item.transfer_status === 'full_ok'
                        ? '次日整题通过 ✓'
                        : item.transfer_status === 'step1_ok'
                          ? '次日第一步通过 ✓'
                          : '已跳过'}
                    </Text>
                  )}
                </View>
              </View>
            ))}
          </View>
        )}
      </ScrollView>

      {/* 体面止损弹窗（独立持有输入状态，打字不重绘整页） */}
      <DeskParkModal
        visible={showParkModal}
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
  finishCard: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(110, 231, 183, 0.35)',
    backgroundColor: 'rgba(16, 58, 48, 0.55)',
    padding: 14,
    gap: 6,
  },
  finishCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  finishCardTitle: { color: '#e8fbf1', fontSize: 14, fontWeight: '700', flex: 1 },
  finishCardMeta: { color: '#9fc5b6', fontSize: 12 },
  finishFireLine: { color: '#6ee7b7', fontSize: 12, fontWeight: '600', lineHeight: 18 },
  finishPrereqLine: { color: '#fde68a', fontSize: 12, lineHeight: 18 },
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
  panel: {
    borderRadius: 24,
    borderWidth: 1,
    borderColor: '#21473f',
    backgroundColor: '#122d27',
    padding: 20,
    gap: 14,
  },
  sidePanel: {
    borderRadius: 24,
    borderWidth: 1,
    borderColor: '#21473f',
    backgroundColor: '#102823',
    padding: 20,
    gap: 14,
  },
  eyebrow: { color: '#89b5a2', fontSize: 11, letterSpacing: 1.4, fontWeight: '600' },
  heroTitle: { color: '#f5f6ee', fontSize: 22, fontWeight: '700' },
  heroDesc: { color: '#9dbab0', fontSize: 13, lineHeight: 20 },
  formRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  label: { color: '#a8c5b8', fontSize: 13 },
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
  segmentRow: { flexDirection: 'row', gap: 8 },
  segmentBtn: {
    flex: 1,
    minHeight: 44,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#2a544b',
    backgroundColor: '#0e231f',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  segmentBtnActive: { backgroundColor: '#daf1ce', borderColor: '#b9e6b2' },
  segmentText: { color: '#b9d3c7', fontSize: 12, fontWeight: '600' },
  segmentTextActive: { color: '#11392e' },
  modeBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#1f413a',
    backgroundColor: '#0f2521',
    padding: 10,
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
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  mutedSmall: { color: '#8db2a2', fontSize: 12 },
  primaryBtnLarge: {
    minHeight: 52,
    borderRadius: 16,
    backgroundColor: '#daf1ce',
    alignItems: 'center',
    justifyContent: 'center',
  },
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
  qrBlock: { alignItems: 'center', gap: 12 },
  codeCard: {
    width: '100%',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#2c5e52',
    backgroundColor: '#0b1d19',
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: 'center',
  },
  bigPairCode: { color: '#daf1ce', fontSize: 26, fontWeight: '800', letterSpacing: 6, marginTop: 4 },
  privacyFoot: {
    borderTopWidth: 1,
    borderTopColor: '#1d3e37',
    paddingTop: 10,
    color: '#7fa395',
    fontSize: 11,
    lineHeight: 17,
  },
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
  cleanOverlayBox: {
    width: '100%',
    maxWidth: 420,
    height: 210,
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#316356',
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  cleanOverlayImg: { width: '100%', height: '100%' },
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
  railHighlightTagDraft: {
    backgroundColor: 'rgba(194,65,12,0.92)',
  },
  railHighlightTagText: { color: '#fef3c7', fontSize: 10, fontWeight: '700' },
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
  historyPanel: {
    borderRadius: 24,
    borderWidth: 1,
    borderColor: '#1d3e37',
    backgroundColor: '#102621',
    padding: 18,
    gap: 12,
  },
  historyTitle: { color: '#e6f0e9', fontSize: 16, fontWeight: '700' },
  statsGrid: { gap: 10 },
  statCard: {
    flex: 1,
    borderRadius: 14,
    backgroundColor: '#122b26',
    borderWidth: 1,
    borderColor: '#1f443c',
    padding: 12,
    gap: 4,
  },
  statTitle: { color: '#dceee3', fontSize: 13, fontWeight: '700' },
  statLine: { color: '#a5c5b8', fontSize: 12, lineHeight: 18 },
  logItem: {
    borderTopWidth: 1,
    borderTopColor: '#1b3a33',
    paddingTop: 10,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  logTitle: { color: '#eef4ec', fontSize: 14, fontWeight: '600' },
  logNote: { color: '#b5d0c4', fontSize: 12 },
  logActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  logThumbWrap: {
    width: 72,
    height: 54,
    borderRadius: 10,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#2a5649',
    backgroundColor: '#071411',
  },
  logThumbImg: { width: '100%', height: '100%' },
  logThumbBadge: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: 'rgba(6, 18, 15, 0.76)',
    alignItems: 'center',
    paddingVertical: 1,
  },
  logThumbBadgeText: { color: '#bdebd4', fontSize: 9, fontWeight: '600' },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.72)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: {
    width: '100%',
    maxWidth: 460,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: '#2c5e52',
    backgroundColor: '#122e28',
    padding: 22,
    gap: 10,
  },
  modalTitle: { color: '#f5f6ee', fontSize: 19, fontWeight: '700' },
  modalBtns: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: 10,
    marginTop: 8,
  },
  trustedBox: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#255045',
    backgroundColor: '#0e2520',
    padding: 10,
    gap: 6,
  },
  trustedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  trustedText: { color: '#9ad5bc', fontSize: 12, flex: 1 },
  trustedRevoke: { color: '#fda4af', fontSize: 12, fontWeight: '600' },
  drillWrap: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(16,185,129,0.3)',
    backgroundColor: 'rgba(6,78,59,0.22)',
    padding: 14,
    gap: 10,
  },
  drillCard: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#244d42',
    backgroundColor: '#0f2621',
    padding: 12,
    gap: 8,
  },
  railPane: { gap: 10 },
  hiddenPane: { display: 'none' },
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
})
