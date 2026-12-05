import Foundation

/// The Supervisor's wire models (`packages/shared/src/supervisor.ts`, docs/API.md "Supervisor"). Foundation only:
/// compiled into the phone too (`mobile/project.yml`).

enum Supervisor {
    /// `SUPERVISOR_ID`: the pseudo-workspace id its Needs-you cards group under.
    static let id = "supervisor"
    /// `SUPERVISOR_PANE_ID`: its chat pane, as `GET /supervisor` returns it.
    static let paneId = "agent:supervisor"
}

enum SupervisorMode: String, LenientEnum {
    case on, readOnly = "read-only", off, unknown
    static let unknownCase = SupervisorMode.unknown
}

struct SupervisorCaps: Codable, Hashable, Sendable {
    var perTurn: Int
    var perWorkspacePerHour: Int
    var unansweredPerWorkspace: Int
    var turnsPerDay: Int
}

struct SupervisorSettings: Codable, Hashable, Sendable {
    var mode: SupervisorMode
    var caps: SupervisorCaps
    /// A turn the phone starts may use the write tools. Absent from an older server = true.
    var phoneWrites: Bool

    init(mode: SupervisorMode, caps: SupervisorCaps, phoneWrites: Bool = true) {
        self.mode = mode
        self.caps = caps
        self.phoneWrites = phoneWrites
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        mode = try c.decode(SupervisorMode.self, forKey: .mode)
        caps = try c.decode(SupervisorCaps.self, forKey: .caps)
        phoneWrites = try c.decodeIfPresent(Bool.self, forKey: .phoneWrites) ?? true
    }

    /// `SUPERVISOR_DEFAULT_SETTINGS`.
    static let defaults = SupervisorSettings(
        mode: .on, caps: SupervisorCaps(perTurn: 5, perWorkspacePerHour: 6, unansweredPerWorkspace: 1, turnsPerDay: 60), phoneWrites: true)
}

/// `PUT /supervisor/settings`: a PATCH, so each field is sent only when set.
struct SupervisorSettingsUpdate: Encodable, Sendable {
    var mode: SupervisorMode?
    var caps: SupervisorCaps?
    var phoneWrites: Bool?
}

struct SupervisorState: Codable, Hashable, Sendable {
    var turnsToday: Int
    var dayStartedAt: Double
    /// Instructions each Workspace's agent hasn't answered yet, by workspace id (absent = 0).
    var unanswered: [String: Int]
    var lastTurnAt: Double?
}

/// `GET /supervisor`: the Workspace agent's `{agent, paneId, content}` (`WorkspaceAgentContent`) plus `state` and `settings`.
struct SupervisorResponse: Decodable, Sendable {
    var agent: WorkspaceAgentState
    var paneId: String
    var content: ChannelContent?
    var page: TranscriptPage?
    var state: SupervisorState
    var settings: SupervisorSettings

    private enum Keys: String, CodingKey { case agent, paneId, content, state, settings }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        agent = try c.decode(WorkspaceAgentState.self, forKey: .agent)
        paneId = try c.decodeIfPresent(String.self, forKey: .paneId) ?? Supervisor.paneId
        content = try c.decodeIfPresent(ChannelContent.self, forKey: .content)
        page = (try? c.decodeIfPresent(PagedContent.self, forKey: .content))??.page
        state = try c.decode(SupervisorState.self, forKey: .state)
        settings = try c.decode(SupervisorSettings.self, forKey: .settings)
    }
}
