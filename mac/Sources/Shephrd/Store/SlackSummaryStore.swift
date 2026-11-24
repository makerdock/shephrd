import AppKit
import Foundation

// The Overview's Slack card: `GET /slack-summary` when the page opens, `POST /slack-summary/refresh` for its Refresh
// button, and the SSE `slack-summary` event (AppStore) for everything in between. Read-only on Slack's side.

extension APIClient {
    /// `GET /slack-summary`: the cached summary (the server refreshes it in the background when it's stale).
    func slackSummary() async throws -> SlackSummary {
        try await send(SlackSummary.self, "GET", "slack-summary")
    }

    /// `POST /slack-summary/refresh`: reads Slack again (at most once a minute), waiting up to ~25 s for it.
    func refreshSlackSummary() async throws -> SlackSummary {
        try await send(SlackSummary.self, "POST", "slack-summary/refresh", timeout: 40)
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
