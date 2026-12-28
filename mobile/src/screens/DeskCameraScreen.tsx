import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  AppState,
  AppStateStatus,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { SafeAreaView } from 'react-native-safe-area-context'
import { api, DeskCameraExposure } from '../lib/api'
import { useResponsive } from '../lib/responsive'
import {
  clearDeskDeviceRole,
  DESK_EXPOSURE_BIAS,
  DESK_EXPOSURE_LABELS,
  nextDeskExposure,
  normalizeDeskExposure,
} from '../lib/deskDeviceRole'
import {
  deskCameraNative,
  DeskNativeCameraEvent,
  NativeDeskCameraView,
} from '../lib/deskCameraNative'
import { DeskWebRtcCameraBridge } from '../components/DeskWebRtcBridge'

type PairedInfo = {
  sessionId: string
  cameraToken: string
  experimentMode: 'A_timer' | 'B_vision'
}

type TrustedCameraInfo = {
  deviceId: number
  deviceToken: string
  deviceName: string
}

type ZoomPreset = 1 | 1.5 | 2
type RotationDeg = 0 | 90 | 180 | 270

const CAM_SESSION_KEY = 'edu.desk.nativeCamSession.v1'
const CAM_PREFS_KEY = 'edu.desk.nativeCamPrefs.v1'
const TRUSTED_CAM_KEY = 'edu.desk.trustedCamera.v1'

