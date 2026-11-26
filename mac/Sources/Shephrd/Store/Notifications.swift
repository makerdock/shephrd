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

    /// Clicks are routed by the `StoreRegistry` to a window on the server that posted them (focused, or opened when no
    /// window shows that server); a click that launched the app waits here until the registry exists.
    var router: ((URL, String) -> Void)? {
        didSet { if let router, let (url, server) = pendingClick { pendingClick = nil; router(url, server) } }
    }
    private var pendingClick: (URL, String)?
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

    /// The notification's id: the card id on This Mac (as before), `<server>|<card>` for a remote server, so the same
    /// card id on two servers doesn't replace the other's banner.
    static func requestId(cardId: String, serverId: String) -> String {
        serverId == ServerConnection.localId ? cardId : "\(serverId)|\(cardId)"
    }

    /// Posts `n`, which `serverId`'s event stream delivered; the click goes back to a window on that server.
    func post(_ n: AttentionNotification, serverId: String = ServerConnection.localId) {
        guard available, !Self.muted else { return }
        let content = UNMutableNotificationContent()
        content.title = n.title
        content.body = n.body
        content.sound = ShephrdSound.notification
        content.threadIdentifier = serverId == ServerConnection.localId ? n.workspaceId : "\(serverId)|\(n.workspaceId)"
        content.userInfo = ["cardId": n.cardId, "workspaceId": n.workspaceId, "serverId": serverId]
        // The card id as the request id: the same card posted twice replaces itself rather than stacking.
        let request = UNNotificationRequest(identifier: Self.requestId(cardId: n.cardId, serverId: serverId), content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request) { error in
            if let error { NSLog("[shephrd] notification not posted: %@", error.localizedDescription) }
        }
    }

    /// `--test-notification`: one sample Needs-you banner with Shephrd's sound (`ShephrdSound`), posted locally (no
    /// server, no push) once permission is settled, to hear the chime in the bundled app.
    func postTest() {
        guard available else { return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, error in
            NSLog("[shephrd] test notification: allowed=%@ %@", granted ? "yes" : "no", error?.localizedDescription ?? "")
            Task { @MainActor in
                self.post(AttentionNotification(cardId: "test:notification-sound", workspaceId: "test", kind: .blocked,
                                                title: "Blocked · Shephrd's notification sound", body: "This is how every Shephrd notification sounds.",
                                                orchestratorId: nil, at: Date().timeIntervalSince1970 * 1000))
            }
        }
    }

    /// Shown as a banner even while Shephrd is in front: the card may be in a Workspace you aren't looking at.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound, .list]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        guard let cardId = info["cardId"] as? String, let ws = info["workspaceId"] as? String else { return }
        // Older banners (posted before windows had their own servers) carry no server: they were This Mac's.
        let server = info["serverId"] as? String ?? ServerConnection.localId
        await MainActor.run {
            let url = Links.attention(cardId: cardId, workspaceId: ws)
            NSApp.activate(ignoringOtherApps: true)
            if let router { router(url, server) } else { pendingClick = (url, server) }
        }
    }
}

/// Where a notification click landed: the Workspace whose Needs you to show, and the card to outline (nil when the
/// card was already handled). `token` is new per click, so clicking the same card twice still moves.
struct NeedsYouFocus: Equatable {
    var workspaceId: String
    var cardId: String?
    var token = UUID()
}

extension AppStore {
    /// How long a click's outline stays on its card.
    static let needsYouFocusDuration: Duration = .seconds(2.4)

    /// `shephrd://attention?id=…&workspace=…` (a notification click): the Workspace agent tab, off the Overview, with
    /// that card on top of Needs you, the right column open and scrolled to it, and the card outlined for a moment. A
    /// card folded into a grouped answer card opens the group. A card that is gone by now still opens Needs you, with
    /// an "Already handled" toast.
    func openAttentionLink(_ url: URL) {
        let q = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        guard let id = q.first(where: { $0.name == "id" })?.value, let ws = q.first(where: { $0.name == "workspace" })?.value else {
            toast = "Unknown link \(url.absoluteString)"
            return
        }
        // An idea card (#90) belongs to no Workspace: its notification opens the idea's page, where the card sits on top.
        if ws == IdeaCards.scope {
            if let ideaId = IdeaCards.parse(id)?.ideaId { openIdea(ideaId) } else { toast = "Unknown link \(url.absoluteString)" }
            return
        }
        guard workspaces.contains(where: { $0.id == ws }) else { toast = "No workspace \(ws)"; return }
        // `openWorkspaceAgentTab` (through `select`) rather than `openWorkspaceAgent`: it also leaves the Overview when this Workspace is already the
        // selected one (selecting it again doesn't change `selectedWorkspaceId`, so nothing else would).
        openWorkspaceAgentTab(ws)
        let find = { [weak self] () -> AttentionItem? in
            self?.attentionItems(ws).first { $0.id == id || ($0.group ?? []).contains { $0.id == id } }
        }
        if let item = find() { land(ws, on: item); return }
        // Not in the list this app has yet (it just launched, or the event beat the list): read it, then try again.
        Task { [weak self] in
            await self?.loadAttention(workspaceId: ws)
            guard let self else { return }
            if let item = find() { self.land(ws, on: item) } else {
                self.land(ws, on: nil)
                self.toast = "Already handled"
            }
        }
    }

    private func land(_ ws: String, on item: AttentionItem?) {
        if let item { attentionCurrent[ws] = item.id }
        let focus = NeedsYouFocus(workspaceId: ws, cardId: item?.id)
        needsYouFocus = focus
        Task { [weak self] in
            try? await Task.sleep(for: Self.needsYouFocusDuration)
            if self?.needsYouFocus?.token == focus.token { self?.needsYouFocus = nil }
        }
    }
}
