import Foundation

// Swift mirrors of packages/shared/src/agent-config.ts and `AgentConfigState` in shephrd.ts (docs/plans/live-agent-config.md):
// which running Sessions are on an older agent config than Settings → General → Agents names, and where a Workspace agent
// is on a changed one. Foundation-only.

enum SessionConfigPhase: String, LenientEnum {
    /// Waits for a click.
    case outdated
    /// Waits for the Session to be idle.
    case queued
    /// Moving now.
    case switching
    /// The last switch failed; the Session stayed where it was.
    case failed
    case unknown
    static let unknownCase = SessionConfigPhase.unknown
}

/// One Session not on the primary harness.
struct SessionConfigRow: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var workspaceId: String
    var name: String
    /// The harness it runs on now (`claude`, `codex`, `devin`).
    var harness: String
    var phase: SessionConfigPhase
    /// Mid-turn: a switch waits for it to be idle.
    var busy: Bool
    var error: String?
}

/// `GET /api/agent-config`.
struct AgentConfigReport: Codable, Hashable, Sendable {
    /// The harness Sessions should be on; nil when the primary is one a Session can't move to (OpenCode).
    var target: String?
    /// Move outdated Sessions as soon as each is idle, without a click. Off by default.
    var autoMoveSessions: Bool
    /// Failed first, then switching, queued, outdated; the server caps the list, `total` is the true count.
    var sessions: [SessionConfigRow]
    var total: Int

    static let empty = AgentConfigReport(target: nil, autoMoveSessions: false, sessions: [], total: 0)

    /// Sessions a click can still move (not already queued or moving).
    var movable: [SessionConfigRow] { sessions.filter { $0.phase == .outdated || $0.phase == .failed } }
    func row(_ id: String) -> SessionConfigRow? { sessions.first { $0.id == id } }
}

enum AgentConfigPhase: String, LenientEnum {
    case current, switching, failed, unknown
    static let unknownCase = AgentConfigPhase.unknown
}

/// `WorkspaceAgentState.config`: a Workspace agent's move onto a changed config. It switches by itself at a turn boundary.
struct AgentConfigState: Codable, Hashable, Sendable {
    var phase: AgentConfigPhase
    /// What a switch is waiting for: `turn` (the running turn or queued input) or `approval` (an open Needs-you card).
    var waitingOn: String?
    /// Waited past the drain timeout. The switch is never forced.
    var stalled: Bool?
    var error: String?
    /// An earlier good config exists, so Revert is offered when the agent errors after a switch.
    var revertable: Bool?
    var since: Double?
}
