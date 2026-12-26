package net.forwardemail.mail

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.ClientCertRequest
import android.webkit.HttpAuthHandler
import android.webkit.RenderProcessGoneDetail
import android.webkit.SafeBrowsingResponse
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.enableEdgeToEdge
import androidx.annotation.RequiresApi
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

// The longest link the app accepts (MAX_DEEP_LINK_LEN in src-tauri/src/lib.rs).
private const val MAX_DEEP_LINK_LENGTH = 8192

// How often, and how many times, shared text is offered to a page that is not
// ready for it yet: still loading, or signed out (five minutes in all).
private const val SHARE_RETRY_MS = 500L
private const val SHARE_MAX_ATTEMPTS = 600

// When, after a link has come in, the page is asked to look for it.
private val LINK_CHECKS_MS = longArrayOf(300, 1500)

class MainActivity : TauriActivity() {
  private var webView: WebView? = null
  private var crashClientInstallAttempts = 0
  private val shareHandler = Handler(Looper.getMainLooper())

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    // Android ended the process and is bringing the activity back with the
    // intent that first started it, or the user reopened it from Recents after
    // leaving with Back. That tap, link or share was handled then.
    val fromHistory = (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
    if (savedInstanceState != null || fromHistory) intent = Intent(Intent.ACTION_MAIN)
    openSendToAsLink(intent)
    super.onCreate(savedInstanceState)
    // Up to Android 10 the keyboard is only part of the insets below when the
    // window is resized for it. Without that the page kept its height, and what
    // is at its foot (a sheet, Send) was behind the keyboard.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
      @Suppress("DEPRECATION")
      window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    }
    handleShareIntent(intent)

    // Pad the activity's root content view with system bar insets so the WebView
    // is sized inside the safe area. The native padding is the source of truth for
    // inset safety; CSS env(safe-area-inset-*) returns 0 inside the padded WebView,
    // which is correct (the padding already shifted content out of the bars).
    val rootView = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(rootView) { view, insets ->
      val systemBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
      val imeInsets = insets.getInsets(WindowInsetsCompat.Type.ime())
      val bottomInset = maxOf(systemBars.bottom, imeInsets.bottom)
      view.setPadding(systemBars.left, systemBars.top, systemBars.right, bottomInset)
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(rootView)
  }

  override fun onWebViewCreate(webView: WebView) {
    this.webView = webView

    // Trigger an initial insets pass now that the WebView exists
    ViewCompat.requestApplyInsets(findViewById(android.R.id.content))

    // Wry installs its WebViewClient after this callback returns, so wait for
    // the current main thread task to finish before wrapping it.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Handler(Looper.getMainLooper()).post { installRenderCrashRecovery(webView) }
    }
  }

  // A crashed or OOM-killed WebView renderer takes the whole app down because
  // the default WebViewClient does not handle onRenderProcessGone. Wrap wry's
  // client with one that restarts the app cleanly instead.
  @RequiresApi(Build.VERSION_CODES.O)
  private fun installRenderCrashRecovery(webView: WebView) {
    val current = webView.webViewClient
    if (current is RenderCrashRecoveryClient) return
    if (current.javaClass == WebViewClient::class.java) {
      // Wry has not installed its client yet. Retry briefly, then give up
      // rather than wrap the wrong client and lose asset interception.
      if (crashClientInstallAttempts < 20) {
        crashClientInstallAttempts += 1
        Handler(Looper.getMainLooper()).postDelayed({ installRenderCrashRecovery(webView) }, 50)
      } else {
        Logger.warn("Render crash recovery not installed, wry WebViewClient never appeared")
      }
      return
    }
    webView.webViewClient = RenderCrashRecoveryClient(current)
  }

  override fun onNewIntent(intent: Intent) {
    openSendToAsLink(intent)
    // When the process was gone, this runs before the plugins have loaded, and
    // they read the activity's intent once they do.
    setIntent(intent)
    super.onNewIntent(intent)
    handleShareIntent(intent)
    if (intent.action == Intent.ACTION_VIEW) askForLinks()
  }

  // A link that comes to the running app is queued in Rust, and the event that
  // tells the page can wait until something else wakes the event loop (seen on
  // Android 15 and later): the link opened nothing until the next tap. Have the
  // page look in the queue itself (initTauriBridge in src/utils/tauri-bridge.js).
  private fun askForLinks() {
    for (delay in LINK_CHECKS_MS) {
      webView?.postDelayed({
        webView?.evaluateJavascript("window.dispatchEvent(new Event('app:check-links'))", null)
      }, delay)
    }
  }

  override fun onDestroy() {
    shareHandler.removeCallbacksAndMessages(null)
    super.onDestroy()
  }

  // "Send email to" in another app sends ACTION_SENDTO, which the deep-link
  // plugin ignores. Turn it into the ACTION_VIEW a browser sends for a mailto:
  // link, with the fields the app put in extras added to the link.
  private fun openSendToAsLink(intent: Intent) {
    if (intent.action != Intent.ACTION_SENDTO) return
    var link = intent.dataString ?: return
    if (!link.startsWith("mailto:", ignoreCase = true)) return
    val extras = listOf(
      "to" to intent.getStringArrayExtra(Intent.EXTRA_EMAIL)?.joinToString(","),
      "cc" to intent.getStringArrayExtra(Intent.EXTRA_CC)?.joinToString(","),
      "bcc" to intent.getStringArrayExtra(Intent.EXTRA_BCC)?.joinToString(","),
      "subject" to intent.getStringExtra(Intent.EXTRA_SUBJECT),
      "body" to intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
    )
    for ((key, value) in extras) {
      if (value.isNullOrEmpty() || Regex("[?&]$key=", RegexOption.IGNORE_CASE).containsMatchIn(link)) continue
      val longer = link + (if (link.contains('?')) "&" else "?") + key + "=" + Uri.encode(value)
      if (longer.length <= MAX_DEEP_LINK_LENGTH) link = longer
    }
    intent.action = Intent.ACTION_VIEW
    intent.data = Uri.parse(link)
  }

  private fun handleShareIntent(intent: Intent?) {
    if (intent?.action != Intent.ACTION_SEND) return
    val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT) ?: ""
    val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString() ?: ""
    if (subject.isEmpty() && text.isEmpty()) return

    val safeSubject = escapeForJs(subject)
    val safeText = escapeForJs(text)

    val js = """
      (function() {
        var payload = { subject: "$safeSubject", text: "$safeText" };
        return !window.dispatchEvent(
          new CustomEvent('app:share-received', { detail: payload, cancelable: true })
        );
      })();
    """.trimIndent()

    // Only the newest share is kept.
    shareHandler.removeCallbacksAndMessages(null)
    offerShare(js, SHARE_MAX_ATTEMPTS)
  }

  // The page cancels the event once it has opened Compose with the text
  // (onShareReceived in src/utils/tauri-bridge.js). Until then, ask again.
  private fun offerShare(js: String, attemptsLeft: Int) {
    if (attemptsLeft <= 0) return
    val retry = { shareHandler.postDelayed({ offerShare(js, attemptsLeft - 1) }, SHARE_RETRY_MS) }
    val wv = webView
    if (wv == null) {
      retry()
    } else {
      wv.evaluateJavascript(js) { taken -> if (taken != "true") retry() }
    }
  }

  private fun escapeForJs(value: String): String {
    return value
      .replace("\\", "\\\\")
      .replace("\"", "\\\"")
      .replace("\n", "\\n")
      .replace("\r", "\\r")
      .replace("\t", "\\t")
  }
}

