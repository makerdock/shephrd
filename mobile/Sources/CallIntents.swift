import AppIntents
import SwiftUI

/// More ways to start a call with a Workspace's agent than the Overview's standup card (#114). Every one goes through
/// `MobileStore.startCall` (a `CallController` on the active connection, as the standup card makes), shown full screen by
/// `CallPresenter`:
/// - the project page's phone button (`CallWorkspaceButton`, in its toolbar);
/// - a Needs-you notification's "Call about this" (Push.swift), with the card's title as the opening topic;
/// - Siri and Shortcuts: `CallWorkspaceIntent`, "Call Shephrd about ‹Workspace›" (`ShephrdShortcuts`);
/// - a `shephrd-mobile://call?workspace=<id>[&topic=…]` link (`CallLink`), for Shortcuts or a future Control Center control.
///
/// There is no Control Center control yet: a widget extension needs its own App ID and provisioning profiles (and an
/// app group to list the Workspaces), which this POC's signing doesn't have. The link is what it would open.

// MARK: - Deep link

/// `shephrd-mobile://call?workspace=<id>&topic=<text>`: starts a call with that Workspace (`topic` optional).
struct CallLink: Equatable {
    var workspaceId: String
    var topic: String?

    init(workspaceId: String, topic: String? = nil) {
        self.workspaceId = workspaceId
        self.topic = topic
    }

    /// Nil for any other link, or a call link without a Workspace.
    init?(_ url: URL) {
        guard url.scheme == "shephrd-mobile", url.host?.lowercased() == "call",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let ws = items.first(where: { $0.name == "workspace" })?.value, !ws.isEmpty
        else { return nil }
        workspaceId = ws
        let t = items.first(where: { $0.name == "topic" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
        topic = t?.isEmpty == false ? t : nil
    }

    var url: URL {
        var c = URLComponents()
        c.scheme = "shephrd-mobile"
        c.host = "call"
        c.queryItems = [URLQueryItem(name: "workspace", value: workspaceId)] + (topic.map { [URLQueryItem(name: "topic", value: $0)] } ?? [])
        return c.url!
    }
}

// MARK: - Presenting

/// The call screen for `MobileStore.call`, over the whole home. Chat closes it and opens the Workspace agent chat.
struct CallPresenter: ViewModifier {
    @Environment(MobileStore.self) private var store
    @State private var chatAfterCall: String?

    func body(content: Content) -> some View {
        @Bindable var store = store
        content.fullScreenCover(item: $store.call, onDismiss: {
            if let id = chatAfterCall { chatAfterCall = nil; store.focus = InboxFocus(workspaceId: id, orchestratorId: nil, mode: .chat) }
        }) { controller in
            CallScreen(controller: controller,
                       onOpenChat: { chatAfterCall = controller.workspaceId; store.call = nil },
                       onClose: { store.call = nil })
        }
    }
}

/// The project page's phone button: a call with this Workspace's agent.
struct CallWorkspaceButton: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String

    var body: some View {
        Button { store.startCall(workspaceId: workspaceId) } label: {
            Image(systemName: "phone")
        }
        .accessibilityLabel("Call the Workspace agent")
        .disabled(store.call != nil)
    }
}

// MARK: - Siri and Shortcuts

/// A Workspace on the connected Mac, for Siri ("Call Shephrd about capacitr-app") and the Shortcuts app.
struct WorkspaceEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Workspace"
    static let defaultQuery = WorkspaceQuery()

    /// `Workspace.id` on the active connection.
    let id: String
    let name: String

    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

/// The active connection's open Workspaces. Not paired, or the Mac doesn't answer within a few seconds: none.
struct WorkspaceQuery: EntityStringQuery {
    @MainActor private static func all() async -> [WorkspaceEntity] {
        let store = MobileStore.shared
        if store.connection != nil {
            // An intent can launch the app: give the first `GET /api/state` a moment.
            for _ in 0..<25 where store.state == nil { try? await Task.sleep(for: .milliseconds(200)) }
        }
        return store.workspaces.map { WorkspaceEntity(id: $0.id, name: $0.displayName) }
    }

    func entities(for identifiers: [WorkspaceEntity.ID]) async throws -> [WorkspaceEntity] {
        await Self.all().filter { identifiers.contains($0.id) }
    }

    func entities(matching string: String) async throws -> [WorkspaceEntity] {
        let q = string.trimmingCharacters(in: .whitespacesAndNewlines)
        return await Self.all().filter { q.isEmpty || $0.name.localizedCaseInsensitiveContains(q) }
    }

    func suggestedEntities() async throws -> [WorkspaceEntity] { await Self.all() }
}

/// "Call Shephrd about ‹Workspace›": opens the app and starts the call (`MobileStore.startCall`). Not paired, the app
/// opens on its pair screen.
struct CallWorkspaceIntent: AppIntent {
    static let title: LocalizedStringResource = "Call a Workspace agent"
    // No "Mac" in this string: App Store Connect refuses an App Intent description that contains it (error 90626).
    static let description = IntentDescription("Starts a voice call with a Workspace's agent on your computer.")
    static let openAppWhenRun = true

    @Parameter(title: "Workspace")
    var workspace: WorkspaceEntity

    init() {}

    init(workspace: WorkspaceEntity) {
        self.workspace = workspace
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        MobileStore.shared.startCall(workspaceId: workspace.id)
        return .result()
    }
}

struct ShephrdShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: CallWorkspaceIntent(),
            phrases: [
                "Call \(.applicationName) about \(\.$workspace)",
                "Call \(\.$workspace) on \(.applicationName)",
                "Call \(.applicationName)",
            ],
            shortTitle: "Call a Workspace",
            systemImageName: "phone")
        // OpenIntents.swift.
        AppShortcut(
            intent: OpenWorkspaceIntent(),
            phrases: [
                "Open \(\.$workspace) in \(.applicationName)",
                "Show \(\.$workspace) in \(.applicationName)",
            ],
            shortTitle: "Open a Workspace",
            systemImageName: "square.stack.3d.up")
        AppShortcut(
            intent: OpenNeedsYouIntent(),
            phrases: [
                "What needs me in \(.applicationName)",
                "Show what needs me in \(.applicationName)",
            ],
            shortTitle: "Needs you",
            systemImageName: "tray")
    }
}
