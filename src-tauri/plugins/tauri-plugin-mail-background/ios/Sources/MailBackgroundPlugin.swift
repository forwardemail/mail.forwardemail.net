import BackgroundTasks
import Foundation
import Security
import Tauri
import UIKit
import UserNotifications

// New mail on other providers while the app is in the background.
//
// iOS suspends the app within seconds of leaving the screen and closes its
// connections, so nothing can stay connected to a mail server. What iOS
// offers is background app refresh: the system starts or wakes the app for
// about half a minute, when it chooses (how often the app is used, the
// battery and the network all count), and never when the user has turned
// Background App Refresh off or swiped the app away.
//
// On each refresh the mail engine (src-tauri/src/mail/background.rs) signs in
// to every account, looks at the inbox and says what is new, and this file
// shows it as a notification. The accounts are kept in the Keychain between
// runs, readable after the first unlock and never copied off this device.
//
// Called from Rust directly (src/lib.rs of this plugin), as
// tauri-plugin-mobile-push is: run_mobile_plugin has hung on iOS.

/// Listed under BGTaskSchedulerPermittedIdentifiers in src-tauri/Info.ios.plist.
private let REFRESH_TASK = "net.forwardemail.mail.background-refresh"
private let KEYCHAIN_SERVICE = "net.forwardemail.mail.background"
private let CONFIG = "config"
private let STATE = "state"
private let MODE_KEY = "net.forwardemail.mail-background.mode"
private let DIR_KEY = "net.forwardemail.mail-background.dir"
private let LAST_CHECK_KEY = "net.forwardemail.mail-background.last-check"
private let LAST_FOUND_KEY = "net.forwardemail.mail-background.last-found"
private let LAST_FAILED_KEY = "net.forwardemail.mail-background.last-failed"
private let MODE_OFF = "off"
private let MODE_PERIODIC = "periodic"
/// How long one look may take. A refresh is given about thirty seconds.
private let CHECK_SECONDS: UInt32 = 20
/// Minutes between looks when the engine cannot be asked.
private let DEFAULT_MINUTES = 15

// MARK: - The mail engine

/// (accounts, what was kept, the app's settings folder, seconds allowed, the
/// run's number) -> JSON, given back with MailBackgroundFree.
public typealias MailBackgroundCheck = @convention(c) (
    UnsafePointer<CChar>?, UnsafePointer<CChar>?, UnsafePointer<CChar>?, UInt32, UInt64
) -> UnsafeMutablePointer<CChar>?
public typealias MailBackgroundFree = @convention(c) (UnsafeMutablePointer<CChar>?) -> Void
/// Ends the run with that number, whether it has begun or is about to.
public typealias MailBackgroundStop = @convention(c) (UInt64) -> Void
/// (accounts with their options, whether a connection was chosen, battery
/// percent or -1, charging, Low Power Mode) -> JSON, given back with
/// MailBackgroundFree.
public typealias MailBackgroundPlan = @convention(c) (
    UnsafePointer<CChar>?, Int32, Int32, Int32, Int32
) -> UnsafeMutablePointer<CChar>?

private var engineCheck: MailBackgroundCheck?
private var engineFree: MailBackgroundFree?
private var engineStop: MailBackgroundStop?
private var enginePlan: MailBackgroundPlan?

/// The engine's entry points, handed over once when the app starts.
@_cdecl("mail_background_set_engine")
public func mailBackgroundSetEngine(
    _ check: @escaping MailBackgroundCheck,
    _ free: @escaping MailBackgroundFree,
    _ stop: @escaping MailBackgroundStop,
    _ plan: @escaping MailBackgroundPlan
) {
    engineCheck = check
    engineFree = free
    engineStop = stop
    enginePlan = plan
}

// MARK: - What is kept between runs

