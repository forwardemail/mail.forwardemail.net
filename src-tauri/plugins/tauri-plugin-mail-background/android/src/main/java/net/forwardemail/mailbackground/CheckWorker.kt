package net.forwardemail.mailbackground

import android.content.Context
import androidx.work.Worker
import androidx.work.WorkerParameters

/**
 * One look at every inbox, run by the system about every fifteen minutes
 * while the phone is online.
 */
class CheckWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
  /** This job's own look, so that stopping it stops nothing else. */
  private val run = Engine.newRun()

  override fun doWork(): Result {
    val context = applicationContext
    val settings = Background.settings(context)?.takeIf { it.hasAccounts }
      ?: return Result.success()
    // The battery may call for something else than when this was scheduled:
    // looks further apart or closer together, or none at all.
    val plan = Background.plan(context, settings)
    if (plan.minutes != Background.scheduledMinutes(context)) Background.apply(context)
    if (settings.mode == MODE_WATCH) {
      // The service connects or lets go as the battery changes; this is a
      // nudge in case it missed one. When the system ended it, start it
      // again if that is allowed from here.
      WatchService.nudge()
      if (plan.connect && (WatchService.running || WatchService.start(context))) {
        return Result.success()
      }
    }
    if (plan.paused) return Result.success()
    Background.check(context, run = run)
    return Result.success()
  }

  override fun onStopped() {
    // The system took the job's time away (the network went, the limit was
    // reached). The look ends at once, or does not begin.
    Engine.stop(run)
  }
}
