import AppKit
import Foundation

// The Overview's Slack card: `GET /slack-summary` when the page opens, `POST /slack-summary/refresh` for its Refresh
// button, and the SSE `slack-summary` event (AppStore) for everything in between. Read-only on Slack's side. Each item's
// context menu: "Work on it" (`POST /slack-summary/items/:id/work {workspaceId}`: a new request to that Workspace's
// agent), Open in Slack, Dismiss (`POST /slack-summary/items/:id/dismiss`).

extension APIClient {
    /// `GET /slack-summary`: the cached summary (the server refreshes it in the background when it's stale).
    func slackSummary() async throws -> SlackSummary {
        try await send(SlackSummary.self, "GET", "slack-summary")
    }

    /// `POST /slack-summary/refresh`: reads Slack again (at most once a minute), waiting up to ~25 s for it.
    func refreshSlackSummary() async throws -> SlackSummary {
        try await send(SlackSummary.self, "POST", "slack-summary/refresh", timeout: 40)
    }

    /// `POST /slack-summary/items/:id/work`: the item goes to `workspaceId`'s agent as a new request.
    func workOnSlackItem(_ id: String, workspaceId: String) async throws -> SlackItemResult {
        try await send(SlackItemResult.self, "POST", "slack-summary/items/\(id)/work", body: SlackWorkRequest(workspaceId: workspaceId))
    }

    /// `POST /slack-summary/items/:id/dismiss`: hidden for good.
    func dismissSlackItem(_ id: String) async throws -> SlackItemResult {
        try await send(SlackItemResult.self, "POST", "slack-summary/items/\(id)/dismiss")
    }
}

extension AppStore {
    func loadSlackSummary(refresh: Bool = false) async {
        guard !demo, !loadingSlackSummary else { return }
        loadingSlackSummary = true
        defer { loadingSlackSummary = false }
        do {
            slackSummary = refresh ? try await api.refreshSlackSummary() : try await api.slackSummary()
        } catch {
            // Keep the last summary: the card shows when it was read.
        }
    }

    /// Where "Work on it" sends an item unless you pick another Workspace: the one open in the window, else the first.
    var slackDefaultWorkspace: Workspace? {
        activeWorkspaces.first { $0.id == selectedWorkspaceId } ?? activeWorkspaces.first
    }

    /// "Work on it": hands the item to `workspace`'s agent as a new request; the card shows it in progress at once.
    func workOnSlackItem(_ item: SlackTriageItem, in workspace: Workspace) async {
        let sent = SlackTriageWork(workspaceId: workspace.id, requestId: "", at: Date().timeIntervalSince1970 * 1000, status: "open",
                                   orchestratorId: nil, paneId: nil, sessionLabel: nil)
        var optimistic = item
        optimistic.work = sent
        let before = slackSummary
        slackSummary = slackSummary?.replacing(item.id, with: optimistic)
        guard !demo else {
            toast = "Sent to \(workspace.name)'s agent"
            return
        }
        do {
            slackSummary = try await api.workOnSlackItem(item.id, workspaceId: workspace.id).summary
            toast = "Sent to \(workspace.name)'s agent"
        } catch {
            slackSummary = before
            toast = "Couldn't send it: \(Self.slackError(error))"
        }
    }

    /// Dismiss: gone from the card at once, and for good.
    func dismissSlackItem(_ item: SlackTriageItem) async {
        let before = slackSummary
        slackSummary = slackSummary?.replacing(item.id, with: nil)
        guard !demo else { return }
        do {
            slackSummary = try await api.dismissSlackItem(item.id).summary
        } catch {
            slackSummary = before
            toast = "Couldn't dismiss it: \(Self.slackError(error))"
        }
    }

    /// An item being worked on links to its request: the Session it went to, else that Workspace agent's chat.
    func openSlackWork(_ work: SlackTriageWork) {
        if let o = work.orchestratorId, orchestrator(o) != nil { openSession(o) } else { openWorkspaceAgentTab(work.workspaceId) }
    }

    func openInSlack(_ item: SlackTriageItem) {
        if let url = item.url { NSWorkspace.shared.open(url) }
    }

    /// The server's `{error}` line, else the error's own words.
    static func slackError(_ error: Error) -> String {
        if case APIClient.APIError.http(_, let body) = error {
            struct E: Decodable { var error: String? }
            return (try? JSONDecoder().decode(E.self, from: Data(body.utf8)))?.error ?? body
        }
        return error.localizedDescription
    }

    /// "Connect Slack": Composio's sign-in page for Slack, in the browser. The card updates on the next refresh.
    func connectSlack() async {
        guard !demo else { return }
        do {
            let link = try await api.composioConnect("slack")
            if let url = URL(string: link.redirectUrl) { NSWorkspace.shared.open(url) }
        } catch {
            // The card stays on "Connect Slack"; Settings → Apps shows the same button with its error.
        }
    }
}
