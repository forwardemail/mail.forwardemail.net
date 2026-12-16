package net.forwardemail.mailbackground

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkManager
import org.json.JSONObject
import java.util.Calendar
import java.util.concurrent.TimeUnit

/** Never look in the background. */
internal const val MODE_OFF = "off"
/** Look about every fifteen minutes, when the system allows (CheckWorker). */
internal const val MODE_PERIODIC = "periodic"
/** Stay connected to each inbox, with a permanent notification (WatchService). */
internal const val MODE_WATCH = "watch"

private const val CHANNEL_NEW_MAIL = "new-mail"
private const val CHANNEL_WATCHING = "mail-watch"
private const val WORK_PERIODIC = "mail-background-periodic"
private const val PREFERENCES = "mail-background"
private const val LAST_CHECK = "lastCheck"
private const val MODE = "mode"
private const val MINUTES = "minutes"
private const val LAST_FOUND = "lastFound"
private const val LAST_FAILED = "lastFailed"
/** How long one periodic look may take. The system allows a job ten minutes. */
private const val CHECK_SECONDS = 60
/** How long the look on leaving the screen may take, and still count as one. */
private const val LEAVING_SECONDS = 10

/** What the app handed over: the mode, the engine's accounts and its folder. */
internal class Settings(val mode: String, val config: String, val dir: String) {
  /** False when no account is listed: the mode is kept, and nothing runs. */
  val hasAccounts: Boolean
    get() = try {
      (JSONObject(config).optJSONArray("accounts")?.length() ?: 0) > 0
    } catch (_: Exception) {
      false
    }
}

/** The battery, as the phone reports it. `level` is percent, or -1. */
internal class Power(val level: Int, val charging: Boolean, val saver: Boolean)

/**
 * What to do right now (Engine.plan): keep a connection open or not, how
 * many minutes between looks on the timer, and whether to look at all.
 */
internal class Plan(
  val connect: Boolean,
  val minutes: Long,
  val paused: Boolean,
  val low: Boolean
)

/**
 * The parts the job, the service and the plugin share: what was stored, when
 * to run, and the notifications.
 */
internal object Background {
  /**
   * True while the app's window is on screen. The page announces new mail
   * itself then, so a run only notes how far each inbox was read.
   */
  @Volatile
  var visible = false

  /** One look at a time: the job and the look on leaving the app can meet. */
  private val checking = Any()

  /** Held for each change to what is stored, and by `apply`. */
  private val storing = Any()

  /**
   * Counts the changes to what the app handed over. A look or a watch that
   * began before a change does not write what it kept afterwards: the
   * accounts it knew may be gone, or all of it turned off.
   */
  @Volatile
  var epoch = 0
    private set

  private fun preferences(context: Context) =
    context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

  /**
   * The mode the user chose. Kept in the open beside the encrypted settings
   * (it is no secret), so that settings which can no longer be read are told
   * from "off", and the app hands the accounts over again.
   */
  fun mode(context: Context): String {
    val mode = preferences(context).getString(MODE, MODE_OFF)
    return if (mode == MODE_PERIODIC || mode == MODE_WATCH) mode else MODE_OFF
  }

  fun settings(context: Context): Settings? {
    if (mode(context) == MODE_OFF) return null
    val text = Store.read(context, Store.SETTINGS)
    if (text == null) {
      // Not readable any more: no use to anyone, and it holds passwords.
      if (Store.has(context, Store.SETTINGS)) Store.clear(context)
      return null
    }
    return try {
      val json = JSONObject(text)
      val mode = json.optString("mode")
      if (mode != MODE_PERIODIC && mode != MODE_WATCH) return null
      Settings(mode, json.getString("config"), json.optString("dir"))
    } catch (_: Exception) {
      null
    }
  }

  /**
   * The settings, with the count of changes they belong to: read together,
   * so that what a run keeps is never checked against a count that is older
   * or newer than the accounts it was given.
   */
  fun current(context: Context): Pair<Int, Settings?> =
    synchronized(storing) { Pair(epoch, settings(context)) }

