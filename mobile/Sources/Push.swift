import SwiftUI
import UIKit
import UserNotifications

/// Needs-you push notifications. The Mac's server pushes one APNs notification per new card (`server/src/notify/`) to
/// every paired phone that registered its device token and isn't muted, so it arrives while the app is in the
/// background or closed. This file:
/// - asks for permission once the phone is paired, and registers with APNs (`registerForRemoteNotifications`);
/// - hands the device token to the Mac over the paired LAN connection (`POST /api/lan/push`, `MobileStore.registerPush`);
/// - shows a push as a banner while the app is open (`willPresent`), and a tap opens its card (`MobileStore.openCard`);
/// - registers the Needs-you category (`Push.needsYouCategory`, the payload's `aps.category`) with its "Call about this"
///   action, which opens the app and starts a call with that Workspace, the card's title as the opening topic
///   (`MobileStore.startCall`).
/// - `-localNeedsYou` (debug): posts a local notification with a push's payload, to try the action without APNs.
/// The mute switch (⋯ → Notifications) is stored on the Mac, per device, so a muted phone gets nothing at all.
final class PushDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    /// Set by `ShephrdMobileApp` once the store exists; a tap that launched the app waits for it.
    @MainActor weak var store: MobileStore? {
        didSet {
            if let store, let tap = pendingTap { pendingTap = nil; store.openCard(tap.cardId, workspaceId: tap.workspaceId) }
            if let store, let call = pendingCall { pendingCall = nil; store.startCall(workspaceId: call.workspaceId, topic: call.topic) }
        }
    }
    @MainActor private var pendingTap: (cardId: String, workspaceId: String)?
    /// A "Call about this" that launched the app, until the store exists.
    @MainActor private var pendingCall: (workspaceId: String, topic: String?)?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        // Before launch finishes, so a tap that launched the app is delivered here.
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().setNotificationCategories([Push.needsYouCategory])
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-localNeedsYou") { Push.postLocalNeedsYou() }
        if ProcessInfo.processInfo.arguments.contains("-testNotification") { Task { await Push.postTest() } }
        #endif
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        Task { @MainActor in self.store?.deviceTokenArrived(hex) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NSLog("[shephrd] APNs registration failed: %@", error.localizedDescription)
    }

    /// A push while the app is open: a banner all the same (the card may be in another project).
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound, .list]
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        guard let cardId = info["cardId"] as? String, let ws = info["workspaceId"] as? String else { return }
        if response.actionIdentifier == Push.callAction {
            // The card's title (the notification's own, "Blocked · Deploy failed twice") is the call's opening topic.
            let title = response.notification.request.content.title
            let topic = title.isEmpty ? nil : title
            await MainActor.run {
                if let store { store.startCall(workspaceId: ws, topic: topic) } else { pendingCall = (ws, topic) }
            }
            return
        }
        await MainActor.run {
            if let store { store.openCard(cardId, workspaceId: ws) } else { pendingTap = (cardId, ws) }
        }
    }
}

enum Push {
    /// The Needs-you category: the server sets it on every push (`aps.category`, server/src/notify/wire.ts).
    static let needsYouCategoryId = "NEEDS_YOU"
    /// "Call about this": foreground, so the app opens and the call starts.
    static let callAction = "CALL_ABOUT_THIS"

    static let needsYouCategory = UNNotificationCategory(
        identifier: needsYouCategoryId,
        actions: [UNNotificationAction(identifier: callAction, title: "Call about this", options: [.foreground],
                                       icon: UNNotificationActionIcon(systemImageName: "phone.fill"))],
        intentIdentifiers: [])

    #if DEBUG
    /// `-localNeedsYou [workspaceId]`: a local notification shaped like a Needs-you push (category, `cardId`,
    /// `workspaceId`), a few seconds after launch, so "Call about this" can be tried in the simulator without APNs. With
    /// no id it uses the first Workspace once the state has loaded.
    static func postLocalNeedsYou(_ args: [String] = ProcessInfo.processInfo.arguments) {
        let given = args.firstIndex(of: "-localNeedsYou").flatMap { $0 + 1 < args.count && !args[$0 + 1].hasPrefix("-") ? args[$0 + 1] : nil }
        Task { @MainActor in
            let center = UNUserNotificationCenter.current()
            _ = try? await center.requestAuthorization(options: [.alert, .sound])
            try? await Task.sleep(for: .seconds(3))
            let workspaceId = given ?? MobileStore.shared.workspaces.first?.id ?? "ws_fixture"
            let content = UNMutableNotificationContent()
            content.title = "Blocked · Deploy failed twice"
            content.body = "Share links' staging deploy failed twice on the same migration."
            content.categoryIdentifier = needsYouCategoryId
            content.userInfo = ["cardId": "blocked:local-fixture", "workspaceId": workspaceId]
            content.threadIdentifier = workspaceId
            try? await center.add(UNNotificationRequest(identifier: "local-needs-you", content: content,
                                                        trigger: UNTimeIntervalNotificationTrigger(timeInterval: 1, repeats: false)))
        }
    }
    #endif

