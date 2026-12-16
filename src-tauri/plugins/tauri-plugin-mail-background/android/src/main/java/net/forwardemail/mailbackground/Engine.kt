package net.forwardemail.mailbackground

/**
 * The mail engine's side of looking for new mail without the window
 * (src-tauri/src/mail/background.rs). The app's own library holds it; a job
 * or service the system started in a new process loads it here first.
 *
 * Every call blocks its thread until it is done, so none is made on the main
 * thread. The names and signatures are found by the engine from native code:
 * change them there too.
 */
object Engine {
  interface Listener {
    /** `{"mail":[…]}` or `{"state":{…}}`, on the thread that called `watch`. */
    fun onEvent(json: String)
  }

  init {
    System.loadLibrary("forwardemail_desktop_lib")
  }

  private val runs = java.util.concurrent.atomic.AtomicLong(1)

  /** A number for one `check` or `watch`, to stop that one and no other. */
  fun newRun(): Long = runs.getAndIncrement()

  /**
   * Look at every inbox once. Answers
   * `{"state":…,"mail":[…],"looked":n,"failed":[…]}` or `{"error":…}`.
   */
  external fun check(config: String, state: String, dir: String, seconds: Int, run: Long): String

  /** Stay on every inbox until `stop(run)`, or until no account can sign in. */
  external fun watch(
    config: String,
    state: String,
    dir: String,
    run: Long,
    listener: Listener
  ): String

  /**
   * What to do right now, given the battery and what the user chose
   * (`{"connect":…,"minutes":…,"paused":…,"low":…}`). `connect` says the
   * user chose a connection kept open; `level` is percent, or negative
   * when the phone does not say. Does no I/O.
   */
  external fun plan(
    config: String,
    connect: Boolean,
    level: Int,
    charging: Boolean,
    saver: Boolean
  ): String

  /** End that run, whether it has begun or is about to. */
  external fun stop(run: Long)
}
