package com.edumobile.desk

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.YuvImage
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Base64
import android.view.WindowManager
import androidx.annotation.OptIn
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.FocusMeteringAction
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.SurfaceOrientedMeteringPointFactory
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.exifinterface.media.ExifInterface
import androidx.lifecycle.LifecycleOwner
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.PermissionAwareActivity
import com.facebook.react.modules.core.PermissionListener
import com.google.mlkit.vision.barcode.BarcodeScanner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import java.util.regex.Pattern
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.roundToLong

object EduDeskCameraCoordinator {
  private const val REQ_CAMERA_PERMISSION = 41021

  private val mainHandler = Handler(Looper.getMainLooper())
  private val analysisExecutor: ExecutorService = Executors.newSingleThreadExecutor()
  private val processingExecutor: ExecutorService = Executors.newSingleThreadExecutor()
  private val lanEncodeExecutor: ExecutorService = Executors.newSingleThreadExecutor()
  private val lanAcceptExecutor: ExecutorService = Executors.newSingleThreadExecutor()
  private val lanClientPool: ExecutorService = Executors.newFixedThreadPool(6)

  private val previewViews = CopyOnWriteArraySet<PreviewView>()
  private val atomicQrScan = AtomicBoolean(false)
  private val atomicPaused = AtomicBoolean(false)
  private val atomicRunning = AtomicBoolean(false)
  private val qrBusy = AtomicBoolean(false)

  // Built-in LAN HTTP/MJPEG direct server + shared WebRTC DataChannel frame buffer
  private val lanLock = Object()
  private val lanServerActive = AtomicBoolean(false)
  private val lanEncodeBusy = AtomicBoolean(false)
  private val lanLatestSeq = AtomicLong(0L)
  private val lanLastEncodeMs = AtomicLong(0L)
  private val lanLastViewerMs = AtomicLong(0L)
  private val lanRtcFeedLastMs = AtomicLong(0L)
  private val lanActiveStreams = AtomicInteger(0)
  private val lanFramesServed = AtomicLong(0L)
  @Volatile private var lanTargetMaxEdge: Int = 720
  @Volatile private var lanTargetQuality: Int = 62
  @Volatile private var lanMinIntervalMs: Long = 65L
  private var lanServerSocket: ServerSocket? = null
  private var lanToken: String? = null
  private var lanLocalIp: String? = null
  private var lanPort: Int = 0
  private var lanLatestJpeg: ByteArray? = null
  private var lanLatestWidth: Int = 0
  private var lanLatestHeight: Int = 0

  @Volatile var eventSink: ((WritableMap) -> Unit)? = null

  @Volatile private var requestedZoom: Float = 1.0f
  @Volatile private var rotationDeg: Int = 0
  @Volatile private var requestedExposureBias: Float = -0.25f

  private data class LiveFrameRequest(
    val appContext: Context,
    val maxEdge: Int,
    val quality: Int,
    val onSuccess: (uri: String, bytes: Int) -> Unit,
    val onError: (code: String, msg: String) -> Unit
  )

  private val pendingLiveRequest = AtomicReference<LiveFrameRequest?>(null)
  private var thermalListenerRef: Any? = null
  private var thermalPowerManager: PowerManager? = null

  private var cameraProvider: ProcessCameraProvider? = null
  private var boundCamera: Camera? = null
  private var previewUseCase: Preview? = null
  private var imageCaptureUseCase: ImageCapture? = null
  private var imageAnalysisUseCase: ImageAnalysis? = null

  private val barcodeScanner: BarcodeScanner by lazy {
    val opts = BarcodeScannerOptions.Builder()
      .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
      .build()
    BarcodeScanning.getClient(opts)
  }

  // Analysis-thread-only frame diff state
  private var lastSampleMs: Long = 0L
  private var lastQrEmitMs: Long = 0L
  private var prevGrid: IntArray? = null
  private var writingActive: Boolean = false
  private var lastMotionMs: Long = 0L
  private var handOccluded: Boolean = false
  private val cellHits = HashMap<Int, ArrayList<Long>>()
  private var lastRepeatEmitMs: Long = 0L

  private val pairCodePattern = Pattern.compile("[A-Z2-9]{6}")

  fun setIdleTimerDisabled(activity: Activity?, disabled: Boolean) {
    val act = activity ?: return
    mainHandler.post {
      if (disabled) {
        act.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      } else {
        act.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      }
    }
  }

  fun registerPreviewView(view: PreviewView) {
    previewViews.add(view)
    mainHandler.post {
      view.rotation = rotationDeg.toFloat()
      previewUseCase?.setSurfaceProvider(view.surfaceProvider)
    }
  }

  fun unregisterPreviewView(view: PreviewView) {
    previewViews.remove(view)
  }

  private fun emit(builder: (WritableMap) -> Unit) {
    val sink = eventSink ?: return
    val map = Arguments.createMap()
    builder(map)
    sink(map)
  }

  fun startCamera(
    activity: Activity?,
    appContext: Context,
    scanQr: Boolean,
    onResult: (Boolean, String?) -> Unit
  ) {
    val hasPerm = ContextCompat.checkSelfPermission(
      appContext,
      Manifest.permission.CAMERA
    ) == PackageManager.PERMISSION_GRANTED

    if (hasPerm) {
      bindCameraOnMain(activity, appContext, scanQr, onResult)
      return
    }

    val permActivity = activity as? PermissionAwareActivity
    if (permActivity == null) {
      onResult(false, "camera_permission_denied")
      return
    }

    mainHandler.post {
      permActivity.requestPermissions(
        arrayOf(Manifest.permission.CAMERA),
        REQ_CAMERA_PERMISSION,
        PermissionListener { requestCode, _, grantResults ->
          if (requestCode != REQ_CAMERA_PERMISSION) return@PermissionListener false
          val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
          if (granted) {
            bindCameraOnMain(activity, appContext, scanQr, onResult)
          } else {
            onResult(false, "camera_permission_denied")
          }
          true
        }
      )
    }
  }

