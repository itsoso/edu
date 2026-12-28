package com.edumobile.desk

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.modules.core.PermissionAwareActivity
import com.facebook.react.modules.core.PermissionListener
import java.util.Locale
import java.util.UUID

class EduDeskVoiceModule(private val reactCtx: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactCtx) {

  companion object {
    private const val REQ_AUDIO_PERMISSION = 41022
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private var listenerCount = 0

  @Volatile private var ttsReady = false
  private var tts: TextToSpeech? = null
  private data class PendingSpeech(val text: String, val rate: Float, val volume: Float, val lang: String?)
  @Volatile private var pendingSpeech: PendingSpeech? = null
  private var speechRecognizer: SpeechRecognizer? = null
  private var listening = false
  private var activeMode = "oneshot"
  private var maxDurationRunnable: Runnable? = null

  override fun getName(): String = "EduDeskVoiceModule"

  init {
    initTts()
  }

  private fun initTts() {
    try {
      tts = TextToSpeech(reactCtx.applicationContext) { status ->
        if (status == TextToSpeech.SUCCESS) {
          val engine = tts
          var langRes = engine?.setLanguage(Locale.SIMPLIFIED_CHINESE) ?: TextToSpeech.LANG_NOT_SUPPORTED
          if (langRes == TextToSpeech.LANG_MISSING_DATA || langRes == TextToSpeech.LANG_NOT_SUPPORTED) {
            langRes = engine?.setLanguage(Locale.CHINESE) ?: TextToSpeech.LANG_NOT_SUPPORTED
          }
          if (langRes == TextToSpeech.LANG_MISSING_DATA || langRes == TextToSpeech.LANG_NOT_SUPPORTED) {
            langRes = engine?.setLanguage(Locale.getDefault()) ?: TextToSpeech.LANG_NOT_SUPPORTED
          }
          ttsReady = langRes != TextToSpeech.LANG_MISSING_DATA && langRes != TextToSpeech.LANG_NOT_SUPPORTED
          engine?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {
              emitEvent { it.putString("type", "tts_start") }
            }

            override fun onDone(utteranceId: String?) {
              emitEvent {
                it.putString("type", "tts_finish")
                it.putBoolean("cancelled", false)
              }
            }

            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) {
              emitEvent {
                it.putString("type", "tts_finish")
                it.putBoolean("cancelled", true)
              }
            }

            override fun onStop(utteranceId: String?, interrupted: Boolean) {
              emitEvent {
                it.putString("type", "tts_finish")
                it.putBoolean("cancelled", interrupted)
              }
            }
          })
          val queued = pendingSpeech
          pendingSpeech = null
          if (queued != null && ttsReady) {
            speakNow(queued.text, queued.rate, queued.volume, queued.lang)
          }
        }
      }
    } catch (_: Exception) {
      ttsReady = false
    }
  }

  private fun emitEvent(builder: (WritableMap) -> Unit) {
    if (listenerCount <= 0 || !reactCtx.hasActiveReactInstance()) return
    try {
      val map = Arguments.createMap()
      builder(map)
      reactCtx
        .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        .emit("EduDeskVoiceEvent", map)
    } catch (_: Exception) {
    }
  }

  @ReactMethod
  fun addListener(eventName: String) {
    listenerCount += 1
  }

  @ReactMethod
  fun removeListeners(count: Int) {
    listenerCount = (listenerCount - count).coerceAtLeast(0)
  }

  override fun invalidate() {
    listenerCount = 0
    ttsReady = false
    pendingSpeech = null
    stopSpeaking()
    mainHandler.post {
      teardownRecognizerLocked(emitStop = false, reason = "invalidate")
      try {
        tts?.shutdown()
      } catch (_: Exception) {
      }
      tts = null
    }
    super.invalidate()
  }

  @ReactMethod
  fun getCapabilities(promise: Promise) {
    val speechAvail = try {
      SpeechRecognizer.isRecognitionAvailable(reactCtx.applicationContext)
    } catch (_: Exception) {
      false
    }
    val map = Arguments.createMap().apply {
      putBoolean("ttsSupported", true)
      putBoolean("speechAvailable", speechAvail)
      putBoolean("onDeviceSupported", false)
    }
    promise.resolve(map)
  }

  private fun speakNow(trimmed: String, androidRate: Float, volume: Float, lang: String?) {
    val engine = tts ?: return
    try {
      val locale = if (lang != null && lang.startsWith("en", ignoreCase = true)) {
        Locale.US
      } else {
        Locale.SIMPLIFIED_CHINESE
      }
      val lr = engine.setLanguage(locale)
      if (lr == TextToSpeech.LANG_MISSING_DATA || lr == TextToSpeech.LANG_NOT_SUPPORTED) {
        engine.setLanguage(Locale.getDefault())
      }
      engine.setSpeechRate(androidRate)
      val params = Bundle().apply {
        putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, volume)
      }
      engine.speak(trimmed, TextToSpeech.QUEUE_FLUSH, params, "desk_${UUID.randomUUID().toString().take(8)}")
    } catch (_: Exception) {
    }
  }

  @ReactMethod
  fun speak(text: String, options: ReadableMap?) {
    val trimmed = text.trim()
    if (trimmed.isEmpty()) return
    val rawRate = if (options?.hasKey("rate") == true) options.getDouble("rate").toFloat() else 0.48f
    // iOS AVSpeech default ~0.48 maps cleanly to Android TTS ~0.95x natural speed
    val androidRate = (rawRate * 2.0f).coerceIn(0.65f, 1.35f)
    val volume = if (options?.hasKey("volume") == true) options.getDouble("volume").toFloat().coerceIn(0.1f, 1.0f) else 0.9f
    val lang = if (options?.hasKey("lang") == true) options.getString("lang") else null
    if (!ttsReady) {
      pendingSpeech = PendingSpeech(trimmed, androidRate, volume, lang)
      if (tts == null) initTts()
      return
    }
    speakNow(trimmed, androidRate, volume, lang)
  }

  @ReactMethod
  fun stopSpeaking() {
    pendingSpeech = null
    try {
      tts?.stop()
    } catch (_: Exception) {
    }
  }

  @ReactMethod
  fun startListening(options: ReadableMap?, promise: Promise) {
    val mode = if (options?.hasKey("mode") == true) options.getString("mode") ?: "oneshot" else "oneshot"
    val maxMs = if (options?.hasKey("maxDurationMs") == true) options.getInt("maxDurationMs").toLong() else 12000L
    val onDeviceOnly = options?.hasKey("onDeviceOnly") == true && options.getBoolean("onDeviceOnly")

    val hasPerm = ContextCompat.checkSelfPermission(
      reactCtx.applicationContext,
      Manifest.permission.RECORD_AUDIO
    ) == PackageManager.PERMISSION_GRANTED

    if (hasPerm) {
      startRecognizerOnMain(mode, maxMs, onDeviceOnly, promise)
      return
    }

    val permAct = currentActivity as? PermissionAwareActivity
    if (permAct == null) {
      promise.reject("audio_permission_denied", "需要麦克风权限才能使用语音提问")
      return
    }
    mainHandler.post {
      permAct.requestPermissions(
        arrayOf(Manifest.permission.RECORD_AUDIO),
        REQ_AUDIO_PERMISSION,
        PermissionListener { requestCode, _, grantResults ->
          if (requestCode != REQ_AUDIO_PERMISSION) return@PermissionListener false
          val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
          if (granted) {
            startRecognizerOnMain(mode, maxMs, onDeviceOnly, promise)
          } else {
            promise.reject("audio_permission_denied", "需要麦克风权限才能使用语音提问")
          }
          true
        }
      )
    }
  }

  private fun startRecognizerOnMain(
    mode: String,
    maxMs: Long,
    onDeviceOnly: Boolean,
    promise: Promise
  ) {
    mainHandler.post {
      if (!SpeechRecognizer.isRecognitionAvailable(reactCtx.applicationContext)) {
        promise.reject("speech_unavailable", "当前 Android 设备未启用系统语音识别服务")
        return@post
      }
      try {
        teardownRecognizerLocked(emitStop = false, reason = "restart")
        activeMode = mode
        val sr = SpeechRecognizer.createSpeechRecognizer(reactCtx.applicationContext)
        speechRecognizer = sr
        sr.setRecognitionListener(object : RecognitionListener {
          override fun onReadyForSpeech(params: Bundle?) {}
          override fun onBeginningOfSpeech() {}
          override fun onRmsChanged(rmsdB: Float) {}
          override fun onBufferReceived(buffer: ByteArray?) {}
          override fun onEndOfSpeech() {}

          override fun onError(error: Int) {
            val code = when (error) {
              SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "no_speech"
              SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "audio_permission_denied"
              else -> "speech_error_$error"
            }
            if (code != "no_speech") {
              emitEvent {
                it.putString("type", "error")
                it.putString("code", code)
              }
            }
            teardownRecognizerLocked(emitStop = true, reason = code)
          }

          override fun onResults(results: Bundle?) {
            val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
            if (text.isNotEmpty()) {
              emitEvent {
                it.putString("type", "final")
                it.putString("text", text)
                it.putString("mode", activeMode)
                it.putString("reason", "recognized")
              }
            }
            teardownRecognizerLocked(emitStop = true, reason = "final")
          }

          override fun onPartialResults(partialResults: Bundle?) {
            val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
            if (text.isNotEmpty()) {
              emitEvent {
                it.putString("type", "partial")
                it.putString("text", text)
                it.putString("mode", activeMode)
              }
            }
          }

          override fun onEvent(eventType: Int, params: Bundle?) {}
        })

        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
          putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
          putExtra(RecognizerIntent.EXTRA_LANGUAGE, "zh-CN")
          putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
          putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, onDeviceOnly)
          putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        }
        listening = true
        sr.startListening(intent)
        val timeoutRun = Runnable {
          teardownRecognizerLocked(emitStop = true, reason = "timeout")
        }
        maxDurationRunnable = timeoutRun
        mainHandler.postDelayed(timeoutRun, maxMs.coerceIn(3000L, 25000L))
        emitEvent {
          it.putString("type", "listening_start")
          it.putString("mode", activeMode)
        }
        promise.resolve(true)
      } catch (e: Exception) {
        teardownRecognizerLocked(emitStop = false, reason = "error")
        promise.reject("speech_start_failed", e.message ?: "启动语音识别失败")
      }
    }
  }

  @ReactMethod
  fun stopListening() {
    mainHandler.post {
      teardownRecognizerLocked(emitStop = true, reason = "manual")
    }
  }

  private fun teardownRecognizerLocked(emitStop: Boolean, reason: String) {
    maxDurationRunnable?.let { mainHandler.removeCallbacks(it) }
    maxDurationRunnable = null
    val wasListening = listening
    listening = false
    try {
      speechRecognizer?.stopListening()
      speechRecognizer?.cancel()
      speechRecognizer?.destroy()
    } catch (_: Exception) {
    }
    speechRecognizer = null
    if (emitStop && wasListening) {
      emitEvent {
        it.putString("type", "listening_stop")
        it.putString("reason", reason)
      }
    }
  }
}
