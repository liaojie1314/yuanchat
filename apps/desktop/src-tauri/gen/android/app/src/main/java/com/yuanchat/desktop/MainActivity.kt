package com.yuanchat.desktop

import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.KeyEvent
import android.view.View
import android.view.ViewTreeObserver
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat

// 首屏脚本或合成回调失效时也要放行绘制，让 WebView 的错误页可以显示。
private const val STARTUP_TIMEOUT_MS = 4_000L

class MainActivity : TauriActivity() {
  /** WebView 引用：返回键委托与安全区下发都要用它 */
  private var webView: WebView? = null

  /** 仅主线程访问，页面准备好或启动超时后均不再拦截绘制。 */
  private var startupFinished = false

  /** 仅接受一次首屏就绪通知。桥线程不能直接调用 WebView。 */
  private inner class StartupBridge(private val target: WebView) {
    private var requested = false

    @JavascriptInterface
    fun ready() {
      target.post {
        if (requested || startupFinished || isDestroyed || target !== webView) return@post
        requested = true
        // DOM 已提交不代表合成器已有内容。等待下一次绘制能包含这次提交再交接。
        target.postVisualStateCallback(0L, object : WebView.VisualStateCallback() {
          override fun onComplete(requestId: Long) {
            startupFinished = true
          }
        })
      }
    }
  }