private enum Keychain {
    private static func query(_ name: String) -> [String: Any] {
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: KEYCHAIN_SERVICE,
            kSecAttrAccount as String: name,
        ]
    }

    static func read(_ name: String) -> String? {
        var query = self.query(name)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var found: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess,
              let data = found as? Data else {
            return nil
        }
        return String(data: data, encoding: .utf8)
    }

    @discardableResult
    static func write(_ name: String, _ text: String) -> Bool {
        guard let data = text.data(using: .utf8) else { return false }
        let updated = SecItemUpdate(
            query(name) as CFDictionary,
            [kSecValueData as String: data] as CFDictionary
        )
        if updated == errSecSuccess { return true }
        guard updated == errSecItemNotFound else { return false }
        var item = query(name)
        item[kSecValueData as String] = data
        // A refresh runs while the phone is locked, so "when unlocked" would
        // not do; "this device only" keeps it out of backups and other devices.
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    static func remove(_ name: String) {
        SecItemDelete(query(name) as CFDictionary)
    }
}

private func savedMode() -> String {
    return UserDefaults.standard.string(forKey: MODE_KEY) == MODE_PERIODIC ? MODE_PERIODIC : MODE_OFF
}

private func parsed(_ text: String) -> [String: Any]? {
    guard let data = text.data(using: .utf8) else { return nil }
    return (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any]
}

/// Whether the stored accounts list has anyone in it.
private func hasAccounts(_ config: String) -> Bool {
    return ((parsed(config)?["accounts"] as? [Any])?.isEmpty == false)
}

// MARK: - Whether the app is on screen

/// True while the app is in front. The page announces new mail itself then,
/// so a look only notes how far each inbox was read.
private var appActive = false
private let activeLock = NSLock()

/// Counts the changes to what the app handed over. A look that began before
/// a change does not keep or announce anything afterwards: the accounts it
/// knew may be gone, or all of it turned off.
private var epoch = 0
/// Numbers the looks, so that one can be stopped and no other.
private var lastRun: UInt64 = 0

private func newRun() -> UInt64 {
    activeLock.lock()
    defer { activeLock.unlock() }
    lastRun += 1
    return lastRun
}

private func setActive(_ active: Bool) {
    activeLock.lock()
    appActive = active
    activeLock.unlock()
}

private func isActive() -> Bool {
    activeLock.lock()
    defer { activeLock.unlock() }
    return appActive
}

// MARK: - The battery

private struct Power {
    /// Percent, or -1 when the phone does not say (the simulator).
    let level: Int32
    let charging: Bool
    /// Low Power Mode.
    let saver: Bool
}

/// The battery as it is now. UIDevice is asked on the main thread.
private func power() -> Power {
    let saver = ProcessInfo.processInfo.isLowPowerModeEnabled
    return onMain(Power(level: -1, charging: false, saver: saver)) {
        let device = UIDevice.current
        if !device.isBatteryMonitoringEnabled { device.isBatteryMonitoringEnabled = true }
        let level = device.batteryLevel
        let state = device.batteryState
        return Power(
            level: level < 0 ? -1 : Int32((level * 100).rounded()),
            charging: state == .charging || state == .full,
            saver: saver
        )
    }
}

private struct Plan {
    let minutes: Int
    let paused: Bool
    let low: Bool
}

/// What the battery and the user's choices call for right now. The engine
/// decides (one rule for Android and iOS); if it cannot be asked, a look
/// every fifteen minutes.
private func plan(_ config: String?) -> Plan {
    let fallback = Plan(minutes: DEFAULT_MINUTES, paused: false, low: false)
    guard let ask = enginePlan, let free = engineFree, let config = config else { return fallback }
    let now = power()
    let pointer = config.withCString { text in
        ask(text, 0, now.level, now.charging ? 1 : 0, now.saver ? 1 : 0)
    }
    guard let pointer = pointer else { return fallback }
    let answer = parsed(String(cString: pointer))
    free(pointer)
    guard let answer = answer, let minutes = (answer["minutes"] as? NSNumber)?.intValue else {
        return fallback
    }
    return Plan(
        minutes: min(max(minutes, DEFAULT_MINUTES), 12 * 60),
        paused: (answer["paused"] as? Bool) ?? false,
        low: (answer["low"] as? Bool) ?? false
    )
}

// MARK: - Looking

/// One look at a time.
private let checkQueue = DispatchQueue(label: "net.forwardemail.mail-background.check")