export default function DeskCameraScreen({ navigation }: any) {
  const { usableWidth, usableHeight, isLandscape } = useResponsive()
  // iPhone Duo 展开横屏（951×669）及 iPad 横屏切左右分栏，折叠外屏/竖屏保持上下布局
  const isWideCam = usableWidth >= 640 && isLandscape
  const sidePanelWidth = Math.max(280, Math.min(360, Math.round(usableWidth * 0.36)))
  const scanFrameSize = Math.min(
    220,
    Math.max(140, Math.round(Math.min(usableWidth, usableHeight) * 0.4)),
  )

  const [paired, setPaired] = useState<PairedInfo | null>(null)
  const [trustedCamera, setTrustedCamera] = useState<TrustedCameraInfo | null>(null)
  const [rememberDevice, setRememberDevice] = useState(true)
  const [standbyMode, setStandbyMode] = useState(false)
  const [standbyDimmed, setStandbyDimmed] = useState(false)
  const [scanMode, setScanMode] = useState(deskCameraNative.isSupported)
  const [codeInput, setCodeInput] = useState('')
  const [cameraReady, setCameraReady] = useState(false)
  const [zoom, setZoom] = useState<ZoomPreset>(1)
  const [rotation, setRotation] = useState<RotationDeg>(0)
  const [exposure, setExposure] = useState<DeskCameraExposure>('standard')
  const [dimScreen, setDimScreen] = useState(false)
  const [remoteLiveView, setRemoteLiveView] = useState(false)
  const [remotePaused, setRemotePaused] = useState(false)
  const [remoteEnded, setRemoteEnded] = useState(false)
  const [problemLabel, setProblemLabel] = useState('')
  const [cleanLocked, setCleanLocked] = useState(false)
  const [draftCount, setDraftCount] = useState(0)
  const [statusText, setStatusText] = useState('对准观测台二维码自动配对，或输入 6 位配对码')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [netDegraded, setNetDegraded] = useState(false)
  const [lastLiveRttMs, setLastLiveRttMs] = useState<number | null>(null)
  const [lowBatteryWarn, setLowBatteryWarn] = useState(false)
  const [lanDirectActive, setLanDirectActive] = useState(false)
  const [rtcBridgeActive, setRtcBridgeActive] = useState(false)
  const [rtcDcConnected, setRtcDcConnected] = useState(false)
  const [fgResumeTick, setFgResumeTick] = useState(0)

  const camClientKind = Platform.OS === 'android' ? 'android-app' : 'ios-app'
  const defaultCamDeviceName = Platform.OS === 'android' ? 'Android 观察眼' : '灯杆观察眼'

  const mountedRef = useRef(true)
  const pairingRef = useRef(false)
  const pairedRef = useRef<PairedInfo | null>(null)
  const trustedRef = useRef<TrustedCameraInfo | null>(null)
  const rememberDeviceRef = useRef(true)
  const remotePausedRef = useRef(false)
  const remoteEndedRef = useRef(false)
  const remoteProblemIdRef = useRef<string | null>(null)
  const handledCmdIdsRef = useRef<Set<string>>(new Set())
  const lastRemoteSettingsKeyRef = useRef<string>('1:0:false:standard:false')
  const rotationRef = useRef<RotationDeg>(0)
  const captureInFlightRef = useRef(false)
  const livePushInFlightRef = useRef(false)
  const lanUrlPublishedRef = useRef<string | null>(null)
  const rtcDcConnectedRef = useRef(false)
  const lastAutoDraftUploadTsRef = useRef(0)
  const thermalLevelRef = useRef<'nominal' | 'fair' | 'serious' | 'critical'>('nominal')
  const netDegradedRef = useRef(false)
  const statusPollInFlightRef = useRef(false)
  const lastCamEtagRef = useRef<string | null>(null)
  const consecutivePollErrorsRef = useRef(0)
  const lastIdleTickTsRef = useRef(0)
  const appActiveRef = useRef(AppState.currentState !== 'background')
  const lastReportedTelemetryRef = useRef<{
    batteryPct: number | null
    charging: boolean
    thermal: string
  } | null>(null)
  const standbyDimTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    pairedRef.current = paired
  }, [paired])

  useEffect(() => {
    trustedRef.current = trustedCamera
  }, [trustedCamera])

  useEffect(() => {
    rememberDeviceRef.current = rememberDevice
  }, [rememberDevice])

  useEffect(() => {
    remotePausedRef.current = remotePaused
    deskCameraNative.setPaused(remotePaused)
  }, [remotePaused])

  useEffect(() => {
    remoteEndedRef.current = remoteEnded
  }, [remoteEnded])

  const savePrefs = useCallback(
    (nextZoom: ZoomPreset, nextRot: RotationDeg, nextExp: DeskCameraExposure) => {
      void AsyncStorage.setItem(
        CAM_PREFS_KEY,
        JSON.stringify({ zoom: nextZoom, rotation: nextRot, exposure: nextExp })
      ).catch(() => {})
    },
    []
  )

  const applyLocalCameraConfig = useCallback(
    (nextZoom: ZoomPreset, nextRot: RotationDeg, nextExp: DeskCameraExposure = 'standard') => {
      rotationRef.current = nextRot
      setZoom(nextZoom)
      setRotation(nextRot)
      setExposure(nextExp)
      deskCameraNative.setCameraConfig(nextZoom, nextRot, DESK_EXPOSURE_BIAS[nextExp])
      savePrefs(nextZoom, nextRot, nextExp)
    },
    [savePrefs]
  )

  const syncLocalCameraConfigToServer = useCallback(
    (nextZoom: ZoomPreset, nextRot: RotationDeg, nextExp: DeskCameraExposure) => {
      applyLocalCameraConfig(nextZoom, nextRot, nextExp)
      const info = pairedRef.current
      if (!info || remoteEndedRef.current) return
      lastRemoteSettingsKeyRef.current = `${nextZoom}:${nextRot}:${Boolean(dimScreen)}:${nextExp}:${Boolean(remoteLiveView)}`
      lastCamEtagRef.current = null
      void api
        .updateDeskCameraSettings(
          info.sessionId,
          { zoom: nextZoom, rotation: nextRot, exposure: nextExp },
          info.cameraToken
        )
        .catch(() => {})
    },
    [applyLocalCameraConfig, dimScreen, remoteLiveView]
  )

  const handleSwitchBackToObservatory = useCallback(() => {
    deskCameraNative.stopCamera()
    deskCameraNative.setIdleTimerDisabled(false)
    void clearDeskDeviceRole().finally(() => {
      if (navigation.canGoBack()) {
        navigation.goBack()
      } else {
        navigation.navigate('Login', { switchRole: true })
      }
    })
  }, [navigation])

  const startNativeCamera = useCallback(async (withQrScan: boolean) => {
    if (!deskCameraNative.isSupported) return
    setError(null)
    try {
      await deskCameraNative.startCamera(withQrScan)
      if (!mountedRef.current) {
        deskCameraNative.stopCamera()
        return
      }
      setCameraReady(true)
      deskCameraNative.setIdleTimerDisabled(true)
    } catch (e: any) {
      if (!mountedRef.current) return
      const code = String(e?.code || e?.message || '')
      setError(
        code.includes('permission')
          ? '请在手机系统设置中允许本 App 使用后置摄像头'
          : `相机启动失败：${code || '请重试'}`
      )
    }
  }, [])

  const reportDeviceTelemetry = useCallback(
    async (
      force = false,
      overrideThermal?: 'nominal' | 'fair' | 'serious' | 'critical'
    ) => {
      const info = pairedRef.current
      if (!info || remoteEndedRef.current) return
      const tel = await deskCameraNative.getDeviceTelemetry()
      const batteryPct = tel ? tel.batteryPct : null
      const charging = tel ? Boolean(tel.charging) : false
      const thermal = overrideThermal || tel?.thermal || 'nominal'
      if (mountedRef.current) {
        setLowBatteryWarn(batteryPct !== null && batteryPct <= 20 && !charging)
      }
      const prev = lastReportedTelemetryRef.current
      const batChanged =
        prev === null ||
        (batteryPct !== null &&
          (prev.batteryPct === null ||
            Math.abs(batteryPct - prev.batteryPct) >= 5 ||
            (batteryPct <= 20 && prev.batteryPct > 20)))
      const changed =
        force ||
        prev === null ||
        prev.thermal !== thermal ||
        prev.charging !== charging ||
        batChanged
      if (!changed) return
      lastReportedTelemetryRef.current = { batteryPct, charging, thermal }
      await api
        .postDeskCameraTelemetry(
          info.sessionId,
          { battery_pct: batteryPct, charging, thermal },
          info.cameraToken
        )
        .catch(() => {})
    },
    []
  )

  const enterConnectedSession = useCallback(
    async (
      info: PairedInfo,
      problem: { problem_id?: string; label?: string; has_clean_frame?: boolean; draft_frame_count?: number } | null,
      cameraSettings?: {
        zoom?: number
        rotation?: number
        dim_screen?: boolean
        exposure?: DeskCameraExposure
        live_view?: boolean
      },
      readyMsg = '✓ 原生观察眼已就绪（低功耗帧差 + 铅笔增锐 + 实时流待命）'
    ) => {
      await AsyncStorage.setItem(CAM_SESSION_KEY, JSON.stringify(info)).catch(() => {})
      if (!mountedRef.current) return
      pairedRef.current = info
      setPaired(info)
      setStandbyMode(false)
      setScanMode(false)
      setRemoteEnded(false)
      setRemotePaused(false)
      if (cameraSettings) {
        const nz: ZoomPreset =
          cameraSettings.zoom === 1.5 || cameraSettings.zoom === 2 ? cameraSettings.zoom : 1
        const nr: RotationDeg =
          cameraSettings.rotation === 90 ||
          cameraSettings.rotation === 180 ||
          cameraSettings.rotation === 270
            ? cameraSettings.rotation
            : 0
        const ne = normalizeDeskExposure(cameraSettings.exposure)
        const nlv = Boolean(cameraSettings.live_view)
        lastRemoteSettingsKeyRef.current = `${nz}:${nr}:${Boolean(cameraSettings.dim_screen)}:${ne}:${nlv}`
        applyLocalCameraConfig(nz, nr, ne)
        setDimScreen(Boolean(cameraSettings.dim_screen))
        setRemoteLiveView(nlv)
      }
      remoteProblemIdRef.current = problem?.problem_id || null
      setProblemLabel(problem?.label || '')
      setCleanLocked(Boolean(problem?.has_clean_frame))
      setDraftCount(problem?.draft_frame_count || 0)
      deskCameraNative.setQrScanEnabled(false)
      lastReportedTelemetryRef.current = null
      await startNativeCamera(false)
      void reportDeviceTelemetry(true)
      if (mountedRef.current) setStatusText(readyMsg)
    },
    [applyLocalCameraConfig, reportDeviceTelemetry, startNativeCamera]
  )

  const doPair = useCallback(
    async (rawCode: string) => {
      const clean = rawCode.trim().toUpperCase()
      if (clean.length < 4 || pairingRef.current) return
      pairingRef.current = true
      setBusy(true)
      setError(null)
      try {
        const res = await api.pairDeskCamera(clean, camClientKind, {
          rememberDevice: rememberDeviceRef.current,
          deviceName: defaultCamDeviceName,
        })
        if (!mountedRef.current) return
        if (res.trusted_device?.device_token) {
          const td: TrustedCameraInfo = {
            deviceId: res.trusted_device.device_id,
            deviceToken: res.trusted_device.device_token,
            deviceName: res.trusted_device.device_name,
          }
          trustedRef.current = td
          setTrustedCamera(td)
          await AsyncStorage.setItem(TRUSTED_CAM_KEY, JSON.stringify(td)).catch(() => {})
        }
        const info: PairedInfo = {
          sessionId: res.session_id,
          cameraToken: res.camera_token,
          experimentMode: res.experiment_mode,
        }
        await enterConnectedSession(info, res.problem, res.camera_settings)
      } catch (e: any) {
        if (!mountedRef.current) return
        const msg = String(e?.message || '')
        setError(
          msg === 'invalid_or_expired_pair_code'
            ? '配对码无效或已过期，请在观测台刷新'
            : msg === 'too_many_pair_attempts'
              ? '尝试次数过多，请稍后再试'
              : msg || '配对失败'
        )
      } finally {
        pairingRef.current = false
        if (mountedRef.current) setBusy(false)
      }
    },
    [camClientKind, defaultCamDeviceName, enterConnectedSession]
  )

  const handleBindCurrentCamera = useCallback(async () => {
    const info = pairedRef.current
    if (!info || busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await api.bindDeskTrustedCamera(
        info.sessionId,
        info.cameraToken,
        defaultCamDeviceName,
        camClientKind
      )
      if (!mountedRef.current) return
      const td: TrustedCameraInfo = {
        deviceId: res.trusted_device.device_id,
        deviceToken: res.trusted_device.device_token,
        deviceName: res.trusted_device.device_name,
      }
      trustedRef.current = td
      setTrustedCamera(td)
      await AsyncStorage.setItem(TRUSTED_CAM_KEY, JSON.stringify(td)).catch(() => {})
      setStatusText('✓ 已绑定为固定灯杆机位（以后每晚免扫码自动连）')
    } catch (e: any) {
      if (mountedRef.current) setError(`固定机位绑定失败：${e?.message || '请稍后重试'}`)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [busy])

  const clearTrustedCameraAndScan = useCallback(async () => {
    trustedRef.current = null
    setTrustedCamera(null)
    setStandbyMode(false)
    setPaired(null)
    pairedRef.current = null
    setRemoteEnded(false)
    await AsyncStorage.removeItem(TRUSTED_CAM_KEY).catch(() => {})
    await AsyncStorage.removeItem(CAM_SESSION_KEY).catch(() => {})
    setScanMode(deskCameraNative.isSupported)
    if (deskCameraNative.isSupported) {
      await startNativeCamera(true)
    }
  }, [startNativeCamera])

  const stopAndEndSession = useCallback((message: string) => {
    void AsyncStorage.removeItem(CAM_SESSION_KEY).catch(() => {})
    setRemoteEnded(true)
    setRemoteLiveView(false)
    setDimScreen(false)
    setLanDirectActive(false)
    setRtcBridgeActive(false)
    setRtcDcConnected(false)
    rtcDcConnectedRef.current = false
    lanUrlPublishedRef.current = null
    deskCameraNative.stopLanPreviewServer()
    deskCameraNative.stopCamera()
    setStatusText(message)
    if (trustedRef.current) {
      // 固定灯杆机位：关闭摄像头并回到纯黑低功耗 OLED 待机（保持常亮免锁屏断开轮询），等下次 iPad 开会话自动连入
      setPaired(null)
      pairedRef.current = null
      setRemoteEnded(false)
      setStandbyMode(true)
      setStandbyDimmed(false)
      deskCameraNative.setIdleTimerDisabled(true)
    } else {
      deskCameraNative.setIdleTimerDisabled(false)
    }
  }, [])

  const handleCaptureClean = useCallback(async () => {
    const info = pairedRef.current
    if (!info || remotePausedRef.current || remoteEndedRef.current || captureInFlightRef.current) {
      return
    }
    captureInFlightRef.current = true
    setBusy(true)
    setError(null)
    setStatusText('正在拍摄高清干净原题（自动四点拉直）…')
    let tempUri: string | null = null
    try {
      const capRot = rotationRef.current
      let res: { ok: boolean; problem_id: string; revision: number; blueprint_status: string }
      if (deskCameraNative.supportsFileCapture()) {
        const captured = await deskCameraNative.captureStillFile({
          deskew: true,
          maxEdge: 1440,
          quality: 0.78,
        })
        tempUri = captured.uri
        res = await api.uploadDeskCleanFrameFile(
          info.sessionId,
          captured.uri,
          info.cameraToken,
          capRot
        )
      } else {
        const b64 = await deskCameraNative.captureStillJpeg({
          deskew: true,
          maxEdge: 1440,
          quality: 0.78,
        })
        res = await api.uploadDeskCleanFrame(info.sessionId, b64, info.cameraToken, capRot)
      }
      if (!mountedRef.current) return
      remoteProblemIdRef.current = res.problem_id
      setCleanLocked(true)
      setDraftCount(0)
      deskCameraNative.resetDiffState()
      setStatusText('✓ 干净原题已定格 (T0)，正在后台识题并预解蓝图')
    } catch (e: any) {
      if (!mountedRef.current) return
      if (e?.status === 401) {
        stopAndEndSession('伴学会话已结束，摄像头已自动关闭')
      } else {
        setError(`原题拍摄失败：${e?.message || '请确认镜头无遮挡'}`)
      }
    } finally {
      deskCameraNative.cleanupTempFile(tempUri)
      captureInFlightRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }, [stopAndEndSession])

  const handleCaptureDraft = useCallback(
    async (hasNewStroke = true) => {
      const info = pairedRef.current
      if (!info || remotePausedRef.current || remoteEndedRef.current || captureInFlightRef.current) {
        return
      }
      // 观测台尚未开题时，静默跳过自动笔迹草稿上传，避免 409 误报红错
      if (hasNewStroke && !remoteProblemIdRef.current) {
        return
      }
      captureInFlightRef.current = true
      let tempUri: string | null = null
      try {
        const capRot = rotationRef.current
        if (deskCameraNative.supportsFileCapture()) {
          const captured = await deskCameraNative.captureStillFile({
            deskew: true,
            maxEdge: 1200,
            quality: 0.74,
          })
          tempUri = captured.uri
          await api.uploadDeskDraftFrameFile(
            info.sessionId,
            captured.uri,
            hasNewStroke,
            info.cameraToken,
            capRot
          )
        } else {
          const b64 = await deskCameraNative.captureStillJpeg({
            deskew: true,
            maxEdge: 1200,
            quality: 0.74,
          })
          await api.uploadDeskDraftFrame(
            info.sessionId,
            b64,
            hasNewStroke,
            info.cameraToken,
            capRot
          )
        }
        if (!mountedRef.current) return
        setError(null)
        setDraftCount((c) => c + 1)
        setStatusText(`草稿已同步 (${new Date().toLocaleTimeString()})`)
      } catch (e: any) {
        if (!mountedRef.current) return
        const code = String(e?.code || e?.message || '')
        if (e?.status === 401) {
          stopAndEndSession('伴学会话已结束，摄像头已自动关闭')
        } else if (e?.status === 409) {
          setError(null)
          setStatusText('观测台尚未开题或已暂停，开题后将自动同步草稿')
        } else if (!code.includes('camera_busy') && !code.includes('camera_stopped')) {
          setStatusText('草稿同步失败，将在下次落笔或点击后重试')
          setError(`草稿同步失败：${e?.message || '网络或相机暂不可用'}`)
        }
      } finally {
        deskCameraNative.cleanupTempFile(tempUri)
        captureInFlightRef.current = false
      }
    },
    [stopAndEndSession]
  )

  const handleCaptureSheet = useCallback(async () => {
    const info = pairedRef.current
    if (!info || remotePausedRef.current || remoteEndedRef.current || captureInFlightRef.current) {
      return
    }
    captureInFlightRef.current = true
    setStatusText('正在拍摄 2200px 高清四点拉直整页试卷…')
    let tempUri: string | null = null
    try {
      const capRot = rotationRef.current
      if (deskCameraNative.supportsFileCapture()) {
        const captured = await deskCameraNative.captureStillFile({
          deskew: true,
          maxEdge: 2200,
          quality: 0.88,
        })
        tempUri = captured.uri
        await api.uploadDeskSheetFrameFile(info.sessionId, captured.uri, info.cameraToken, capRot)
      } else {
        const b64 = await deskCameraNative.captureStillJpeg({
          deskew: true,
          maxEdge: 2200,
          quality: 0.88,
        })
        await api.uploadDeskSheetFrame(info.sessionId, b64, info.cameraToken, capRot)
      }
      if (mountedRef.current) {
        setError(null)
        setStatusText('✓ 高清整页试卷已回传观测台，可直接点图切题')
      }
    } catch (e: any) {
      if (!mountedRef.current) return
      const code = String(e?.code || e?.message || '')
      if (e?.status === 401) {
        stopAndEndSession('伴学会话已结束，摄像头已自动关闭')
      } else if (!code.includes('camera_busy') && !code.includes('camera_stopped')) {
        setError(`整页拍摄失败：${e?.message || '请稍后重试'}`)
      }
    } finally {
      deskCameraNative.cleanupTempFile(tempUri)
      captureInFlightRef.current = false
    }
  }, [stopAndEndSession])

  const handleCapturePreview = useCallback(async () => {
    const info = pairedRef.current
    if (!info || remotePausedRef.current || remoteEndedRef.current || captureInFlightRef.current) {
      return
    }
    captureInFlightRef.current = true
    let tempUri: string | null = null
    try {
      const capRot = rotationRef.current
      if (deskCameraNative.supportsFileCapture()) {
        const captured = await deskCameraNative.captureStillFile({
          deskew: false,
          maxEdge: 1440,
          quality: 0.82,
        })
        tempUri = captured.uri
        await api.uploadDeskPreviewFrameFile(info.sessionId, captured.uri, info.cameraToken, capRot)
      } else {
        const b64 = await deskCameraNative.captureStillJpeg({
          deskew: false,
          maxEdge: 1440,
          quality: 0.82,
        })
        await api.uploadDeskPreviewFrame(info.sessionId, b64, info.cameraToken, capRot)
      }
      if (mountedRef.current) {
        setError(null)
        setStatusText('✓ 实时取景校准图已回传观测台')
      }
    } catch (e: any) {
      if (!mountedRef.current) return
      const code = String(e?.code || e?.message || '')
      if (e?.status === 401) {
        stopAndEndSession('伴学会话已结束，摄像头已自动关闭')
      } else if (!code.includes('camera_busy') && !code.includes('camera_stopped')) {
        setError(`取景图回传失败：${e?.message || '请稍后重试'}`)
      }
    } finally {
      deskCameraNative.cleanupTempFile(tempUri)
      captureInFlightRef.current = false
    }
  }, [stopAndEndSession])

  // 初始化：读取上次机位偏好 + 尝试续接活跃会话，否则启动原生 QR 扫码
  useEffect(() => {
    mountedRef.current = true
    void (async () => {
      try {
        const rawPrefs = await AsyncStorage.getItem(CAM_PREFS_KEY)
        if (rawPrefs) {
          const p = JSON.parse(rawPrefs)
          const z: ZoomPreset = p.zoom === 1.5 || p.zoom === 2 ? p.zoom : 1
          const r: RotationDeg =
            p.rotation === 90 || p.rotation === 180 || p.rotation === 270 ? p.rotation : 0
          const e = normalizeDeskExposure(p.exposure)
          rotationRef.current = r
          setZoom(z)
          setRotation(r)
          setExposure(e)
          deskCameraNative.setCameraConfig(z, r, DESK_EXPOSURE_BIAS[e])
        }
      } catch {
        /* ignore */
      }

      try {
        const rawTrusted = await AsyncStorage.getItem(TRUSTED_CAM_KEY)
        if (rawTrusted) {
          const td = JSON.parse(rawTrusted) as TrustedCameraInfo
          if (td?.deviceToken) {
            trustedRef.current = td
            setTrustedCamera(td)
          }
        }
      } catch {
        /* ignore */
      }

      try {
        const rawSess = await AsyncStorage.getItem(CAM_SESSION_KEY)
        if (rawSess) {
          const saved = JSON.parse(rawSess) as PairedInfo
          if (saved?.sessionId && saved?.cameraToken) {
            const st = await api.getDeskCameraStatus(saved.sessionId, saved.cameraToken)
            if (mountedRef.current && !st.ended) {
              await enterConnectedSession(
                saved,
                st.problem,
                st.camera_settings,
                '已自动续接观测台会话 · 原生观察中'
              )
              setRemotePaused(st.paused)
              return
            }
            await AsyncStorage.removeItem(CAM_SESSION_KEY).catch(() => {})
          }
        }
      } catch {
        await AsyncStorage.removeItem(CAM_SESSION_KEY).catch(() => {})
      }

      // 若已绑定固定灯杆机位，先尝试自动接入当前活跃会话，否则关摄像头进入灯杆待机（免爬梯扫码）
      if (mountedRef.current && trustedRef.current?.deviceToken) {
        try {
          const autoRes = await api.autoConnectDeskCamera(
            trustedRef.current.deviceToken,
            camClientKind
          )
          if (!mountedRef.current) return
          if (!autoRes.waiting) {
            await enterConnectedSession(
              {
                sessionId: autoRes.session_id,
                cameraToken: autoRes.camera_token,
                experimentMode: autoRes.experiment_mode,
              },
              autoRes.problem,
              autoRes.camera_settings,
              '✓ 固定灯杆机位已免扫码自动连入观测台'
            )
            return
          }
          deskCameraNative.stopCamera()
          deskCameraNative.setIdleTimerDisabled(true)
          setStandbyMode(true)
          setStandbyDimmed(false)
          setStatusText('灯杆机位已就绪（摄像头已关闭）· 等待观测台开启今晚伴学')
          return
        } catch (err: any) {
          if (err?.status === 401) {
            trustedRef.current = null
            setTrustedCamera(null)
            await AsyncStorage.removeItem(TRUSTED_CAM_KEY).catch(() => {})
          }
        }
      }

      if (mountedRef.current && deskCameraNative.isSupported) {
        await startNativeCamera(true)
      }
    })()

    return () => {
      mountedRef.current = false
      deskCameraNative.setIdleTimerDisabled(false)
      deskCameraNative.stopCamera()
    }
  }, [startNativeCamera, applyLocalCameraConfig, enterConnectedSession])

  // 灯杆待机 15 秒无操作自动转入纯黑 OLED 省电罩，轻触任意处唤醒
  const armStandbyDimTimer = useCallback(() => {
    if (standbyDimTimerRef.current) {
      clearTimeout(standbyDimTimerRef.current)
      standbyDimTimerRef.current = null
    }
    standbyDimTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setStandbyDimmed(true)
    }, 15000)
  }, [])

  useEffect(() => {
    if (!standbyMode || paired || !trustedCamera) {
      if (standbyDimTimerRef.current) {
        clearTimeout(standbyDimTimerRef.current)
        standbyDimTimerRef.current = null
      }
      setStandbyDimmed(false)
      return
    }
    if (!standbyDimmed) {
      armStandbyDimTimer()
    }
    return () => {
      if (standbyDimTimerRef.current) {
        clearTimeout(standbyDimTimerRef.current)
        standbyDimTimerRef.current = null
      }
    }
  }, [standbyMode, paired, trustedCamera, standbyDimmed, armStandbyDimTimer])

  // 已连接期间每 60 秒静默采样一次电量/温控（仅状态明显变化时上报，零噪声）
  useEffect(() => {
    if (!paired || remoteEnded) return
    const timer = setInterval(() => {
      if (appActiveRef.current) {
        void reportDeviceTelemetry(false)
      }
    }, 60000)
    return () => clearInterval(timer)
  }, [paired, remoteEnded, reportDeviceTelemetry])

  // 固定灯杆机位待机轮询：每 4 秒探测 iPad 是否开启新会话（期间摄像头完全关闭，零发热零隐私暴露）
  useEffect(() => {
    if (!standbyMode || paired || !trustedCamera?.deviceToken) return
    let inFlight = false
    const tokenSnapshot = trustedCamera.deviceToken
    const probe = async () => {
      if (inFlight || !mountedRef.current || pairedRef.current) return
      if (trustedRef.current?.deviceToken !== tokenSnapshot) return
      inFlight = true
      try {
        const res = await api.autoConnectDeskCamera(tokenSnapshot, camClientKind)
        if (
          !mountedRef.current ||
          pairedRef.current ||
          trustedRef.current?.deviceToken !== tokenSnapshot
        ) {
          return
        }
        if (!res.waiting) {
          await enterConnectedSession(
            {
              sessionId: res.session_id,
              cameraToken: res.camera_token,
              experimentMode: res.experiment_mode,
            },
            res.problem,
            res.camera_settings,
            '✓ 已感应到观测台开启伴学 · 免扫码自动连入'
          )
        }
      } catch (err: any) {
        if (!mountedRef.current || trustedRef.current?.deviceToken !== tokenSnapshot) return
        if (err?.status === 401) {
          setError('固定机位已在观测台解绑，请重新扫码配对')
          void clearTrustedCameraAndScan()
        } else {
          setStatusText('等待网络恢复后自动连入观测台…')
        }
      } finally {
        inFlight = false
      }
    }
    const timer = setInterval(() => {
      void probe()
    }, 4000)
    return () => clearInterval(timer)
  }, [standbyMode, paired, trustedCamera, enterConnectedSession, clearTrustedCameraAndScan])

  // 订阅原生 Vision / QR / 中断事件
  useEffect(() => {
    const unsub = deskCameraNative.subscribe((ev: DeskNativeCameraEvent) => {
      if (!mountedRef.current) return
      if (ev.type === 'qr_detected') {
        if (!pairedRef.current && ev.code) {
          setCodeInput(ev.code)
          setStatusText(`已扫到配对码 ${ev.code}，正在连接观测台…`)
          void doPair(ev.code)
        }
        return
      }
      const info = pairedRef.current
      if (!info || remotePausedRef.current || remoteEndedRef.current) return

      if (ev.type === 'hand_occluded') {
        setStatusText('Neural Engine 检测到手部遮挡 · 已冻结判断')
        void api.postDeskObservation(info.sessionId, 'hand_occluded', info.cameraToken).catch(() => {})
      } else if (ev.type === 'interrupted') {
        setStatusText('相机被来电或后台中断 · 已冻结判断')
        void api.postDeskObservation(info.sessionId, 'paper_moved', info.cameraToken).catch(() => {})
      } else if (ev.type === 'visible') {
        setStatusText('纸面清晰 · 原生观察中')
        void api.postDeskObservation(info.sessionId, 'visible', info.cameraToken).catch(() => {})
      } else if (ev.type === 'repeated_erase') {
        setStatusText('检测到局部反复擦改 · 同步草稿中')
        void api
          .postDeskObservation(info.sessionId, 'repeated_erase', info.cameraToken)
          .catch(() => {})
        void handleCaptureDraft(false)
      } else if (ev.type === 'settled_stroke') {
        const now = Date.now()
        // 自动落笔同步至少间隔 12 秒，防止高频刷帧与学生求助时的 draft_revision 撞车
        if (now - lastAutoDraftUploadTsRef.current >= 12000) {
          lastAutoDraftUploadTsRef.current = now
          void handleCaptureDraft(true)
        }
      } else if (ev.type === 'low_sharpness') {
        setStatusText('⚠️ 画面略偏糊，建议稳定灯杆或调整纸面反光')
      } else if (ev.type === 'thermal_state') {
        thermalLevelRef.current = ev.level
        void reportDeviceTelemetry(true, ev.level)
        if (ev.level === 'critical') {
          setDimScreen(true)
          setStatusText('🌡 机身偏热 · 已自动熄屏并降频至 0.2fps')
        } else if (ev.level === 'serious') {
          setStatusText('🌡 机身微热 · 已自动降频至 0.4fps 防发热')
        }
      }
    })
    return unsub
  }, [doPair, handleCaptureDraft, reportDeviceTelemetry])

  // 仅真正切入 background 时暂停原生采集并通知冻结（忽略 iOS 通知栏/控制中心触发的短暂 inactive）；切回前台恢复常亮
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      const isBg = next === 'background'
      appActiveRef.current = !isBg
      const info = pairedRef.current
      if (!info || remoteEndedRef.current) return
      if (isBg) {
        deskCameraNative.setPaused(true)
        void api.postDeskObservation(info.sessionId, 'paper_moved', info.cameraToken).catch(() => {})
      } else if (next === 'active') {
        deskCameraNative.setPaused(remotePausedRef.current)
        deskCameraNative.setIdleTimerDisabled(true)
        setFgResumeTick((t) => t + 1)
      }
    })
    return () => sub.remove()
  }, [])

  // 局域网内置 HTTP/MJPEG 高帧率直连服务：仅在实时画面开启且未暂停时启动，关闭或暂停立即停服并清空局域网地址
  useEffect(() => {
    const shouldRun = Boolean(
      paired &&
        !remoteEnded &&
        !remotePaused &&
        remoteLiveView &&
        cameraReady &&
        deskCameraNative.supportsLanPreviewServer()
    )
    if (!shouldRun) {
      deskCameraNative.stopLanPreviewServer()
      setLanDirectActive(false)
      if (lanUrlPublishedRef.current && pairedRef.current && !remoteEndedRef.current) {
        const info = pairedRef.current
        const cached = lastReportedTelemetryRef.current
        lanUrlPublishedRef.current = null
        void api
          .postDeskCameraTelemetry(
            info.sessionId,
            {
              battery_pct: cached?.batteryPct ?? null,
              charging: cached?.charging ?? false,
              thermal: (cached?.thermal as any) || 'nominal',
              lan_preview_url: '',
            },
            info.cameraToken
          )
          .catch(() => {})
      } else {
        lanUrlPublishedRef.current = null
      }
      return
    }

    let cancelled = false
    void (async () => {
      const thermal = thermalLevelRef.current
      const fps = thermal === 'critical' ? 6 : thermal === 'serious' ? 10 : 15
      const maxEdge = thermal === 'critical' ? 540 : 720
      const res = await deskCameraNative.startLanPreviewServer({
        maxEdge,
        quality: 0.62,
        fps,
      })
      if (cancelled || !mountedRef.current) return
      if (res.running && res.frameUrl) {
        setLanDirectActive(true)
        if (lanUrlPublishedRef.current !== res.frameUrl && pairedRef.current) {
          lanUrlPublishedRef.current = res.frameUrl
          const cached = lastReportedTelemetryRef.current
          void api
            .postDeskCameraTelemetry(
              pairedRef.current.sessionId,
              {
                battery_pct: cached?.batteryPct ?? null,
                charging: cached?.charging ?? false,
                thermal: (cached?.thermal as any) || 'nominal',
                lan_preview_url: res.frameUrl,
              },
              pairedRef.current.cameraToken
            )
            .catch(() => {})
        }
      } else {
        setLanDirectActive(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [paired, remoteEnded, remotePaused, remoteLiveView, cameraReady, fgResumeTick])

  // 按需侦听 WebRTC 观测台请求（仅当 HTTPS Web 观测台发起 viewer_ready 时才挂载 1×1 隐藏 WebRTC 桥，同 App MJPEG 直连零开销）
  useEffect(() => {
    if (!paired || remoteEnded || remotePaused || !remoteLiveView || !cameraReady) {
      setRtcBridgeActive(false)
      setRtcDcConnected(false)
      rtcDcConnectedRef.current = false
      return
    }
    if (rtcBridgeActive || !deskCameraNative.supportsLatestLanFrameBase64()) return
    let cancelled = false
    let timerId: ReturnType<typeof setTimeout> | null = null

    const probeRtc = async () => {
      if (cancelled) return
      const info = pairedRef.current
      if (info && appActiveRef.current && !remotePausedRef.current && !remoteEndedRef.current) {
        try {
          const sig = await api.getDeskRtcSignal(info.sessionId, 'camera', 0, info.cameraToken)
          if (!cancelled && mountedRef.current && sig.viewer_wanted && sig.live_view) {
            setRtcBridgeActive(true)
            return
          }
        } catch {
          /* ignore transient error */
        }
      }
      if (!cancelled) {
        timerId = setTimeout(() => void probeRtc(), 2200)
      }
    }

    timerId = setTimeout(() => void probeRtc(), 700)
    return () => {
      cancelled = true
      if (timerId) clearTimeout(timerId)
    }
  }, [paired, remoteEnded, remotePaused, remoteLiveView, cameraReady, rtcBridgeActive])

  // 按需实时推流：优先走零快门原生预览帧直出 + 局域网 MJPEG/WebRTC 在线时自动 5s 低频兜底（省流量防发热）
  useEffect(() => {
    if (!paired || remoteEnded || remotePaused || !remoteLiveView || !cameraReady) {
      setLastLiveRttMs(null)
      return
    }
    if (!deskCameraNative.isSupported) return
    let cancelled = false
    let consecForbidden = 0
    let timerId: ReturnType<typeof setTimeout> | null = null
    const useZeroShutter = deskCameraNative.supportsLiveFrameGrab()

    const pushOnce = async () => {
      if (cancelled) return
      const thermal = thermalLevelRef.current
      const degraded = netDegradedRef.current
      let lanViewerAlive = rtcDcConnectedRef.current
      if (!lanViewerAlive && deskCameraNative.supportsLanPreviewServer()) {
        const stats = await deskCameraNative.getLanPreviewStats()
        if (
          stats?.running &&
          (stats.activeStreams > 0 || (stats.recentViewerMs >= 0 && stats.recentViewerMs < 4500))
        ) {
          lanViewerAlive = true
        }
      }
      const baseIntervalMs = lanViewerAlive
        ? 5000
        : thermal === 'critical'
          ? 2500
          : thermal === 'serious' || degraded
            ? 1200
            : useZeroShutter
              ? 500
              : 950
      const targetEdge = thermal === 'critical' ? 480 : thermal === 'serious' || degraded ? 560 : 720
      const targetQuality = thermal === 'critical' ? 0.45 : thermal === 'serious' || degraded ? 0.5 : 0.58

      let nextDelayMs = baseIntervalMs
      const info = pairedRef.current
      const busyBlocked = !useZeroShutter && captureInFlightRef.current
      if (
        info &&
        appActiveRef.current &&
        !remotePausedRef.current &&
        !remoteEndedRef.current &&
        !busyBlocked &&
        !livePushInFlightRef.current
      ) {
        livePushInFlightRef.current = true
        const startedAt = Date.now()
        let tempUri: string | null = null
        try {
          const capRot = rotationRef.current
          if (useZeroShutter) {
            const cap = await deskCameraNative.grabLiveFrameFile({
              maxEdge: targetEdge,
              quality: targetQuality,
            })
            tempUri = cap.uri
            if (!cancelled) {
              await api.uploadDeskLiveFrameFile(info.sessionId, cap.uri, info.cameraToken, capRot)
            }
          } else if (deskCameraNative.supportsFileCapture()) {
            const cap = await deskCameraNative.captureStillFile({
              deskew: false,
              maxEdge: targetEdge,
              quality: targetQuality,
            })
            tempUri = cap.uri
            if (!cancelled) {
              await api.uploadDeskLiveFrameFile(info.sessionId, cap.uri, info.cameraToken, capRot)
            }
          } else {
            const b64 = await deskCameraNative.captureStillJpeg({
              deskew: false,
              maxEdge: targetEdge,
              quality: targetQuality,
            })
            if (!cancelled) {
              await api.uploadDeskLiveFrame(info.sessionId, b64, info.cameraToken, capRot)
            }
          }
          const rttMs = Date.now() - startedAt
          consecForbidden = 0
          if (!cancelled && mountedRef.current) {
            setLastLiveRttMs(rttMs)
          }
          nextDelayMs = lanViewerAlive
            ? 5000
            : Math.max(baseIntervalMs, Math.min(4000, Math.round(rttMs * 1.4)))
        } catch (err: any) {
          if (err?.status === 401 && !cancelled) {
            cancelled = true
            stopAndEndSession('伴学会话已结束，摄像头已自动关闭')
            return
          }
          if (err?.status === 403 && !cancelled) {
            consecForbidden += 1
            if (consecForbidden >= 3) {
              cancelled = true
              if (mountedRef.current) {
                setError('实时画面推流权限受限 (403)，请重新配对或稍后重试')
                setStatusText('实时画面推流受阻 (403)，请重新配对')
              }
              return
            }
          }
          nextDelayMs = Math.min(4000, baseIntervalMs * 2)
        } finally {
          deskCameraNative.cleanupTempFile(tempUri)
          livePushInFlightRef.current = false
        }
      }
      if (!cancelled) {
        timerId = setTimeout(() => {
          void pushOnce()
        }, nextDelayMs)
      }
    }

    void pushOnce()
    return () => {
      cancelled = true
      if (timerId) clearTimeout(timerId)
    }
  }, [paired, remoteEnded, remotePaused, remoteLiveView, cameraReady, stopAndEndSession])

  // 自适应状态同步：ETag/304 零字节空转 + 做题态 1.5s 更快拾取远程快门 + 暂停态 4s 省电防发热
  useEffect(() => {
    lastCamEtagRef.current = null
    if (!paired || remoteEnded) return
    let cancelled = false
    let timerId: ReturnType<typeof setTimeout> | null = null

    const scheduleNext = () => {
      if (cancelled) return
      const delayMs = remotePausedRef.current ? 4000 : 1500
      timerId = setTimeout(() => {
        void pollOnce()
      }, delayMs)
    }

    const pollOnce = async () => {
      if (cancelled) return
      const info = pairedRef.current
      if (!info || !appActiveRef.current || statusPollInFlightRef.current) {
        scheduleNext()
        return
      }
      statusPollInFlightRef.current = true
      const now = Date.now()
      if (!remotePausedRef.current && now - lastIdleTickTsRef.current >= 15000) {
        lastIdleTickTsRef.current = now
        void api.postDeskObservation(info.sessionId, 'idle_tick', info.cameraToken).catch(() => {})
      }
      try {
        const res = await api.pollDeskCameraStatus(
          info.sessionId,
          info.cameraToken,
          lastCamEtagRef.current
        )
        if (cancelled || !mountedRef.current) return
        consecutivePollErrorsRef.current = 0
        netDegradedRef.current = false
        setNetDegraded(false)
        if (res.notModified) {
          return
        }
        lastCamEtagRef.current = res.etag
        const st = res.data
        if (st.ended) {
          cancelled = true
          stopAndEndSession('今晚伴学已结束，摄像头已自动关闭')
          return
        }
        setRemotePaused(st.paused)
        if (st.camera_settings) {
          const cs = st.camera_settings
          const ne = normalizeDeskExposure(cs.exposure)
          const nlv = Boolean(cs.live_view)
          const nextKey = `${cs.zoom}:${cs.rotation}:${Boolean(cs.dim_screen)}:${ne}:${nlv}`
          if (nextKey !== lastRemoteSettingsKeyRef.current) {
            lastRemoteSettingsKeyRef.current = nextKey
            const nz: ZoomPreset = cs.zoom === 1.5 || cs.zoom === 2 ? cs.zoom : 1
            const nr: RotationDeg =
              cs.rotation === 90 || cs.rotation === 180 || cs.rotation === 270 ? cs.rotation : 0
            applyLocalCameraConfig(nz, nr, ne)
            setDimScreen(Boolean(cs.dim_screen))
            setRemoteLiveView(nlv)
          }
        }
        const pid = st.problem?.problem_id || null
        setProblemLabel(st.problem?.label || '')
        if (!pid && remoteProblemIdRef.current) {
          remoteProblemIdRef.current = null
          setCleanLocked(false)
          setDraftCount(0)
        } else if (pid && pid !== remoteProblemIdRef.current) {
          remoteProblemIdRef.current = pid
          setCleanLocked(Boolean(st.problem?.has_clean_frame))
          setDraftCount(st.problem?.draft_frame_count || 0)
          deskCameraNative.resetDiffState()
          setStatusText(`已切换到 ${st.problem?.label || '新题'} · 可在观测台远程拍原题`)
        }
        const cmd = st.pending_command
        if (!st.paused && cmd && !handledCmdIdsRef.current.has(cmd.id) && !captureInFlightRef.current) {
          handledCmdIdsRef.current.add(cmd.id)
          if (handledCmdIdsRef.current.size > 50) {
            const oldest = handledCmdIdsRef.current.values().next().value
            if (oldest) handledCmdIdsRef.current.delete(oldest)
          }
          lastCamEtagRef.current = null
          void api.getDeskCameraStatus(info.sessionId, info.cameraToken, cmd.id).catch(() => {})
          if (cmd.action === 'capture_clean') {
            void handleCaptureClean()
          } else if (cmd.action === 'capture_draft') {
            void handleCaptureDraft(false)
          } else if (cmd.action === 'capture_preview') {
            void handleCapturePreview()
          } else if (cmd.action === 'capture_sheet') {
            void handleCaptureSheet()
          }
        }
      } catch (err: any) {
        if (cancelled || !mountedRef.current) return
        if (err?.status === 401) {
          cancelled = true
          stopAndEndSession('伴学会话已结束，摄像头已自动关闭')
          return
        }
        consecutivePollErrorsRef.current += 1
        if (consecutivePollErrorsRef.current >= 2) {
          netDegradedRef.current = true
          setNetDegraded(true)
        }
      } finally {
        statusPollInFlightRef.current = false
        if (!cancelled) scheduleNext()
      }
    }

    scheduleNext()
    return () => {
      cancelled = true
      if (timerId) clearTimeout(timerId)
    }
  }, [
    paired,
    remoteEnded,
    applyLocalCameraConfig,
    handleCaptureClean,
    handleCaptureDraft,
    handleCapturePreview,
    handleCaptureSheet,
    stopAndEndSession,
  ])

  const cycleRotation = () => {
    const next = (((rotation + 90) % 360) as RotationDeg)
    syncLocalCameraConfigToServer(zoom, next, exposure)
  }

  const cycleExposure = () => {
    const next = nextDeskExposure(exposure)
    syncLocalCameraConfigToServer(zoom, rotation, next)
  }

  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom', 'left', 'right']}>
      <StatusBar barStyle="light-content" backgroundColor="#000" />

      {/* 纯黑 OLED 省电防发热罩（保持原生长亮与远程快门常驻） */}
      {dimScreen && paired && !remoteEnded && (
        <Pressable style={styles.dimOverlay} onPress={() => setDimScreen(false)}>
          <Text style={styles.dimTitle}>🌙 低亮省电观察中（轻点任意处唤醒）</Text>
          <Text style={styles.dimSub}>
            {statusText} · {zoom}× · {rotation}°
          </Text>
        </Pressable>
      )}

      {!paired && standbyMode && trustedCamera ? (
        standbyDimmed ? (
          <Pressable
            style={styles.dimOverlay}
            onPress={() => {
              setStandbyDimmed(false)
              armStandbyDimTimer()
            }}
          >
            <Text style={styles.dimTitle}>🌙 灯杆固定机位 · 纯黑省电待机中</Text>
            <Text style={styles.dimSub}>
              摄像头已关闭 · 等观测台开启今晚伴学将自动连入（轻触任意处显示操作）
            </Text>
          </Pressable>
        ) : (
        <View style={styles.endedWrap}>
          <Text style={{ fontSize: 44 }}>📌</Text>
          <Text style={styles.endedTitle}>灯杆固定机位 · 静默待机中</Text>
          <Text style={styles.endedSub}>
            已绑定「{trustedCamera.deviceName}」。当前后置摄像头已完全关闭，在观测台点「开始伴学」后本机将免扫码自动连入（15 秒后自动熄黑 OLED 屏省电）。
          </Text>
          {error && <Text style={styles.errText}>{error}</Text>}
          <View style={styles.endedBtns}>
            <Pressable
              onPress={() => setStandbyDimmed(true)}
              style={styles.secondaryBtn}
            >
              <Text style={styles.secondaryBtnText}>🌙 立即息屏省电</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setStandbyMode(false)
                setScanMode(deskCameraNative.isSupported)
                void startNativeCamera(true)
              }}
              style={styles.secondaryBtn}
            >
              <Text style={styles.secondaryBtnText}>临时扫码配对</Text>
            </Pressable>
            <Pressable onPress={() => void clearTrustedCameraAndScan()} style={styles.backBtn}>
              <Text style={styles.backText}>解除本机绑定</Text>
            </Pressable>
            <Pressable onPress={handleSwitchBackToObservatory} style={styles.backBtn}>
              <Text style={styles.backText}>📱 切回观测台</Text>
            </Pressable>
          </View>
        </View>
        )
      ) : !paired ? (
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.pairWrap}
        >
          <View style={styles.topBar}>
            <Pressable onPress={handleSwitchBackToObservatory} style={styles.backBtn}>
              <Text style={styles.backText}>📱 切为观测台</Text>
            </Pressable>
            <Text style={styles.topTitle}>📷 下一笔 · 摄像头模式</Text>
            <View style={{ width: 56 }} />
          </View>

          <View style={[styles.pairBody, isWideCam && styles.pairBodyWide]}>
            {NativeDeskCameraView && scanMode ? (
              <View style={[styles.scannerBox, isWideCam && styles.scannerBoxWide]}>
                <NativeDeskCameraView style={StyleSheet.absoluteFill} />
                <View
                  pointerEvents="none"
                  style={[styles.scanFrame, { width: scanFrameSize, height: scanFrameSize }]}
                >
                  <Text style={styles.scanHint}>对准观测台上的配对二维码</Text>
                </View>
              </View>
            ) : (
              <View style={styles.noCamBanner}>
                <Text style={styles.noCamText}>
                  {deskCameraNative.isSupported
                    ? '输入观测台上的 6 位配对码即可连接'
                    : '当前环境无原生相机预览，支持手动输入配对码'}
                </Text>
              </View>
            )}

            <ScrollView
              style={isWideCam ? [styles.pairFormScrollWide, { width: sidePanelWidth }] : styles.pairFormScroll}
              contentContainerStyle={styles.pairForm}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              <Text style={styles.privacyNote}>
                仅开后置主摄拍纸面，不请求麦克风，不录视频文件，免登录接入。
              </Text>
              <View style={styles.rememberRow}>
                <Text style={styles.rememberText}>📌 记住为固定灯杆机位（以后每晚免扫码自动连）</Text>
                <Switch
                  value={rememberDevice}
                  onValueChange={setRememberDevice}
                  trackColor={{ false: '#23453d', true: '#3f8c73' }}
                  thumbColor="#daf1ce"
                />
              </View>
              {error && <Text style={styles.errText}>{error}</Text>}
              <View style={styles.codeRow}>
                <TextInput
                  value={codeInput}
                  onChangeText={(t) => setCodeInput(t.toUpperCase())}
                  placeholder="输入 6 位配对码"
                  placeholderTextColor="#5c8274"
                  autoCapitalize="characters"
                  autoCorrect={false}
                  maxLength={8}
                  style={styles.codeInput}
                />
                <Pressable
                  disabled={busy || codeInput.trim().length < 4}
                  onPress={() => void doPair(codeInput)}
                  style={[
                    styles.pairBtn,
                    (busy || codeInput.trim().length < 4) && { opacity: 0.45 },
                  ]}
                >
                  {busy ? (
                    <ActivityIndicator color="#11392e" />
                  ) : (
                    <Text style={styles.pairBtnText}>配对</Text>
                  )}
                </Pressable>
              </View>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      ) : remoteEnded ? (
        <View style={styles.endedWrap}>
          <Text style={{ fontSize: 44 }}>🌙</Text>
          <Text style={styles.endedTitle}>今晚伴学已结束</Text>
          <Text style={styles.endedSub}>
            原生后置摄像头已自动关闭，所有内存纸面帧已清空。
          </Text>
          <View style={styles.endedBtns}>
            <Pressable
              onPress={() => {
                setPaired(null)
                pairedRef.current = null
                setRemoteEnded(false)
                setCodeInput('')
                setScanMode(deskCameraNative.isSupported)
                void startNativeCamera(true)
              }}
              style={styles.secondaryBtn}
            >
              <Text style={styles.secondaryBtnText}>重新扫码配对</Text>
            </Pressable>
            <Pressable onPress={() => navigation.goBack()} style={styles.backBtn}>
              <Text style={styles.backText}>返回首页</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <View style={[styles.liveWrap, isWideCam && styles.liveWrapWide]}>
          <View style={styles.previewArea}>
            {NativeDeskCameraView ? (
              <NativeDeskCameraView style={StyleSheet.absoluteFill} />
            ) : (
              <View style={styles.previewFallback}>
                <Text style={styles.dimSub}>原生相机预览不可用</Text>
              </View>
            )}
            <View pointerEvents="none" style={styles.guideFrame}>
              <View style={styles.guideTop}>
                <Text style={styles.guideBadge}>
                  上方：题干区 ({zoom}× · {rotation}°)
                </Text>
                {problemLabel ? <Text style={styles.guideBadge}>{problemLabel}</Text> : null}
              </View>
              <View style={styles.guideBottom}>
                <Text style={styles.guideBadge}>
                  下方：草稿区 · 已同步 {draftCount} 帧{remotePaused ? ' · 已暂停' : ''}
                </Text>
              </View>
            </View>
          </View>

          <ScrollView
            style={[
              styles.controls,
              isWideCam && [styles.controlsWide, { width: sidePanelWidth }],
            ]}
            contentContainerStyle={styles.controlsInner}
            showsVerticalScrollIndicator={false}
          >
            <View style={styles.statusRow}>
              <Text style={styles.statusText} numberOfLines={2}>
                {remotePaused
                  ? '⏸ 观测台已暂停，停止采集'
                  : netDegraded
                    ? '📡 网络波动，正在自动重连…'
                    : statusText}
              </Text>
              <Pressable
                onPress={() => setDimScreen(true)}
                style={({ pressed }) => [styles.smallChip, pressed && { opacity: 0.72 }]}
              >
                <Text style={styles.smallChipText}>
                  {lowBatteryWarn ? '🔋 熄屏省电' : '🌙 低亮省电'}
                </Text>
              </Pressable>
            </View>

            <View style={styles.tuneRow}>
              <View style={styles.zoomGroup}>
                <Text style={styles.tuneLabel}>硬件变焦:</Text>
                {([1, 1.5, 2] as ZoomPreset[]).map((z) => (
                  <Pressable
                    key={z}
                    onPress={() => syncLocalCameraConfigToServer(z, rotation, exposure)}
                    style={[styles.zoomBtn, zoom === z && styles.zoomBtnActive]}
                  >
                    <Text style={[styles.zoomBtnText, zoom === z && styles.zoomBtnTextActive]}>
                      {z}×
                    </Text>
                  </Pressable>
                ))}
              </View>
              <Pressable onPress={cycleRotation} style={styles.smallChip}>
                <Text style={styles.smallChipText}>🔄 {rotation}°</Text>
              </Pressable>
              <Pressable onPress={cycleExposure} style={styles.smallChip}>
                <Text style={styles.smallChipText}>{DESK_EXPOSURE_LABELS[exposure]}</Text>
              </Pressable>
              {remoteLiveView && (
                <View style={styles.smallChip}>
                  <Text style={styles.smallChipText}>
                    {rtcDcConnected
                      ? '⚡ WebRTC 局域网直连'
                      : lanDirectActive
                        ? '⚡ 局域网 MJPEG 15fps'
                        : `● 实时流${lastLiveRttMs !== null ? ` · ${lastLiveRttMs}ms` : '推送中'}`}
                  </Text>
                </View>
              )}
              {!trustedCamera && (
                <Pressable onPress={() => void handleBindCurrentCamera()} style={styles.smallChip}>
                  <Text style={styles.smallChipText}>📌 设为固定机位</Text>
                </Pressable>
              )}
              <Pressable onPress={handleSwitchBackToObservatory} style={styles.smallChip}>
                <Text style={styles.smallChipText}>📱 切回观测台</Text>
              </Pressable>
            </View>

            {error && <Text style={styles.errText}>{error}</Text>}

            {!cameraReady && deskCameraNative.isSupported && (
              <Pressable
                onPress={() => void startNativeCamera(false)}
                style={styles.retryCamBtn}
              >
                <Text style={styles.retryCamBtnText}>🔄 重新启动原生相机</Text>
              </Pressable>
            )}

            <View style={[styles.actionRow, isWideCam && styles.actionRowWide]}>
              <Pressable
                disabled={busy || !cameraReady || remotePaused}
                onPress={() => void handleCaptureClean()}
                style={({ pressed }) => [
                  styles.primaryAction,
                  isWideCam && styles.actionWide,
                  (busy || !cameraReady || remotePaused) && { opacity: 0.45 },
                  pressed && { opacity: 0.78, transform: [{ scale: 0.985 }] },
                ]}
              >
                <Text style={styles.primaryActionText}>
                  {cleanLocked ? '📸 重拍原题' : '📸 定格原题 (T0)'}
                </Text>
              </Pressable>
              <Pressable
                disabled={!cameraReady || remotePaused}
                onPress={() => void handleCaptureDraft(true)}
                style={({ pressed }) => [
                  styles.secondaryAction,
                  isWideCam && styles.actionWide,
                  (!cameraReady || remotePaused) && { opacity: 0.45 },
                  pressed && { opacity: 0.78, transform: [{ scale: 0.985 }] },
                ]}
              >
                <Text style={styles.secondaryActionText}>📝 同步草稿</Text>
              </Pressable>
            </View>
          </ScrollView>
        </View>
      )}
      {paired && !remoteEnded && !remotePaused && remoteLiveView && cameraReady && rtcBridgeActive && (
        <DeskWebRtcCameraBridge
          sessionId={paired.sessionId}
          cameraToken={paired.cameraToken}
          onConnectedChange={(connected) => {
            rtcDcConnectedRef.current = connected
            setRtcDcConnected(connected)
          }}
          onIdle={() => {
            rtcDcConnectedRef.current = false
            setRtcDcConnected(false)
            setRtcBridgeActive(false)
          }}
        />
      )}
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  dimOverlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 50,
    backgroundColor: 'rgba(0,0,0,0.97)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 10,
  },
  dimTitle: { color: '#7fa897', fontSize: 15, fontWeight: '600' },
  dimSub: { color: '#56786b', fontSize: 12, textAlign: 'center' },
  pairWrap: { flex: 1, backgroundColor: '#0c1f1b' },
  pairBody: { flex: 1 },
  pairBodyWide: { flexDirection: 'row', gap: 12, paddingRight: 12, paddingBottom: 12 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  backBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#29564b',
  },
  backText: { color: '#cbe4d8', fontSize: 13 },
  topTitle: { color: '#eef4ec', fontSize: 16, fontWeight: '700' },
  scannerBox: {
    flex: 1,
    minHeight: 120,
    marginHorizontal: 16,
    borderRadius: 24,
    overflow: 'hidden',
    backgroundColor: '#000',
    justifyContent: 'center',
    alignItems: 'center',
  },
  scannerBoxWide: {
    marginRight: 0,
  },
  scanFrame: {
    width: 220,
    height: 220,
    borderRadius: 24,
    borderWidth: 2,
    borderColor: '#a7e8b8',
    justifyContent: 'flex-end',
    alignItems: 'center',
    paddingBottom: 14,
  },
  scanHint: {
    color: '#e5f7ea',
    fontSize: 12,
    backgroundColor: 'rgba(0,0,0,0.55)',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
  },
  noCamBanner: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  noCamText: { color: '#9ab9ac', fontSize: 14, textAlign: 'center' },
  pairFormScroll: { flexGrow: 0 },
  pairFormScrollWide: { flexGrow: 0, flexShrink: 0 },
  pairForm: { padding: 18, gap: 12 },
  privacyNote: { color: '#92b4a6', fontSize: 12, textAlign: 'center', lineHeight: 18 },
  errText: { color: '#fda4af', fontSize: 12, textAlign: 'center' },
  codeRow: { flexDirection: 'row', gap: 10 },
  codeInput: {
    flex: 1,
    height: 50,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#2d5b50',
    backgroundColor: '#0e2520',
    color: '#daf1ce',
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: 4,
    textAlign: 'center',
  },
  pairBtn: {
    width: 92,
    height: 50,
    borderRadius: 16,
    backgroundColor: '#daf1ce',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pairBtnText: { color: '#11392e', fontSize: 15, fontWeight: '700' },
  endedWrap: {
    flex: 1,
    backgroundColor: '#0c1f1b',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
    gap: 14,
  },
  endedTitle: { color: '#eef4ec', fontSize: 20, fontWeight: '700' },
  endedSub: { color: '#95b5a7', fontSize: 13, textAlign: 'center', lineHeight: 20 },
  endedBtns: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 12, marginTop: 8 },
  secondaryBtn: {
    paddingHorizontal: 18,
    paddingVertical: 11,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#2f6155',
    backgroundColor: '#153730',
  },
  secondaryBtnText: { color: '#d8eee3', fontSize: 13, fontWeight: '600' },
  liveWrap: { flex: 1 },
  liveWrapWide: { flexDirection: 'row' },
  previewArea: { flex: 1, minHeight: 160, backgroundColor: '#000', overflow: 'hidden' },
  previewFallback: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  guideFrame: {
    ...StyleSheet.absoluteFillObject,
    margin: 14,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: 'rgba(134,239,172,0.4)',
    justifyContent: 'space-between',
    padding: 10,
  },
  guideTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  guideBottom: { flexDirection: 'row', justifyContent: 'flex-start' },
  guideBadge: {
    color: '#e6f9ec',
    fontSize: 11,
    backgroundColor: 'rgba(0,0,0,0.55)',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    overflow: 'hidden',
  },
  controls: {
    flexGrow: 0,
    backgroundColor: '#0e201c',
    borderTopWidth: 1,
    borderTopColor: '#1f423a',
  },
  controlsWide: {
    flexGrow: 0,
    flexShrink: 0,
    borderTopWidth: 0,
    borderLeftWidth: 1,
    borderLeftColor: '#1f423a',
  },
  controlsInner: {
    padding: 14,
    gap: 10,
  },
  statusRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  statusText: { flex: 1, color: '#a8c5b8', fontSize: 12 },
  tuneRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  zoomGroup: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  tuneLabel: { color: '#88ab9c', fontSize: 12 },
  zoomBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#285046',
    backgroundColor: '#132f29',
  },
  zoomBtnActive: { backgroundColor: '#daf1ce', borderColor: '#daf1ce' },
  zoomBtnText: { color: '#bfd9cd', fontSize: 12, fontWeight: '600' },
  zoomBtnTextActive: { color: '#11392e' },
  smallChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#2c5a4f',
    backgroundColor: '#132f29',
  },
  smallChipText: { color: '#cfe7da', fontSize: 12 },
  actionRow: { flexDirection: 'row', gap: 10 },
  actionRowWide: { flexDirection: 'column' },
  actionWide: { flex: 0, width: '100%' },
  primaryAction: {
    flex: 1,
    height: 48,
    borderRadius: 16,
    backgroundColor: '#daf1ce',
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryActionText: { color: '#11392e', fontSize: 14, fontWeight: '700' },
  secondaryAction: {
    flex: 1,
    height: 48,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#32685b',
    backgroundColor: '#163b33',
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryActionText: { color: '#e7f3ec', fontSize: 14, fontWeight: '600' },
  retryCamBtn: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#b45309',
    backgroundColor: 'rgba(120,53,15,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  retryCamBtnText: { color: '#fde68a', fontSize: 13, fontWeight: '700' },
  rememberRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingVertical: 4,
  },
  rememberText: { color: '#c7e4d6', fontSize: 12, flex: 1 },
})
