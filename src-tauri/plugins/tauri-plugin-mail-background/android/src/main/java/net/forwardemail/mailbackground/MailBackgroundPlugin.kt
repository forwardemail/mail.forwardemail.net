package net.forwardemail.mailbackground

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.PowerManager
import android.provider.Settings as SystemSettings
import android.webkit.WebView
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class ConfigureArgs {
  var mode: String = MODE_OFF
  var config: String = ""
  var dir: String = ""
}

/**
 * The app's end of looking for new mail in the background. Called from the
 * mail engine's commands (src-tauri/src/mail/mod.rs), never by the page
 * directly: the engine checks the accounts before they are stored here.
 */
@TauriPlugin
class MailBackgroundPlugin(private val activity: Activity) : Plugin(activity) {
  override fun load(webView: WebView) {
    Background.visible = true
    // Off the main thread: reading the settings decrypts a file.
    Thread {
      try {
        Background.apply(activity)
      } catch (_: Throwable) {
        // Stays as it was until the page hands the accounts over again.
      }
    }.start()
  }

  override fun onResume() {
    Background.visible = true
  }

  override fun onStop() {
    Background.visible = false
    val context = activity.applicationContext
    Thread {
      try {
        Background.leftScreen(context)
      } catch (_: Throwable) {
        // The next periodic look still runs.
      }
    }.start()
  }

  @Command
  fun configure(invoke: Invoke) {
    val args = invoke.parseArgs(ConfigureArgs::class.java)
    val mode = args.mode
    if (mode != MODE_OFF && mode != MODE_PERIODIC && mode != MODE_WATCH) {
      invoke.reject("unsupported")
      return
    }
    val context = activity.applicationContext
    Thread {
      try {
        if (!Background.save(context, mode, args.config, args.dir)) {
          invoke.reject("The accounts could not be stored on this device")
          return@Thread
        }
        Background.apply(context)
        invoke.resolve(JSObject())
      } catch (error: Throwable) {
        invoke.reject(error.message ?: "The background check could not be set up")
      }
    }.start()
  }

  @Command
  fun status(invoke: Invoke) {
    val context = activity.applicationContext
    Thread {
      try {
        val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        val result = JSObject()
        // The mode the user chose, also when what was stored with it can
        // no longer be read: the page then hands the accounts over again.
        result.put("mode", Background.mode(context))
        result.put("modes", JSArray().put(MODE_PERIODIC).put(MODE_WATCH))
        result.put("notifications", Background.notificationsAllowed(context))
        // False when the system may cut the connection while the phone sleeps.
        result.put("unrestricted", power.isIgnoringBatteryOptimizations(context.packageName))
        result.put("lastCheck", Background.lastCheck(context))
        result.put("lastFound", Background.lastFound(context))
        result.put("lastFailed", Background.lastFailed(context))
        // What the battery calls for right now, for the card to say so.
        val battery = Background.power(context)
        result.put("batteryLevel", battery.level)
        result.put("charging", battery.charging)
        result.put("batterySaver", battery.saver)
        Background.settings(context)?.let { settings ->
          val plan = Background.plan(context, settings)
          result.put("low", plan.low)
          result.put("paused", plan.paused)
          result.put("minutes", plan.minutes)
          result.put("connected", settings.mode == MODE_WATCH && plan.connect)
        }
        invoke.resolve(result)
      } catch (error: Throwable) {
        invoke.reject(error.message ?: "unavailable")
      }
    }.start()
  }

  /** The system's list of apps and their battery limits, for the user to change. */
  @Command
  fun openBatterySettings(invoke: Invoke) {
    try {
      activity.startActivity(
        Intent(SystemSettings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      )
      invoke.resolve(JSObject())
    } catch (_: Exception) {
      invoke.reject("unavailable")
    }
  }
}
