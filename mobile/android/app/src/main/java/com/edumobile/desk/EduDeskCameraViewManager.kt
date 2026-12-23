package com.edumobile.desk

import android.graphics.Color
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.camera.view.PreviewView
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext

class EduDeskCameraViewManager : SimpleViewManager<FrameLayout>() {
  override fun getName(): String = "EduDeskCameraView"

  override fun createViewInstance(reactContext: ThemedReactContext): FrameLayout {
    val container = FrameLayout(reactContext).apply {
      setBackgroundColor(Color.BLACK)
      clipChildren = true
      clipToPadding = true
    }
    val previewView = PreviewView(reactContext).apply {
      // COMPATIBLE uses TextureView so RN layout clipping, overlays, and rotation work cleanly
      implementationMode = PreviewView.ImplementationMode.COMPATIBLE
      scaleType = PreviewView.ScaleType.FILL_CENTER
      layoutParams = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
    }
    container.addView(previewView)
    container.tag = previewView
    EduDeskCameraCoordinator.registerPreviewView(previewView)
    return container
  }

  override fun onDropViewInstance(view: FrameLayout) {
    val pv = view.tag as? PreviewView
    if (pv != null) {
      EduDeskCameraCoordinator.unregisterPreviewView(pv)
    }
    super.onDropViewInstance(view)
  }
}