/// The same rule as inQuietHours in src/utils/notification-rules.ts, on the
/// `"quiet":{"from":"22:00","to":"07:00"}` the app hands over with the accounts.
private func inQuietHours(_ config: [String: Any]?, now: Date = Date()) -> Bool {
    guard let quiet = config?["quiet"] as? [String: Any],
          let from = minutes(quiet["from"] as? String),
          let to = minutes(quiet["to"] as? String),
          from != to else {
        return false
    }
    let parts = Calendar.current.dateComponents([.hour, .minute], from: now)
    let at = (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
    return from < to ? (at >= from && at < to) : (at >= from || at < to)
}

private func minutes(_ time: String?) -> Int? {
    guard let parts = time?.split(separator: ":"), parts.count == 2,
          let hours = Int(parts[0]), let minutes = Int(parts[1]),
          (0...23).contains(hours), (0...59).contains(minutes) else {
        return nil
    }
    return hours * 60 + minutes
}

private func announce(_ mail: [[String: Any]]) {
    let center = UNUserNotificationCenter.current()
    for message in mail {
        let content = UNMutableNotificationContent()
        // Already cut down by the engine to the level chosen in Settings.
        let title = (message["title"] as? String) ?? ""
        content.title = title.isEmpty ? "New email" : String(title.prefix(128))
        if let subtitle = message["subtitle"] as? String, !subtitle.isEmpty {
            content.subtitle = String(subtitle.prefix(128))
        }
        if let body = message["body"] as? String, !body.isEmpty {
            content.body = String(body.prefix(512))
        }
        content.sound = .default
        let account = (message["account"] as? String) ?? ""
        let uid = (message["uid"] as? NSNumber)?.stringValue ?? "0"
        // One notification a message: found twice, it replaces itself.
        let request = UNNotificationRequest(
            identifier: "mail-background:\(account):\(uid)",
            content: content,
            trigger: nil
        )
        center.add(request, withCompletionHandler: nil)
    }
}

/// Look at every inbox once and announce what is new, unless `silent`.
/// `done` is told whether the look ran.
///
/// A silent look (the one on leaving the screen) only stays silent when it
/// is done within half a minute. Later than that the app was suspended in
/// the middle and woke with an answer from who knows when, so what it found
/// is announced like any other look's.
private func runCheck(silent: Bool, run: UInt64, done: @escaping (Bool) -> Void) {
    let asked = Date()
    checkQueue.async {
        // The accounts and the count of changes they belong to, together.
        activeLock.lock()
        let began = epoch
        let stored = Keychain.read(CONFIG)
        activeLock.unlock()
        guard savedMode() == MODE_PERIODIC,
              let check = engineCheck, let free = engineFree,
              let config = stored, hasAccounts(config) else {
            done(false)
            return
        }
        // The battery is low and the user chose not to look then.
        if plan(config).paused {
            done(true)
            return
        }
        let state = Keychain.read(STATE) ?? ""
        let dir = UserDefaults.standard.string(forKey: DIR_KEY) ?? ""
        let pointer = config.withCString { configText in
            state.withCString { stateText in
                dir.withCString { dirText in
                    check(configText, stateText, dirText, CHECK_SECONDS, run)
                }
            }
        }
        guard let pointer = pointer else {
            done(false)
            return
        }
        let text = String(cString: pointer)
        free(pointer)
        // Turned off, or handed other accounts, while it ran: nothing of
        // this look is kept or shown.
        activeLock.lock()
        let current = began == epoch
        if current, let answer = parsed(text), answer["error"] == nil,
           let kept = answer["state"], JSONSerialization.isValidJSONObject(kept),
           let data = try? JSONSerialization.data(withJSONObject: kept, options: []),
           let keptText = String(data: data, encoding: .utf8) {
            Keychain.write(STATE, keptText)
        }
        activeLock.unlock()
        guard current, let answer = parsed(text), answer["error"] == nil else {
            done(false)
            return
        }
        if ((answer["looked"] as? NSNumber)?.intValue ?? 0) > 0 {
            UserDefaults.standard.set(Date().timeIntervalSince1970 * 1000, forKey: LAST_CHECK_KEY)
        }
        let mail = (answer["mail"] as? [[String: Any]]) ?? []
        // How the look went, for the settings card.
        UserDefaults.standard.set(mail.count, forKey: LAST_FOUND_KEY)
        UserDefaults.standard.set((answer["failed"] as? [Any])?.count ?? 0, forKey: LAST_FAILED_KEY)
        let stillSilent = silent && Date().timeIntervalSince(asked) < 30
        if !stillSilent && !mail.isEmpty && !isActive() && !inQuietHours(parsed(config)) {
            announce(mail)
        }
        done(true)
    }
}

// MARK: - Background app refresh

/// Registering a task that Info.plist does not list raises an exception, so
/// a build without the entry simply has no background refresh.
private func permitted() -> Bool {
    let listed = Bundle.main.object(forInfoDictionaryKey: "BGTaskSchedulerPermittedIdentifiers")
    return (listed as? [String])?.contains(REFRESH_TASK) == true
}

private var registered = false

/// Ask the system for the next refresh. Asking again replaces the request.
private func schedule() {
    guard registered, savedMode() == MODE_PERIODIC else { return }
    // Off the main thread: submitting talks to another process and can take
    // a moment, and this is called as the app leaves the screen.
    DispatchQueue.global(qos: .utility).async {
        // As far apart as the user chose, and further while the battery is
        // low. iOS takes this as the soonest it may run, not as a promise.
        let minutes = plan(Keychain.read(CONFIG)).minutes
        let request = BGAppRefreshTaskRequest(identifier: REFRESH_TASK)
        request.earliestBeginDate = Date(timeIntervalSinceNow: TimeInterval(minutes * 60))
        do {
            try BGTaskScheduler.shared.submit(request)
        } catch {
            // The simulator, or Background App Refresh turned off.
            NSLog("[mail-background] refresh not scheduled: %@", error.localizedDescription)
        }
    }
}

private func refresh(_ task: BGTask) {
    // The next one first: a refresh that is cut short still leads to another.
    schedule()
    let run = newRun()
    task.expirationHandler = {
        // Out of time. The engine answers at once with what it had, also
        // when this look is still waiting behind another.
        engineStop?(run)
    }
    runCheck(silent: false, run: run) { ran in
        task.setTaskCompleted(success: ran)
    }
}

/// The app left the screen: ask for a refresh, and note now how far each
/// inbox was read, so mail just seen in the app is not announced later.
private func leftScreen() {
    setActive(false)
    guard registered, savedMode() == MODE_PERIODIC else { return }
    schedule()
    var assertion = UIBackgroundTaskIdentifier.invalid
    let end = {
        DispatchQueue.main.async {
            if assertion != .invalid {
                UIApplication.shared.endBackgroundTask(assertion)
                assertion = .invalid
            }
        }
    }
    let run = newRun()
    assertion = UIApplication.shared.beginBackgroundTask(withName: "mail-background-mark") {
        engineStop?(run)
        end()
    }
    runCheck(silent: true, run: run) { _ in end() }
}

/// Once, before the app has finished launching: iOS refuses a task
/// registered later.
private func register() {
    guard !registered, permitted() else { return }
    // The Keychain outlives the app being removed; the settings beside it
    // do not. Accounts left from an earlier install are nobody's any more.
    if savedMode() == MODE_OFF {
        Keychain.remove(CONFIG)
        Keychain.remove(STATE)
    }
    // So that the battery's level can be read later (it reads as unknown
    // until this has been on for a moment).
    UIDevice.current.isBatteryMonitoringEnabled = true
    registered = BGTaskScheduler.shared.register(forTaskWithIdentifier: REFRESH_TASK, using: nil) {
        task in refresh(task)
    }
    let center = NotificationCenter.default
    center.addObserver(
        forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
    ) { _ in setActive(true) }
    center.addObserver(
        forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
    ) { _ in leftScreen() }
}

// MARK: - Called by the app's commands

private func string(_ pointer: UnsafePointer<CChar>?) -> String {
    guard let pointer = pointer else { return "" }
    return String(cString: pointer)
}

/// Store the accounts and start or stop asking for refreshes.
/// 0 done, 1 not available on this build, 2 the Keychain refused.
@_cdecl("mail_background_configure")
public func mailBackgroundConfigure(
    _ mode: UnsafePointer<CChar>?,
    _ config: UnsafePointer<CChar>?,
    _ dir: UnsafePointer<CChar>?
) -> Int32 {
    let mode = string(mode)
    let config = string(config)
    // Under the lock a look takes before it keeps anything, so a look that
    // is finishing cannot put back what is removed here.
    activeLock.lock()
    defer { activeLock.unlock() }
    if mode == MODE_OFF {
        epoch += 1
        UserDefaults.standard.set(MODE_OFF, forKey: MODE_KEY)
        UserDefaults.standard.removeObject(forKey: LAST_CHECK_KEY)
        Keychain.remove(CONFIG)
        Keychain.remove(STATE)
        if registered {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: REFRESH_TASK)
        }
        return 0
    }
    guard mode == MODE_PERIODIC, registered else { return 1 }
    // Handed the same again (the app was opened): nothing changes.
    if savedMode() != MODE_PERIODIC || Keychain.read(CONFIG) != config {
        epoch += 1
        guard Keychain.write(CONFIG, config) else { return 2 }
        // Nobody left to look at: nothing is kept about anybody.
        if !hasAccounts(config) { Keychain.remove(STATE) }
    }
    UserDefaults.standard.set(string(dir), forKey: DIR_KEY)
    UserDefaults.standard.set(MODE_PERIODIC, forKey: MODE_KEY)
    schedule()
    return 0
}

