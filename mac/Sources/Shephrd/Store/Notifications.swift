import AppKit
import Foundation
import UserNotifications

/// Needs-you notifications on the Mac. The server sends a `notify` event on the live stream once per new card
/// (`server/src/notify/`); this posts it with `UNUserNotificationCenter`, and clicking it opens the app on that card
/// (`shephrd://attention?id=<cardId>&workspace=<id>`, `AppStore.openAttentionLink`). Permission is asked once, on the first
/// run. Settings → General → "Notify me when something needs me" mutes this Mac (`notificationsMuted`).
///
/// `UNUserNotificationCenter` needs an app bundle: a bare `swift run` binary has no bundle identifier and the framework
/// would trap, so outside `build/Shephrd.app` this does nothing.
@MainActor
final class MacNotifications: NSObject, UNUserNotificationCenterDelegate {
    static let shared = MacNotifications()
    static let mutedKey = "notificationsMuted"

    static var muted: Bool { UserDefaults.standard.bool(forKey: mutedKey) }

    /// Clicks are routed through the store; a click that launched the app waits here until the store starts.
    weak var store: AppStore? {
        didSet { if let store, let url = pendingClick { pendingClick = nil; store.open(url) } }
    }
    private var pendingClick: URL?
    private var installed = false

    var available: Bool { Bundle.main.bundleIdentifier != nil && Bundle.main.bundleURL.pathExtension == "app" }

    /// From `applicationDidFinishLaunching`: become the delegate before a launch click is delivered, and ask once.
    func install() {
        guard available, !installed else { return }
        installed = true
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound, .badge]) { _, error in
            if let error { NSLog("[shephrd] notifications: %@", error.localizedDescription) }
        }
    }

    func post(_ n: AttentionNotification) {
        guard available, !Self.muted else { return }
        let content = UNMutableNotificationContent()
        content.title = n.title
        content.body = n.body
        content.sound = .default
        content.threadIdentifier = n.workspaceId
        content.userInfo = ["cardId": n.cardId, "workspaceId": n.workspaceId]
        // The card id as the request id: the same card posted twice replaces itself rather than stacking.
        let request = UNNotificationRequest(identifier: n.cardId, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request) { error in
            if let error { NSLog("[shephrd] notification not posted: %@", error.localizedDescription) }
        }
    }

    /// Shown as a banner even while Shephrd is in front: the card may be in a Workspace you aren't looking at.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound, .list]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        guard let cardId = info["cardId"] as? String, let ws = info["workspaceId"] as? String else { return }
        await MainActor.run {
            let url = Links.attention(cardId: cardId, workspaceId: ws)
            NSApp.activate(ignoringOtherApps: true)
            if let store { store.open(url) } else { pendingClick = url }
        }
    }
}

extension AppStore {
    /// `shephrd://attention?id=…&workspace=…` (a notification click): the Workspace agent tab with that card on top. A
    /// card folded into a grouped answer card opens the group. A card that is gone by now opens its Workspace.
    func openAttentionLink(_ url: URL) {
        let q = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        guard let id = q.first(where: { $0.name == "id" })?.value, let ws = q.first(where: { $0.name == "workspace" })?.value else {
            toast = "Unknown link \(url.absoluteString)"
            return
        }
        guard workspaces.contains(where: { $0.id == ws }) else { toast = "No workspace \(ws)"; return }
        openWorkspaceAgent(ws)
        let show = { [weak self] () -> Bool in
            guard let self else { return true }
            let items = self.attentionItems(ws)
            guard let item = items.first(where: { $0.id == id || ($0.group ?? []).contains(where: { $0.id == id }) }) else { return false }
            self.attentionCurrent[ws] = item.id
            return true
        }
        if show() { return }
        // Not in the list this app has yet (it just launched, or the event beat the list): read it, then try again.
        Task { [weak self] in
            await self?.loadAttention(workspaceId: ws)
            if show() == false { self?.toast = "That card is no longer waiting on you" }
        }
    }
}
