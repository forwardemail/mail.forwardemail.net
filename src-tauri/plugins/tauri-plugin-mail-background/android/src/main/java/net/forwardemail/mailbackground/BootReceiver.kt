package net.forwardemail.mailbackground

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * After the phone restarts, or the app is updated, nothing of the app runs
 * until it is opened. This starts the chosen way of looking again.
 */
class BootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent?) {
    val action = intent?.action
    if (action != Intent.ACTION_BOOT_COMPLETED && action != Intent.ACTION_MY_PACKAGE_REPLACED) {
      return
    }
    val pending = goAsync()
    Thread {
      try {
        Background.apply(context)
      } catch (_: Throwable) {
        // Opening the app starts it instead.
      } finally {
        pending.finish()
      }
    }.start()
  }
}