/// Run `work` on the main thread and wait for it, but not for long.
private func onMain<T>(_ fallback: T, _ work: @escaping () -> T) -> T {
    if Thread.isMainThread { return work() }
    var result = fallback
    let finished = DispatchSemaphore(value: 0)
    DispatchQueue.main.async {
        result = work()
        finished.signal()
    }
    _ = finished.wait(timeout: .now() + 2)
    return result
}

/// The mode, the modes this build has and what the system allows, as JSON
/// written into `buffer`. Returns its length, or -1.
@_cdecl("mail_background_status")
public func mailBackgroundStatus(_ buffer: UnsafeMutablePointer<CChar>?, _ capacity: Int) -> Int32 {
    guard let buffer = buffer, capacity > 0 else { return -1 }
    // "available", or why not: "denied" (turned off in Settings) or
    // "restricted" (not this user's to turn on).
    let refresh: String = onMain("available") {
        switch UIApplication.shared.backgroundRefreshStatus {
        case .denied: return "denied"
        case .restricted: return "restricted"
        default: return "available"
        }
    }
    var notifications = true
    let asked = DispatchSemaphore(value: 0)
    UNUserNotificationCenter.current().getNotificationSettings { settings in
        notifications = settings.authorizationStatus != .denied
            && settings.authorizationStatus != .notDetermined
        asked.signal()
    }
    _ = asked.wait(timeout: .now() + 2)
    var status: [String: Any] = [
        "mode": savedMode(),
        "modes": registered ? [MODE_PERIODIC] : [],
        "refresh": refresh,
        "notifications": notifications,
        "lastCheck": UserDefaults.standard.double(forKey: LAST_CHECK_KEY),
        "lastFound": UserDefaults.standard.integer(forKey: LAST_FOUND_KEY),
        "lastFailed": UserDefaults.standard.integer(forKey: LAST_FAILED_KEY),
    ]
    // What the battery calls for right now, for the card to say so.
    let battery = power()
    status["batteryLevel"] = Int(battery.level)
    status["charging"] = battery.charging
    status["batterySaver"] = battery.saver
    if savedMode() == MODE_PERIODIC {
        let planned = plan(Keychain.read(CONFIG))
        status["low"] = planned.low
        status["paused"] = planned.paused
        status["minutes"] = planned.minutes
    }
    guard let data = try? JSONSerialization.data(withJSONObject: status, options: []),
          data.count < capacity else {
        return -1
    }
    data.withUnsafeBytes { bytes in
        if let base = bytes.baseAddress {
            _ = memcpy(buffer, base, data.count)
        }
    }
    return Int32(data.count)
}

// MARK: - Plugin entry point

class MailBackgroundPlugin: Plugin {}

@_cdecl("init_plugin_mail_background")
public func initPlugin() -> Plugin {
    register()
    return MailBackgroundPlugin()
}
