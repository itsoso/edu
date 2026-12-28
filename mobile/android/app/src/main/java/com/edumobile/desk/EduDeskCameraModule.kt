package com.edumobile.desk

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule

class EduDeskCameraModule(private val reactCtx: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactCtx) {

  private var listenerCount = 0

  override fun getName(): String = "EduDeskCameraModule"

  private fun sendEvent(payload: WritableMap) {
    if (listenerCount <= 0 || !reactCtx.hasActiveReactInstance()) return
    try {
      reactCtx
        .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        .emit("EduDeskCameraEvent", payload)
    } catch (_: Exception) {
    }
  }

  @ReactMethod
  fun addListener(eventName: String) {
    listenerCount += 1
    EduDeskCameraCoordinator.eventSink = { payload -> sendEvent(payload) }
  }

  @ReactMethod
  fun removeListeners(count: Int) {
    listenerCount = (listenerCount - count).coerceAtLeast(0)
    if (listenerCount == 0) {
      EduDeskCameraCoordinator.eventSink = null
    }
  }

  override fun invalidate() {
    listenerCount = 0
    EduDeskCameraCoordinator.eventSink = null
    EduDeskCameraCoordinator.stopCamera(reactCtx.applicationContext)
    super.invalidate()
  }

  @ReactMethod
  fun setIdleTimerDisabled(disabled: Boolean) {
    EduDeskCameraCoordinator.setIdleTimerDisabled(currentActivity, disabled)
  }

  @ReactMethod
  fun startCamera(options: ReadableMap?, promise: Promise) {
    val scanQr = options?.hasKey("scanQr") == true && options.getBoolean("scanQr")
    EduDeskCameraCoordinator.startCamera(
      activity = currentActivity,
      appContext = reactCtx.applicationContext,
      scanQr = scanQr
    ) { ok, errCode ->
      if (ok) {
        promise.resolve(true)
      } else {
        promise.reject(errCode ?: "camera_start_failed", "Failed to start Android desk camera")
      }
    }
  }

  @ReactMethod
  fun stopCamera() {
    EduDeskCameraCoordinator.stopCamera(reactCtx.applicationContext)
  }

  @ReactMethod
  fun setQrScanEnabled(enabled: Boolean) {
    EduDeskCameraCoordinator.setQrScanEnabled(enabled)
  }

  @ReactMethod
  fun setPaused(paused: Boolean) {
    EduDeskCameraCoordinator.setPaused(paused)
  }

  @ReactMethod
  fun resetDiffState() {
    EduDeskCameraCoordinator.resetDiffState()
  }

  @ReactMethod
  fun setCameraConfig(config: ReadableMap?) {
    val zoom = if (config?.hasKey("zoom") == true) config.getDouble("zoom") else 1.0
    val rotation = if (config?.hasKey("rotation") == true) config.getInt("rotation") else 0
    val exposureBias = if (config?.hasKey("exposureBias") == true) config.getDouble("exposureBias") else null
    EduDeskCameraCoordinator.setCameraConfig(zoom, rotation, exposureBias)
  }

  @ReactMethod
  fun captureStillJpeg(options: ReadableMap?, promise: Promise) {
    val deskew = if (options?.hasKey("deskew") == true) options.getBoolean("deskew") else true
    val maxEdge = if (options?.hasKey("maxEdge") == true) options.getInt("maxEdge") else 1600
    val quality = if (options?.hasKey("quality") == true) options.getDouble("quality") else 0.84
    EduDeskCameraCoordinator.captureStill(
      appContext = reactCtx.applicationContext,
      deskew = deskew,
      maxEdge = maxEdge,
      quality = quality,
      returnFile = false,
      onSuccess = { _, b64, _ -> promise.resolve(b64 ?: "") },
      onError = { code, msg -> promise.reject(code, msg) }
    )
  }