    /// Asks once (iOS remembers the answer), then registers with APNs whenever allowed: the token can change, and the
    /// system hands it back at once when it hasn't.
    @MainActor
    static func start() async {
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        var allowed = settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
        if settings.authorizationStatus == .notDetermined {
            allowed = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        }
        if allowed { UIApplication.shared.registerForRemoteNotifications() }
    }

    #if DEBUG
    /// `-testNotification` (debug builds): one sample local notification with Shephrd's sound (`ShephrdSound`), 3 s
    /// after launch so it lands as a banner over the Home screen when the app is sent to the background. No push.
    static func postTest() async {
        let center = UNUserNotificationCenter.current()
        let allowed = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        NSLog("[shephrd] test notification: allowed=%@", allowed ? "yes" : "no")
        guard allowed else { return }
        let content = UNMutableNotificationContent()
        content.title = "Blocked · Shephrd's notification sound"
        content.body = "This is how every Shephrd notification sounds."
        content.sound = ShephrdSound.notification
        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: 3, repeats: false)
        do {
            try await center.add(UNNotificationRequest(identifier: "test:notification-sound", content: content, trigger: trigger))
            NSLog("[shephrd] test notification scheduled with sound %@", ShephrdSound.fileName)
        } catch {
            NSLog("[shephrd] test notification not scheduled: %@", error.localizedDescription)
        }
    }
    #endif

    /// Which APNs gateway this build's token is for: the `aps-environment` in the embedded provisioning profile
    /// (`development` → sandbox). App Store and TestFlight builds carry no profile and use production.
    static let environment: String = {
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: url),
              let text = String(data: data, encoding: .isoLatin1),
              let start = text.range(of: "<plist"), let end = text.range(of: "</plist>"),
              let plist = try? PropertyListSerialization.propertyList(from: Data(text[start.lowerBound..<end.upperBound].utf8), format: nil) as? [String: Any],
              let ents = plist["Entitlements"] as? [String: Any],
              let env = ents["aps-environment"] as? String
        else { return "production" }
        return env == "development" ? "sandbox" : "production"
    }()
}

extension MobileStore {
    /// The APNs token for this phone, from the app delegate: sent to the Mac when it is new to it.
    func deviceTokenArrived(_ hex: String) {
        deviceToken = hex
        Task { await registerPush() }
    }

    /// Tells the paired Mac this phone's token (and which gateway it is for). Also reads back the mute switch.
    func registerPush() async {
        guard let client, let token = deviceToken else { return }
        do {
            // Per server: `connect()` calls this for each one switched to; an answer from a server switched away from is dropped.
            let reply = try await client.push(LanPushRequest(token: token, environment: Push.environment))
            if isCurrent(client) { push = reply }
        } catch {
            NSLog("[shephrd] push registration with the Mac failed: %@", error.localizedDescription)
        }
    }

    /// ⋯ → Notifications. Stored on the Mac for this device: the server skips a muted phone.
    func setPushMuted(_ muted: Bool) async {
        guard let client else { return }
        let before = push
        push = LanPush(registered: before?.registered ?? false, muted: muted, configured: before?.configured ?? false)
        do {
            let reply = try await client.push(LanPushRequest(muted: muted))
            if isCurrent(client) { push = reply }
        } catch {
            guard isCurrent(client) else { return }
            push = before
            fail(error)
        }
    }

    /// A tapped notification: the Overview, its Needs-you deck swiped to that card and outlined for a moment
    /// (`cardFocus`, which `ProjectsHome` acts on). A tap that launched the app arrives before the Mac has answered, so
    /// this waits for the first state, and reads the project's feed when the card isn't in it yet. A grouped answer card
    /// is found by any answer in it. A card that is gone by now still opens the Overview, with "Already handled".
    func openCard(_ cardId: String, workspaceId: String) {
        Task {
            // Up to 15 s for the first `GET /api/state` (a cold launch): the Overview's deck needs the projects.
            for _ in 0..<75 where state == nil { try? await Task.sleep(for: .milliseconds(200)) }
            var focus = CardFocus.resolving(cardId: cardId, workspaceId: workspaceId, in: needsYou(workspaceId))
            if focus.cardId == nil {
                await loadAttentionNow(workspaceId)
                focus = CardFocus.resolving(cardId: cardId, workspaceId: workspaceId, in: needsYou(workspaceId))
            }
            cardFocus = focus
        }
    }
}

/// ⋯ menu → Notifications on / off for this phone.
struct PushToggle: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        if let push = store.push, push.registered || push.muted {
            Toggle("Notifications", systemImage: "bell", isOn: Binding(get: { !push.muted }, set: { on in Task { await store.setPushMuted(!on) } }))
            if !push.configured { Text("The Mac has no push key yet") }
        }
    }
}