// Forwards every WebViewClient callback to wry's client and adds recovery for
// a dead renderer process. When the renderer crashes or is killed under memory
// pressure, the destroyed WebView cannot be reused and the Rust side still
// references it, so a clean process restart is the only way back to a working
// state. Without this, crashpad aborts the entire app.
@RequiresApi(Build.VERSION_CODES.O)
private class RenderCrashRecoveryClient(private val delegate: WebViewClient) : WebViewClient() {
  override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
    Logger.error("WebView render process gone (didCrash=${detail?.didCrash()}), restarting the app")
    if (view != null) {
      (view.parent as? ViewGroup)?.removeView(view)
      val context = view.context
      view.destroy()
      restartApp(context)
    }
    Runtime.getRuntime().exit(0)
    return true
  }

  private fun restartApp(context: Context) {
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
    val component = launch?.component ?: return
    // On Android 10+ a background activity start is silently dropped, so a
    // renderer killed while the app is backgrounded just exits without
    // popping the app back into the foreground.
    context.startActivity(Intent.makeRestartActivityTask(component))
  }

  override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean =
    delegate.shouldOverrideUrlLoading(view, request)

  @Deprecated("Deprecated in Java")
  @Suppress("DEPRECATION")
  override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean =
    delegate.shouldOverrideUrlLoading(view, url)

  override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) =
    delegate.onPageStarted(view, url, favicon)

  override fun onPageFinished(view: WebView?, url: String?) =
    delegate.onPageFinished(view, url)

  override fun onLoadResource(view: WebView?, url: String?) =
    delegate.onLoadResource(view, url)

  override fun onPageCommitVisible(view: WebView?, url: String?) =
    delegate.onPageCommitVisible(view, url)

  override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? =
    delegate.shouldInterceptRequest(view, request)

  override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) =
    delegate.onReceivedError(view, request, error)

  @Deprecated("Deprecated in Java")
  @Suppress("DEPRECATION")
  override fun onReceivedError(view: WebView?, errorCode: Int, description: String?, failingUrl: String?) =
    delegate.onReceivedError(view, errorCode, description, failingUrl)

  override fun onReceivedHttpError(view: WebView?, request: WebResourceRequest?, errorResponse: WebResourceResponse?) =
    delegate.onReceivedHttpError(view, request, errorResponse)

  override fun onFormResubmission(view: WebView?, dontResend: Message?, resend: Message?) =
    delegate.onFormResubmission(view, dontResend, resend)

  override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) =
    delegate.doUpdateVisitedHistory(view, url, isReload)

  override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) =
    delegate.onReceivedSslError(view, handler, error)

  override fun onReceivedClientCertRequest(view: WebView?, request: ClientCertRequest?) =
    delegate.onReceivedClientCertRequest(view, request)

  override fun onReceivedHttpAuthRequest(view: WebView?, handler: HttpAuthHandler?, host: String?, realm: String?) =
    delegate.onReceivedHttpAuthRequest(view, handler, host, realm)

  override fun shouldOverrideKeyEvent(view: WebView?, event: KeyEvent?): Boolean =
    delegate.shouldOverrideKeyEvent(view, event)

  override fun onUnhandledKeyEvent(view: WebView?, event: KeyEvent?) =
    delegate.onUnhandledKeyEvent(view, event)

  override fun onScaleChanged(view: WebView?, oldScale: Float, newScale: Float) =
    delegate.onScaleChanged(view, oldScale, newScale)

  override fun onReceivedLoginRequest(view: WebView?, realm: String?, account: String?, args: String?) =
    delegate.onReceivedLoginRequest(view, realm, account, args)

  @RequiresApi(Build.VERSION_CODES.O_MR1)
  override fun onSafeBrowsingHit(view: WebView?, request: WebResourceRequest?, threatType: Int, callback: SafeBrowsingResponse?) =
    delegate.onSafeBrowsingHit(view, request, threatType, callback)
}
