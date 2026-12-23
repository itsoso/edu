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
import android.graphics.Matrix
import android.graphics.Paint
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
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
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
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.regex.Pattern
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

object EduDeskCameraCoordinator {
  private const val REQ_CAMERA_PERMISSION = 41021

  private val mainHandler = Handler(Looper.getMainLooper())
  private val analysisExecutor: ExecutorService = Executors.newSingleThreadExecutor()
  private val processingExecutor: ExecutorService = Executors.newSingleThreadExecutor()

  private val previewViews = CopyOnWriteArraySet<PreviewView>()
  private val atomicQrScan = AtomicBoolean(false)
  private val atomicPaused = AtomicBoolean(false)
  private val atomicRunning = AtomicBoolean(false)
  private val qrBusy = AtomicBoolean(false)

  @Volatile var eventSink: ((WritableMap) -> Unit)? = null

  @Volatile private var requestedZoom: Float = 1.0f
  @Volatile private var rotationDeg: Int = 0
  @Volatile private var requestedExposureBias: Float = -0.25f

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
    if (paused) resetDiffState()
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