  @ReactMethod
  fun captureStillFile(options: ReadableMap?, promise: Promise) {
    val deskew = if (options?.hasKey("deskew") == true) options.getBoolean("deskew") else true
    val maxEdge = if (options?.hasKey("maxEdge") == true) options.getInt("maxEdge") else 1600
    val quality = if (options?.hasKey("quality") == true) options.getDouble("quality") else 0.84
    EduDeskCameraCoordinator.captureStill(
      appContext = reactCtx.applicationContext,
      deskew = deskew,
      maxEdge = maxEdge,
      quality = quality,
      returnFile = true,
      onSuccess = { uri, _, bytes ->
        val res = Arguments.createMap().apply {
          putString("uri", uri ?: "")
          putInt("bytes", bytes)
        }
        promise.resolve(res)
      },
      onError = { code, msg -> promise.reject(code, msg) }
    )
  }

  @ReactMethod
  fun grabLiveFrameFile(options: ReadableMap?, promise: Promise) {
    val maxEdge = if (options?.hasKey("maxEdge") == true) options.getInt("maxEdge") else 720
    val quality = if (options?.hasKey("quality") == true) options.getDouble("quality") else 0.58
    EduDeskCameraCoordinator.grabLiveFrameFile(
      appContext = reactCtx.applicationContext,
      maxEdge = maxEdge,
      quality = quality,
      onSuccess = { uri, bytes ->
        val res = Arguments.createMap().apply {
          putString("uri", uri)
          putInt("bytes", bytes)
        }
        promise.resolve(res)
      },
      onError = { code, msg -> promise.reject(code, msg) }
    )
  }

  @ReactMethod
  fun startLanPreviewServer(options: ReadableMap?, promise: Promise) {
    val maxEdge = if (options?.hasKey("maxEdge") == true) options.getInt("maxEdge") else 720
    val quality = if (options?.hasKey("quality") == true) options.getDouble("quality") else 0.62
    val fps = if (options?.hasKey("fps") == true) options.getDouble("fps") else 15.0
    Thread {
      try {
        promise.resolve(EduDeskCameraCoordinator.startLanPreviewServer(maxEdge, quality, fps))
      } catch (e: Exception) {
        promise.reject("lan_server_error", e.message ?: "Failed to start LAN preview server")
      }
    }.start()
  }

  @ReactMethod
  fun stopLanPreviewServer() {
    EduDeskCameraCoordinator.stopLanPreviewServer()
  }

  @ReactMethod
  fun getLanPreviewStats(promise: Promise) {
    try {
      promise.resolve(EduDeskCameraCoordinator.getLanPreviewStats())
    } catch (e: Exception) {
      promise.reject("lan_stats_error", e.message ?: "Failed to read LAN stats")
    }
  }

  @ReactMethod
  fun getLatestLanFrameBase64(options: ReadableMap?, promise: Promise) {
    val sinceSeq = if (options?.hasKey("sinceSeq") == true) options.getDouble("sinceSeq").toLong() else 0L
    val maxEdge = if (options?.hasKey("maxEdge") == true) options.getInt("maxEdge") else 720
    val quality = if (options?.hasKey("quality") == true) options.getDouble("quality") else 0.60
    try {
      promise.resolve(EduDeskCameraCoordinator.getLatestLanFrameBase64(sinceSeq, maxEdge, quality))
    } catch (e: Exception) {
      promise.reject("lan_frame_error", e.message ?: "Failed to fetch latest LAN frame")
    }
  }

  @ReactMethod
  fun cleanupTempFile(uri: String?) {
    EduDeskCameraCoordinator.cleanupTempFileUri(reactCtx.applicationContext, uri)
  }

  @ReactMethod
  fun getDeviceTelemetry(promise: Promise) {
    try {
      promise.resolve(EduDeskCameraCoordinator.getDeviceTelemetry(reactCtx.applicationContext))
    } catch (e: Exception) {
      promise.reject("telemetry_error", e.message)
    }
  }

  @ReactMethod
  fun saveBase64TempFile(b64: String, filename: String, promise: Promise) {
    Thread {
      try {
        val (uri, bytes) = EduDeskCameraCoordinator.saveBase64TempFile(
          reactCtx.applicationContext,
          b64,
          filename
        )
        val res = Arguments.createMap().apply {
          putString("uri", uri)
          putInt("bytes", bytes)
        }
        promise.resolve(res)
      } catch (e: Exception) {
        promise.reject("save_temp_failed", e.message ?: "Failed to save temporary file")
      }
    }.start()
  }
}