  /** Store what the app handed over, or forget everything for "off". */
  fun save(context: Context, mode: String, config: String, dir: String): Boolean {
    synchronized(storing) {
      if (mode == MODE_OFF) {
        epoch += 1
        preferences(context).edit()
          .putString(MODE, MODE_OFF)
          .remove(LAST_CHECK)
          .remove(LAST_FOUND)
          .remove(LAST_FAILED)
          .apply()
        Store.clear(context)
        return true
      }
      val text = JSONObject().put("mode", mode).put("config", config).put("dir", dir).toString()
      // Handed the same again (the app was opened): what runs stays as it is.
      if (mode(context) == mode && Store.read(context, Store.SETTINGS) == text) return true
      epoch += 1
      if (!Store.write(context, Store.SETTINGS, text)) return false
      preferences(context).edit().putString(MODE, mode).apply()
      // Nobody left to look at: nothing is kept about anybody.
      if (!Settings(mode, config, dir).hasAccounts) Store.remove(context, Store.STATE)
      return true
    }
  }

  /** Keep what a look learned, unless what was handed over changed since `at`. */
  private fun keep(context: Context, state: String, at: Int): Boolean {
    synchronized(storing) {
      if (at != epoch) return false
      Store.write(context, Store.STATE, state)
      return true
    }
  }

  fun power(context: Context): Power {
    val battery = context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
    val saver = (context.getSystemService(Context.POWER_SERVICE) as? PowerManager)
      ?.isPowerSaveMode == true
    val level = battery?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
    return Power(
      // A phone that cannot say answers with 0 or the lowest number there is.
      if (level in 1..100) level else -1,
      battery?.isCharging == true,
      saver
    )
  }

  /**
   * What the battery and the user's choices call for right now. The engine
   * decides (one rule for Android and iOS); if it cannot be asked, what the
   * user chose stands, every fifteen minutes.
   */
  fun plan(context: Context, settings: Settings): Plan {
    val connect = settings.mode == MODE_WATCH
    return try {
      val power = power(context)
      val json = JSONObject(
        Engine.plan(settings.config, connect, power.level, power.charging, power.saver)
      )
      Plan(
        json.getBoolean("connect"),
        json.getLong("minutes").coerceIn(15, 12 * 60),
        json.getBoolean("paused"),
        json.getBoolean("low")
      )
    } catch (_: Throwable) {
      Plan(connect, 15, paused = false, low = false)
    }
  }

  /**
   * Make what runs match the stored mode and the battery. Called when the
   * mode changes, when the app starts, after the phone restarts, and by the
   * job and the service when the battery calls for something else.
   */
  fun apply(context: Context) {
    val app = context.applicationContext
    synchronized(storing) {
      val settings = settings(app)
      val work = WorkManager.getInstance(app)
      if (settings == null || !settings.hasAccounts) {
        work.cancelUniqueWork(WORK_PERIODIC)
        preferences(app).edit().remove(MINUTES).apply()
        WatchService.stop(app)
        return
      }
      // In both modes: with the service, the job is what looks while the
      // battery is low, and when the system has ended the service and will
      // not let it start again from the background.
      val minutes = plan(app, settings).minutes
      val scheduled = preferences(app).getLong(MINUTES, 0)
      work.enqueueUniquePeriodicWork(
        WORK_PERIODIC,
        // Kept as it is while nothing changed, so opening the app does not
        // put the next look off; replaced when the time between looks did.
        if (minutes == scheduled) ExistingPeriodicWorkPolicy.KEEP
        else ExistingPeriodicWorkPolicy.UPDATE,
        PeriodicWorkRequest.Builder(CheckWorker::class.java, minutes, TimeUnit.MINUTES)
          .setConstraints(online())
          .build()
      )
      preferences(app).edit().putLong(MINUTES, minutes).apply()
      // The service decides for itself whether to connect or to wait for a
      // better battery (WatchService.refresh).
      if (settings.mode == MODE_WATCH) WatchService.start(app) else WatchService.stop(app)
    }
  }

  private fun online() =
    Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

  /**
   * The app left the screen. With the periodic job, note now how far each
   * inbox was read, so mail the user has just seen in the app is not
   * announced by the next look. (The service keeps that up to date itself.)
   * Blocks: call it off the main thread.
   *
   * It runs at once, in the seconds the system leaves an app that has just
   * gone, and not as a job: a job held back until the phone is online again
   * would note, without a word, mail that arrived long after the user left.
   */
  fun leftScreen(context: Context) {
    val settings = settings(context.applicationContext)
    if (settings?.mode != MODE_PERIODIC || !settings.hasAccounts) return
    check(context, LEAVING_SECONDS, quietUntil = SystemClock.elapsedRealtime() + 15_000)
  }