  /** 沿用系统启动窗口，避免标识在空白 WebView 和首个路由之间消失又重现。 */
  private fun keepStartupUntilFirstFrame() {
    // 部分系统默认先淡出图标、再淡出底色，两段之间仍会露出空帧。
    // 首屏已经可以绘制时直接移除系统启动视图，让页面一次接管整个窗口。
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      splashScreen.setOnExitAnimationListener { it.remove() }
    }
    val decor = window.decorView
    val deadline = SystemClock.uptimeMillis() + STARTUP_TIMEOUT_MS
    decor.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
      override fun onPreDraw(): Boolean {
        if (!startupFinished && SystemClock.uptimeMillis() < deadline) return false
        startupFinished = true
        decor.viewTreeObserver.removeOnPreDrawListener(this)
        return true
      }
    })
  }

  /** 最近一次量到的顶部安全区高度（CSS px），WebView 晚于 inset 回调创建时用它补发 */
  private var safeAreaTopCssPx = 0f

  /** IME 上方的可用高度；只读桥从 WebView 的桥线程读取，不能访问 View。 */
  @Volatile private var viewportHeightCssPx = 0f

  /** 只暴露布局尺寸，不提供页面可调用的原生写操作。 */
  private inner class ViewportBridge {
    @JavascriptInterface
    fun height(): Float = viewportHeightCssPx
  }

  // TauriActivity 本身已把它设为 false，这里显式重申：返回语义完全由前端决定。
  override val handleBackNavigation: Boolean = false

  override fun onWebViewCreate(webView: WebView) {
    this.webView = webView
    // 自定义协议的首份 HTML 到达前，WebView 先沿用原生启动底色。
    webView.setBackgroundColor(getColor(R.color.startup_background))
    webView.addJavascriptInterface(StartupBridge(webView), "__yuanchatStartup__")
    // 通话保活桥，见 CallBridge 的说明（其它平台上前端拿到的是 undefined）
    webView.addJavascriptInterface(CallBridge(this), "__yuanchatCall__")
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      webView.addJavascriptInterface(ViewportBridge(), "__yuanchatViewport__")
    }
    pushSafeAreaTop()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    // 系统用 Manifest 里的启动主题，真实窗口由常规主题承载。
    setTheme(R.style.Theme_yuanchat_desktop)
    // edge-to-edge 只在 Android 11（API 30）及以上启用。
    // IME 的 inset 是 Android 11 才有的能力，更早的系统上
    // WindowInsetsCompat.Type.ime() 恒为 0；而 edge-to-edge
    // （decorFitsSystemWindows=false）又会一并停掉系统自己的窗口收缩，
    // 于是键盘既拿不到高度、窗口也不再变矮，输入框被键盘整块盖住。
    // 旧系统上不开 edge-to-edge，交回 manifest 里的 adjustResize：
    // 系统直接把窗口改矮，WebView 的 visualViewport 随之收缩，前端照旧生效。
    val edgeToEdge = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
    if (edgeToEdge) enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    keepStartupUntilFirstFrame()
    registerBackHandler()
    if (!edgeToEdge) return

    // IME 已由只读桥接管，禁止系统再缩放或平移窗口，避免部分 WebView 重复顶起内容。
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING)

    // 软键盘适配：targetSdk 35+ 的 Android 15 强制 edge-to-edge，旧的
    // windowSoftInputMode="adjustResize" 已失效，软键盘会以覆盖层浮在 WebView 上，
    // 导致 visualViewport 不收缩、底部输入框被遮挡。
    // 逐帧改变 WebView 实体高度会重建合成表面，认证背景在 IME 动画中露出白块。
    // 这里只保留系统栏 padding，IME 的可用高度交给前端布局，输入仍上移而非被覆盖。
    //
    // 顶部**刻意不再** padding：那样会在状态栏位置留出一条窗口底色的空白，与应用背景
    // 断开，就是「没有沉浸式状态栏」的观感。改为让 WebView 铺到状态栏之下，
    // 把实测高度作为 --safe-area-top 下发给前端，由 .app-screen 自己留出内边距 ——
    // 应用背景（含深色模式）因此一直延伸到状态栏后面。
    // 左右仍按系统值 padding：刘海屏横屏时那是真正不可绘制的区域，
    // 交给 CSS 反而要多下发两个变量、收益为零。
    val content = findViewById<View>(android.R.id.content)
    val imeAnimations = mutableSetOf<WindowInsetsAnimationCompat>()

    /** 保持原生表面高度，只同步 IME 上方的 CSS 可用高度。 */
    fun applyContentPadding(insets: WindowInsetsCompat) {
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
      val cutout = insets.getInsets(WindowInsetsCompat.Type.displayCutout())
      val left = maxOf(bars.left, cutout.left)
      val right = maxOf(bars.right, cutout.right)
      val bottom = bars.bottom
      if (content.paddingLeft != left || content.paddingTop != 0 ||
        content.paddingRight != right || content.paddingBottom != bottom
      ) {
        content.setPadding(left, 0, right, bottom)
      }
      val height = (content.height - maxOf(ime, bottom)).coerceAtLeast(0) /
        resources.displayMetrics.density
      if (height > 0 && viewportHeightCssPx != height) {
        viewportHeightCssPx = height
        webView?.evaluateJavascript("window.dispatchEvent(new Event('yuanchat:viewport'))", null)
      }
    }

    content.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
      // 首次布局及旋转重新测量；动画期间的 root inset 是终态，不能抢先套用。
      if (imeAnimations.isEmpty()) {
        ViewCompat.getRootWindowInsets(content)?.let { applyContentPadding(it) }
      }
    }

    ViewCompat.setOnApplyWindowInsetsListener(content) { _, insets ->
      // onPrepare 后这里先收到动画终态，提前应用会在尚未上来的键盘上方留出白块。
      if (imeAnimations.isEmpty()) applyContentPadding(insets)

      // inset 是物理像素，CSS 像素要除以 density，否则高分屏上会多留出两三倍的空白
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
      val cutout = insets.getInsets(WindowInsetsCompat.Type.displayCutout())
      val density = resources.displayMetrics.density
      safeAreaTopCssPx = maxOf(bars.top, cutout.top) / density
      pushSafeAreaTop()
      insets
    }
    ViewCompat.setWindowInsetsAnimationCallback(
      content,
      object : WindowInsetsAnimationCompat.Callback(
        WindowInsetsAnimationCompat.Callback.DISPATCH_MODE_CONTINUE_ON_SUBTREE,
      ) {
        override fun onPrepare(animation: WindowInsetsAnimationCompat) {
          if ((animation.typeMask and WindowInsetsCompat.Type.ime()) != 0) {
            imeAnimations.add(animation)
          }
        }

        override fun onProgress(
          insets: WindowInsetsCompat,
          runningAnimations: MutableList<WindowInsetsAnimationCompat>,
        ): WindowInsetsCompat {
          if (runningAnimations.any { (it.typeMask and WindowInsetsCompat.Type.ime()) != 0 }) {
            applyContentPadding(insets)
          }
          return insets
        }

        override fun onEnd(animation: WindowInsetsAnimationCompat) {
          // 结束与取消都重新读取当前 inset；重叠动画未结束时不能套回旧终态。
          if (imeAnimations.remove(animation) && imeAnimations.isEmpty()) {
            ViewCompat.requestApplyInsets(content)
          }
        }
      },
    )
  }

  /**
   * 把顶部安全区高度写进 CSS 自定义属性。
   *
   * 与 --app-height 同一套路：原生量、前端用。
   *
   * 必须重试：inset 回调与 onWebViewCreate 都发生在页面加载之前，那时 document 还是
   * about:blank，写进去的自定义属性会随文档被替换而丢失（实测表现为状态栏与内容重叠）。
   * 因此这里要等到真实文档就位（协议不是 about: 且已过 loading 阶段）才算写成功，
   * 否则每 250ms 重试，最多 ~5 秒。写成功后不再重试；旋转屏幕、显示切换会再次触发
   * inset 回调，届时重新写入。
   *
   * 顺手把值存进 localStorage：同样的「换文档就丢」也发生在页面加载之后 ——
   * 注册/忘记密码（移动端没有多窗口，退化成整页跳转）、切换服务器地址、错误边界重载
   * 都会换掉 document，而那时不会再有 inset 回调来补发。前端 restoreSafeAreaTop()
   * 在首帧前从 localStorage 取回来。
   */
  private fun pushSafeAreaTop(retries: Int = 20) {
    val target = webView ?: return
    val value = "%.2f".format(safeAreaTopCssPx)
    target.evaluateJavascript(
      "(function(){" +
        "if(location.protocol==='about:'||document.readyState==='loading')return 'retry';" +
        "document.documentElement.style.setProperty('--safe-area-top','${value}px');" +
        "try{localStorage.setItem('yuanchat.safeAreaTop','${value}')}catch(e){}" +
        "return 'ok'})()",
    ) { result ->
      if (result != "\"ok\"" && retries > 0) {
        target.postDelayed({ pushSafeAreaTop(retries - 1) }, 250)
      }
    }
  }

  /**
   * 在 WebView 之前拦下返回键。
   *
   * 关键点：`android.webkit.WebView` 自己会处理 KEYCODE_BACK —— 有历史就 `goBack()`
   * 并把事件吞掉，只有无历史可退时才漏给 Activity 的 OnBackPressedDispatcher。
   * 于是「在设置页按返回跳回上一个访问过的标签页」正是 WebView 在做 history.back()，
   * 我们注册的 dispatcher 回调根本没被调用（这也是最初「返回只会退出应用」的另一半原因：
   * 那种情形下 WebView 恰好没有历史）。
   *
   * 按键路径必须在 dispatchKeyEvent 这一层截断；手势返回在部分机型上走 dispatcher，
   * 因此两条路都保留，各自汇到同一个 handleBack()。DOWN 与 UP 都要吞，
   * 只在 UP 时执行，避免长按重复触发。
   */
  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (event.keyCode != KeyEvent.KEYCODE_BACK) return super.dispatchKeyEvent(event)
    if (event.action == KeyEvent.ACTION_UP) handleBack()
    return true
  }

  /**
   * 返回键委托给前端。
   *
   * 前端 window.__androidBack__ 同步返回是否已消费本次返回：
   * true 表示它收起了弹窗 / 相机 / 内部栈或做了路由回退；false 表示已在根路由，
   * 此时才退出应用。前端还没挂上处理器时按原样退出，与改动前行为一致。
   */
  private fun registerBackHandler() {
    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() = handleBack()
      },
    )
  }

  /**
   * 问前端要不要消费这次返回。
   *
   * 前端 window.__androidBack__ 同步返回 true 表示它收起了弹窗 / 相机 / 内部栈，
   * 或做了路由回退；返回 false 表示已在根页面且确认过退出意图，此时才 finish。
   * 前端还没挂上处理器（首帧之前）时按原样退出，与改动前行为一致。
   */
  private fun handleBack() {
    val target = webView
    if (target == null) {
      finish()
      return
    }
    target.evaluateJavascript(
      "(function(){try{return window.__androidBack__?window.__androidBack__():false}" +
        "catch(e){return false}})()",
    ) { result ->
      if (result != "true") finish()
    }
  }
}
