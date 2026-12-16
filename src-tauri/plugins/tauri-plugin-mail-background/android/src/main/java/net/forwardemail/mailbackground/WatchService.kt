package net.forwardemail.mailbackground

import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.os.BatteryManager
import android.os.Build
import android.os.IBinder

private const val NOTIFICATION_ID = 0x6d61696c
private const val ACTION_STOP = "net.forwardemail.mailbackground.STOP"

/**
 * Keeps the mail engine parked on each inbox (IMAP IDLE) while the app is in
 * the background, so new mail is announced at once. Android only lets a
 * process keep its connections with a foreground service and its permanent
 * notification.
 *
 * While the battery is low (as the user set it under Settings) the service
 * stays, with its connections closed, and the periodic job looks instead.
 * It hears of every change to the battery, and connects again by itself
 * once the battery is better: a service that had ended could not be
 * started again from the background.
 */
class WatchService : Service() {
  companion object {
    /** True between this service being created and destroyed. */
    @Volatile
    var running = false
      private set

    /** True from a start being asked for until the service is destroyed. */
    @Volatile
    private var wanted = false

    @Volatile
    private var instance: WatchService? = null

    /** Have the running service look at the battery and the settings again. */
    fun nudge() {
      instance?.refresh()
    }

    /** Whether the system let it start. From the background it may not. */
    fun start(context: Context): Boolean {
      return try {
        val intent = Intent(context, WatchService::class.java)
        wanted = true
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          context.startForegroundService(intent)
        } else {
          context.startService(intent)
        }
        true
      } catch (_: Exception) {
        wanted = running
        false
      }
    }

    /**
     * Ask the service to end itself. Not stopService: a service that was
     * asked to start in the foreground and is ended before it has shown its
     * notification takes the whole app down with it.
     */
    fun stop(context: Context) {
      if (!running && !wanted) return
      try {
        context.startService(Intent(context, WatchService::class.java).setAction(ACTION_STOP))
      } catch (_: Exception) {
        // Not allowed from the background, where no start can be pending
        // either: ending it from outside is safe then.
        try {
          context.stopService(Intent(context, WatchService::class.java))
        } catch (_: Exception) {
          // It was not running.
        }
      }
    }
  }

  private val lock = Any()
  private var watcher: Thread? = null
  /** The watcher's run in the engine, to stop it by. */
  private var watcherRun = 0L
  /** The accounts the watcher was started with. */
  private var watching: String? = null
  private var destroyed = false
  /** Waiting for a better battery, with no connection open. */
  private var paused = false

  /** Every change to the battery's level, to charging and to Battery Saver. */
  private val battery = object : BroadcastReceiver() {
    private var seen = ""

    override fun onReceive(context: Context?, intent: Intent?) {
      // The battery reports its temperature and voltage through the same
      // broadcast, every few seconds on some phones. Only its level and
      // whether it is plugged in matter here.
      if (intent?.action == Intent.ACTION_BATTERY_CHANGED) {
        val now = "${intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)}/" +
          "${intent.getIntExtra(BatteryManager.EXTRA_PLUGGED, -1)}"
        if (now == seen) return
        seen = now
      }
      refresh()
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    running = true
    instance = this
    val changes = IntentFilter().apply {
      addAction(Intent.ACTION_BATTERY_CHANGED)
      addAction(Intent.ACTION_POWER_CONNECTED)
      addAction(Intent.ACTION_POWER_DISCONNECTED)
      addAction("android.os.action.POWER_SAVE_MODE_CHANGED")
    }
    try {
      if (Build.VERSION.SDK_INT >= 33) {
        registerReceiver(battery, changes, Context.RECEIVER_NOT_EXPORTED)
      } else {
        registerReceiver(battery, changes)
      }
    } catch (_: Exception) {
      // The periodic job nudges the service instead.
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // First, whatever was asked: every start in the foreground has to be
    // answered with the notification, also one that is about to be stopped.
    try {
      val notification = Background.watching(this)
      if (Build.VERSION.SDK_INT >= 34) {
        startForeground(
          NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        )
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
    } catch (_: Exception) {
      // Not allowed right now (started again by the system while the app is
      // in the background). The periodic job looks instead.
      stopSelf()
      return START_NOT_STICKY
    }
    if (intent?.action == ACTION_STOP) {
      stopSelf()
      return START_NOT_STICKY
    }
    refresh()
    return START_STICKY
  }

  /**
   * Start watching, start again with accounts that changed, or let go of the
   * connections while the battery is low. On a thread of its own: reading
   * the settings decrypts a file.
   */
  private fun refresh() {
    val context = applicationContext
    Thread {
      val (at, stored) = Background.current(context)
      val settings = stored?.takeIf { it.mode == MODE_WATCH && it.hasAccounts }
      if (settings == null) {
        stopSelf()
        return@Thread
      }
      val connect = Background.plan(context, settings).connect
      val before: Thread?
      val run = Engine.newRun()
      synchronized(lock) {
        if (destroyed) return@Thread
        before = watcher
        if (!connect) {
          // The battery is low: close the connections and stay, to hear
          // when it is better.
          if (before != null) Engine.stop(watcherRun)
          // (so that the same accounts count as new when it connects again)
          watching = null
          if (!paused) {
            paused = true
            Background.showWatching(context, NOTIFICATION_ID, paused = true)
          }
          return@Thread
        }
        // Asked again with the same accounts (the app was opened, the
        // battery moved a percent): the connections that are parked stay.
        if (before != null && before.isAlive && watching == settings.config) return@Thread
        // The one before ends first, so two never write what they keep at
        // once. It is stopped by its own number, which holds even if it
        // has not reached the engine yet.
        if (before != null) Engine.stop(watcherRun)
        watcher = Thread.currentThread()
        watcherRun = run
        watching = settings.config
        if (paused) {
          paused = false
          Background.showWatching(context, NOTIFICATION_ID, paused = false)
        }
      }
      try {
        before?.join()
      } catch (_: InterruptedException) {
        return@Thread
      }
      val state = Store.read(context, Store.STATE) ?: ""
      try {
        Engine.watch(
          settings.config,
          state,
          settings.dir,
          run,
          object : Engine.Listener {
            override fun onEvent(json: String) {
              Background.heard(context, settings.config, json, at)
            }
          }
        )
      } catch (_: Throwable) {
        // The engine could not be loaded or ended badly.
      }
      // It only returns when told to stop, or when no account can sign in
      // any more. Without a newer watch waiting, and unless it was stopped
      // to save the battery, there is nothing left for the service to do.
      synchronized(lock) {
        if (watcher === Thread.currentThread()) {
          watcher = null
          watching = null
          if (!destroyed && !paused) stopSelf()
        }
      }
    }.apply { name = "mail-watch" }.start()
  }

  override fun onDestroy() {
    running = false
    wanted = false
    instance = null
    try {
      unregisterReceiver(battery)
    } catch (_: Exception) {
      // It was never registered.
    }
    synchronized(lock) {
      destroyed = true
      if (watcher != null) {
        try {
          Engine.stop(watcherRun)
        } catch (_: Throwable) {
          // The engine was never loaded.
        }
      }
    }
    super.onDestroy()
  }
}
