import AppIntents
import CoreSpotlight
import SwiftUI
import UniformTypeIdentifiers

/// Ways into the app without a keyboard, next to the call intent (CallIntents.swift), on the same LAN routes the app
/// already reads (nothing new on the allowlist):
/// - Siri and Shortcuts (and so the Action button): `OpenWorkspaceIntent`, "Open ‹Workspace› in Shephrd", and
///   `OpenNeedsYouIntent`, "What needs me in Shephrd" (`ShephrdShortcuts` lists their phrases);
/// - Spotlight: every Workspace on the active server is indexed by name (`WorkspaceSpotlight`); a tapped result opens
///   its page.

/// "Open ‹Workspace› in Shephrd": the app on that project's page (its Workspace agent chat).
struct OpenWorkspaceIntent: AppIntent {
    static let title: LocalizedStringResource = "Open a Workspace"
    static let description = IntentDescription("Opens a Workspace's page in Shephrd.")
    static let openAppWhenRun = true

    @Parameter(title: "Workspace")
    var workspace: WorkspaceEntity

    init() {}

    init(workspace: WorkspaceEntity) {
        self.workspace = workspace
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        MobileStore.shared.focus = InboxFocus(workspaceId: workspace.id, orchestratorId: nil, mode: .chat)
        return .result()
    }
}

/// "What needs me in Shephrd": the app with the Needs-you inbox open, every project.
struct OpenNeedsYouIntent: AppIntent {
    static let title: LocalizedStringResource = "Show what needs you"
    static let description = IntentDescription("Opens Shephrd's Needs you inbox across every project.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        MobileStore.shared.showNeedsYou = UUID()
        return .result()
    }
}

/// The active server's Workspaces in Spotlight, by name. Re-indexed when the list changes; switching servers or
/// unpairing replaces them (an empty list clears the index).
enum WorkspaceSpotlight {
    static let domain = "app.shephrd.mobile.workspace"

    static func index(_ workspaces: [Workspace]) {
        let items = workspaces.map { ws in
            let attributes = CSSearchableItemAttributeSet(contentType: .content)
            attributes.title = ws.displayName
            attributes.contentDescription = "Shephrd project"
            attributes.keywords = [ws.name, ws.repoName, "Shephrd"]
            return CSSearchableItem(uniqueIdentifier: ws.id, domainIdentifier: domain, attributeSet: attributes)
        }
        let index = CSSearchableIndex.default()
        index.deleteSearchableItems(withDomainIdentifiers: [domain]) { _ in
            guard !items.isEmpty else { return }
            index.indexSearchableItems(items) { _ in }
        }
    }

    /// A tapped Spotlight result: its Workspace's page.
    @MainActor static func open(_ activity: NSUserActivity, store: MobileStore) {
        guard let id = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String else { return }
        store.focus = InboxFocus(workspaceId: id, orchestratorId: nil, mode: .chat)
    }
}