  /**
   * Look at every inbox once and announce what is new.
   *
   * With `quietUntil` (a time on the clock that keeps running while the
   * phone sleeps), nothing is announced when the look is done by then: it
   * is the look on leaving the screen. Done later than that, the app was
   * frozen in the middle and woke with an answer from who knows when, so
   * what it found is announced like any other look's.
   */
  fun check(
    context: Context,
    seconds: Int = CHECK_SECONDS,
    quietUntil: Long = 0,
    run: Long = Engine.newRun()
  ) {
    val app = context.applicationContext
    synchronized(checking) {
      val (at, stored) = current(app)
      val settings = stored?.takeIf { it.hasAccounts } ?: return
      val state = Store.read(app, Store.STATE) ?: ""
      val answer = try {
        JSONObject(Engine.check(settings.config, state, settings.dir, seconds, run))
      } catch (_: Throwable) {
        return
      }
      if (answer.has("error")) return
      val kept = answer.optJSONObject("state")?.toString() ?: return
      if (!keep(app, kept, at)) return
      if (answer.optInt("looked") > 0) checked(app)
      // How the look went, for the settings card: how many new messages it
      // found, and how many accounts it could not read.
      preferences(app).edit()
        .putInt(LAST_FOUND, answer.optJSONArray("mail")?.length() ?: 0)
        .putInt(LAST_FAILED, answer.optJSONArray("failed")?.length() ?: 0)
        .apply()
      if (SystemClock.elapsedRealtime() > quietUntil) announce(app, settings.config, answer)
    }
  }

  /**
   * What the service's watch said (Engine.Listener). `at` is `epoch` as it
   * was when the watch began.
   */
  fun heard(context: Context, config: String, event: String, at: Int) {
    val app = context.applicationContext
    val json = try {
      JSONObject(event)
    } catch (_: Exception) {
      return
    }
    json.optJSONObject("state")?.let {
      if (!keep(app, it.toString(), at)) return
      checked(app)
      // Connected and reading: nothing is failing.
      preferences(app).edit().putInt(LAST_FAILED, 0).apply()
    }
    json.optJSONArray("mail")?.let {
      preferences(app).edit().putInt(LAST_FOUND, it.length()).apply()
    }
    if (json.has("mail") && at == epoch) announce(app, config, json)
  }

  private fun checked(context: Context) {
    preferences(context).edit().putLong(LAST_CHECK, System.currentTimeMillis()).apply()
  }

  /** New messages the last look found, and accounts it could not read. */
  fun lastFound(context: Context): Int = preferences(context).getInt(LAST_FOUND, 0)

  fun lastFailed(context: Context): Int = preferences(context).getInt(LAST_FAILED, 0)

  /** The minutes between looks the job is scheduled with now, or 0. */
  fun scheduledMinutes(context: Context): Long = preferences(context).getLong(MINUTES, 0)

  /** When an inbox was last read in the background, in milliseconds, or 0. */
  fun lastCheck(context: Context): Long = preferences(context).getLong(LAST_CHECK, 0)

  /**
   * Inside the quiet hours of Settings > Notifications, which the app hands
   * over with the accounts as `"quiet":{"from":"22:00","to":"07:00"}`. The
   * same rule as inQuietHours in src/utils/notification-rules.ts.
   */
  fun quiet(config: String, now: Calendar = Calendar.getInstance()): Boolean {
    val quiet = try {
      JSONObject(config).optJSONObject("quiet")
    } catch (_: Exception) {
      null
    } ?: return false
    val from = minutes(quiet.optString("from")) ?: return false
    val to = minutes(quiet.optString("to")) ?: return false
    if (from == to) return false
    val at = now.get(Calendar.HOUR_OF_DAY) * 60 + now.get(Calendar.MINUTE)
    return if (from < to) at >= from && at < to else at >= from || at < to
  }

