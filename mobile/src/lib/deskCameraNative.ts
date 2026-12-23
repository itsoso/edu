import {
  NativeEventEmitter,
  NativeModules,
  Platform,
  requireNativeComponent,
  ViewProps,
} from 'react-native'

export type DeskNativeCameraEvent =
  | { type: 'qr_detected'; code: string }
  | { type: 'hand_occluded' }
  | { type: 'visible' }
  | { type: 'interrupted' }
  | { type: 'settled_stroke' }
  | { type: 'repeated_erase' }
  | { type: 'low_sharpness' }
  | { type: 'thermal_state'; level: 'nominal' | 'fair' | 'serious' | 'critical' }

export type CapturedStillFile = {
  uri: string
  bytes: number
}

export type DeskDeviceTelemetry = {
  batteryPct: number | null
  charging: boolean
  thermal: 'nominal' | 'fair' | 'serious' | 'critical'
}

type NativeCameraModuleType = {
  setIdleTimerDisabled: (disabled: boolean) => void
  startCamera: (options: { scanQr?: boolean }) => Promise<boolean>
  stopCamera: () => void
  setQrScanEnabled: (enabled: boolean) => void
  setPaused: (paused: boolean) => void
  resetDiffState: () => void
  setCameraConfig: (config: { zoom?: number; rotation?: number; exposureBias?: number }) => void
  captureStillJpeg: (options: {
    deskew?: boolean
    maxEdge?: number
    quality?: number
  }) => Promise<string>
  captureStillFile?: (options: {
    deskew?: boolean
    maxEdge?: number
    quality?: number
  }) => Promise<CapturedStillFile>
  grabLiveFrameFile?: (options: {
    maxEdge?: number
    quality?: number
  }) => Promise<CapturedStillFile>
  cleanupTempFile?: (uri: string) => void
  getDeviceTelemetry?: () => Promise<DeskDeviceTelemetry>
  saveBase64TempFile?: (b64: string, filename: string) => Promise<CapturedStillFile>
}

const isNativeDeskPlatform = Platform.OS === 'ios' || Platform.OS === 'android'

const rawModule: NativeCameraModuleType | undefined =
  isNativeDeskPlatform ? NativeModules.EduDeskCameraModule : undefined

const emitter = rawModule ? new NativeEventEmitter(rawModule as any) : null

export const NativeDeskCameraView =
  isNativeDeskPlatform && rawModule
    ? requireNativeComponent<ViewProps>('EduDeskCameraView')
    : null

export const deskCameraNative = {
  isSupported: Boolean(rawModule),

  setIdleTimerDisabled(disabled: boolean): void {
    try {
      rawModule?.setIdleTimerDisabled(disabled)
    } catch {
      /* ignore on unsupported platforms */
    }
  },

  async startCamera(scanQr = false): Promise<boolean> {
    if (!rawModule) throw new Error('native_camera_unavailable')
    return rawModule.startCamera({ scanQr })
  },

  stopCamera(): void {
    try {
      rawModule?.stopCamera()
    } catch {
      /* ignore */
    }
  },

  setQrScanEnabled(enabled: boolean): void {
    try {
      rawModule?.setQrScanEnabled(enabled)
    } catch {
      /* ignore */
    }
  },

  setPaused(paused: boolean): void {
    try {
      rawModule?.setPaused(paused)
    } catch {
      /* ignore */
    }
  },

  resetDiffState(): void {
    try {
      rawModule?.resetDiffState()
    } catch {
      /* ignore */
    }
  },

  setCameraConfig(zoom: number, rotation: number, exposureBias?: number): void {
    try {
      const payload: { zoom: number; rotation: number; exposureBias?: number } = { zoom, rotation }
      if (typeof exposureBias === 'number' && Number.isFinite(exposureBias)) {
        payload.exposureBias = exposureBias
      }
      rawModule?.setCameraConfig(payload)
    } catch {
      /* ignore */
    }
  },

  async captureStillJpeg(opts?: {
    deskew?: boolean
    maxEdge?: number
    quality?: number
  }): Promise<string> {
    if (!rawModule) throw new Error('native_camera_unavailable')
    return rawModule.captureStillJpeg({
      deskew: opts?.deskew ?? true,
      maxEdge: opts?.maxEdge ?? 1600,
      quality: opts?.quality ?? 0.84,
    })
  },

  supportsFileCapture(): boolean {
    return typeof rawModule?.captureStillFile === 'function'
  },

  async captureStillFile(opts?: {
    deskew?: boolean
    maxEdge?: number
    quality?: number
  }): Promise<CapturedStillFile> {
    if (!rawModule?.captureStillFile) throw new Error('native_file_capture_unavailable')
    return rawModule.captureStillFile({
      deskew: opts?.deskew ?? true,
      maxEdge: opts?.maxEdge ?? 1600,
      quality: opts?.quality ?? 0.84,
    })
  },

  supportsLiveFrameGrab(): boolean {
    return typeof rawModule?.grabLiveFrameFile === 'function'
  },

  async grabLiveFrameFile(opts?: {
    maxEdge?: number
    quality?: number
  }): Promise<CapturedStillFile> {
    if (!rawModule?.grabLiveFrameFile) throw new Error('native_live_grab_unavailable')
    return rawModule.grabLiveFrameFile({
      maxEdge: opts?.maxEdge ?? 720,
      quality: opts?.quality ?? 0.58,
    })
  },

  cleanupTempFile(uri?: string | null): void {
    if (!uri) return
    try {
      rawModule?.cleanupTempFile?.(uri)
    } catch {
      /* ignore */
    }
  },

  async getDeviceTelemetry(): Promise<DeskDeviceTelemetry | null> {
    if (typeof rawModule?.getDeviceTelemetry !== 'function') return null
    try {
      return await rawModule.getDeviceTelemetry()
    } catch {
      return null
    }
  },

  supportsSaveTempFile(): boolean {
    return typeof rawModule?.saveBase64TempFile === 'function'
  },

  async saveBase64TempFile(b64: string, filename: string): Promise<CapturedStillFile> {
    if (typeof rawModule?.saveBase64TempFile !== 'function') {
      throw new Error('native_temp_file_unavailable')
    }
    return rawModule.saveBase64TempFile(b64, filename)
  },

  subscribe(listener: (ev: DeskNativeCameraEvent) => void): () => void {
    if (!emitter) return () => {}
    const sub = emitter.addListener('EduDeskCameraEvent', listener)
    return () => sub.remove()
  },
}
