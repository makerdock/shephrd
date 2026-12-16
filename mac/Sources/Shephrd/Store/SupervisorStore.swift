import Foundation

// The Supervisor: one headless agent per server, above the Workspace agents, whose chat is the Overview's Supervisor
// subtab (docs/adr/0006-supervisor-agent.md). Its chat is an ordinary pane in `transcripts` under `agent:supervisor`
// (`Supervisor.paneId`), and `AppStore.workspaceId(ofAgentPane:)` reads that as the pseudo-Workspace `Supervisor.id`, so
// `ChatView`, `Composer`, `send`, uploads, interrupt and approvals are the Workspace agent's own code
// (WorkspaceAgentStore.swift), routed to `/supervisor/...` by `APIClient.agentRoute`. What is its own is here: the
// `GET /supervisor` read with its `state` and `settings`, and the SSE `supervisor` event.

/// The Overview's subtabs, in the picker's order. Overview (Needs you across the Workspaces) is the default.
enum OverviewTab: String, CaseIterable, Identifiable, Sendable {
    case overview, supervisor, standup
    var id: String { rawValue }
    var title: String {
        switch self {
        case .overview: "Overview"
        case .supervisor: "Supervisor"
        case .standup: "Standup"
        }
    }
}

extension APIClient {
    /// `GET /supervisor`: the agent and one page of its chat, with its turn counters and settings.
    func supervisor(limit: Int, before: String?) async throws -> SupervisorResponse {
        try await send(SupervisorResponse.self, "GET", "supervisor", query: Self.pageQuery(limit: limit, before: before))
    }
}

extension APIClient {
    /// `GET /supervisor/settings`.
    func supervisorSettings() async throws -> SupervisorSettings { try await send(SupervisorSettings.self, "GET", "supervisor/settings") }

    /// `PUT /supervisor/settings`: the mode, the caps and the phone's write switch; answers the whole stored object.
    func setSupervisorSettings(_ update: SupervisorSettingsUpdate) async throws -> SupervisorSettings {
        try await send(SupervisorSettings.self, "PUT", "supervisor/settings", body: update)
    }
}

extension AppStore {
    /// False when the chat couldn't be read (the server wasn't reachable, or it is older and has no Supervisor).
    @discardableResult
    func loadSupervisor() async -> Bool {
        guard !demo else { return true }
        do {
            let r = try await api.supervisor(limit: Self.chatPageSize, before: nil)
            recordSkipped(type: "GET /supervisor")
            workspaceAgents[Supervisor.id] = r.agent
            supervisorState = r.state
            supervisorSettings = r.settings
            if case .transcript(let sessionId, let messages)? = r.content {
                applyNewestPage(messages, sessionId: sessionId, page: r.page, into: r.paneId)
            }
            return true
        } catch {
            report(error)
            return false
        }
    }

    /// The SSE `supervisor` event: the agent's status and its counters.
    func applySupervisor(agent: WorkspaceAgentState, state: SupervisorState) {
        workspaceAgents[Supervisor.id] = agent
        supervisorState = state
    }

    /// The Supervisor's open Needs-you cards (`ask_decision`, `answer_question`): the pseudo-workspace `Supervisor.id` in
    /// `attention`, newest first. The SSE `attention` event keeps it current; `loadSupervisorCards` reads it on (re)connect.
    var supervisorCards: [AttentionItem] { attentionItems(Supervisor.id).sorted { $0.at > $1.at } }

    func loadSupervisorCards() async {
        guard !demo else { return }
        let generation = serverGeneration
        do {
            let items = try await api.attention(Supervisor.id)
            guard generation == serverGeneration else { return }
            setAttention(items, for: Supervisor.id)
        } catch {
            // An older server has no Supervisor feed (404), or it is offline: nothing to show.
            if attention[Supervisor.id] == nil { attention[Supervisor.id] = [] }
        }
    }

    func showOverviewTab(_ tab: OverviewTab) {
        overviewTab = tab
        switch tab {
        case .overview: break
        case .supervisor: Task { await loadSupervisor() }
        case .standup: Task { await loadStandups() }
        }
    }
}
