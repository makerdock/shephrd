import AppKit
import Foundation

// The Overview's Action items card: `GET /action-items` when the page opens, `POST /action-items/refresh` for its Refresh
// button, and the SSE `action-items` event (AppStore) in between. Read-only on Granola and Wispr. Each item's menu: "Work
// on it" (a new request to that Workspace's agent), Dismiss. The Wispr reader that feeds dictation in is `WisprReader.swift`.

extension APIClient {
    func actionItems() async throws -> ActionItemsSummary {
        try await send(ActionItemsSummary.self, "GET", "action-items")
    }

    func refreshActionItems() async throws -> ActionItemsSummary {
        try await send(ActionItemsSummary.self, "POST", "action-items/refresh", timeout: 40)
    }

    func workOnActionItem(_ id: String, workspaceId: String) async throws -> ActionItemResult {
        try await send(ActionItemResult.self, "POST", "action-items/items/\(id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id)/work",
                       body: ActionItemWorkRequest(workspaceId: workspaceId))
    }

    func dismissActionItem(_ id: String) async throws -> ActionItemResult {
        try await send(ActionItemResult.self, "POST", "action-items/items/\(id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id)/dismiss")
    }

    func ingestWispr(_ entries: [WisprEntry]) async throws -> WisprIngestResult {
        try await send(WisprIngestResult.self, "POST", "action-items/wispr/ingest", body: WisprIngestRequest(entries: entries), timeout: 120)
    }
}

extension AppStore {
    func loadActionItems(refresh: Bool = false) async {
        guard !demo, !loadingActionItems else { return }
        loadingActionItems = true
        defer { loadingActionItems = false }
        do {
            actionItems = refresh ? try await api.refreshActionItems() : try await api.actionItems()
        } catch {
            // Keep the last list.
        }
    }

    func workOnActionItem(_ item: ActionItem, in workspace: Workspace) async {
        let sent = ActionItemWork(workspaceId: workspace.id, requestId: "", at: Date().timeIntervalSince1970 * 1000, status: "open",
                                  orchestratorId: nil, paneId: nil, sessionLabel: nil)
        var optimistic = item
        optimistic.work = sent
        let before = actionItems
        actionItems = actionItems?.replacing(item.id, with: optimistic)
        guard !demo else {
            toast = "Sent to \(workspace.name)'s agent"
            return
        }
        do {
            actionItems = try await api.workOnActionItem(item.id, workspaceId: workspace.id).summary
            toast = "Sent to \(workspace.name)'s agent"
        } catch {
            actionItems = before
            toast = "Couldn't send it: \(Self.slackError(error))"
        }
    }

    func dismissActionItem(_ item: ActionItem) async {
        let before = actionItems
        actionItems = actionItems?.replacing(item.id, with: nil)
        guard !demo else { return }
        do {
            actionItems = try await api.dismissActionItem(item.id).summary
        } catch {
            actionItems = before
            toast = "Couldn't dismiss it: \(Self.slackError(error))"
        }
    }

    func openActionItemWork(_ work: ActionItemWork) {
        if let o = work.orchestratorId, orchestrator(o) != nil { openSession(o) } else { openWorkspaceAgentTab(work.workspaceId) }
    }
}
