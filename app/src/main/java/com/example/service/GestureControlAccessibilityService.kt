package com.example.service

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.RectF
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.text.TextUtils
import android.util.DisplayMetrics
import android.util.Log
import android.view.Display
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import androidx.annotation.VisibleForTesting
import com.example.model.DeviceAction
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.exp
import kotlin.math.hypot
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

class GestureControlAccessibilityService : AccessibilityService() {

  companion object {
    private const val TAG = "GestoCamA11yService"
    private const val DRAG_KEEPALIVE_INTERVAL_MS = 160L
    private val _isConnected = MutableStateFlow(false)
    val isConnected: StateFlow<Boolean> = _isConnected.asStateFlow()

    private val _lastDispatchError = MutableStateFlow<String?>(null)
    val lastDispatchError: StateFlow<String?> = _lastDispatchError.asStateFlow()

    @Volatile
    var instance: GestureControlAccessibilityService? = null
      private set

    fun clearDispatchError() {
      _lastDispatchError.value = null
    }

    fun isServiceEnabledInSettings(context: Context): Boolean {
      val expectedComponent =
        ComponentName(context, GestureControlAccessibilityService::class.java).flattenToString()
      val enabledServices =
        Settings.Secure.getString(
          context.contentResolver,
          Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
        ) ?: return false
      val splitter = TextUtils.SimpleStringSplitter(':')
      splitter.setString(enabledServices)
      while (splitter.hasNext()) {
        val service = splitter.next()
        if (service.equals(expectedComponent, ignoreCase = true)) {
          return true
        }
      }
      return false
    }
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  @Volatile private var windowManager: WindowManager? = null
  @Volatile private var displayManager: DisplayManager? = null
  @Volatile private var cachedScreenBoundsPx: Rect? = null
  private var wandOverlayView: WandCursorOverlayView? = null
  private var wandOverlayAttached = false

  private var activeDragStroke: GestureDescription.StrokeDescription? = null
  private var dragInFlight = false
  private var dragLastPx = 0f
  private var dragLastPy = 0f
  private var dragLastStrokeSentMs = 0L
  private var hasPendingDragTarget = false
  private var pendingDragPx = 0f
  private var pendingDragPy = 0f
  private var pendingDragEnd = false
  private val dragKeepaliveRunnable = Runnable {
    if (activeDragStroke != null && !dragInFlight) {
      flushPendingDragSegmentOnMain(forceKeepalive = true)
    }
  }

  private val displayListener =
    object : DisplayManager.DisplayListener {
      override fun onDisplayAdded(displayId: Int) = Unit

      override fun onDisplayRemoved(displayId: Int) = Unit

      override fun onDisplayChanged(displayId: Int) {
        if (displayId == Display.DEFAULT_DISPLAY) {
          cachedScreenBoundsPx = null
          wandOverlayView?.postInvalidateOnAnimation()
        }
      }
    }
  private var isDisplayListenerRegistered = false

  override fun onServiceConnected() {
    super.onServiceConnected()
    windowManager = getSystemService(WindowManager::class.java)
    displayManager = getSystemService(DisplayManager::class.java)
    if (!isDisplayListenerRegistered) {
      displayManager?.registerDisplayListener(displayListener, mainHandler)
      isDisplayListenerRegistered = true
    }
    cachedScreenBoundsPx = getScreenBoundsPx()
    _lastDispatchError.value = null
    instance = this
    _isConnected.value = true
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    cachedScreenBoundsPx = null
    cachedScreenBoundsPx = getScreenBoundsPx()
    wandOverlayView?.postInvalidateOnAnimation()
  }

  override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit

  override fun onInterrupt() = Unit

  override fun onUnbind(intent: Intent?): Boolean {
    cleanupOnTeardown()
    return super.onUnbind(intent)
  }

  override fun onDestroy() {
    cleanupOnTeardown()
    super.onDestroy()
  }

  private fun cleanupOnTeardown() {
    instance = null
    _isConnected.value = false
    if (isDisplayListenerRegistered) {
      runCatching { displayManager?.unregisterDisplayListener(displayListener) }
      isDisplayListenerRegistered = false
    }
    cachedScreenBoundsPx = null
    clearActiveDragStateOnMain()
    removeWandOverlayOnMain()
    mainHandler.removeCallbacksAndMessages(null)
  }

  fun updateWandCursor(
    visible: Boolean,
    normX: Float,
    normY: Float,
    isClickLocked: Boolean,
    curlProgress: Float,
    isDragging: Boolean = false,
  ) {
    val applyBlock = {
      if (!visible) {
        if (wandOverlayAttached) {
          wandOverlayView?.setCursorState(
            visible = false,
            normX = normX,
            normY = normY,
            isClickLocked = false,
            curlProgress = 0f,
            isDragging = false,
          )
          wandOverlayView?.visibility = View.GONE
        }
      } else {
        val view = ensureWandOverlayAttachedOnMain()
        if (view != null) {
          if (view.visibility != View.VISIBLE) {
            view.visibility = View.VISIBLE
          }
          view.setCursorState(
            visible = true,
            normX = normX.coerceIn(0f, 1f),
            normY = normY.coerceIn(0f, 1f),
            isClickLocked = isClickLocked,
            curlProgress = curlProgress.coerceIn(0f, 1f),
            isDragging = isDragging,
          )
        }
      }
    }
    if (Looper.myLooper() == Looper.getMainLooper()) {
      applyBlock()
    } else {
      mainHandler.post(applyBlock)
    }
  }

  private fun ensureWandOverlayAttachedOnMain(): WandCursorOverlayView? {
    val wm =
      windowManager ?: (getSystemService(WindowManager::class.java).also { windowManager = it })
        ?: return null
    wandOverlayView?.let { existing ->
      if (wandOverlayAttached) return existing
    }
    val view = wandOverlayView ?: WandCursorOverlayView(this).also { wandOverlayView = it }
    val params =
      WindowManager.LayoutParams(
        WindowManager.LayoutParams.MATCH_PARENT,
        WindowManager.LayoutParams.MATCH_PARENT,
        WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
          WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
          WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
          WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
        PixelFormat.TRANSLUCENT,
      ).apply {
        gravity = Gravity.TOP or Gravity.START
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
          layoutInDisplayCutoutMode =
            WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        }
      }
    val added =
      runCatching {
          wm.addView(view, params)
          wandOverlayAttached = true
          true
        }
        .getOrElse { err ->
          Log.w(TAG, "Unable to attach TYPE_ACCESSIBILITY_OVERLAY wand cursor", err)
          wandOverlayAttached = false
          false
        }
    return if (added) view else null
  }

