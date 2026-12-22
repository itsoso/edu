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

type NativeCameraModuleType = {
  setIdleTimerDisabled: (disabled: boolean) => void
  startCamera: (options: { scanQr?: boolean }) => Promise<boolean>
  stopCamera: () => void
  setQrScanEnabled: (enabled: boolean) => void
  setPaused: (paused: boolean) => void
  resetDiffState: () => void
  setCameraConfig: (config: { zoom?: number; rotation?: number }) => void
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
  cleanupTempFile?: (uri: string) => void
}

const rawModule: NativeCameraModuleType | undefined =
  Platform.OS === 'ios' ? NativeModules.EduDeskCameraModule : undefined

const emitter = rawModule ? new NativeEventEmitter(rawModule as any) : null

export const NativeDeskCameraView =
  Platform.OS === 'ios' && rawModule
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

  setCameraConfig(zoom: number, rotation: number): void {
    try {
      rawModule?.setCameraConfig({ zoom, rotation })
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

  cleanupTempFile(uri?: string | null): void {
    if (!uri) return
    try {
      rawModule?.cleanupTempFile?.(uri)
    } catch {
      /* ignore */
    }
  },

  subscribe(listener: (ev: DeskNativeCameraEvent) => void): () => void {
    if (!emitter) return () => {}
    const sub = emitter.addListener('EduDeskCameraEvent', listener)
    return () => sub.remove()
  },
}