  private fun bindCameraOnMain(
    activity: Activity?,
    appContext: Context,
    scanQr: Boolean,
    onResult: (Boolean, String?) -> Unit
  ) {
    sweepTempFrames(appContext, removeAll = false)
    val lifecycleOwner = activity as? LifecycleOwner
    if (lifecycleOwner == null) {
      onResult(false, "activity_unavailable")
      return
    }
    atomicQrScan.set(scanQr)
    atomicPaused.set(false)
    resetDiffState()

    val providerFuture = ProcessCameraProvider.getInstance(appContext)
    providerFuture.addListener({
      try {
        val provider = providerFuture.get()
        cameraProvider = provider

        val preview = Preview.Builder().build()
        val capture = ImageCapture.Builder()
          .setCaptureMode(ImageCapture.CAPTURE_MODE_MINIMIZE_LATENCY)
          .build()
        val analysis = ImageAnalysis.Builder()
          .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
          .build()
        analysis.setAnalyzer(analysisExecutor) { imageProxy ->
          processAnalysisFrame(imageProxy)
        }

        provider.unbindAll()
        val selector = if (provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)) {
          CameraSelector.DEFAULT_BACK_CAMERA
        } else {
          CameraSelector.DEFAULT_FRONT_CAMERA
        }
        val cam = provider.bindToLifecycle(lifecycleOwner, selector, preview, capture, analysis)

        previewUseCase = preview
        imageCaptureUseCase = capture
        imageAnalysisUseCase = analysis
        boundCamera = cam
        atomicRunning.set(true)

        for (pv in previewViews) {
          pv.rotation = rotationDeg.toFloat()
          preview.setSurfaceProvider(pv.surfaceProvider)
        }
        applyZoomAndExposureLocked()
        refocusCenterLocked()
        registerThermalListener(appContext)
        onResult(true, null)
      } catch (e: Exception) {
        atomicRunning.set(false)
        onResult(false, e.message ?: "camera_start_failed")
      }
    }, ContextCompat.getMainExecutor(appContext))
  }

  fun stopCamera(appContext: Context) {
    atomicQrScan.set(false)
    atomicPaused.set(true)
    atomicRunning.set(false)
    stopLanPreviewServer()
    pendingLiveRequest.getAndSet(null)?.onError?.invoke("camera_stopped", "Camera stopped")
    unregisterThermalListener()
    resetDiffState()
    sweepTempFrames(appContext, removeAll = true)
    mainHandler.post {
      try {
        cameraProvider?.unbindAll()
      } catch (_: Exception) {
      }
      boundCamera = null
      previewUseCase = null
      imageCaptureUseCase = null
      imageAnalysisUseCase = null
    }
  }

  fun setQrScanEnabled(enabled: Boolean) {
    atomicQrScan.set(enabled)
  }

  fun setPaused(paused: Boolean) {
    atomicPaused.set(paused)
    if (paused) {
      stopLanPreviewServer()
      resetDiffState()
    }
  }

  private fun isRfc1918IPv4(addr: Inet4Address): Boolean {
    val bytes = addr.address
    if (bytes.size != 4) return false
    val b0 = bytes[0].toInt() and 0xFF
    val b1 = bytes[1].toInt() and 0xFF
    return b0 == 10 || (b0 == 172 && b1 in 16..31) || (b0 == 192 && b1 == 168)
  }

  private fun detectLocalWifiIPv4(): String? {
    var preferred: String? = null
    var fallback: String? = null
    try {
      val ifaces = NetworkInterface.getNetworkInterfaces() ?: return null
      while (ifaces.hasMoreElements()) {
        val iface = ifaces.nextElement()
        if (!iface.isUp || iface.isLoopback) continue
        val name = (iface.name ?: "").lowercase()
        val addrs = iface.inetAddresses
        while (addrs.hasMoreElements()) {
          val a = addrs.nextElement()
          if (a !is Inet4Address || !isRfc1918IPv4(a)) continue
          val ip = a.hostAddress ?: continue
          if (name.startsWith("wlan") || name.startsWith("eth") || name.startsWith("ap")) {
            preferred = ip
            break
          } else if (fallback == null) {
            fallback = ip
          }
        }
        if (preferred != null) break
      }
    } catch (_: Exception) {
    }
    return preferred ?: fallback
  }

  private fun generateHexToken(): String {
    val bytes = ByteArray(16)
    SecureRandom().nextBytes(bytes)
    val sb = StringBuilder(32)
    for (b in bytes) {
      sb.append(String.format("%02x", b.toInt() and 0xFF))
    }
    return sb.toString()
  }

  private fun constantTimeEquals(a: String?, b: String?): Boolean {
    if (a.isNullOrEmpty() || b.isNullOrEmpty()) return false
    return MessageDigest.isEqual(a.toByteArray(Charsets.UTF_8), b.toByteArray(Charsets.UTF_8))
  }

  fun startLanPreviewServer(maxEdge: Int, quality: Double, fps: Double): WritableMap {
    lanTargetMaxEdge = max(320, min(1280, if (maxEdge > 0) maxEdge else 720))
    lanTargetQuality = ((if (quality > 0) quality else 0.62) * 100.0).roundToInt().coerceIn(38, 88)
    val clampedFps = (if (fps > 0) fps else 15.0).coerceIn(4.0, 24.0)
    lanMinIntervalMs = (1000.0 / clampedFps).roundToLong().coerceAtLeast(40L)

    val ip = detectLocalWifiIPv4()
    if (ip == null) {
      stopLanPreviewServer()
      return Arguments.createMap().apply {
        putBoolean("running", false)
        putString("reason", "no_lan_ip")
      }
    }

    synchronized(lanLock) {
      if (lanServerActive.get() && lanServerSocket != null && !lanServerSocket!!.isClosed &&
        lanLocalIp == ip && lanPort > 0 && !lanToken.isNullOrEmpty()
      ) {
        val tok = lanToken!!
        val port = lanPort
        lanLastViewerMs.set(System.currentTimeMillis())
        return Arguments.createMap().apply {
          putBoolean("running", true)
          putString("ip", ip)
          putInt("port", port)
          putString("frameUrl", "http://$ip:$port/frame.jpg?token=$tok")
          putString("mjpegUrl", "http://$ip:$port/stream.mjpeg?token=$tok")
        }
      }
    }

    stopLanPreviewServer()

    val serverSock = try {
      ServerSocket(0).apply { reuseAddress = true }
    } catch (_: Exception) {
      return Arguments.createMap().apply {
        putBoolean("running", false)
        putString("reason", "bind_failed")
      }
    }
    val port = serverSock.localPort
    val token = generateHexToken()
    synchronized(lanLock) {
      lanServerSocket = serverSock
      lanPort = port
      lanLocalIp = ip
      lanToken = token
      lanLatestJpeg = null
      lanLatestWidth = 0
      lanLatestHeight = 0
      lanLatestSeq.set(0L)
      lanFramesServed.set(0L)
      lanLastViewerMs.set(System.currentTimeMillis())
      lanServerActive.set(true)
    }

    lanAcceptExecutor.execute {
      while (lanServerActive.get() && !serverSock.isClosed) {
        val client = try {
          serverSock.accept()
        } catch (_: Exception) {
          break
        }
        if (!lanServerActive.get()) {
          try {
            client.close()
          } catch (_: Exception) {
          }
          break
        }
        lanClientPool.execute { handleLanClientSocket(client, token) }
      }
    }

    return Arguments.createMap().apply {
      putBoolean("running", true)
      putString("ip", ip)
      putInt("port", port)
      putString("frameUrl", "http://$ip:$port/frame.jpg?token=$token")
      putString("mjpegUrl", "http://$ip:$port/stream.mjpeg?token=$token")
    }
  }

  fun stopLanPreviewServer() {
    lanServerActive.set(false)
    lanRtcFeedLastMs.set(0L)
    val sockToClose: ServerSocket?
    synchronized(lanLock) {
      sockToClose = lanServerSocket
      lanServerSocket = null
      lanPort = 0
      lanLocalIp = null
      lanToken = null
      lanLatestJpeg = null
      lanLatestWidth = 0
      lanLatestHeight = 0
      lanLatestSeq.set(0L)
      lanLock.notifyAll()
    }
    try {
      sockToClose?.close()
    } catch (_: Exception) {
    }
  }

  fun getLanPreviewStats(): WritableMap {
    val running = lanServerActive.get()
    val lastViewer = lanLastViewerMs.get()
    val recentMs = if (lastViewer > 0L) max(0L, System.currentTimeMillis() - lastViewer).toInt() else -1
    var frameUrl = ""
    var mjpegUrl = ""
    synchronized(lanLock) {
      if (running && !lanLocalIp.isNullOrEmpty() && lanPort > 0 && !lanToken.isNullOrEmpty()) {
        frameUrl = "http://$lanLocalIp:$lanPort/frame.jpg?token=$lanToken"
        mjpegUrl = "http://$lanLocalIp:$lanPort/stream.mjpeg?token=$lanToken"
      }
    }
    return Arguments.createMap().apply {
      putBoolean("running", running)
      putInt("activeStreams", lanActiveStreams.get())
      putDouble("framesServed", lanFramesServed.get().toDouble())
      putInt("recentViewerMs", recentMs)
      putString("frameUrl", frameUrl)
      putString("mjpegUrl", mjpegUrl)
    }
  }

  fun getLatestLanFrameBase64(sinceSeq: Long, maxEdge: Int, quality: Double): WritableMap {
    if (atomicPaused.get() || !atomicRunning.get()) {
      return Arguments.createMap().apply {
        putBoolean("unchanged", true)
        putDouble("seq", 0.0)
      }
    }
    if (maxEdge > 0) lanTargetMaxEdge = max(320, min(1280, maxEdge))
    if (quality > 0) lanTargetQuality = (quality * 100.0).roundToInt().coerceIn(38, 88)
    val now = System.currentTimeMillis()
    lanLastViewerMs.set(now)
    lanRtcFeedLastMs.set(now)

    var jpg: ByteArray? = null
    var curSeq: Long
    var w = 0
    var h = 0
    synchronized(lanLock) {
      curSeq = lanLatestSeq.get()
      if (curSeq > 0L && curSeq != sinceSeq) {
        jpg = lanLatestJpeg
        w = lanLatestWidth
        h = lanLatestHeight
      }
    }
    val bytes = jpg
    if (bytes == null || bytes.isEmpty() || curSeq == 0L || curSeq == sinceSeq) {
      return Arguments.createMap().apply {
        putBoolean("unchanged", true)
        putDouble("seq", curSeq.toDouble())
      }
    }
    val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
    return Arguments.createMap().apply {
      putBoolean("unchanged", false)
      putDouble("seq", curSeq.toDouble())
      putInt("width", w)
      putInt("height", h)
      putInt("bytes", bytes.size)
      putString("base64", b64)
    }
  }

  private fun handleLanClientSocket(socket: Socket, expectedToken: String) {
    try {
      socket.tcpNoDelay = true
      socket.soTimeout = 2000
      val inp = BufferedInputStream(socket.getInputStream())
      val out = socket.getOutputStream()

      val headerBuf = ByteArray(4096)
      var total = 0
      while (total < headerBuf.size) {
        val n = inp.read(headerBuf, total, headerBuf.size - total)
        if (n <= 0) break
        total += n
        if (total >= 4 && String(headerBuf, 0, total, Charsets.ISO_8859_1).contains("\r\n\r\n")) {
          break
        }
      }
      if (total == 0) return

      val reqStr = String(headerBuf, 0, total, Charsets.ISO_8859_1)
      val firstLine = reqStr.substringBefore("\r\n")
      val parts = firstLine.split(' ')
      if (parts.size < 2) return
      val method = parts[0]
      val rawTarget = parts[1]

      if (method == "OPTIONS") {
        out.write(
          ("HTTP/1.1 204 No Content\r\n" +
            "Access-Control-Allow-Origin: *\r\n" +
            "Access-Control-Allow-Methods: GET, OPTIONS\r\n" +
            "Connection: close\r\n\r\n").toByteArray(Charsets.ISO_8859_1)
        )
        out.flush()
        return
      }
      if (method != "GET") {
        out.write("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
        out.flush()
        return
      }

      val parsed = Uri.parse("http://local$rawTarget")
      val path = parsed.path ?: "/"
      val token = parsed.getQueryParameter("token")
      if (!constantTimeEquals(token, expectedToken)) {
        out.write(
          ("HTTP/1.1 403 Forbidden\r\n" +
            "Access-Control-Allow-Origin: *\r\n" +
            "Connection: close\r\n\r\nforbidden").toByteArray(Charsets.ISO_8859_1)
        )
        out.flush()
        return
      }

      lanLastViewerMs.set(System.currentTimeMillis())

      if (path == "/frame.jpg") {
        var jpg: ByteArray?
        synchronized(lanLock) {
          if (lanLatestJpeg == null && lanServerActive.get() && !atomicPaused.get()) {
            try {
              lanLock.wait(650L)
            } catch (_: InterruptedException) {
            }
          }
          jpg = lanLatestJpeg
        }
        val data = jpg
        if (data == null || data.isEmpty() || !lanServerActive.get() || atomicPaused.get()) {
          out.write(
            ("HTTP/1.1 503 Service Unavailable\r\n" +
              "Cache-Control: no-store\r\n" +
              "Access-Control-Allow-Origin: *\r\n" +
              "Connection: close\r\n\r\n").toByteArray(Charsets.ISO_8859_1)
          )
          out.flush()
          return
        }
        val hdr = "HTTP/1.1 200 OK\r\n" +
          "Content-Type: image/jpeg\r\n" +
          "Content-Length: ${data.size}\r\n" +
          "Cache-Control: no-store, max-age=0\r\n" +
          "Access-Control-Allow-Origin: *\r\n" +
          "Connection: close\r\n\r\n"
        out.write(hdr.toByteArray(Charsets.ISO_8859_1))
        out.write(data)
        out.flush()
        lanFramesServed.incrementAndGet()
        return
      }

      if (path == "/stream.mjpeg" || path == "/stream.mjpg") {
        if (lanActiveStreams.incrementAndGet() > 4) {
          lanActiveStreams.decrementAndGet()
          out.write(
            ("HTTP/1.1 503 Service Unavailable\r\n" +
              "Access-Control-Allow-Origin: *\r\n" +
              "Connection: close\r\n\r\ntoo many viewers").toByteArray(Charsets.ISO_8859_1)
          )
          out.flush()
          return
        }
        try {
          val streamHdr = "HTTP/1.1 200 OK\r\n" +
            "Content-Type: multipart/x-mixed-replace; boundary=eduframe\r\n" +
            "Cache-Control: no-store, no-cache, must-revalidate, max-age=0\r\n" +
            "Pragma: no-cache\r\n" +
            "Access-Control-Allow-Origin: *\r\n" +
            "Connection: close\r\n\r\n"
          out.write(streamHdr.toByteArray(Charsets.ISO_8859_1))
          out.flush()

          var lastSeq = 0L
          while (lanServerActive.get() && !atomicPaused.get()) {
            lanLastViewerMs.set(System.currentTimeMillis())
            var jpg: ByteArray? = null
            var curSeq: Long
            synchronized(lanLock) {
              if (lanLatestSeq.get() == lastSeq && lanServerActive.get() && !atomicPaused.get()) {
                try {
                  lanLock.wait(500L)
                } catch (_: InterruptedException) {
                }
              }
              curSeq = lanLatestSeq.get()
              if (curSeq != lastSeq) {
                jpg = lanLatestJpeg
              }
            }
            if (!lanServerActive.get() || atomicPaused.get()) break
            val data = jpg
            if (data == null || data.isEmpty() || curSeq == lastSeq) continue
            val partHdr = "--eduframe\r\n" +
              "Content-Type: image/jpeg\r\n" +
              "Content-Length: ${data.size}\r\n\r\n"
            out.write(partHdr.toByteArray(Charsets.ISO_8859_1))
            out.write(data)
            out.write("\r\n".toByteArray(Charsets.ISO_8859_1))
            out.flush()
            lastSeq = curSeq
            lanFramesServed.incrementAndGet()
          }
        } finally {
          lanActiveStreams.decrementAndGet()
        }
        return
      }

      out.write(
        ("HTTP/1.1 404 Not Found\r\n" +
          "Access-Control-Allow-Origin: *\r\n" +
          "Connection: close\r\n\r\nnot found").toByteArray(Charsets.ISO_8859_1)
      )
      out.flush()
    } catch (_: Exception) {
    } finally {
      try {
        socket.close()
      } catch (_: Exception) {
      }
    }
  }

  fun resetDiffState() {
    analysisExecutor.execute {
      prevGrid = null
      writingActive = false
      lastMotionMs = 0L
      handOccluded = false
      cellHits.clear()
    }
  }

  fun setCameraConfig(zoom: Double, rotation: Int, exposureBias: Double?) {
    val normRot = ((rotation % 360) + 360) % 360
    val clampedZoom = zoom.toFloat().coerceIn(1.0f, 3.0f)
    val changed = abs(clampedZoom - requestedZoom) > 0.01f ||
      normRot != rotationDeg ||
      (exposureBias != null && abs(exposureBias.toFloat() - requestedExposureBias) > 0.02f)

    requestedZoom = clampedZoom
    rotationDeg = normRot
    if (exposureBias != null) {
      requestedExposureBias = exposureBias.toFloat().coerceIn(-1.5f, 1.5f)
    }
    if (changed) {
      resetDiffState()
    }
    mainHandler.post {
      for (pv in previewViews) {
        pv.rotation = normRot.toFloat()
      }
      applyZoomAndExposureLocked()
      if (changed) {
        refocusCenterLocked()
      }
    }
  }

  private fun refocusCenterLocked() {
    val cam = boundCamera ?: return
    try {
      val factory = SurfaceOrientedMeteringPointFactory(1f, 1f)
      val centerPt = factory.createPoint(0.5f, 0.5f)
      val action = FocusMeteringAction.Builder(
        centerPt,
        FocusMeteringAction.FLAG_AF or FocusMeteringAction.FLAG_AE
      ).setAutoCancelDuration(4, TimeUnit.SECONDS).build()
      cam.cameraControl.startFocusAndMetering(action)
    } catch (_: Exception) {
    }
  }

  private fun registerThermalListener(appContext: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
    if (thermalListenerRef != null) return
    try {
      val pm = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
      val listener = PowerManager.OnThermalStatusChangedListener { status ->
        val level = when (status) {
          PowerManager.THERMAL_STATUS_LIGHT -> "fair"
          PowerManager.THERMAL_STATUS_MODERATE, PowerManager.THERMAL_STATUS_SEVERE -> "serious"
          PowerManager.THERMAL_STATUS_CRITICAL,
          PowerManager.THERMAL_STATUS_EMERGENCY,
          PowerManager.THERMAL_STATUS_SHUTDOWN -> "critical"
          else -> "nominal"
        }
        emit { m ->
          m.putString("type", "thermal_state")
          m.putString("level", level)
        }
      }
      pm.addThermalStatusListener(ContextCompat.getMainExecutor(appContext), listener)
      thermalPowerManager = pm
      thermalListenerRef = listener
    } catch (_: Exception) {
    }
  }

  private fun unregisterThermalListener() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
    val listener = thermalListenerRef as? PowerManager.OnThermalStatusChangedListener
    val pm = thermalPowerManager
    thermalListenerRef = null
    thermalPowerManager = null
    if (listener != null && pm != null) {
      try {
        pm.removeThermalStatusListener(listener)
      } catch (_: Exception) {
      }
    }
  }

  fun grabLiveFrameFile(
    appContext: Context,
    maxEdge: Int,
    quality: Double,
    onSuccess: (uri: String, bytes: Int) -> Unit,
    onError: (code: String, msg: String) -> Unit
  ) {
    if (!atomicRunning.get() || atomicPaused.get()) {
      onError("camera_not_running", "Camera is not active")
      return
    }
    val req = LiveFrameRequest(
      appContext = appContext,
      maxEdge = max(240, min(1280, maxEdge)),
      quality = (quality * 100.0).roundToInt().coerceIn(35, 90),
      onSuccess = onSuccess,
      onError = onError
    )
    if (!pendingLiveRequest.compareAndSet(null, req)) {
      onError("live_busy", "Live frame grab already in progress")
      return
    }
    mainHandler.postDelayed({
      if (pendingLiveRequest.compareAndSet(req, null)) {
        req.onError("live_timeout", "No live analysis frame received")
      }
    }, 1500L)
  }

  private fun yuv420ToNv21(imageProxy: ImageProxy): ByteArray? {
    if (imageProxy.planes.size < 3) return null
    val w = imageProxy.width
    val h = imageProxy.height
    if (w < 2 || h < 2) return null
    val nv21 = ByteArray(w * h + ((w + 1) / 2) * ((h + 1) / 2) * 2)

    val yPlane = imageProxy.planes[0]
    val yBuf = yPlane.buffer.duplicate()
    val yLimit = yBuf.limit()
    val yRowStride = yPlane.rowStride
    val yPixStride = yPlane.pixelStride
    var pos = 0
    for (row in 0 until h) {
      val rowStart = row * yRowStride
      if (yPixStride == 1 && rowStart + w <= yLimit) {
        yBuf.position(rowStart)
        yBuf.get(nv21, pos, w)
        pos += w
      } else {
        for (col in 0 until w) {
          val idx = rowStart + col * yPixStride
          nv21[pos++] = if (idx in 0 until yLimit) yBuf.get(idx) else 0
        }
      }
    }

    val uPlane = imageProxy.planes[1]
    val vPlane = imageProxy.planes[2]
    val uBuf = uPlane.buffer.duplicate()
    val vBuf = vPlane.buffer.duplicate()
    val uLimit = uBuf.limit()
    val vLimit = vBuf.limit()
    val uRowStride = uPlane.rowStride
    val vRowStride = vPlane.rowStride
    val uPixStride = uPlane.pixelStride
    val vPixStride = vPlane.pixelStride
    val halfH = h / 2
    val halfW = w / 2
    for (row in 0 until halfH) {
      val uRowStart = row * uRowStride
      val vRowStart = row * vRowStride
      for (col in 0 until halfW) {
        val vIdx = vRowStart + col * vPixStride
        val uIdx = uRowStart + col * uPixStride
        nv21[pos++] = if (vIdx in 0 until vLimit) vBuf.get(vIdx) else 128.toByte()
        nv21[pos++] = if (uIdx in 0 until uLimit) uBuf.get(uIdx) else 128.toByte()
      }
    }
    return nv21
  }

  private fun encodeNv21ToJpegTriple(
    nv21: ByteArray,
    srcW: Int,
    srcH: Int,
    sensorRotDeg: Int,
    maxEdge: Int,
    quality: Int
  ): Triple<ByteArray, Int, Int> {
    val rawOut = ByteArrayOutputStream()
    val yuv = YuvImage(nv21, ImageFormat.NV21, srcW, srcH, null)
    yuv.compressToJpeg(Rect(0, 0, srcW, srcH), 80, rawOut)
    val rawBytes = rawOut.toByteArray()

    var sample = 1
    val srcMax = max(srcW, srcH)
    while (srcMax / (sample * 2) >= maxEdge) {
      sample *= 2
    }
    val opts = BitmapFactory.Options().apply { inSampleSize = sample }
    var bmp = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, opts)
      ?: throw IllegalStateException("Decode live frame failed")

    val totalRot = (sensorRotDeg + rotationDeg) % 360
    val longEdge = max(bmp.width, bmp.height)
    val scale = if (longEdge > maxEdge) maxEdge.toFloat() / longEdge.toFloat() else 1.0f
    if (totalRot != 0 || scale < 0.999f) {
      val m = Matrix().apply {
        if (scale < 0.999f) postScale(scale, scale)
        if (totalRot != 0) postRotate(totalRot.toFloat())
      }
      val transformed = Bitmap.createBitmap(bmp, 0, 0, bmp.width, bmp.height, m, true)
      if (transformed !== bmp) {
        bmp.recycle()
        bmp = transformed
      }
    }
    val outW = bmp.width
    val outH = bmp.height
    val finalOut = ByteArrayOutputStream()
    bmp.compress(Bitmap.CompressFormat.JPEG, quality, finalOut)
    bmp.recycle()
    return Triple(finalOut.toByteArray(), outW, outH)
  }

  private fun encodeLiveNv21ToFile(
    nv21: ByteArray,
    srcW: Int,
    srcH: Int,
    sensorRotDeg: Int,
    req: LiveFrameRequest
  ) {
    try {
      val (jpg, _, _) = encodeNv21ToJpegTriple(nv21, srcW, srcH, sensorRotDeg, req.maxEdge, req.quality)
      val outFile = File(req.appContext.cacheDir, "edu_desk_live_${UUID.randomUUID().toString().take(8)}.jpg")
      FileOutputStream(outFile).use { it.write(jpg) }
      req.onSuccess("file://${outFile.absolutePath}", jpg.size)
    } catch (e: Exception) {
      req.onError("live_encode_failed", e.message ?: "Live frame encode failed")
    }
  }

  private fun applyZoomAndExposureLocked() {
    val cam = boundCamera ?: return
    try {
      val zs = cam.cameraInfo.zoomState.value
      val minZ = zs?.minZoomRatio ?: 1.0f
      val maxZ = min(4.0f, zs?.maxZoomRatio ?: 3.0f)
      cam.cameraControl.setZoomRatio(requestedZoom.coerceIn(minZ, maxZ))
    } catch (_: Exception) {
    }
    try {
      val expState = cam.cameraInfo.exposureState
      if (expState.isExposureCompensationSupported) {
        val step = expState.exposureCompensationStep.toFloat()
        if (step > 0.001f) {
          val range = expState.exposureCompensationRange
          val idx = (requestedExposureBias / step).roundToInt().coerceIn(range.lower, range.upper)
          cam.cameraControl.setExposureCompensationIndex(idx)
        }
      }
    } catch (_: Exception) {
    }
  }

  @OptIn(ExperimentalGetImage::class)
  private fun processAnalysisFrame(imageProxy: ImageProxy) {
    val nowMs = System.currentTimeMillis()
    if (!atomicRunning.get()) {
      imageProxy.close()
      return
    }

    // 1. QR scan mode (ML Kit on-device barcode scanner)
    if (atomicQrScan.get()) {
      if (nowMs - lastQrEmitMs < 1100L || !qrBusy.compareAndSet(false, true)) {
        imageProxy.close()
        return
      }
      val mediaImg = imageProxy.image
      if (mediaImg == null) {
        qrBusy.set(false)
        imageProxy.close()
        return
      }
      val input = InputImage.fromMediaImage(mediaImg, imageProxy.imageInfo.rotationDegrees)
      barcodeScanner.process(input)
        .addOnSuccessListener { barcodes ->
          for (bc in barcodes) {
            val raw = bc.rawValue ?: continue
            val code = extractPairCode(raw)
            if (code != null) {
              lastQrEmitMs = System.currentTimeMillis()
              emit { m ->
                m.putString("type", "qr_detected")
                m.putString("code", code)
              }
              break
            }
          }
        }
        .addOnCompleteListener {
          qrBusy.set(false)
          imageProxy.close()
        }
      return
    }

    // 1.5. Zero-shutter live frame grab (bypasses ImageCapture shutter & 1fps motion throttle)
    if (!atomicPaused.get()) {
      val liveReq = pendingLiveRequest.getAndSet(null)
      if (liveReq != null) {
        val nv21 = try {
          yuv420ToNv21(imageProxy)
        } catch (_: Exception) {
          null
        }
        val w = imageProxy.width
        val h = imageProxy.height
        val sRot = imageProxy.imageInfo.rotationDegrees
        if (nv21 != null) {
          processingExecutor.execute {
            encodeLiveNv21ToFile(nv21, w, h, sRot, liveReq)
          }
        } else {
          liveReq.onError("live_invalid_frame", "YUV buffer unavailable")
        }
      }

      // 1.6. High-FPS LAN MJPEG + WebRTC DataChannel shared zero-double-encode feed
      val lanWanted = lanServerActive.get() || (nowMs - lanRtcFeedLastMs.get() < 4000L)
      if (lanWanted) {
        val viewerRecent = lanActiveStreams.get() > 0 ||
          (nowMs - lanLastViewerMs.get() < 8000L) ||
          lanLatestSeq.get() == 0L
        if (viewerRecent &&
          (nowMs - lanLastEncodeMs.get() >= lanMinIntervalMs) &&
          lanEncodeBusy.compareAndSet(false, true)
        ) {
          val lanNv21 = try {
            yuv420ToNv21(imageProxy)
          } catch (_: Exception) {
            null
          }
          if (lanNv21 != null) {
            lanLastEncodeMs.set(nowMs)
            val w = imageProxy.width
            val h = imageProxy.height
            val sRot = imageProxy.imageInfo.rotationDegrees
            val edge = lanTargetMaxEdge
            val q = lanTargetQuality
            lanEncodeExecutor.execute {
              try {
                if (atomicPaused.get()) return@execute
                val (jpg, outW, outH) = encodeNv21ToJpegTriple(lanNv21, w, h, sRot, edge, q)
                if (jpg.isNotEmpty() && !atomicPaused.get()) {
                  synchronized(lanLock) {
                    lanLatestJpeg = jpg
                    lanLatestWidth = outW
                    lanLatestHeight = outH
                    lanLatestSeq.incrementAndGet()
                    lanLock.notifyAll()
                  }
                }
              } catch (_: Exception) {
              } finally {
                lanEncodeBusy.set(false)
              }
            }
          } else {
            lanEncodeBusy.set(false)
          }
        }
      }
    }

    // 2. Active observation mode: 1fps lightweight Y-plane 48x36 luma diff
    if (atomicPaused.get() || nowMs - lastSampleMs < 950L) {
      imageProxy.close()
      return
    }
    lastSampleMs = nowMs

    try {
      val yPlane = imageProxy.planes.firstOrNull() ?: return
      val buf = yPlane.buffer
      val rowStride = yPlane.rowStride
      val pixelStride = yPlane.pixelStride
      val width = imageProxy.width
      val height = imageProxy.height
      if (width < 48 || height < 36) return

      val gridW = 48
      val gridH = 36
      val grid = IntArray(gridW * gridH)
      val limit = buf.limit()
      for (gy in 0 until gridH) {
        val py = (gy * height) / gridH
        val rowOffset = py * rowStride
        for (gx in 0 until gridW) {
          val px = (gx * width) / gridW
          val idx = rowOffset + px * pixelStride
          grid[gy * gridW + gx] = if (idx in 0 until limit) (buf.get(idx).toInt() and 0xFF) else 0
        }
      }

      val prev = prevGrid
      prevGrid = grid
      if (prev == null) return

      var totalDiff = 0L
      var changedPx = 0
      val cellDiffs = IntArray(24) // 6x4 cells
      for (i in grid.indices) {
        val d = abs(prev[i] - grid[i])
        totalDiff += d
        if (d >= 16) changedPx++
        val gx = i % gridW
        val gy = i / gridW
        val cellIdx = (gy / 9).coerceAtMost(3) * 6 + (gx / 8).coerceAtMost(5)
        cellDiffs[cellIdx] += d
      }

      val meanDiff = totalDiff.toDouble() / grid.size.toDouble()
      val changedRatio = changedPx.toDouble() / grid.size.toDouble()

      if (changedRatio >= 0.42) {
        if (!handOccluded) {
          handOccluded = true
          emit { m -> m.putString("type", "hand_occluded") }
        }
        lastMotionMs = nowMs
        return
      }

      if (handOccluded && meanDiff < 6.0) {
        handOccluded = false
        emit { m -> m.putString("type", "visible") }
      }

      if (meanDiff >= 6.0) {
        writingActive = true
        lastMotionMs = nowMs
        var bestCell = 0
        var bestSum = 0
        for (c in cellDiffs.indices) {
          if (cellDiffs[c] > bestSum) {
            bestSum = cellDiffs[c]
            bestCell = c
          }
        }
        if (bestSum / 72.0 >= 9.0) {
          val list = cellHits.getOrPut(bestCell) { ArrayList() }
          list.add(nowMs)
          val cutoff = nowMs - 45_000L
          while (list.isNotEmpty() && list[0] < cutoff) {
            list.removeAt(0)
          }
          if (list.size >= 4 && nowMs - lastRepeatEmitMs >= 20_000L) {
            lastRepeatEmitMs = nowMs
            emit { m -> m.putString("type", "repeated_erase") }
          }
        }
      } else if (writingActive && nowMs - lastMotionMs >= 2_000L) {
        writingActive = false
        emit { m -> m.putString("type", "settled_stroke") }
      }
    } catch (_: Exception) {
    } finally {
      imageProxy.close()
    }
  }

  private fun extractPairCode(raw: String): String? {
    val trimmed = raw.trim()
    val queryIdx = trimmed.indexOf("code=")
    if (queryIdx >= 0) {
      val sub = trimmed.substring(queryIdx + 5).uppercase()
      val m = pairCodePattern.matcher(sub)
      if (m.find()) return m.group()
    }
    val upper = trimmed.uppercase().replace(Regex("[^A-Z0-9]"), "")
    if (upper.length == 6) return upper
    val m = pairCodePattern.matcher(trimmed.uppercase())
    return if (m.find()) m.group() else null
  }

  fun captureStill(
    appContext: Context,
    deskew: Boolean,
    maxEdge: Int,
    quality: Double,
    returnFile: Boolean,
    onSuccess: (uri: String?, b64: String?, bytes: Int) -> Unit,
    onError: (code: String, msg: String) -> Unit
  ) {
    val capture = imageCaptureUseCase
    if (capture == null || !atomicRunning.get()) {
      onError("camera_not_running", "Camera is not running")
      return
    }
    val rawFile = File(appContext.cacheDir, "edu_desk_raw_${UUID.randomUUID().toString().take(8)}.jpg")
    val outOpts = ImageCapture.OutputFileOptions.Builder(rawFile).build()
    capture.takePicture(
      outOpts,
      processingExecutor,
      object : ImageCapture.OnImageSavedCallback {
        override fun onImageSaved(outputFileResults: ImageCapture.OutputFileResults) {
          try {
            val jpegBytes = processCapturedFile(
              rawFile = rawFile,
              extraRotationDeg = rotationDeg,
              maxEdge = max(320, min(2400, maxEdge)),
              quality = (quality * 100.0).roundToInt().coerceIn(35, 95),
              pencilBoost = deskew
            )
            if (returnFile) {
              val outFile = File(appContext.cacheDir, "edu_desk_${UUID.randomUUID().toString().take(8)}.jpg")
              FileOutputStream(outFile).use { it.write(jpegBytes) }
              onSuccess("file://${outFile.absolutePath}", null, jpegBytes.size)
            } else {
              val b64 = Base64.encodeToString(jpegBytes, Base64.NO_WRAP)
              onSuccess(null, b64, jpegBytes.size)
            }
          } catch (e: Exception) {
            onError("capture_process_failed", e.message ?: "Failed to process captured frame")
          } finally {
            rawFile.delete()
          }
        }

        override fun onError(exception: ImageCaptureException) {
          rawFile.delete()
          onError("capture_failed", exception.message ?: "CameraX capture error")
        }
      }
    )
  }

  private fun processCapturedFile(
    rawFile: File,
    extraRotationDeg: Int,
    maxEdge: Int,
    quality: Int,
    pencilBoost: Boolean
  ): ByteArray {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(rawFile.absolutePath, bounds)
    var sample = 1
    val srcMax = max(bounds.outWidth, bounds.outHeight)
    while (srcMax > 0 && srcMax / (sample * 2) >= maxEdge) {
      sample *= 2
    }
    val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sample }
    var bmp = BitmapFactory.decodeFile(rawFile.absolutePath, decodeOpts)
      ?: throw IllegalStateException("Unable to decode captured JPEG")

    val exifRot = try {
      when (ExifInterface(rawFile.absolutePath).getAttributeInt(
        ExifInterface.TAG_ORIENTATION,
        ExifInterface.ORIENTATION_NORMAL
      )) {
        ExifInterface.ORIENTATION_ROTATE_90 -> 90
        ExifInterface.ORIENTATION_ROTATE_180 -> 180
        ExifInterface.ORIENTATION_ROTATE_270 -> 270
        else -> 0
      }
    } catch (_: Exception) {
      0
    }

    val totalRot = (exifRot + extraRotationDeg) % 360
    val longEdge = max(bmp.width, bmp.height)
    val scale = if (longEdge > maxEdge) maxEdge.toFloat() / longEdge.toFloat() else 1.0f

    if (totalRot != 0 || scale < 0.999f) {
      val matrix = Matrix().apply {
        if (scale < 0.999f) postScale(scale, scale)
        if (totalRot != 0) postRotate(totalRot.toFloat())
      }
      val transformed = Bitmap.createBitmap(bmp, 0, 0, bmp.width, bmp.height, matrix, true)
      if (transformed !== bmp) {
        bmp.recycle()
        bmp = transformed
      }
    }

    if (pencilBoost) {
      val boosted = Bitmap.createBitmap(bmp.width, bmp.height, Bitmap.Config.ARGB_8888)
      val canvas = Canvas(boosted)
      val contrast = 1.12f
      val translate = (-0.5f * contrast + 0.5f) * 255f
      val cm = ColorMatrix(
        floatArrayOf(
          contrast, 0f, 0f, 0f, translate,
          0f, contrast, 0f, 0f, translate,
          0f, 0f, contrast, 0f, translate,
          0f, 0f, 0f, 1f, 0f
        )
      )
      val paint = Paint(Paint.FILTER_BITMAP_FLAG).apply {
        colorFilter = ColorMatrixColorFilter(cm)
      }
      canvas.drawBitmap(bmp, 0f, 0f, paint)
      bmp.recycle()
      bmp = boosted
    }

    val baos = ByteArrayOutputStream()
    bmp.compress(Bitmap.CompressFormat.JPEG, quality, baos)
    bmp.recycle()
    return baos.toByteArray()
  }

  fun saveBase64TempFile(
    appContext: Context,
    b64: String,
    filename: String
  ): Pair<String, Int> {
    var clean = b64
    val commaIdx = clean.indexOf(',')
    if (commaIdx in 0..64) {
      clean = clean.substring(commaIdx + 1)
    }
    if (clean.isEmpty() || clean.length > 20_000_000) {
      throw IllegalArgumentException("payload_too_large")
    }
    val data = Base64.decode(clean, Base64.DEFAULT)
    if (data.isEmpty() || data.size > 15 * 1024 * 1024) {
      throw IllegalArgumentException("decode_failed")
    }
    val baseName = File(filename.ifBlank { "worksheet.pdf" }).name
    val safeStem = baseName.replace(Regex("[^a-zA-Z0-9._-]"), "").take(48).ifEmpty { "worksheet.pdf" }
    val withExt = if (safeStem.lowercase().endsWith(".pdf")) safeStem else "$safeStem.pdf"
    val finalName = "edu_desk_ws_${UUID.randomUUID().toString().take(8)}_$withExt"
    val outFile = File(appContext.cacheDir, finalName)
    FileOutputStream(outFile).use { it.write(data) }
    val contentUri = FileProvider.getUriForFile(
      appContext,
      "${appContext.packageName}.deskfileprovider",
      outFile
    )
    return Pair(contentUri.toString(), data.size)
  }

  fun cleanupTempFileUri(appContext: Context, uriStr: String?) {
    if (uriStr.isNullOrBlank()) return
    processingExecutor.execute {
      try {
        val parsed = Uri.parse(uriStr)
        val fileName = when (parsed.scheme) {
          "file" -> File(parsed.path ?: return@execute).name
          "content" -> parsed.lastPathSegment?.let { File(it).name } ?: return@execute
          else -> File(uriStr).name
        }
        val allowed = (fileName.startsWith("edu_desk_") && fileName.endsWith(".jpg")) ||
          (fileName.startsWith("edu_desk_ws_") && fileName.endsWith(".pdf"))
        if (!allowed) return@execute
        val target = File(appContext.cacheDir, fileName).canonicalFile
        val cacheCanon = appContext.cacheDir.canonicalFile
        if (target.parentFile == cacheCanon && target.exists()) {
          target.delete()
        }
      } catch (_: Exception) {
      }
    }
  }

  fun sweepTempFrames(appContext: Context, removeAll: Boolean) {
    processingExecutor.execute {
      try {
        val now = System.currentTimeMillis()
        appContext.cacheDir.listFiles()?.forEach { f ->
          val name = f.name
          val isJpg = name.startsWith("edu_desk_") && name.endsWith(".jpg")
          val isPdf = name.startsWith("edu_desk_ws_") && name.endsWith(".pdf")
          if (!isJpg && !isPdf) return@forEach
          if (isJpg && removeAll) {
            f.delete()
            return@forEach
          }
          val ttlMs = if (isPdf) 1_800_000L else 120_000L
          if (now - f.lastModified() > ttlMs) {
            f.delete()
          }
        }
      } catch (_: Exception) {
      }
    }
  }

  fun getDeviceTelemetry(appContext: Context): WritableMap {
    val map = Arguments.createMap()
    val batteryIntent: Intent? = try {
      appContext.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
    } catch (_: Exception) {
      null
    }
    if (batteryIntent != null) {
      val level = batteryIntent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
      val scale = batteryIntent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
      if (level >= 0 && scale > 0) {
        map.putInt("batteryPct", ((level * 100.0) / scale).roundToInt().coerceIn(0, 100))
      } else {
        map.putNull("batteryPct")
      }
      val status = batteryIntent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
      val charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
        status == BatteryManager.BATTERY_STATUS_FULL
      map.putBoolean("charging", charging)
    } else {
      map.putNull("batteryPct")
      map.putBoolean("charging", false)
    }

    var thermal = "nominal"
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val pm = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
      thermal = when (pm?.currentThermalStatus) {
        PowerManager.THERMAL_STATUS_LIGHT -> "fair"
        PowerManager.THERMAL_STATUS_MODERATE, PowerManager.THERMAL_STATUS_SEVERE -> "serious"
        PowerManager.THERMAL_STATUS_CRITICAL,
        PowerManager.THERMAL_STATUS_EMERGENCY,
        PowerManager.THERMAL_STATUS_SHUTDOWN -> "critical"
        else -> "nominal"
      }
    }
    map.putString("thermal", thermal)
    return map
  }
}