  private fun removeWandOverlayOnMain() {
    val view = wandOverlayView
    if (view != null && wandOverlayAttached) {
      runCatching { windowManager?.removeViewImmediate(view) }
        .onFailure { runCatching { windowManager?.removeView(view) } }
    }
    wandOverlayAttached = false
    wandOverlayView = null
  }

  fun dispatchWandTap(normX: Float, normY: Float): Boolean {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      return dispatchWandTapOnMain(normX, normY)
    }
    return mainHandler.post {
      runCatching { dispatchWandTapOnMain(normX, normY) }
        .onFailure { Log.w(TAG, "Failed dispatching wand tap", it) }
    }
  }

  private fun dispatchWandTapOnMain(normX: Float, normY: Float): Boolean {
    _lastDispatchError.value = null
    val bounds = getScreenBoundsPx()
    val width = bounds.width().toFloat().coerceAtLeast(320f)
    val height = bounds.height().toFloat().coerceAtLeast(480f)
    val clampedX = normX.coerceIn(0.01f, 0.99f)
    val clampedY = normY.coerceIn(0.01f, 0.99f)
    val px = (bounds.left + clampedX * width).coerceIn(1f, bounds.right - 1f)
    val py = (bounds.top + clampedY * height).coerceIn(1f, bounds.bottom - 1f)

    wandOverlayView?.triggerClickRipple(clampedX, clampedY)

    val path = Path().apply { moveTo(px, py) }
    val stroke = GestureDescription.StrokeDescription(path, 0L, 55L)
    val gesture = GestureDescription.Builder().addStroke(stroke).build()
    return runCatching { dispatchGesture(gesture, buildGestureCallback(), mainHandler) }
      .getOrDefault(false)
  }

  fun dispatchWandDrag(
    phase: com.example.vision.WandDragPhase,
    normX: Float,
    normY: Float,
  ): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
    if (Looper.myLooper() == Looper.getMainLooper()) {
      return dispatchWandDragOnMain(phase, normX, normY)
    }
    return mainHandler.post {
      runCatching { dispatchWandDragOnMain(phase, normX, normY) }
        .onFailure { Log.w(TAG, "Failed dispatching wand drag", it) }
    }
  }

  private fun clearActiveDragStateOnMain() {
    mainHandler.removeCallbacks(dragKeepaliveRunnable)
    activeDragStroke = null
    dragInFlight = false
    dragLastStrokeSentMs = 0L
    hasPendingDragTarget = false
    pendingDragEnd = false
  }

  private fun scheduleDragKeepaliveOnMain(nowMs: Long = SystemClock.uptimeMillis()) {
    mainHandler.removeCallbacks(dragKeepaliveRunnable)
    if (activeDragStroke == null || dragInFlight) return
    val elapsed = nowMs - dragLastStrokeSentMs
    val delayMs = (DRAG_KEEPALIVE_INTERVAL_MS - elapsed).coerceIn(24L, DRAG_KEEPALIVE_INTERVAL_MS)
    mainHandler.postDelayed(dragKeepaliveRunnable, delayMs)
  }

  private fun dispatchWandDragOnMain(
    phase: com.example.vision.WandDragPhase,
    normX: Float,
    normY: Float,
  ): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
    _lastDispatchError.value = null
    val bounds = getScreenBoundsPx()
    val width = bounds.width().toFloat().coerceAtLeast(320f)
    val height = bounds.height().toFloat().coerceAtLeast(480f)
    val clampedX = normX.coerceIn(0.01f, 0.99f)
    val clampedY = normY.coerceIn(0.01f, 0.99f)
    val px = (bounds.left + clampedX * width).coerceIn(1f, bounds.right - 1f)
    val py = (bounds.top + clampedY * height).coerceIn(1f, bounds.bottom - 1f)

    when (phase) {
      com.example.vision.WandDragPhase.START -> {
        clearActiveDragStateOnMain()
        val path = Path().apply { moveTo(px, py) }
        val stroke = GestureDescription.StrokeDescription(path, 0L, 48L, true)
        activeDragStroke = stroke
        dragInFlight = true
        dragLastPx = px
        dragLastPy = py
        dragLastStrokeSentMs = SystemClock.uptimeMillis()
        val gesture = GestureDescription.Builder().addStroke(stroke).build()
        val dispatched =
          runCatching { dispatchGesture(gesture, buildDragGestureCallback(), mainHandler) }
            .getOrDefault(false)
        if (!dispatched) {
          clearActiveDragStateOnMain()
        }
        return dispatched
      }

      com.example.vision.WandDragPhase.MOVE -> {
        if (activeDragStroke == null) return false
        pendingDragPx = px
        pendingDragPy = py
        hasPendingDragTarget = true
        if (!dragInFlight) {
          flushPendingDragSegmentOnMain()
        }
        return true
      }

      com.example.vision.WandDragPhase.END -> {
        if (activeDragStroke == null) {
          clearActiveDragStateOnMain()
          return false
        }
        pendingDragPx = px
        pendingDragPy = py
        hasPendingDragTarget = true
        pendingDragEnd = true
        if (!dragInFlight) {
          flushPendingDragSegmentOnMain()
        }
        return true
      }
    }
  }

  private fun flushPendingDragSegmentOnMain(forceKeepalive: Boolean = false) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      clearActiveDragStateOnMain()
      return
    }
    mainHandler.removeCallbacks(dragKeepaliveRunnable)
    val currentStroke = activeDragStroke ?: run {
      clearActiveDragStateOnMain()
      return
    }
    val ending = pendingDragEnd
    if (!ending && !hasPendingDragTarget && !forceKeepalive) {
      scheduleDragKeepaliveOnMain()
      return
    }

    val targetPx = if (hasPendingDragTarget) pendingDragPx else dragLastPx
    val targetPy = if (hasPendingDragTarget) pendingDragPy else dragLastPy
    hasPendingDragTarget = false

    val nowMs = SystemClock.uptimeMillis()
    val dist = hypot(targetPx - dragLastPx, targetPy - dragLastPy)
    if (!ending && dist < 1.5f) {
      val needsKeepalive = forceKeepalive || nowMs - dragLastStrokeSentMs >= DRAG_KEEPALIVE_INTERVAL_MS
      if (!needsKeepalive) {
        scheduleDragKeepaliveOnMain(nowMs)
        return
      }
    }

    val path =
      Path().apply {
        moveTo(dragLastPx, dragLastPy)
        if (dist >= 0.5f) {
          lineTo(targetPx, targetPy)
        }
      }
    dragLastPx = targetPx
    dragLastPy = targetPy

    val nextStroke =
      runCatching { currentStroke.continueStroke(path, 0L, 45L, !ending) }.getOrNull()
    if (nextStroke == null) {
      clearActiveDragStateOnMain()
      return
    }
    activeDragStroke = if (ending) null else nextStroke
    pendingDragEnd = false
    dragInFlight = !ending
    dragLastStrokeSentMs = nowMs
    val gesture = GestureDescription.Builder().addStroke(nextStroke).build()
    val ok =
      runCatching {
          dispatchGesture(
            gesture,
            if (ending) buildGestureCallback() else buildDragGestureCallback(),
            mainHandler,
          )
        }
        .getOrDefault(false)
    if (!ok) {
      clearActiveDragStateOnMain()
    }
  }

  private fun buildDragGestureCallback(): GestureResultCallback =
    object : GestureResultCallback() {
      override fun onCompleted(gestureDescription: GestureDescription?) {
        dragInFlight = false
        if (activeDragStroke != null) {
          if (hasPendingDragTarget || pendingDragEnd) {
            flushPendingDragSegmentOnMain()
          } else {
            scheduleDragKeepaliveOnMain()
          }
        }
      }

      override fun onCancelled(gestureDescription: GestureDescription?) {
        clearActiveDragStateOnMain()
      }
    }

  fun executeAction(action: DeviceAction): Boolean {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      return executeActionOnMain(action)
    }
    val result = AtomicBoolean(false)
    val latch = CountDownLatch(1)
    val posted =
      mainHandler.post {
        try {
          result.set(executeActionOnMain(action))
        } catch (t: Throwable) {
          Log.w(TAG, "Failed executing accessibility action $action", t)
          result.set(false)
        } finally {
          latch.countDown()
        }
      }
    if (!posted) return false
    return runCatching {
        latch.await(450L, TimeUnit.MILLISECONDS)
        result.get()
      }
      .getOrDefault(false)
  }

  private fun executeActionOnMain(action: DeviceAction): Boolean {
    _lastDispatchError.value = null
    return when (action) {
      DeviceAction.GLOBAL_BACK -> performGlobalAction(GLOBAL_ACTION_BACK)
      DeviceAction.GLOBAL_HOME -> performGlobalAction(GLOBAL_ACTION_HOME)
      DeviceAction.GLOBAL_RECENTS -> performGlobalAction(GLOBAL_ACTION_RECENTS)
      DeviceAction.GLOBAL_NOTIFICATIONS -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
      DeviceAction.GLOBAL_QUICK_SETTINGS -> performGlobalAction(GLOBAL_ACTION_QUICK_SETTINGS)
      DeviceAction.GLOBAL_LOCK_SCREEN ->
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
          performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN)
        } else {
          false
        }
      DeviceAction.GLOBAL_SCREENSHOT ->
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
          performGlobalAction(GLOBAL_ACTION_TAKE_SCREENSHOT)
        } else {
          false
        }
      DeviceAction.TOUCH_SWIPE_LEFT -> dispatchSwipe(SwipeDirection.RIGHT_TO_LEFT)
      DeviceAction.TOUCH_SWIPE_RIGHT -> dispatchSwipe(SwipeDirection.LEFT_TO_RIGHT)
      DeviceAction.TOUCH_SCROLL_DOWN -> dispatchSwipe(SwipeDirection.UP_TO_SCROLL_DOWN)
      DeviceAction.TOUCH_SCROLL_UP -> dispatchSwipe(SwipeDirection.DOWN_TO_SCROLL_UP)
      DeviceAction.TOUCH_CENTER_TAP -> dispatchCenterTap()
      else -> false
    }
  }

  @VisibleForTesting
  internal fun onServiceConnectedForTest() = onServiceConnected()

  private fun getScreenBoundsPx(): Rect {
    cachedScreenBoundsPx?.let { return it }
    val wm = windowManager ?: (getSystemService(WindowManager::class.java).also { windowManager = it })
    if (wm != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val metricsBounds = runCatching { wm.maximumWindowMetrics.bounds }.getOrNull()
      if (metricsBounds != null && metricsBounds.width() > 0 && metricsBounds.height() > 0) {
        return metricsBounds.also { cachedScreenBoundsPx = it }
      }
    }
    val dmService =
      displayManager ?: (getSystemService(DisplayManager::class.java).also { displayManager = it })
    val defaultDisplay = dmService?.getDisplay(Display.DEFAULT_DISPLAY)
    if (defaultDisplay != null) {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        val displayBounds =
          runCatching {
              createDisplayContext(defaultDisplay)
                .getSystemService(WindowManager::class.java)
                ?.maximumWindowMetrics
                ?.bounds
            }
            .getOrNull()
        if (displayBounds != null && displayBounds.width() > 0 && displayBounds.height() > 0) {
          return displayBounds.also { cachedScreenBoundsPx = it }
        }
      }
      val dm = DisplayMetrics()
      @Suppress("DEPRECATION")
      runCatching { defaultDisplay.getRealMetrics(dm) }
      if (dm.widthPixels > 0 && dm.heightPixels > 0) {
        return Rect(0, 0, dm.widthPixels, dm.heightPixels).also { cachedScreenBoundsPx = it }
      }
    }
    val resDm = resources.displayMetrics
    if (resDm.widthPixels > 0 && resDm.heightPixels > 0) {
      return Rect(0, 0, resDm.widthPixels, resDm.heightPixels)
    }
    val sysDm = android.content.res.Resources.getSystem().displayMetrics
    return Rect(0, 0, sysDm.widthPixels.coerceAtLeast(1080), sysDm.heightPixels.coerceAtLeast(1920))
  }

  private enum class SwipeDirection {
    UP_TO_SCROLL_DOWN,
    DOWN_TO_SCROLL_UP,
    RIGHT_TO_LEFT,
    LEFT_TO_RIGHT,
  }

  private fun buildGestureCallback(): GestureResultCallback =
    object : GestureResultCallback() {
      override fun onCompleted(gestureDescription: GestureDescription?) {
        _lastDispatchError.value = null
      }

      override fun onCancelled(gestureDescription: GestureDescription?) {
        _lastDispatchError.value = "Gesto táctil cancelado por el sistema o pantalla bloqueada"
        Log.w(TAG, "dispatchGesture cancelled by system")
      }
    }

  private fun dispatchSwipe(direction: SwipeDirection): Boolean {
    val bounds = getScreenBoundsPx()
    val width = bounds.width().toFloat().coerceAtLeast(320f)
    val height = bounds.height().toFloat().coerceAtLeast(480f)
    val cx = bounds.left + width * 0.5f
    val cy = bounds.top + height * 0.5f

    val path = Path()
    when (direction) {
      SwipeDirection.UP_TO_SCROLL_DOWN -> {
        path.moveTo(cx, bounds.top + height * 0.72f)
        path.lineTo(cx, bounds.top + height * 0.28f)
      }
      SwipeDirection.DOWN_TO_SCROLL_UP -> {
        path.moveTo(cx, bounds.top + height * 0.30f)
        path.lineTo(cx, bounds.top + height * 0.74f)
      }
      SwipeDirection.RIGHT_TO_LEFT -> {
        // Keep well clear of OEM/MIUI side-edge Back gesture zones (outer ~15% on curved screens)
        path.moveTo(bounds.left + width * 0.78f, cy)
        path.lineTo(bounds.left + width * 0.22f, cy)
      }
      SwipeDirection.LEFT_TO_RIGHT -> {
        path.moveTo(bounds.left + width * 0.22f, cy)
        path.lineTo(bounds.left + width * 0.78f, cy)
      }
    }

    val stroke = GestureDescription.StrokeDescription(path, 0L, 280L)
    val gesture = GestureDescription.Builder().addStroke(stroke).build()
    return runCatching { dispatchGesture(gesture, buildGestureCallback(), mainHandler) }
      .getOrDefault(false)
  }

  private fun dispatchCenterTap(): Boolean {
    val bounds = getScreenBoundsPx()
    val cx = bounds.left + bounds.width().toFloat().coerceAtLeast(320f) * 0.5f
    val cy = bounds.top + bounds.height().toFloat().coerceAtLeast(480f) * 0.5f
    val path = Path().apply { moveTo(cx, cy) }
    val stroke = GestureDescription.StrokeDescription(path, 0L, 60L)
    val gesture = GestureDescription.Builder().addStroke(stroke).build()
    return runCatching { dispatchGesture(gesture, buildGestureCallback(), mainHandler) }
      .getOrDefault(false)
  }

  private inner class WandCursorOverlayView(context: Context) : View(context) {
    private val density = resources.displayMetrics.density
    private var isVisibleCursor = false
    private var targetNormX = 0.5f
    private var targetNormY = 0.5f
    private var renderNormX = 0.5f
    private var renderNormY = 0.5f
    private var hasRenderPos = false
    private var lastDrawMs = 0L
    private var isClickLocked = false
    private var isDragging = false
    private var curlProgress = 0f

    private var rippleStartMs = 0L
    private var rippleNormX = 0.5f
    private var rippleNormY = 0.5f
    private val rippleDurationMs = 280L
    private val locationOnScreen = IntArray(2)
    private val arcRect = RectF()

    private val haloPaint =
      Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
      }

    private val shadowRingPaint =
      Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 5f * density
        color = Color.argb(145, 4, 9, 15)
      }

    private val ringPaint =
      Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 2.6f * density
      }

    private val curlArcPaint =
      Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeWidth = 3.6f * density
        color = Color.rgb(34, 197, 94)
      }

    private val dotPaint =
      Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
      }

    private val ripplePaint =
      Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 3f * density
      }

    fun setCursorState(
      visible: Boolean,
      normX: Float,
      normY: Float,
      isClickLocked: Boolean,
      curlProgress: Float,
      isDragging: Boolean,
    ) {
      if (!visible) {
        hasRenderPos = false
        lastDrawMs = 0L
      } else if (!hasRenderPos) {
        renderNormX = normX
        renderNormY = normY
        hasRenderPos = true
      }
      this.isVisibleCursor = visible
      this.targetNormX = normX
      this.targetNormY = normY
      this.isClickLocked = isClickLocked
      this.isDragging = isDragging
      this.curlProgress = curlProgress
      postInvalidateOnAnimation()
    }

    fun triggerClickRipple(normX: Float, normY: Float) {
      this.rippleNormX = normX
      this.rippleNormY = normY
      this.rippleStartMs = SystemClock.uptimeMillis()
      postInvalidateOnAnimation()
    }

    override fun onDraw(canvas: Canvas) {
      super.onDraw(canvas)
      val bounds = getScreenBoundsPx()
      val fullW = bounds.width().toFloat().coerceAtLeast(width.toFloat().coerceAtLeast(320f))
      val fullH = bounds.height().toFloat().coerceAtLeast(height.toFloat().coerceAtLeast(480f))
      getLocationOnScreen(locationOnScreen)
      val offsetX = bounds.left - locationOnScreen[0].toFloat()
      val offsetY = bounds.top - locationOnScreen[1].toFloat()

      val nowUptime = SystemClock.uptimeMillis()
      val rippleElapsed = nowUptime - rippleStartMs
      if (rippleStartMs > 0L && rippleElapsed in 0L..rippleDurationMs) {
        val t = rippleElapsed / rippleDurationMs.toFloat()
        val rx = offsetX + rippleNormX * fullW
        val ry = offsetY + rippleNormY * fullH
        val rRadius = (16f + 34f * t) * density
        ripplePaint.color = Color.argb(((1f - t) * 235f).toInt().coerceIn(0, 255), 34, 197, 94)
        canvas.drawCircle(rx, ry, rRadius, ripplePaint)
        postInvalidateOnAnimation()
      }

      if (!isVisibleCursor) return

      val dtSec =
        if (lastDrawMs > 0L) ((nowUptime - lastDrawMs) / 1000f).coerceIn(0.001f, 0.05f)
        else 0.016f
      lastDrawMs = nowUptime

      val alpha = 1f - exp(-dtSec * 34f)
      val dx = targetNormX - renderNormX
      val dy = targetNormY - renderNormY
      val dist = hypot(dx, dy)
      if (dist > 0.00025f) {
        renderNormX += dx * alpha
        renderNormY += dy * alpha
        postInvalidateOnAnimation()
      } else {
        renderNormX = targetNormX
        renderNormY = targetNormY
      }

      val cx = offsetX + renderNormX * fullW
      val cy = offsetY + renderNormY * fullH
      val outerRadius =
        (if (isDragging) 14.5f else if (isClickLocked) 15.5f else 17.5f) * density
      val accentColor =
        when {
          isDragging -> Color.rgb(245, 158, 11)
          isClickLocked -> Color.rgb(34, 197, 94)
          else -> Color.rgb(56, 189, 248)
        }

      haloPaint.color =
        when {
          isDragging -> Color.argb(74, 245, 158, 11)
          isClickLocked -> Color.argb(68, 34, 197, 94)
          else -> Color.argb(48, 56, 189, 248)
        }
      canvas.drawCircle(cx, cy, outerRadius + (if (isDragging) 7f else 5f) * density, haloPaint)

      canvas.drawCircle(cx, cy, outerRadius, shadowRingPaint)

      ringPaint.color =
        Color.argb(238, Color.red(accentColor), Color.green(accentColor), Color.blue(accentColor))
      canvas.drawCircle(cx, cy, outerRadius, ringPaint)

      if (curlProgress > 0.04f && !isDragging) {
        val arcR = outerRadius + 4.5f * density
        arcRect.set(cx - arcR, cy - arcR, cx + arcR, cy + arcR)
        canvas.drawArc(arcRect, -90f, 360f * curlProgress.coerceIn(0f, 1f), false, curlArcPaint)
      }

      dotPaint.color =
        when {
          isDragging -> Color.rgb(245, 158, 11)
          isClickLocked -> Color.rgb(34, 197, 94)
          else -> Color.WHITE
        }
      canvas.drawCircle(
        cx,
        cy,
        (if (isDragging) 5.2f else if (isClickLocked) 4.8f else 3.8f) * density,
        dotPaint,
      )
    }
  }
}