  private fun minutes(time: String): Int? {
    val parts = time.split(":")
    if (parts.size != 2) return null
    val hours = parts[0].toIntOrNull() ?: return null
    val minutes = parts[1].toIntOrNull() ?: return null
    if (hours !in 0..23 || minutes !in 0..59) return null
    return hours * 60 + minutes
  }

  private fun announce(context: Context, config: String, answer: JSONObject) {
    val mail = answer.optJSONArray("mail") ?: return
    if (mail.length() == 0 || visible || quiet(config)) return
    for (index in 0 until mail.length()) {
      val message = mail.optJSONObject(index) ?: continue
      newMail(context, message)
    }
  }

  private fun mayNotify(context: Context): Boolean =
    Build.VERSION.SDK_INT < 33 ||
      context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
      PackageManager.PERMISSION_GRANTED

  /** Whether the system lets this app show notifications at all. */
  fun notificationsAllowed(context: Context): Boolean {
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    return mayNotify(context) && (Build.VERSION.SDK_INT < 24 || manager.areNotificationsEnabled())
  }

  private fun builder(context: Context, channel: String): Notification.Builder =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(context, channel)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(context)
    }

  private fun smallIcon(context: Context): Int {
    // The monochrome icon the other notifications use; the app's icon if a
    // build has none.
    val icon = context.resources.getIdentifier("ic_notification", "drawable", context.packageName)
    return if (icon != 0) icon else context.applicationInfo.icon
  }

  /** Opens the app, as tapping its icon does. */
  private fun openApp(context: Context, request: Int): PendingIntent? {
    val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)
      ?.apply { addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP) }
      ?: return null
    return PendingIntent.getActivity(
      context,
      request,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }

  private fun newMail(context: Context, message: JSONObject) {
    if (!mayNotify(context)) return
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      // The same channel, by the same name, as the app's other new-mail
      // notifications (initNotificationChannels in notification-bridge.js).
      manager.createNotificationChannel(
        NotificationChannel(CHANNEL_NEW_MAIL, "New Mail", NotificationManager.IMPORTANCE_HIGH)
          .apply { description = "Notifications for new email messages" }
      )
    }
    // One notification a message: the same message found twice replaces
    // itself.
    val id = (message.optString("account") + ":" + message.optLong("uid")).hashCode()
    val title = message.optString("title").take(128).ifBlank { "New email" }
    val body = message.optString("body").take(512)
    val account = message.optString("subtitle").take(128)
    val notification = builder(context, CHANNEL_NEW_MAIL)
      .setSmallIcon(smallIcon(context))
      .setContentTitle(title)
      .apply {
        if (body.isNotEmpty()) setContentText(body)
        if (account.isNotEmpty()) setSubText(account)
      }
      .setCategory(Notification.CATEGORY_EMAIL)
      // What it says was already cut down to the level chosen in Settings;
      // the lock screen shows no more than "New email" either way.
      .setVisibility(Notification.VISIBILITY_PRIVATE)
      .setAutoCancel(true)
      .setContentIntent(openApp(context, id))
      .build()
    try {
      manager.notify(id, notification)
    } catch (_: Exception) {
      // Notifications were turned off between the check and here.
    }
  }

  /** Show the service's notification again, as connected or as waiting. */
  fun showWatching(context: Context, id: Int, paused: Boolean) {
    try {
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      manager.notify(id, watching(context, paused))
    } catch (_: Exception) {
      // Notifications are off; the service runs all the same.
    }
  }

  /** The permanent notification a foreground service has to show. */
  fun watching(context: Context, paused: Boolean = false): Notification {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      manager.createNotificationChannel(
        NotificationChannel(
          CHANNEL_WATCHING,
          "Connection for new mail",
          NotificationManager.IMPORTANCE_MIN
        ).apply {
          description = "Shown while the app stays connected to your mail provider"
          setShowBadge(false)
        }
      )
    }
    return builder(context, CHANNEL_WATCHING)
      .setSmallIcon(smallIcon(context))
      .setContentTitle(if (paused) "Saving battery" else "Connected for new mail")
      .setContentText(
        if (paused) "The connection for new mail is closed until the battery is better."
        else "Staying connected to your mail provider so new mail shows at once."
      )
      .setOnlyAlertOnce(true)
      .setOngoing(true)
      .setContentIntent(openApp(context, 0))
      .build()
  }
}
