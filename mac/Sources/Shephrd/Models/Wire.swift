import Foundation

// Swift mirrors of the wire types in packages/shared/src (index.ts, shephrd.ts).
// Decoding is lenient on purpose: the server is written in parallel and may add or drop fields.
// - Nullable / optional TS fields are Swift optionals, so an absent key decodes as nil.
// - Arrays wrapped in @DefaultEmpty decode as [] when the key is absent.
// - String unions decode through `LenientEnum`, so an unknown value becomes `.unknown` instead of failing.
// - Agent kinds decode through `@AgentKind`, so a missing or null kind becomes "unknown" instead of failing.
// - Unknown `ServerEvent` types decode as `.unknown(type)` and are ignored by the store.
// Every timestamp is ms epoch, kept as `Double`.

// MARK: - Lenient decoding helpers

/// A String-backed enum that decodes unknown raw values as `unknownCase`.
protocol LenientEnum: RawRepresentable, Codable, Hashable, Sendable where RawValue == String {
    static var unknownCase: Self { get }
}

extension LenientEnum {
    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? Self.unknownCase
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(rawValue)
    }
}

/// An array that decodes as `[]` when its key is absent or null, and decodes element by element: an element that
/// fails is skipped (and recorded in `DecodeIssues` with its keyPath) instead of failing the whole payload. One odd
/// Orchestrator mid-startup must not drop an entire `state`.
@propertyWrapper
struct DefaultEmpty<T: Decodable & Hashable & Sendable>: Decodable, Hashable, Sendable {
    var wrappedValue: [T]
    init(wrappedValue: [T] = []) { self.wrappedValue = wrappedValue }
    init(from decoder: Decoder) throws {
        if (try? decoder.singleValueContainer().decodeNil()) == true { wrappedValue = []; return }
        var c = try decoder.unkeyedContainer()
        var out: [T] = []
        while !c.isAtEnd {
            do {
                out.append(try c.decode(T.self))
            } catch {
                DecodeIssues.record(error)
                _ = try? c.decode(SkipElement.self)
            }
        }
        wrappedValue = out
    }
}

extension DefaultEmpty: Encodable where T: Encodable {
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(wrappedValue)
    }
}

/// Consumes one array element without reading it.
private struct SkipElement: Decodable { init(from decoder: Decoder) throws {} }

/// Elements skipped by `DefaultEmpty` since the last `drain()`, as "keyPath: reason" lines. Decoding can run off the
/// main actor (the self-check), so it is locked.
enum DecodeIssues {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var issues: [Error] = []

    static func record(_ e: Error) { lock.lock(); issues.append(e); lock.unlock() }

    static func drain() -> [Error] {
        lock.lock(); defer { lock.unlock() }
        let out = issues
        issues = []
        return out
    }

    /// Decodes a list leniently from a keyed container (for hand-written `init(from:)`s).
    static func list<T: Decodable & Hashable & Sendable, K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) -> [T] {
        ((try? c.decodeIfPresent(DefaultEmpty<T>.self, forKey: key)) ?? nil)?.wrappedValue ?? []
    }
}

extension KeyedDecodingContainer {
    func decode<T>(_ type: DefaultEmpty<T>.Type, forKey key: Key) throws -> DefaultEmpty<T> {
        try decodeIfPresent(type, forKey: key) ?? DefaultEmpty()
    }
}

/// An agent kind (claude, codex, ...) that decodes as `AgentKind.unknown` when its key is absent, null, blank or not a
/// string, so one bad field never skips the whole agent. The server sends `unknown` itself while herdr has not detected
/// the agent yet (a tab that is still starting); this covers an older or misbehaving server too. Kinds stay open-ended
/// strings, since herdr adds new ones.
@propertyWrapper
struct AgentKind: Codable, Hashable, Sendable {
    static let unknown = "unknown"
    var wrappedValue: String
    init(wrappedValue: String) { self.wrappedValue = wrappedValue }
    init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self))?.trimmingCharacters(in: .whitespaces) ?? ""
        wrappedValue = raw.isEmpty ? Self.unknown : raw
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(wrappedValue)
    }
}

extension KeyedDecodingContainer {
    func decode(_ type: AgentKind.Type, forKey key: Key) throws -> AgentKind {
        ((try? decodeIfPresent(type, forKey: key)) ?? nil) ?? AgentKind(wrappedValue: AgentKind.unknown)
    }
}

// MARK: - Fleet (index.ts)

/// A harness an agent runs on (`HarnessId` in index.ts), for the harness mark beside its name (`HarnessMark`). Ids stay
/// open-ended strings on the wire: herdr adds kinds, and anything not listed here draws the neutral mark, never a wrong one.
enum Harness: String, CaseIterable, Sendable {
    case claude, codex, opencode, devin, eve

    init?(id: String?) {
        guard let id = id?.trimmingCharacters(in: .whitespaces).lowercased(), let h = Harness(rawValue: id) else { return nil }
        self = h
    }

    var displayName: String {
        switch self {
        case .claude: return "Claude Code"
        case .codex: return "Codex"
        case .opencode: return "OpenCode"
        case .devin: return "Devin"
        case .eve: return "eve"
        }
    }

    /// The name for a tooltip or accessibility label: a known harness's, another herdr kind as it is, or "Unknown harness".
    static func label(_ id: String?) -> String {
        if let h = Harness(id: id) { return h.displayName }
        guard let id, !id.isEmpty, id != AgentKind.unknown else { return "Unknown harness" }
        return id
    }

    /// The first id that says something: `harness`, else `kind`, else `unknown`.
    static func id(_ harness: String?, kind: String?) -> String {
        for v in [harness, kind] { if let v, !v.isEmpty, v != AgentKind.unknown { return v } }
        return AgentKind.unknown
    }
}

/// The harnesses a new tab or Session can start (`TabAgentKind` / `TAB_AGENT_KINDS` in index.ts). Shephrd reads a
/// transcript for every one: Claude Code's JSONL, Codex's rollout, OpenCode's and Devin's databases.
enum TabAgentKind: String, CaseIterable, Codable, Sendable {
    case claude, codex, opencode, devin

    var displayName: String {
        switch self {
        case .claude: return "Claude Code"
        case .codex: return "Codex"
        case .opencode: return "OpenCode"
        case .devin: return "Devin"
        }
    }

    /// "Claude Code" for `claude`; any other kind herdr reports (gemini, droid, …), capitalized.
    static func displayName(_ kind: String) -> String {
        TabAgentKind(rawValue: kind)?.displayName ?? kind.capitalized
    }
}

/// The "primary harness" (`HarnessSettings` in index.ts): the kind a new agent starts on when the caller didn't pick
/// one — `orchestrator` for orchestrator-level agents (Workspace agent tab, Projects, Sessions, idea agents),
/// `worker` for local Workers. `GET /api/settings`; `PUT /api/settings` accepts either field alone. Cloud Sessions and
/// Workspace chats follow the primary; open local sessions migrate when idle. Cloud Sessions still use Claude.
struct HarnessSettings: Codable, Sendable {
    var orchestrator: TabAgentKind
    var worker: TabAgentKind
}

enum AgentStatus: String, LenientEnum {
    /// `dead`: the agent's process is gone though its pane or box is still there (Shephrd sets it; herdr never does).
    case idle, working, blocked, done, unknown, dead
    static let unknownCase = AgentStatus.unknown
}

struct Agent: Codable, Hashable, Identifiable, Sendable {
    var paneId: String
    var tabId: String?
    var workspaceId: String?
    /// `unknown` while herdr has not detected the agent (see `AgentKind`).
    @AgentKind var kind: String
    /// The harness it runs on (`Agent.harness` in index.ts), known from launch; absent on older servers (use `harnessId`).
    var harness: String?
    var name: String
    var topic: String?
    var status: AgentStatus
    var cwd: String?
    var sessionId: String?
    var hasTranscript: Bool?
    var lastActivityAt: Double?
    var handle: String?
    var id: String { paneId }
    /// `harness`, else herdr's kind (an older server).
    var harnessId: String { Harness.id(harness, kind: kind) }
}

struct SpawnedAgent: Codable, Hashable, Identifiable, Sendable {
    var paneId: String
    var workspaceId: String?
    @AgentKind var kind: String
    /// As `Agent.harness`.
    var harness: String?
    var role: String?
    var status: AgentStatus
    var topic: String?
    /// Where it runs: `cloud` (an Instabox box, `box`) or `local`. Absent on older servers.
    var runner: String?
    var box: String?
    /// Why it runs locally although Instabox is the default (`shephrd_runner_note`).
    var note: String?
    /// Who chose its runner (`shephrd_runner_by`); nil on Workers from before M7.
    var chosenBy: String?
    /// Its tab's label (the title it was spawned with); nil for a default "1", "2" label or an older server.
    var title: String?
    /// The plan todo it works on (`spawn_worker {todoId}`); the server's live plan overlay binds the todo to it.
    var todoId: String?
    var id: String { paneId }
    var harnessId: String { Harness.id(harness, kind: kind) }
}

/// Where a Session/Project and its Workers run (`Orchestrator.execution` in index.ts), for the indicator beside the
/// harness mark (`ExecutionMark`): its own runner and box, its Workers' counts and boxes, why anything runs locally, and
/// NoMac. Absent on older servers.
struct ExecutionInfo: Codable, Hashable, Sendable {
    var runner: String?
    var box: String?
    var workers: ExecutionWorkers?
    var localReason: String?
    var nomac: NomacInfo?
    /// Why the Session runs where it does, one line, and who chose it (`workspace-agent`, `workspace-default`,
    /// `server-fallback`, `global-default`). Absent on older Sessions and servers.
    var reason: String?
    var chosenBy: String?
    /// The reason as a fixed code (`RunnerCodes.labels`); nil on older Sessions and servers.
    var code: String?

    var sessionIsCloud: Bool { runner == "cloud" }
    var cloudWorkers: Int { workers?.cloud ?? 0 }
    var localWorkers: Int { workers?.local ?? 0 }
    var nomacActive: Bool { nomac?.active == true }

    /// The compact text beside a tab's name: its Workers ("☁︎ ×2", "local ×1") and a cloud Mac ("NoMac"); empty with none.
    var compact: String {
        var parts: [String] = []
        if cloudWorkers > 0 { parts.append("☁︎ ×\(cloudWorkers)") }
        if localWorkers > 0 { parts.append("local ×\(localWorkers)") }
        if nomacActive { parts.append("NoMac") }
        return parts.joined(separator: " · ")
    }

    /// The header chip: where the Session runs, then its Workers and NoMac ("☁︎ Instabox · Workers ☁︎ ×2 · NoMac").
    var summary: String {
        var parts = [sessionIsCloud ? "☁︎ Instabox" : "Local"]
        if cloudWorkers > 0 { parts.append("Workers ☁︎ ×\(cloudWorkers)") }
        if localWorkers > 0 { parts.append("Workers local ×\(localWorkers)") }
        if nomacActive { parts.append("NoMac") }
        return parts.joined(separator: " · ")
    }

    /// Who chose the runner, in words.
    var chosenByLabel: String? {
        switch chosenBy ?? "" {
        case "workspace-agent": return "Workspace agent"
        case "workspace-default": return "Workspace setting"
        case "server-fallback": return "Shephrd (fallback)"
        case "global-default": return "Instabox default"
        case "user": return "You"
        default: return nil
        }
    }

    /// "Why: needs this machine: uses the Simulator · Chosen by: Workspace agent"; nil without a reason.
    var whyLine: String? {
        guard let reason, !reason.isEmpty else { return nil }
        return "Why: \(reason)" + (chosenByLabel.map { " · Chosen by: \($0)" } ?? "")
    }

    /// The tooltip and accessibility label: the ids, and the reason for any local fallback.
    var detail: String {
        var lines = [sessionIsCloud ? "Session runs in Instabox box \(box ?? "?")" : "Session runs on this machine"]
        if let why = whyLine { lines.append(why) }
        if let boxes = workers?.boxes, !boxes.isEmpty { lines.append("Workers in Instabox boxes: \(boxes.joined(separator: ", "))") }
        if localWorkers > 0 { lines.append("\(localWorkers) Worker\(localWorkers == 1 ? "" : "s") run on this machine") }
        if let why = localReason { lines.append("Local because: \(why)") }
        if let nomac, nomac.signedIn == true {
            if nomac.active == true { lines.append("NoMac cloud Mac running\(nomac.machine.map { " (\($0))" } ?? "") for Swift builds") }
            else { lines.append("NoMac is set up (no cloud Mac running)\(nomac.inBoxes == true ? "; boxes have it too" : "; Swift work runs locally")") }
        }
        return lines.joined(separator: ". ")
    }
}

struct ExecutionWorkers: Codable, Hashable, Sendable {
    var cloud: Int?
    var local: Int?
    var boxes: [String]?
}

/// NoMac's state on the server (`NomacInfo` in index.ts): signed in, a cloud Mac running now, and whether boxes get it.
struct NomacInfo: Codable, Hashable, Sendable {
    var signedIn: Bool?
    var active: Bool?
    var machine: String?
    var inBoxes: Bool?
}

struct SpawnTally: Codable, Hashable, Sendable {
    var total: Int
    var working: Int
    var blocked: Int
    var inProcess: Int?
}

struct SpawnCount: Codable, Hashable, Sendable {
    var planners: SpawnTally
    var tasks: SpawnTally
}

enum VerdictName: String, LenientEnum {
    case progressing, needsYou = "needs-you", stalled, runDone = "run-done", resting, unknown
    static let unknownCase = VerdictName.unknown
}

/// The subset of `Verdict` the app reads.
struct Verdict: Codable, Hashable, Sendable {
    var checkId: String?
    var orchestratorId: String?
    var verdict: VerdictName
    var confidence: Double?
    var fact: String?
    var checkedAt: Double?
}

enum AgentLevel: String, LenientEnum {
    case workspace, project, worker, unknown
    static let unknownCase = AgentLevel.unknown
}

struct Orchestrator: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var workspaceId: String
    var name: String
    var leadPaneId: String
    /// Its Lead agent's harness (`Orchestrator.harness` in index.ts); absent on older servers (use `harnessId`).
    var harness: String?
    @DefaultEmpty var agents: [Agent] = []
    var status: AgentStatus
    var lastActivityAt: Double?
    var spawnCount: SpawnCount?
    @DefaultEmpty var spawned: [SpawnedAgent] = []
    var needsYou: Bool
    var verdict: Verdict?
    /// Absent on servers older than Shephrd; treated as `project`.
    var level: AgentLevel?
    var plan: ProjectPlan?
    /// The Session's living todo list (`todo_*` tools), oldest first. Absent until its first item.
    @DefaultEmpty var todos: [SessionTodo] = []
    /// Where it and its Workers run (Instabox box, local, NoMac). Absent on older servers.
    var execution: ExecutionInfo?
    /// Set when this Project is a Session the Workspace agent spawned in its own worktree workspace.
    var session: SessionInfo?
    /// Why a Project that is not a Session (a local tab from `start_project`) runs where it does; `execution` already carries it.
    var placement: RunnerPlacement?
    /// Whose turn it is (server `workspace-agent/phase.ts`). Absent on older servers.
    var phase: SessionPhase?
    /// Its todo-list item (`ListItemFields`, server `store/list-items.ts`): when it became done, when you archived it,
    /// and done/total of its children. Absent on older servers.
    var completedAt: Double?
    var archivedAt: Double?
    var progress: ItemProgress?
    /// The AskUserQuestion or permission prompt it is waiting on, from the plugin's hooks. Absent on older servers.
    var pendingPrompt: PendingPrompt?

    var isWorkspaceAgent: Bool { level == .workspace }
    var lead: Agent? { agents.first }
    /// What its harness mark shows: `harness`, else the Lead's.
    var harnessId: String { Harness.id(harness, kind: lead?.harnessId) }

    /// The tab label without a leading fleet tag or the server's cloud prefix: "[blocked] compute plan on Stripe" →
    /// "compute plan on Stripe", "☁︎ Todos" → "Todos". The runner mark (`ExecutionMark`, the tab's ☁︎ and its link
    /// state) is the one cloud marker on screen; the stored `name` keeps its "☁︎ " so the herdr tab stays recognisable.
    var displayName: String {
        guard let tag = labelTag else { return name.withoutCloudMark }
        let rest = name.dropFirst(tag.count + 2).trimmingCharacters(in: .whitespaces).withoutCloudMark
        return rest.isEmpty ? name : rest
    }

    /// The leading `[…]` tag of the tab label ("blocked", "done 1/1"), if any.
    var labelTag: String? {
        guard name.hasPrefix("["), let end = name.firstIndex(of: "]") else { return nil }
        return String(name[name.index(after: name.startIndex)..<end])
    }
}

struct WorkspaceProfile: Codable, Hashable, Sendable {
    var state: String?
    var name: String?
    var description: String?
    var github: String?
    var logoUrl: String?
}

struct Workspace: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var name: String
    var root: String?
    @DefaultEmpty var orchestrators: [Orchestrator] = []
    /// Legacy: a Workspace agent run as a Claude Code tab. Shown as an ordinary Project tab now.
    var workspaceAgentId: String?
    /// The headless Workspace agent the server runs for this Workspace (absent on older servers).
    var workspaceAgent: WorkspaceAgentState?
    /// Recently closed Projects and Sessions, newest first. Reopenable: same folder, same agent conversation.
    @DefaultEmpty var closedSessions: [ClosedSession] = []
    /// The Session tracker: every Session the Workspace agent started, active first, newest first (the first 100; `GET workspaces/:id/agent-sessions` has all).
    @DefaultEmpty var agentSessions: [AgentSessionRow] = []
    /// Reminders and routines for the "Automations" section (absent on older servers).
    var scheduled: ScheduledItems?
    var profile: WorkspaceProfile?
    /// The project's logo, found once by the server's logo run (absent on older servers and for Workspaces with no repo).
    var logo: WorkspaceLogo?
    /// Where new Sessions run: `auto` (when absent), `local` or `cloud`. Set from the sidebar menu.
    var runnerDefault: String?
    /// ms: the newest sign of life (an agent turn, a Session started or ended, a message to its agent, a merged PR), computed
    /// by the server (`workspace-agent/last-activity.ts`). `WorkspaceArchive` archives a Workspace only 3 days after it. Absent on older servers.
    var lastActivityAt: Double?

    var displayName: String { profile?.name ?? name }
    /// The repo's folder name ("lumen-app"), else the herdr label: what the monogram is made from.
    var repoName: String { root.map { URL(fileURLWithPath: $0).lastPathComponent }.flatMap { $0.isEmpty ? nil : $0 } ?? name }
    /// The tile drawn until (or instead of) a logo.
    var monogram: Monogram { Monogram(name: repoName) }
    /// The found logo's same-origin URL (`/api/workspaces/:id/logo?v=…`), relative to the server; nil without one.
    var logoURL: URL? { logo?.isFound == true ? logo?.url.flatMap { URL(string: $0) } : nil }
}

/// Mirrors `WorkspaceLogo` in `packages/shared/src/index.ts`. `url` is same-origin (`/api/workspaces/:id/logo?v=…`).
struct WorkspaceLogo: Codable, Hashable, Sendable {
    /// `pending` · `fetching` · `found` · `none` · `failed` (a plain string: anything unknown just means "no logo yet").
    var status: String
    var url: String?
    /// `app-icon` · `logo` · `favicon` · `readme` · `manifest` · `agent` · `social` · `github`.
    var kind: String?
    /// Repo-relative path, `github:<owner>`, or `override:<file>`.
    var source: String?
    /// `dark` (light marks on transparent) · `light` (dark marks on transparent) · nil (opaque, reads on either).
    var ground: String?
    var foundAt: Double?
    var attemptedAt: Double?
    var error: String?

    var isFound: Bool { status == "found" && url != nil }
    var isFetching: Bool { status == "pending" || status == "fetching" }
}

/// A Workspace's monogram tile: up to two initials and a stable hue from the repo name. Pure Foundation, so the Mac and
/// the iPhone (which compiles this file) draw the same tile for the same repo.
struct Monogram: Hashable, Sendable {
    var initials: String
    /// 0..<1, for `Color(hue:saturation:brightness:)`.
    var hue: Double

    init(name: String) {
        let words = name.split { !($0.isLetter || $0.isNumber) }
        let letters = words.prefix(2).compactMap(\.first).map { String($0).uppercased() }
        initials = letters.isEmpty ? "?" : letters.joined()
        // FNV-1a over the lowercased name: the same repo gets the same colour on every launch and device.
        var h: UInt32 = 2_166_136_261
        for b in name.lowercased().utf8 { h = (h ^ UInt32(b)) &* 16_777_619 }
        hue = Double(h % 360) / 360
    }
}

/// Shephrd starting herdr itself because no herdr server answered (`HerdrStart` in packages/shared).
struct HerdrStart: Codable, Hashable, Sendable {
    /// `starting` while Shephrd waits for the new server to answer, `failed` when it didn't.
    var state: String
    var message: String?
    var at: Double
}

struct FleetState: Codable, Hashable, Sendable {
    var herdrConnected: Bool
    var herdrVersion: String?
    /// nil when Shephrd isn't starting herdr (it is up, or was never down); absent from older servers.
    var herdrStart: HerdrStart? = nil
    @DefaultEmpty var workspaces: [Workspace] = []
    var updatedAt: Double?

    /// `state` with a `state-patch` applied: each patch replaces the fields it carries on the Workspace with its id.
    func applying(_ patches: [WorkspacePatch], updatedAt: Double?) -> FleetState {
        var out = self
        for p in patches {
            guard let i = out.workspaces.firstIndex(where: { $0.id == p.id }) else { continue }
            p.apply(to: &out.workspaces[i])
        }
        if let updatedAt { out.updatedAt = updatedAt }
        return out
    }
}

/// Mirrors `WorkspacePatch` in `packages/shared/src/index.ts`: one Workspace's top-level fields that changed, each
/// replaced whole; a field sent as `null` went away; a field not sent is unchanged. Fields this build doesn't mirror
/// are ignored, as in a whole `Workspace`.
struct WorkspacePatch: Decodable, Hashable, Sendable {
    var id: String
    var name: String?
    var root: String??
    var orchestrators: [Orchestrator]?
    var workspaceAgentId: String??
    var workspaceAgent: WorkspaceAgentState??
    var closedSessions: [ClosedSession]?
    var agentSessions: [AgentSessionRow]?
    var scheduled: ScheduledItems??
    var profile: WorkspaceProfile??
    var logo: WorkspaceLogo??
    var lastActivityAt: Double??

    private enum Keys: String, CodingKey { case id, name, root, orchestrators, workspaceAgentId, workspaceAgent, closedSessions, agentSessions, scheduled, profile, logo, lastActivityAt }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        /// Present → `.some(value or nil)`; absent → nil (unchanged).
        func field<T: Decodable>(_ key: Keys) throws -> T?? {
            c.contains(key) ? .some(try c.decodeIfPresent(T.self, forKey: key)) : nil
        }
        id = try c.decode(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name)
        root = try field(.root)
        // Lists decode leniently, like `Workspace`'s: one odd Orchestrator is skipped (and recorded), not the patch.
        orchestrators = c.contains(.orchestrators) ? DecodeIssues.list(c, .orchestrators) : nil
        workspaceAgentId = try field(.workspaceAgentId)
        workspaceAgent = try field(.workspaceAgent)
        closedSessions = c.contains(.closedSessions) ? DecodeIssues.list(c, .closedSessions) : nil
        agentSessions = c.contains(.agentSessions) ? DecodeIssues.list(c, .agentSessions) : nil
        scheduled = try field(.scheduled)
        profile = try field(.profile)
        logo = try field(.logo)
        lastActivityAt = try field(.lastActivityAt)
    }

    func apply(to ws: inout Workspace) {
        if let name { ws.name = name }
        if let root { ws.root = root }
        if let orchestrators { ws.orchestrators = orchestrators }
        if let workspaceAgentId { ws.workspaceAgentId = workspaceAgentId }
        if let workspaceAgent { ws.workspaceAgent = workspaceAgent }
        if let closedSessions { ws.closedSessions = closedSessions }
        if let agentSessions { ws.agentSessions = agentSessions }
        if let scheduled { ws.scheduled = scheduled }
        if let profile { ws.profile = profile }
        if let logo { ws.logo = logo }
        if let lastActivityAt { ws.lastActivityAt = lastActivityAt }
    }
}

/// `GET /workspaces/known` (packages/shared `workspaces.ts`): repos that had a Workspace and aren't open now.
struct KnownWorkspace: Codable, Hashable, Identifiable, Sendable {
    var root: String
    var name: String
    var lastSeenAt: Double
    var id: String { root }
}

struct KnownWorkspaces: Codable, Hashable, Sendable {
    @DefaultEmpty var known: [KnownWorkspace] = []
    var home: String
}

/// `POST /workspaces`: an existing root, or an HTTPS/SSH URL cloned into an absolute parent folder under home.
struct OpenWorkspaceRequest: Codable, Hashable, Sendable {
    var root: String?
    var repoUrl: String?
    var parentDir: String?
    /// The "Open anyway" of a refused duplicate repo; omitted (nil) otherwise.
    var allowDuplicateRepo: Bool?

    init(root: String, allowDuplicateRepo: Bool? = nil) { self.root = root; self.allowDuplicateRepo = allowDuplicateRepo }
    init(repoUrl: String, parentDir: String, allowDuplicateRepo: Bool? = nil) {
        self.repoUrl = repoUrl; self.parentDir = parentDir; self.allowDuplicateRepo = allowDuplicateRepo
    }
}

/// The 409 body of a repo that already has a Workspace. `code`: `duplicate_repo` ("Open anyway" works) or
/// `inside_open_repo` (a subfolder or linked worktree: it doesn't).
struct DuplicateRepoError: Codable, Hashable, Sendable {
    var error: String
    var code: String
    var workspaceId: String
}

struct OpenWorkspaceResult: Codable, Hashable, Sendable {
    var workspaceId: String
    var root: String
}

// MARK: - Add a Workspace from GitHub (packages/shared `github.ts`, docs/API.md "GitHub")

/// Whether the server's `gh` login can list an owner's repos (`sso`, `restricted`: the org hasn't let the GitHub CLI in).
enum GithubOwnerAccess: String, LenientEnum {
    case ok, sso, restricted, pending, error, unknown
    static let unknownCase = GithubOwnerAccess.unknown
}

enum GithubOwnerKind: String, LenientEnum {
    case user, org, unknown
    static let unknownCase = GithubOwnerKind.unknown
}

/// The signed-in user or one of their orgs (`GET /github/owners`).
struct GithubOwner: Codable, Hashable, Identifiable, Sendable {
    var login: String
    var name: String?
    var avatarUrl: String?
    var kind: GithubOwnerKind
    var access: GithubOwnerAccess
    var accessHint: String?
    var accessUrl: String?
    var id: String { login }
    var canList: Bool { access == .ok }
}

enum GithubSignIn: String, LenientEnum {
    case signedIn = "signed-in", signedOut = "signed-out", noGh = "no-gh", unknown
    static let unknownCase = GithubSignIn.unknown
}

struct GithubOwners: Codable, Hashable, Sendable {
    var status: GithubSignIn
    var viewer: String?
    @DefaultEmpty var owners: [GithubOwner] = []
    /// Where repos are cloned (`~/Documents/code` by default), or nil when it isn't usable.
    var codeDir: String?
}

enum GithubRepoWorkspaceState: String, LenientEnum {
    case open, known, unknown
    static let unknownCase = GithubRepoWorkspaceState.unknown
}

/// A repo that is already a Workspace here: open now (`workspaceId`) or one that could be reopened.
struct GithubRepoWorkspace: Codable, Hashable, Sendable {
    var state: GithubRepoWorkspaceState
    var workspaceId: String?
    var root: String
}

struct GithubRepo: Codable, Hashable, Identifiable, Sendable {
    var fullName: String
    var owner: String
    var name: String
    var description: String?
    var `private`: Bool
    var fork: Bool
    var archived: Bool
    var pushedAt: Double?
    var defaultBranch: String?
    var workspace: GithubRepoWorkspace?
    var id: String { fullName }
}

/// `GET /github/owners/:owner/repos?q=&page=&perPage=`: one page, most recently pushed first.
struct GithubRepoPage: Codable, Hashable, Sendable {
    var owner: String
    var query: String
    var page: Int
    var perPage: Int
    var total: Int
    var hasMore: Bool
    /// The owner has more repos than the server reads: only the most recently pushed are listed and searched.
    var truncated: Bool
    @DefaultEmpty var repos: [GithubRepo] = []
}

struct GithubCloneRequest: Codable, Hashable, Sendable {
    var fullName: String
}

enum GithubCloneState: String, LenientEnum {
    case cloning, opening, done, failed, unknown
    static let unknownCase = GithubCloneState.unknown
}

/// A clone + open in progress (`POST /github/clone`, polled at `GET /github/clone/:id`).
struct GithubCloneJob: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var fullName: String
    var state: GithubCloneState
    var phase: String?
    var percent: Double?
    var dest: String
    var reused: Bool
    var workspaceId: String?
    var error: String?
    var startedAt: Double
}

enum ChatRole: String, LenientEnum {
    case user, assistant, tool, system, unknown
    static let unknownCase = ChatRole.unknown
}

enum ToolState: String, LenientEnum {
    case pending, ok, error, unknown
    static let unknownCase = ToolState.unknown
}

struct TodoItem: Codable, Hashable, Sendable {
    var content: String
    /// `pending`, `in_progress`, `completed`.
    var status: String
}

/// Structured detail of one tool call (ovis-style), discriminated by `kind`. Unknown kinds decode as `.unknown`.
enum ToolDetail: Decodable, Hashable, Sendable {
    case shell(command: String, description: String?, output: String?)
    case edit(file: String, before: String, after: String)
    case write(file: String, lines: Int?)
    case read(file: String, line: Int?)
    case search(pattern: String, path: String?)
    case todos([TodoItem])
    case agent(description: String, prompt: String?, subagent: String?)
    case web(url: String?, query: String?)
    case mcp(server: String, tool: String, input: String?)
    case unknown(String)

    private enum Keys: String, CodingKey {
        case kind, command, description, output, file, before, after, lines, line, pattern, path, todos, prompt, subagent, url, query, server, tool, input
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        func s(_ k: Keys) -> String? { (try? c.decodeIfPresent(String.self, forKey: k)) ?? nil }
        func i(_ k: Keys) -> Int? { (try? c.decodeIfPresent(Int.self, forKey: k)) ?? nil }
        let kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        switch kind {
        case "shell": self = .shell(command: s(.command) ?? "", description: s(.description), output: s(.output))
        case "edit": self = .edit(file: s(.file) ?? "", before: s(.before) ?? "", after: s(.after) ?? "")
        case "write": self = .write(file: s(.file) ?? "", lines: i(.lines))
        case "read": self = .read(file: s(.file) ?? "", line: i(.line))
        case "search": self = .search(pattern: s(.pattern) ?? "", path: s(.path))
        case "todos": self = .todos(((try? c.decodeIfPresent([TodoItem].self, forKey: .todos)) ?? nil) ?? [])
        case "agent": self = .agent(description: s(.description) ?? "", prompt: s(.prompt), subagent: s(.subagent))
        case "web": self = .web(url: s(.url), query: s(.query))
        case "mcp": self = .mcp(server: s(.server) ?? "", tool: s(.tool) ?? "", input: s(.input))
        default: self = .unknown(kind)
        }
    }
}

/// One tool call. Decoded field by field so a malformed `detail` never drops the message holding it.
struct ToolCall: Decodable, Hashable, Sendable {
    var name: String
    var hint: String?
    var id: String?
    var state: ToolState?
    var detail: ToolDetail?
    /// Images the tool returned (a Read of a .png, a screenshot tool): the server's stored copies.
    var images: [ToolImage]?
    /// What a Session tool (`spawn_session`, `send_to_session`, `close_session`, `reopen_session`) returned, trimmed.
    var result: String?

    init(name: String, hint: String?, id: String? = nil, state: ToolState? = nil, detail: ToolDetail? = nil, images: [ToolImage]? = nil, result: String? = nil) {
        self.name = name; self.hint = hint; self.id = id; self.state = state; self.detail = detail; self.images = images; self.result = result
    }

    private enum Keys: String, CodingKey { case name, hint, id, state, detail, images, result }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        name = ((try? c.decodeIfPresent(String.self, forKey: .name)) ?? nil) ?? "tool"
        hint = (try? c.decodeIfPresent(String.self, forKey: .hint)) ?? nil
        id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? nil
        state = (try? c.decodeIfPresent(ToolState.self, forKey: .state)) ?? nil
        detail = (try? c.decodeIfPresent(ToolDetail.self, forKey: .detail)) ?? nil
        images = (try? c.decodeIfPresent([ToolImage].self, forKey: .images)) ?? nil
        result = (try? c.decodeIfPresent(String.self, forKey: .result)) ?? nil
    }

    /// The tool's images as chat media (the same tiles and viewer as a screenshot in a reply), captioned with the file a
    /// Read opened, else the tool's name.
    var media: [ChatMedia] {
        let caption: String
        if case .read(let file, _)? = detail { caption = (file as NSString).lastPathComponent } else { caption = name }
        return (images ?? []).map {
            var m = ChatMedia(src: $0.url, alt: caption, kind: .image)
            m.pixelWidth = $0.width; m.pixelHeight = $0.height
            return m
        }
    }
}

extension ChatMessage {
    /// The images its tool calls returned, as chat media (see `ToolCall.media`).
    var toolMedia: [ChatMedia] { (tools ?? []).flatMap(\.media) }
    /// What the iPhone chat keeps of a transcript: your and the agent's turns, and a tool turn for its steps and images
    var showsOnPhone: Bool { role == .user || role == .assistant || (role == .tool && (!toolMedia.isEmpty || !(tools ?? []).isEmpty)) }
}

/// One image in a tool result (`ToolImage` in packages/shared): a same-origin `/api/media?path=` URL.
struct ToolImage: Decodable, Hashable, Sendable {
    var url: String
    var width: Double?
    var height: Double?
}

struct ChatMessage: Decodable, Hashable, Identifiable, Sendable {
    var id: String
    var role: ChatRole
    var text: String
    var ts: Double
    var tools: [ToolCall]?
    var prUrl: String?
    /// `text` split into markdown and validated rich UI blocks (RichUI.swift); nil when the text has none.
    var rich: [RichSegment]?
    /// True while this reply is still arriving (its `text` grows); both apps draw a caret after it (`StreamingCaret`).
    var streaming: Bool?
    /// The model's reasoning (eve), on a message whose `text` is empty; both apps fold it (`ReasoningFold`).
    var reasoning: String?
    /// The Workspace agent's acknowledgment of a message you sent (its chat only). See `MessageAck`.
    var ack: MessageAck?
    /// The decision this message asked the user for: its choices render as buttons under the bubble. See `MessageDecision`.
    var decision: MessageDecision?
    /// The message this one replies to (yours only); `text` is then what you typed, without the reply header.
    var replyTo: ReplyRef?
    /// A turn Shephrd wrote (a report, reminder, compaction summary or `[shephrd]` prompt), parsed on the server
    /// (`ChatNotice`): both apps draw it as a chip (SystemChips.swift).
    var notice: ChatNotice?
    /// A message another agent sent this one (the Workspace agent's relay, a Project agent's message to its Worker),
    /// parsed on the server (`ChatRelay`): both apps draw it as a collapsed notice line (RelayViews.swift), not your bubble.
    var relay: ChatRelay?

    private enum Keys: String, CodingKey { case id, role, text, ts, tools, prUrl, rich, streaming, reasoning, ack, decision, replyTo, notice, relay }

    init(id: String, role: ChatRole, text: String, ts: Double, tools: [ToolCall]? = nil, prUrl: String? = nil,
         rich: [RichSegment]? = nil, streaming: Bool? = nil, reasoning: String? = nil, ack: MessageAck? = nil, decision: MessageDecision? = nil,
         replyTo: ReplyRef? = nil, notice: ChatNotice? = nil, relay: ChatRelay? = nil) {
        self.id = id; self.role = role; self.text = text; self.ts = ts
        self.tools = tools; self.prUrl = prUrl; self.rich = rich; self.streaming = streaming; self.reasoning = reasoning; self.ack = ack; self.decision = decision; self.replyTo = replyTo
        self.notice = notice
        self.relay = relay
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.decode(String.self, forKey: .id)
        role = try c.decode(ChatRole.self, forKey: .role)
        text = try c.decode(String.self, forKey: .text)
        ts = try c.decode(Double.self, forKey: .ts)
        tools = try c.decodeIfPresent([ToolCall].self, forKey: .tools)
        prUrl = try c.decodeIfPresent(String.self, forKey: .prUrl)
        rich = try c.decodeIfPresent([RichSegment].self, forKey: .rich)
        streaming = (try? c.decodeIfPresent(Bool.self, forKey: .streaming)) ?? nil
        reasoning = (try? c.decodeIfPresent(String.self, forKey: .reasoning)) ?? nil
        // An ack this build can't read must never cost the message itself.
        ack = (try? c.decodeIfPresent(MessageAck.self, forKey: .ack)) ?? nil
        // Same for a decision: the message still shows, just without its buttons.
        decision = (try? c.decodeIfPresent(MessageDecision.self, forKey: .decision)) ?? nil
        replyTo = (try? c.decodeIfPresent(ReplyRef.self, forKey: .replyTo)) ?? nil
        // And for a notice: the turn then shows by its tag or opening words (`ChatNotice.of`).
        notice = (try? c.decodeIfPresent(ChatNotice.self, forKey: .notice)) ?? nil
        // And for a relay: the turn then shows by its tag (`ChatRelay.of`).
        relay = (try? c.decodeIfPresent(ChatRelay.self, forKey: .relay)) ?? nil
    }

    /// The notice to fold this turn into: the server's, or for an older server (and the demo data) one read from the
    /// tag alone, with no Session and the first line as its summary. Nil for anything that isn't Shephrd's own turn,
    /// and for a relay (a Project agent's message wears the `[shephrd]` tag but is a message, not a chip).
    var folded: ChatNotice? {
        guard role == .user, relayed == nil else { return nil }
        return notice ?? ChatNotice.of(text)
    }

    /// The relay this turn is: the server's, or for an older server (and the demo data) one read from its tag. Nil for
    /// anything another agent didn't send.
    var relayed: ChatRelay? {
        guard role == .user else { return nil }
        return relay ?? ChatRelay.of(text)
    }
}

/// A message one agent sent another (`ChatRelay` in packages/shared, set in server/src/transcripts/notice.ts). `from`
/// is who sent it; the receiver is the chat it sits in. `body` is the text without its tag: what the block shows and copies.
struct ChatRelay: Codable, Hashable, Sendable {
    enum From: String, LenientEnum {
        case workspaceAgent = "workspace-agent", projectAgent = "project-agent", unknown
        static let unknownCase = From.unknown
    }
    var from: From
    var body: String

    /// The server's tags (`relayOf`): the Workspace agent's relay, a Project agent's message to its Worker.
    static let workspaceTag = "[from the Workspace agent]"
    static let projectTag = "[shephrd] Message from your Project agent:"

    /// The fallback when the server sent no relay: the tag at the very start, and the rest as the body.
    static func of(_ text: String) -> ChatRelay? {
        for (tag, from) in [(workspaceTag, From.workspaceAgent), (projectTag, .projectAgent)] where text.hasPrefix(tag) {
            return ChatRelay(from: from, body: String(text.dropFirst(tag.count)).trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return nil
    }
}

/// A turn Shephrd wrote into a chat (`ChatNotice` in packages/shared, parsed in server/src/transcripts/notice.ts): a
/// `[report]`, a `[reminder]`, a context compaction's summary or a `[shephrd]` prompt. Both apps draw it as a chip
/// (SystemChips.swift), never as your bubble. `summary` is one line; `body` the whole text without its tag.
struct ChatNotice: Codable, Hashable, Sendable {
    enum Kind: String, LenientEnum { case report, reminder, compaction, shephrd, supervisor, unknown; static let unknownCase = Kind.unknown }
    var kind: Kind
    var summary: String
    var body: String
    /// The Session or Project it is about, and its tab id, when the text names one.
    var name: String?
    var tabId: String?
    /// A reminder's title ("Session health check"), or a `[shephrd]` prompt's ("Scheduled run “Nightly QA”").
    var title: String?

    /// The opening words of Claude Code's continuation summary after a compaction (the server's `COMPACTION_PREFIX`).
    static let compactionPrefix = "This session is being continued from a previous conversation"

    /// The fallback when the server sent no notice: the tag, and the body's first line as the summary.
    static func of(_ text: String) -> ChatNotice? {
        if text.hasPrefix(compactionPrefix) {
            return ChatNotice(kind: .compaction, summary: "Context compacted", body: text)
        }
        let tags: [(String, Kind)] = [("[report]", .report), ("[reminder]", .reminder), ("[shephrd]", .shephrd)]
        guard let (tag, kind) = tags.first(where: { text.hasPrefix($0.0) }) else { return nil }
        let body = String(text.dropFirst(tag.count)).trimmingCharacters(in: .whitespacesAndNewlines)
        let first = body.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? body
        // A reminder's or `[shephrd]` prompt's title is its first line up to the colon ("Session health check").
        let parts = first.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
        let titled = parts.count == 2 && !parts[0].isEmpty
        switch kind {
        case .reminder:
            return ChatNotice(kind: kind, summary: titled ? parts[1] : first, body: body, name: nil, tabId: nil, title: titled ? parts[0] : "Reminder")
        case .shephrd:
            return ChatNotice(kind: kind, summary: titled ? parts[1] : first, body: body, name: nil, tabId: nil, title: titled ? parts[0] : first)
        default:
            return ChatNotice(kind: kind, summary: first, body: body, name: nil, tabId: nil, title: nil)
        }
    }
}

/// What a reply quotes (`ReplyRef` in packages/shared, docs/API.md "Replies"): the original's id (a message id, or a
/// Needs-you item id) and a one-line quote.
struct ReplyRef: Codable, Hashable, Sendable {
    var id: String
    var quote: String

    /// The server's `QUOTE_MAX` (server/src/transcripts/reply.ts).
    static let quoteMax = 140

    init(id: String, quote: String) {
        self.id = id
        self.quote = ReplyRef.oneLine(quote)
    }

    /// One line, at most `quoteMax` characters, with … when cut.
    static func oneLine(_ s: String) -> String {
        let one = s.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        guard one.count > quoteMax else { return one }
        return String(one.prefix(quoteMax - 1)).trimmingCharacters(in: .whitespaces) + "…"
    }

    /// The text sent to the agent: `[reply to <id>] "<quote>"`, a newline, then yours.
    func compose(_ text: String) -> String { "[reply to \(id)] \"\(quote)\"\n\(text)" }

    private static let header = try! NSRegularExpression(pattern: #"^\[reply to ([^\s\]]+)\] "(.*)"[ \t]*\r?\n"#)
    private static let reCard = try! NSRegularExpression(pattern: #"^Re: (.+?) \(([a-z][\w-]*) ([^\s)]+)\) [—-] ([\s\S]+)$"#)

    /// The reply header in text about to be sent, and the words after it: the server's `parseReply` (reply.ts), so a
    /// pending bubble shows the quote and matches its echo (which comes back with the header taken out).
    static func parse(_ text: String) -> (ref: ReplyRef, text: String)? {
        let ns = text as NSString
        let all = NSRange(location: 0, length: ns.length)
        if let m = header.firstMatch(in: text, range: all) {
            // The words may be empty: a reply with only images, whose paths the server appends after them.
            let body = ns.substring(from: m.range.upperBound).trimmingCharacters(in: .whitespacesAndNewlines)
            return (ReplyRef(id: ns.substring(with: m.range(at: 1)), quote: ns.substring(with: m.range(at: 2))), body)
        }
        if let m = reCard.firstMatch(in: text, range: all) {
            let body = ns.substring(with: m.range(at: 4)).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !body.isEmpty else { return nil }
            return (ReplyRef(id: ns.substring(with: m.range(at: 3)), quote: ns.substring(with: m.range(at: 1))), body)
        }
        return nil
    }
}

/// The composer's reply: what it quotes, whose it was, and, for a Needs-you card answered in the Workspace agent's
/// chat, the card (sent in the `Re:` format its decision buttons use, so the card resolves).
struct ReplyDraft: Hashable, Sendable {
    var ref: ReplyRef
    /// "You", the agent's name, or the card's kind ("Needs you").
    var author: String
    /// Set for a Needs-you card sent to the Workspace agent.
    var item: AttentionItem?

    init(message: ChatMessage, author: String) {
        let text = ReplyDraft.plain(message.text)
        ref = ReplyRef(id: message.id, quote: text.isEmpty ? (message.prUrl ?? "") : text)
        self.author = author
    }

    /// The words of a markdown message, for a quote: fenced blocks (code, rich UI JSON) become "…", links their
    /// label, and emphasis, code ticks, heading and list marks go.
    static func plain(_ markdown: String) -> String {
        var s = markdown.replacingOccurrences(of: "```[\\s\\S]*?(```|$)", with: " … ", options: .regularExpression)
        s = s.replacingOccurrences(of: "!?\\[([^\\]]*)\\]\\([^)]*\\)", with: "$1", options: .regularExpression)
        s = s.replacingOccurrences(of: "(?m)^\\s{0,3}(#{1,6}\\s+|>\\s?|[-*+]\\s+|\\d+\\.\\s+)", with: "", options: .regularExpression)
        s = s.replacingOccurrences(of: "(\\*\\*|__|\\*|`|~~)", with: "", options: .regularExpression)
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// A Needs-you card. `toWorkspaceAgent` keeps the `Re:` format; a Session gets the plain reply header. `author`
    /// names where the card came from (the Session's name), else "Needs you".
    init(item: AttentionItem, toWorkspaceAgent: Bool, author: String = "Needs you") {
        ref = ReplyRef(id: item.id, quote: item.title)
        self.author = author
        self.item = toWorkspaceAgent ? item : nil
    }

    /// What is sent for `text`.
    func wireText(_ text: String) -> String {
        if let item { return "Re: \(item.title) (\(item.kind.rawValue) \(item.id)) — \(text)" }
        return ref.compose(text)
    }
}

/// A decision attached to the chat message that asked it (`MessageDecision` in packages/shared): its choices are buttons
/// under the bubble. A button sends `reply` (the tagged Reply format the server matches) to the same chat. `open` is
/// false once it was picked (`chosen` is the choice's key), answered in other words (`chosen == "reply"`) or closed.
struct MessageDecision: Codable, Hashable, Sendable {
    var requestId: String
    /// `ask:<requestId>`: the "Needs you" card, and the tag a reply carries.
    var card: String
    var question: String
    @DefaultEmpty var choices: [ChatChoice] = []
    var chosen: String?
    var open: Bool

    /// The choice the user picked, if they picked one of the buttons.
    var picked: ChatChoice? { chosen.flatMap { key in choices.first { $0.key == key } } }

    /// What a button sends: the Reply format the server resolves the decision (and its card) from (chat-cards.ts `matchReply`).
    func reply(_ choice: ChatChoice) -> String {
        "Re: \(question) (approval \(card)) — \(choice.reply ?? choice.label)"
    }
}

/// `working` while the Workspace agent's turn on your message runs ("Seen"), `done` once it ended (👍), `error` if it failed.
enum AckState: String, LenientEnum {
    case working, done, error, unknown
    static let unknownCase = AckState.unknown
}

/// What the turn did: `replied` with text (no extra line), `sent` to Sessions, `started` Sessions, or `noted` (nothing visible).
enum AckKind: String, LenientEnum {
    case replied, sent, started, noted, unknown
    static let unknownCase = AckKind.unknown
}

/// A Session the turn acted on: its tab id when known, and its name.
struct AckTarget: Decodable, Hashable, Sendable {
    var ref: String?
    var label: String
}

/// `ChatMessage.ack` (packages/shared `MessageAck`): how the Workspace agent handled one of your messages.
struct MessageAck: Decodable, Hashable, Sendable {
    var state: AckState
    var kind: AckKind?
    @DefaultEmpty var targets: [AckTarget]
    var error: String?

    init(state: AckState, kind: AckKind?, targets: [AckTarget] = [], error: String? = nil) {
        self.state = state; self.kind = kind; self.targets = targets; self.error = error
    }

    private enum Keys: String, CodingKey { case state, kind, targets, error }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        state = try c.decode(AckState.self, forKey: .state)
        kind = try c.decodeIfPresent(AckKind.self, forKey: .kind)
        _targets = (try? c.decodeIfPresent(DefaultEmpty<AckTarget>.self, forKey: .targets)) ?? DefaultEmpty()
        error = try c.decodeIfPresent(String.self, forKey: .error)
    }

    /// The compact line under your message when the turn wrote no text: "Sent to", "Started", "Noted". Nil otherwise.
    var lineVerb: String? {
        guard state == .done else { return nil }
        switch kind {
        case .sent: return targets.isEmpty ? "Sent" : "Sent to"
        case .started: return targets.isEmpty ? "Started a session" : "Started"
        case .noted: return "Noted"
        default: return nil
        }
    }
}

enum ChannelContent: Decodable, Hashable, Sendable {
    case transcript(sessionId: String, messages: [ChatMessage])
    case terminal(text: String)
    /// The agent is gone (a finished or disconnected Session) and no transcript could be read.
    case offline

    private enum Keys: String, CodingKey { case mode, sessionId, messages, text, offline }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        switch try c.decode(String.self, forKey: .mode) {
        case "transcript":
            self = .transcript(
                sessionId: try c.decodeIfPresent(String.self, forKey: .sessionId) ?? "",
                messages: DecodeIssues.list(c, .messages)
            )
        default:
            if try c.decodeIfPresent(Bool.self, forKey: .offline) == true { self = .offline; return }
            self = .terminal(text: try c.decodeIfPresent(String.self, forKey: .text) ?? "")
        }
    }
}

/// `POST /workspaces/:id/tabs` (`NewTabRequest` in index.ts). `kind` omitted: the server's configured `orchestrator`
/// primary harness (`HarnessSettings`).
struct NewTabRequest: Encodable, Sendable {
    var kind: String?
    var prompt: String
    /// `cloud`: an Instabox Session (Claude Code in its own box) instead of a local tab.
    var runner: String?
}

// MARK: - Workspace agent (headless, one per Workspace), Sessions, ledger, Needs you

/// `needs-you` (blocked), `working`, `handed-off` (you or the Workspace agent sent it something and it hasn't finished a
/// turn since), `ready-for-review` (finished with an open PR) or `idle`.
enum SessionPhase: String, LenientEnum {
    case needsYou = "needs-you", working, handedOff = "handed-off", readyForReview = "ready-for-review", idle, unknown
    static let unknownCase = SessionPhase.unknown
}

struct AgentApproval: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var question: String
    var detail: String?
    @DefaultEmpty var options: [PromptOption] = []
}

enum WorkspaceAgentStatus: String, LenientEnum {
    case off, starting, idle, working, waiting, error, unknown
    static let unknownCase = WorkspaceAgentStatus.unknown
}

enum QueuedInputKind: String, LenientEnum {
    case message, report, reminder, supervisor, prodwatch, unknown
    static let unknownCase = QueuedInputKind.unknown

    var label: String {
        switch self {
        case .message: return "You"
        case .report: return "Report"
        case .reminder: return "Reminder"
        case .supervisor: return "Supervisor"
        case .prodwatch: return "Prod watch"
        case .unknown: return "Input"
        }
    }
}

/// One input waiting in the Workspace agent's inbox (`QueuedInput`).
struct QueuedInput: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var kind: QueuedInputKind
    var text: String
    var at: Double
    /// True when your message was steered into the turn that is running (eve only); absent otherwise and on older servers.
    var joined: Bool?
}

struct WorkspaceAgentState: Codable, Hashable, Sendable {
    var workspaceId: String
    var sessionId: String?
    var status: WorkspaceAgentStatus
    var approval: AgentApproval?
    var queued: Int?
    var error: String?
    var lastActivityAt: Double?
    /// The harness it runs on (claude, codex, devin, eve); absent on older servers.
    var harness: String?
    /// What `queued` counts, in the order the server expects them to run (a best guess; capped at the first 50, so `queued`
    /// may be larger and the ones left out are the newest). Read-only: the inbox can't take one back.
    var queue: [QueuedInput]?
    /// A non-fatal notice the agent keeps showing (the Supervisor: "claude-fable-5-2 was rejected, running on the default
    /// model"); absent or null = none.
    var warning: String?

    /// Where it is on a changed agent config (Settings → General → Agents); absent on older servers.
    var config: AgentConfigState?

    static func off(_ workspaceId: String) -> WorkspaceAgentState {
        WorkspaceAgentState(workspaceId: workspaceId, sessionId: nil, status: .off, approval: nil, queued: 0, error: nil, lastActivityAt: nil)
    }
}

/// `GET /workspaces/:id/agent`. `page` is the content's page (`?limit=&before=`), when one was asked for.
struct WorkspaceAgentContent: Decodable, Sendable {
    var agent: WorkspaceAgentState
    var paneId: String?
    var content: ChannelContent?
    var page: TranscriptPage?

    private enum Keys: String, CodingKey { case agent, paneId, content }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        agent = try c.decode(WorkspaceAgentState.self, forKey: .agent)
        paneId = try c.decodeIfPresent(String.self, forKey: .paneId)
        content = try c.decodeIfPresent(ChannelContent.self, forKey: .content)
        page = (try? c.decodeIfPresent(PagedContent.self, forKey: .content))??.page
    }
}

/// Mirrors `TranscriptPage` in `packages/shared/src/index.ts`: `cursor` (the page's oldest message id) is `before` for
/// the page before it; `hasMore` says there is one.
struct TranscriptPage: Codable, Hashable, Sendable {
    var cursor: String?
    var hasMore: Bool
}

/// The `page` of a transcript `ChannelContent`, read beside it from the same JSON.
struct PagedContent: Decodable, Sendable {
    var page: TranscriptPage?
    /// The agent is gone: `messages` are its last known conversation (`ChannelContent` `offline`).
    var offline: Bool?
}

/// Mirrors `SessionChat` in `packages/shared/src/index.ts`: `GET /sessions/:id/chat`, a live Session's Lead chat (the
/// iPhone's Session page; also on the LAN). `paneId` is the pane whose `messages` events keep it live.
struct SessionChat: Decodable, Sendable {
    var paneId: String
    var content: ChannelContent
    var page: TranscriptPage?

    private enum Keys: String, CodingKey { case paneId, page }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        paneId = try c.decode(String.self, forKey: .paneId)
        content = try ChannelContent(from: decoder)
        page = try c.decodeIfPresent(TranscriptPage.self, forKey: .page)
    }
}

/// Feature or bug, as the Workspace agent classified a request.
enum WorkKind: String, LenientEnum {
    case feature, bug, unknown
    static let unknownCase = WorkKind.unknown
}

/// What a Session ends in (`SessionOutcome` in packages/shared), declared at `spawn_session`. Absent = `pr`.
enum SessionOutcome: String, LenientEnum {
    case pr, plan, ops, answer, unknown
    static let unknownCase = SessionOutcome.unknown
}

/// A plan/ops/answer Session's result (`OutcomeDelivery`): plan → `artifactId`; ops → `link` / `details`, or the
/// `command` the user must run; answer → `summary` is the answer.
/// An image or video on a Needs-you card (`AttentionMedia` in packages/shared). `url` is remote (`https://`, loaded
/// directly) or same-origin (`/api/media?path=…`, `/api/artifacts/<id>/<file>`), resolved against the server.
struct AttentionMedia: Codable, Hashable, Sendable {
    /// `image` or `video`.
    var kind: String
    var url: String
    var caption: String?
    var width: Double?
    var height: Double?
    /// `report`, `pr` or `artifact`.
    var source: String?
    /// Why the server couldn't keep the file ("Image not kept: …"); shown instead of "Image no longer available".
    var unavailable: String? = nil

    var isVideo: Bool { kind == "video" }
    /// Same-origin: fetched from the Shephrd server (with the phone's token on the LAN), not straight from the web.
    var isLocal: Bool { url.hasPrefix("/") }
}

/// `POST /api/workspaces/:id/uploads` (`UploadedImage` in packages/shared): an image stored, cleaned (HEIC as JPEG, WebP
/// as PNG, no Exif/XMP/IPTC or PNG text), or a text paste stored as it is, under `<dataDir>/uploads/<workspaceId>/`.
/// `path` is absolute on the Mac; `url` is empty for text, and `width`/`height` are nil.
struct UploadedImage: Codable, Hashable, Sendable {
    var id: String
    var path: String
    var url: String
    /// `image/png`, `image/jpeg`, `image/heic`, `image/webp`, `application/pdf` or `text/plain` (a file, or the Mac composer's paste offloading).
    var contentType: String
    var bytes: Int
    var width: Double?
    var height: Double?
}

/// `POST /api/workspaces/:id/agent/messages` and `POST /api/sessions/:id/messages` (`WorkspaceAgentMessageRequest`):
/// `attachments` are `UploadedImage.path`s from that Workspace's uploads (at most 5); the agent gets each on its own line
/// after the text.
/// `clientId`: the app's own id for the message, sent again on Retry; the server doesn't send a repeat twice.
struct WorkspaceAgentMessageRequest: Codable, Hashable, Sendable {
    var text: String
    var attachments: [String]?
    var clientId: String?
    /// Canvases or nodes attached from the composer (`CanvasChip`); the server resolves them. Nil/empty = none.
    var canvasChips: [CanvasChip]? = nil
}

/// What a message route answers (`MessageSendResult`): `duplicate` when `clientId` was already sent.
struct MessageSendResult: Codable, Hashable, Sendable {
    var ok: Bool?
    var duplicate: Bool?
}

struct OutcomeDelivery: Codable, Hashable, Sendable {
    var outcome: SessionOutcome
    var summary: String
    var artifactId: String?
    var path: String?
    var link: String?
    var details: String?
    var command: String?
    /// QA screenshots and recordings sent with the delivery.
    var media: [AttentionMedia]? = nil
    var orchestratorId: String?
    var deliveredAt: Double
    /// The card's text as the Session wrote it (`report_to_workspace` `headline`, ≤ 140 chars); `summary` and
    /// `details` go under the card's Details.
    var headline: String? = nil
    /// Characters of `summary` / `details` cut at the 20,000-character caps (marked `[truncated N chars]`).
    var truncatedChars: Double? = nil
}

/// The user's call on a delivery (`OutcomeDecisionKind`), sent with `POST /attention/outcome`.
enum OutcomeDecisionKind: String, LenientEnum {
    case approve, requestChanges = "request-changes", done, retry, acknowledge, approveStep = "approve-step", notNow = "not-now", unknown
    static let unknownCase = OutcomeDecisionKind.unknown
}

struct OutcomeDecision: Codable, Hashable, Sendable {
    var kind: OutcomeDecisionKind
    var note: String?
    var at: Double
    /// `user`: the button press that decided (logged with `at` for an approved step).
    var by: String?
}

/// The runner stamps of a Project tab that is not a Session (`Orchestrator.placement`).
struct RunnerPlacement: Codable, Hashable, Sendable {
    var runnerReason: String?
    var runnerBy: String?
    var runnerCode: String?
}

struct SessionInfo: Codable, Hashable, Sendable {
    var herdrWorkspaceId: String?
    var branch: String?
    var path: String?
    var requestId: String?
    /// A tab in its Workspace's own herdr workspace (the default for new Sessions).
    var inTab: Bool?
    var kind: WorkKind?
    /// What it ends in; nil for Sessions from before outcomes (`pr`).
    var outcome: SessionOutcome?
    /// Set when the Session runs in a cloud box (☁︎) instead of a local worktree.
    var cloud: CloudSessionInfo?
    /// Why it runs where it does and who chose it (`shephrd_runner_reason` / `shephrd_runner_by`); nil on older Sessions.
    var runnerReason: String?
    var runnerBy: String?
    /// The reason as a fixed code (`shephrd_runner_code`, see `RunnerCodes`); nil on older Sessions.
    var runnerCode: String?
    /// Its name in 2–4 words ("Image viewer", `shephrd_short_name`); nil on Sessions from before short names.
    var shortName: String?
}

/// What the server remembers of a Session by tab id after the tab closes (`GET /session-records`): the chat's Session
/// rows name a closed Session from it, and show its PRs.
struct SessionRecord: Codable, Hashable, Sendable {
    struct PR: Codable, Hashable, Sendable { var url: String; var number: Int?; var title: String? }
    var id: String
    var workspaceId: String
    var title: String
    var shortName: String
    var branch: String?
    var requestId: String?
    /// Set once closed: its `ClosedSession` id and when.
    var closedId: String?
    var closedAt: Double?
    @DefaultEmpty var prs: [PR] = []
    var openedAt: Double

    struct Reply: Codable, Sendable { var records: [String: SessionRecord] }
}

/// A cloud Session's box (`SessionInfo.cloud`): the tab's pane runs `instabox ssh <box> -- tmux attach`.
struct CloudSessionInfo: Codable, Hashable, Sendable {
    var box: String
    var provider: String?
    /// Set while the tab is not attached to its box (its `instabox ssh` dropped); nil when attached.
    var link: CloudLink?
    /// Where the chat comes from and why it may be empty (`server/src/cloud/transcript.ts`); nil from an older server.
    var chat: CloudChatState?
}

/// Mirrors `CloudChatState` in `packages/shared/src/shephrd.ts`. The chat is the box's own transcript read over exec
/// (`transcript`); only when that has nothing is it the mirror's last screen (`screen`) or empty (`none`). `reason`, when
/// set: `mirror-down`, `reading-failed`, `no-transcript`, `box-paused`, `box-deleted` or `idle-empty`. Times are epoch ms.
struct CloudChatState: Codable, Hashable, Sendable {
    var source: String
    var reason: String?
    var readAt: Double?
    var screenAt: Double?
    var failures: Int?
    var nextReadAt: Double?
}

/// Why a cloud Session's tab is not attached to its box (`CloudSessionInfo.link`): `reconnecting` (Shephrd is putting
/// it back), `paused` / `deleted` (the box), or `detached` (Shephrd won't type into the tab; the card offers Reconnect,
/// `POST /agents/:paneId/reconnect`).
struct CloudLink: Codable, Hashable, Sendable {
    var state: String
    /// What happened and what to do, in a sentence or two.
    var detail: String
    var canReconnect: Bool?
    var since: Double?
    /// Reattach attempts made so far (0: none yet) and when the next is due (epoch ms).
    var attempt: Int?
    var nextAt: Double?
    /// The tab's prompt can't be read after several attempts: Reset tab (`POST /agents/:paneId/reconnect?fresh=1`)
    /// clears its screen and reconnects.
    var canReset: Bool?

    /// The tab strip's short word for the state, after the ☁︎.
    var word: String {
        switch state {
        case "reconnecting": return "reconnecting"
        case "paused": return "paused"
        case "deleted": return "box deleted"
        default: return "disconnected"
        }
    }
}

enum RequestStatus: String, LenientEnum {
    case open, inProgress = "in-progress", review, done, cancelled, unknown
    static let unknownCase = RequestStatus.unknown
}

struct RequestSession: Codable, Hashable, Sendable {
    var orchestratorId: String
    var paneId: String?
    var label: String
}

struct RequestPR: Codable, Hashable, Sendable {
    var url: String
    var number: Int?
    var title: String?
}

/// A PR, Session, artifact or link a chat card mentions (`ChatRef` in packages/shared; `ChatCardRef` here, `ChatRef` is the chat-chip type). `url` for pr/link, `id` for
/// session (tab id) and artifact (`art-…`).
struct ChatCardRef: Codable, Hashable, Sendable {
    /// `pr`, `session`, `artifact`, `link`.
    var kind: String
    var label: String
    var url: String?
    var id: String?
}

/// Where in an agent's chat a card was written (`ChatAnchor`): the chat's pane, when, and the message once known.
struct ChatAnchor: Codable, Hashable, Sendable {
    var paneId: String
    var at: Double
    var messageId: String?
    /// The Session or Project tab whose chat it was asked in (nil for the Workspace agent's own chat).
    var orchestratorId: String?
}

/// One quick-reply button on a decision card and under its chat message. `reply` is what it sends in chat (default:
/// `label`). `recommended`: the agent's pick (first), with its reason in `description`.
struct ChatChoice: Codable, Hashable, Sendable {
    var key: String
    var label: String
    var reply: String?
    var description: String?
    var recommended: Bool?

    var isRecommended: Bool { recommended == true }
}

/// A question from the Workspace agent's chat (`ChatCard` in packages/shared; `ChatQuestion` here, `ChatCard` is the chat's inline card): an `answer` it gave, or a `decision` it asked for.
struct ChatQuestion: Codable, Hashable, Sendable {
    /// `answer` or `decision`.
    var kind: String
    var question: String
    @DefaultEmpty var refs: [ChatCardRef] = []
    var anchor: ChatAnchor
    @DefaultEmpty var choices: [ChatChoice] = []
    var context: String?
    var chosen: String?
    /// `decision`: the card's short text as the agent wrote it (`ask_decision` `headline`); `context` goes under Details.
    var headline: String? = nil
    /// `decision`: the card that replaced this one (`ask:…` / `outcome:…`) when a newer card covered the same work
    /// (server card-dedupe.ts). A pick that still arrives for it is recorded, never dropped.
    var supersededBy: String? = nil

    var isDecision: Bool { kind == "decision" }
}

/// One answer folded into a grouped answer card (`AttentionItem.group`).
struct AttentionGroupEntry: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var requestId: String
    var title: String
    var summary: String
    var at: Double
    var chat: ChatQuestion
}

/// `TriageDecision` in packages/shared: how intake routed a request.
struct TriageDecision: Codable, Hashable, Sendable {
    /// `direct` or `planned`.
    var `class`: String
    var reason: String
    /// `model` or `heuristic`.
    var source: String
    var requestId: String
    var at: Double?
}

struct RequestRecord: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var workspaceId: String
    var text: String
    var prompt: String?
    /// The advisory context block Shephrd appended to the Session's first brief (prompt enrichment).
    var enrichment: String?
    var kind: WorkKind?
    var outcome: SessionOutcome?
    /// The intake triage (direct or planned) and the plan registered for it.
    var triage: TriageDecision?
    var planId: String?
    /// Triage put a plan step in front of its `pr` Session: outcome stays `pr`, approving the plan does not close it.
    var planFirst: Bool?
    var status: RequestStatus
    @DefaultEmpty var sessions: [RequestSession] = []
    @DefaultEmpty var prs: [RequestPR] = []
    var delivery: OutcomeDelivery?
    var decision: OutcomeDecision?
    /// Set when it came from the Workspace agent's chat (`answer_question`, `ask_decision`), with no Session.
    var chat: ChatQuestion?
    /// QA media its Session reported (`report_to_workspace` `media`).
    var media: [AttentionMedia]?
    var createdAt: Double?
    var updatedAt: Double?
}

enum AttentionKind: String, LenientEnum {
    /// `plan` / `ops` / `answer`: a Session's delivered non-PR outcome (`AttentionItem.delivery`).
    /// `system`: the load guard's cards (disk almost full, simulator hygiene, orphaned heavy work with Stop), scope "system"
    /// (`SystemLoad.swift`).
    case approval, blocked, pr, done, plan, ops, answer, system, report, unknown
    static let unknownCase = AttentionKind.unknown
}

struct AttentionPr: Codable, Hashable, Sendable {
    var url: String
    var number: Int?
    var repo: String?
    var title: String
    var additions: Int?
    var deletions: Int?
    var author: String?
    /// `open`, `draft`, `merged`, `closed`.
    var state: String?
    /// `passing`, `failing`, `pending`, or nil when there are no checks.
    var checks: String?
    var reviewDecision: String?
    var mergeable: Bool?
    /// GitHub's `mergeStateStatus` (`CLEAN`, `DIRTY` = conflicts, `BEHIND`, `BLOCKED`, …); nil when not read.
    var mergeState: String? = nil
    /// When the server last read it from GitHub, ms epoch.
    var readAt: Double? = nil
    /// The branch it merges into.
    var base: String?
    /// The branch it merges from.
    var head: String? = nil
    /// Checks by outcome; nil when there are no checks (`checks` summarises these).
    var checkCounts: CheckCounts? = nil
    /// Last update on GitHub, ms epoch.
    var updatedAt: Double? = nil
    /// The head commit when the server read it.
    var headSha: String? = nil

    struct CheckCounts: Codable, Hashable, Sendable {
        var passing: Int
        var failing: Int
        var pending: Int
    }
}

/// One PR a Workspace's Sessions raised, open or merged (`SessionPr` in packages/shared; `GET /workspaces/:id/pull-requests`).
struct SessionPr: Codable, Hashable, Identifiable, Sendable {
    struct Source: Codable, Hashable, Sendable {
        var orchestratorId: String?
        var name: String
        var requestId: String?
    }
    var url: String
    var number: Int?
    var repo: String?
    var title: String
    /// `open`, `draft`, `merged`, `closed`.
    var state: String
    /// `passing`, `failing`, `pending`, or nil when there are no checks.
    var checks: String?
    /// Merge would go through: open, clean, checks green, reviewed, up to date.
    var ready: Bool
    /// Why an open PR isn't ready ("checks failing", "conflicts", "needs review"); nil when ready or settled.
    var blocker: String?
    var additions: Int?
    var deletions: Int?
    var session: Source
    /// The Worker's topic when a Worker raised it.
    var worker: String?
    var mergedAt: Double?
    var updatedAt: Double?
    /// GitHub's review decision and merge state, the base branch and head commit (absent from older servers).
    var reviewDecision: String?
    var mergeable: Bool?
    var mergeState: String?
    var base: String?
    var headSha: String?
    /// The buttons the row offers in place, state plus your pins and hides (server `pr-ctas.ts`); nil from older servers.
    var ctas: [PrCta]?
    /// What the PR-ready routine is doing about it, if anything.
    var sweep: PrSweepLine?
    var id: String { url }

    var isSettled: Bool { state == "merged" || state == "closed" }
    /// The title, or the link without its scheme when GitHub gave none.
    var displayTitle: String { title.isEmpty ? url.replacingOccurrences(of: "https://", with: "") : title }

    /// What the row's colour says: `ready` (green), `fix` (amber: it needs work from the Session), `wait` (blue: time or a reviewer
    /// will clear it), `draft`, `merged`, `closed`. One mapping for the Mac and the iPhone.
    enum Tone { case ready, fix, wait, draft, merged, closed }
    var tone: Tone {
        switch state {
        case "merged": return .merged
        case "closed": return .closed
        case "draft": return .draft
        default:
            if ready { return .ready }
            switch blocker {
            case "checks running", "needs review", "blocked by branch rules": return .wait
            case nil: return .wait
            default: return .fix
            }
        }
    }
    /// "Ready to merge", "Merged", "Draft", "Checks failing" …: the one status word the row shows.
    var statusText: String {
        switch state {
        case "merged": return "Merged"
        case "closed": return "Closed"
        case "draft": return "Draft"
        default: return ready ? "Ready to merge" : (blocker.map { $0.prefix(1).uppercased() + $0.dropFirst() } ?? "Open")
        }
    }
}

/// A PR of the Workspace's repo that no Session here raised (`RepoPr` in packages/shared): an open one, or one merged or
/// closed in the last 14 days. The Pull requests section's repo rows, and a row of the orchestrators' `pr_list`.
struct RepoPr: Codable, Hashable, Identifiable, Sendable {
    var url: String
    var number: Int
    var repo: String?
    var title: String
    var author: String?
    /// `open` / `draft`, or `merged` / `closed` for the recent rows.
    var state: String
    /// `passing`, `failing`, `pending`, or nil when there are no checks.
    var checks: String?
    /// False when it conflicts with its base; nil when GitHub hasn't worked it out.
    var mergeable: Bool?
    /// `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or nil.
    var reviewDecision: String?
    var ready: Bool
    var blocker: String?
    var additions: Int?
    var deletions: Int?
    var head: String?
    var createdAt: Double?
    var updatedAt: Double?
    /// When it merged / was closed, ms epoch (absent on older servers).
    var mergedAt: Double?
    var closedAt: Double?
    var mergeState: String?
    var base: String?
    var headSha: String?
    /// The buttons the row offers in place (see `SessionPr.ctas`).
    var ctas: [PrCta]?
    var sweep: PrSweepLine?
    var id: String { url }

    /// Merged or closed: a recent row, not an open one.
    var isSettled: Bool { state == "merged" || state == "closed" }

    /// The same row colour and status word as a Session's own PR (`SessionPr.tone` / `statusText`).
    var asSessionPr: SessionPr {
        SessionPr(url: url, number: number, repo: repo, title: title, state: state, checks: checks, ready: ready, blocker: blocker,
                  additions: additions, deletions: deletions, session: .init(orchestratorId: nil, name: "", requestId: nil), worker: nil,
                  mergedAt: mergedAt, updatedAt: updatedAt, reviewDecision: reviewDecision, mergeable: mergeable,
                  mergeState: mergeState, base: base, headSha: headSha, ctas: ctas, sweep: sweep)
    }
    /// "Checks passing", "Checks failing", "Checks running"; nil when there are none.
    var checksText: String? {
        switch checks {
        case "passing": return "Checks passing"
        case "failing": return "Checks failing"
        case "pending": return "Checks running"
        default: return nil
        }
    }
    /// "Approved", "Changes requested", "Review required"; nil when no review is required.
    var reviewText: String? {
        switch reviewDecision {
        case "APPROVED": return "Approved"
        case "CHANGES_REQUESTED": return "Changes requested"
        case "REVIEW_REQUIRED": return "Review required"
        default: return nil
        }
    }
}

struct WorkspacePrs: Codable, Hashable, Sendable {
    var workspaceId: String
    var prs: [SessionPr]
    /// The rest of the repo, never one in `prs`: other open PRs, then ones merged or closed in the last 14 days. Optional:
    /// absent from older servers, and the list still decodes.
    var repoPrs: [RepoPr]?
    /// True while the server's first repo read is still out: ask again in a few seconds.
    var repoPrsPending: Bool?
}

// MARK: - PR row actions (`PrCta` … in packages/shared `shephrd.ts`, docs/API.md "PR actions")

/// A button a PR row offers in place. Lenient: a button a newer server adds decodes as `.unknown` (and is not drawn)
/// instead of failing the whole list.
enum PrCtaId: String, LenientEnum {
    case merge, open, review
    case fixChecks = "fix-checks", fixConflicts = "fix-conflicts", addressReview = "address-review"
    case updateBranch = "update-branch", rerun, markReady = "mark-ready", close, openGithub = "open-github"
    case unknown
    static let unknownCase = PrCtaId.unknown
    /// Run by the app itself (the viewer, the browser), never sent to the server.
    var isLocal: Bool { self == .open || self == .openGithub }
}

struct PrCta: Codable, Hashable, Sendable {
    var id: PrCtaId
    /// "Merge", "Fix conflicts", "Close (inactive 21d)".
    var label: String
    /// The row's one filled button.
    var primary: Bool?
    /// Ask first, with this line ("Merge #519 into main?").
    var confirm: String?
    /// A pinned button the state forbids now: why (greyed, as its help).
    var disabled: String?
}

/// Your per-PR pins and hides (`PUT …/pull-requests/:number/ctas`).
struct PrCtaPrefs: Codable, Hashable, Sendable {
    var pinned: [PrCtaId]
    var hidden: [PrCtaId]
}

/// One line under a PR row saying what Shephrd is doing about it.
struct PrSweepLine: Codable, Hashable, Sendable {
    /// `info`, `working`, `warning`.
    var text: String
    var tone: String
    var at: Double
}

/// `POST …/pull-requests/:number/actions`.
struct PrActionRequest: Codable, Hashable, Sendable {
    var action: PrCtaId
    var expectedHeadSha: String?
}

/// What a row action did, in one plain line, and the PR read again (nil when it couldn't be).
struct PrActionResult: Codable, Hashable, Sendable {
    var ok: Bool
    var action: PrCtaId
    var message: String
    var pr: AttentionPr?
    var sentTo: String?
}

/// `PUT …/ctas`: what was saved, and the row's buttons now.
struct PrCtaPrefsResult: Codable, Hashable, Sendable {
    var prefs: PrCtaPrefs
    var ctas: [PrCta]
}

/// `POST /workspaces/:id/pull-requests/refresh`: the list read again (`fresh` false when a read under 20 s old was reused).
struct PrRefreshResult: Codable, Hashable, Sendable {
    var prs: WorkspacePrs
    var fresh: Bool
}

// MARK: - PR viewer (`packages/shared/src/pull-requests.ts`, docs/API.md "PR viewer")

/// One check on a PR's head commit (a check run or a commit status).
struct PrCheck: Codable, Hashable, Sendable {
    var name: String
    var workflow: String?
    /// `queued`, `in_progress`, `waiting`, `pending`, `requested`, `completed`.
    var status: String
    /// `success`, `failure`, `neutral`, `cancelled`, `skipped`, `timed_out`, `action_required`, `stale`, `error`; nil while it runs.
    var conclusion: String?
    var url: String?
}

/// One changed file. `patch` is nil for a binary file (`binary`) or one GitHub left out as too large (`tooLarge`).
struct PrFile: Codable, Hashable, Identifiable, Sendable {
    var path: String
    var previousPath: String?
    /// `added`, `removed`, `modified`, `renamed`, `copied`, `changed`, `unchanged`.
    var status: String
    var additions: Int
    var deletions: Int
    var patch: String?
    var binary: Bool
    var tooLarge: Bool
    var id: String { path }
}

/// One comment in a review thread. `databaseId` is what a reply names.
struct PrThreadComment: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var databaseId: Int?
    var author: String?
    var avatarUrl: String?
    var body: String
    var createdAt: Double?
    var url: String?
}

/// A review thread on a file line (or range), with resolved and outdated state.
struct PrThread: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var path: String
    /// nil when outdated; `originalLine` still says where it was written.
    var line: Int?
    var startLine: Int?
    var originalLine: Int?
    /// `LEFT` (base) or `RIGHT` (head).
    var side: String?
    var isResolved: Bool
    var isOutdated: Bool
    var diffHunk: String?
    var resolvedBy: String?
    var viewerCanResolve: Bool
    var viewerCanUnresolve: Bool
    var viewerCanReply: Bool
    @DefaultEmpty var comments: [PrThreadComment] = []
    var commentsTruncated: Bool
}

/// A submitted review. `state`: `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`, `PENDING`.
struct PrReview: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var databaseId: Int?
    var author: String?
    var avatarUrl: String?
    var state: String
    var body: String
    var submittedAt: Double?
    var url: String?
}

/// A conversation comment on the PR.
struct PrIssueComment: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var databaseId: Int?
    var author: String?
    var avatarUrl: String?
    var body: String
    var createdAt: Double?
    var url: String?
}

/// The Session that raised the PR: live (`orchestratorId`) or closed (`closedId`, reopened to take a comment).
struct PrSessionLink: Codable, Hashable, Sendable {
    var orchestratorId: String?
    var name: String
    var requestId: String?
    var live: Bool
    var closedId: String?
}

struct PrTruncated: Codable, Hashable, Sendable {
    var files: Bool
    var threads: Bool
    var reviews: Bool
    var comments: Bool
    var checks: Bool
}

/// `GET /workspaces/:id/pull-requests/:number?repo=`: one PR in full for the viewer.
struct PullRequestDetail: Codable, Hashable, Identifiable, Sendable {
    var repo: String
    var number: Int
    var url: String
    var title: String
    var body: String
    /// `open`, `draft`, `merged`, `closed`.
    var state: String
    var draft: Bool
    var author: String?
    var authorAvatarUrl: String?
    var baseRef: String
    var headRef: String
    var headSha: String
    var crossRepository: Bool
    var mergeable: Bool?
    var mergeStateStatus: String?
    var reviewDecision: String?
    var additions: Int
    var deletions: Int
    var changedFiles: Int
    var createdAt: Double?
    var updatedAt: Double?
    var mergedAt: Double?
    var closedAt: Double?
    var checksState: String?
    @DefaultEmpty var checks: [PrCheck] = []
    @DefaultEmpty var files: [PrFile] = []
    @DefaultEmpty var threads: [PrThread] = []
    @DefaultEmpty var reviews: [PrReview] = []
    @DefaultEmpty var comments: [PrIssueComment] = []
    var session: PrSessionLink?
    var truncated: PrTruncated
    var viewer: String?
    var viewerCanMerge: Bool?
    var readAt: Double
    var id: String { url }
}

/// The diff route's 413 body: render each `PrFile.patch` instead.
struct PullRequestDiffTooLarge: Codable, Hashable, Sendable {
    var error: String
    var message: String
}

/// Where a comment written in the viewer was also sent. `to`: `session`, `workspace-agent`, or nil (skipped or failed: `error`).
struct PrDelivery: Codable, Hashable, Sendable {
    var to: String?
    var orchestratorId: String?
    var reopened: Bool
    var error: String?
}

/// Every PR viewer write's answer. `delivered` is nil for resolve and merge, and with `sendToSession: false`.
struct PrWriteResult<T: Codable & Hashable & Sendable>: Codable, Hashable, Sendable {
    var posted: T
    var delivered: PrDelivery?
    /// A review only: `comment` when GitHub can't take the verdict (your own PR) and it went up as a plain comment. nil from an older server.
    var postedAs: String?
}

/// A line comment: on `line` (the end of a range from `startLine`), `side` `LEFT` or `RIGHT` (default `RIGHT`).
struct PrLineComment: Codable, Hashable, Sendable {
    var path: String
    var line: Int
    var side: String?
    var startLine: Int?
    var startSide: String?
    var body: String
}

/// `POST …/comments`.
struct PrCommentRequest: Encodable, Sendable {
    var body: String
    var sendToSession: Bool?
}

/// `POST …/review-comments`. `commitId` defaults to the head commit.
struct PrInlineCommentRequest: Encodable, Sendable {
    var path: String
    var line: Int
    var side: String?
    var startLine: Int?
    var startSide: String?
    var body: String
    var commitId: String?
    var sendToSession: Bool?
}

/// `POST …/review-comments/:commentId/replies`.
struct PrReplyRequest: Encodable, Sendable {
    var body: String
    var sendToSession: Bool?
}

/// `POST …/reviews`. `event`: `APPROVE`, `REQUEST_CHANGES`, `COMMENT`.
struct PrReviewRequest: Encodable, Sendable {
    var event: String
    var body: String?
    var comments: [PrLineComment]?
    var commitId: String?
    var sendToSession: Bool?
}

/// `POST …/threads/:threadId/resolve` and `/unresolve` → `PrWriteResult<PrThreadState>`.
struct PrThreadState: Codable, Hashable, Sendable {
    var id: String
    var isResolved: Bool
}

/// `POST …/merge`. `method`: `squash`, `merge`, `rebase`.
struct PrMergeRequest: Encodable, Sendable {
    var method: String
    var deleteBranch: Bool?
    var expectedHeadSha: String?
}

struct PrMergeResult: Codable, Hashable, Sendable {
    var merged: Bool
    var sha: String?
    var message: String
    var branchDeleted: Bool
    var branchError: String?
}

/// Where a tracked Session stands (`AgentSessionState` in packages/shared). `needs-you`: it waits on you; `done` and
/// `closed` both stay in the list, struck out.
enum AgentSessionState: String, LenientEnum {
    case queued, running, blocked, done, closed, unknown
    case needsYou = "needs-you"
    static let unknownCase = AgentSessionState.unknown
    var isActive: Bool { self == .queued || self == .running || self == .blocked || self == .needsYou }
}

/// One row of the Workspace's Session history (`AgentSessionRow` in packages/shared).
struct AgentSessionRow: Codable, Hashable, Identifiable, Sendable {
    /// A PR chip with the state the server last read (`AgentSessionPr`): `state` / `checks` nil until a read has seen it.
    struct PR: Codable, Hashable, Sendable {
        var url: String
        var number: Int?
        var state: String?
        var checks: String? = nil
        var title: String? = nil
    }
    /// The Session's tab id; a `queued` one has no tab yet: its queue record's id.
    var id: String
    var requestId: String?
    var title: String
    var branch: String?
    var state: AgentSessionState
    var outcome: String?
    @DefaultEmpty var prs: [PR] = []
    /// The lead agent's harness (`claude`, `codex`, …); nil when unknown or from an older server.
    var harness: String? = nil
    var startedAt: Double
    var endedAt: Double?
    /// The `ClosedSession.id` that opens its transcript, when it was closed.
    var closedId: String?
    var archived: Bool
    var cloud: Bool
    /// Why it runs where it does and its fixed code (`RunnerCodes`); nil on closed rows, older Sessions and older servers.
    var runnerReason: String? = nil
    var runnerCode: String? = nil
}

/// `GET /workspaces/:id/agent-sessions`.
struct AgentSessionsResponse: Codable, Sendable {
    var total: Int
    var sessions: [AgentSessionRow]
}

/// A PR as the Workspace todo list draws its chip (`TodoPr` in packages/shared).
struct TodoPr: Codable, Hashable, Sendable {
    var number: Int
    var url: String
    /// `open`, `draft`, `merged`, `closed`.
    var state: String
    /// `passing`, `failing`, `pending`, or nil when there are no checks.
    var checks: String?
}

/// One item of a Session's list in the combined Workspace list (`WorkspaceTodoItem`).
struct WorkspaceTodoItem: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var title: String
    /// `pending`, `in_progress`, `done`.
    var status: String
    var parentId: String?
    var pr: TodoPr?
}

/// One live Session's todos: open items, the done fold and its PRs (`WorkspaceTodoGroup`).
struct WorkspaceTodoGroup: Codable, Hashable, Identifiable, Sendable {
    var orchestratorId: String
    var name: String
    var items: [WorkspaceTodoItem]
    var done: [WorkspaceTodoItem]
    var prs: [TodoPr]
    var id: String { orchestratorId }
}

/// A Needs-you card as a todo row (`WorkspaceTodoNeeds`); `id` is the card's `AttentionItem.id`.
struct WorkspaceTodoNeeds: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var kind: String
    var title: String
    var at: Double
    var orchestratorId: String?
    var pr: TodoPr?
}

/// `GET /api/workspaces/:id/todos` (`WorkspaceTodos`).
struct WorkspaceTodos: Codable, Hashable, Sendable {
    var workspaceId: String
    var needsYou: [WorkspaceTodoNeeds]
    var sessions: [WorkspaceTodoGroup]
}

/// A closed Project or Session (`ClosedSession` in packages/shared). Closing is reversible.
struct ClosedSession: Codable, Hashable, Identifiable, Sendable {
    struct PR: Codable, Hashable, Sendable { var url: String; var number: Int?; var state: String? }
    var id: String
    var workspaceId: String
    var name: String
    var orchestratorId: String
    var agentKind: String
    var agentSessionId: String?
    var cwd: String
    /// `cloud`: it ran in its own box, so `cwd` is only the mirror tab's folder (the Workspace root).
    var runner: String?
    var branch: String?
    var isWorktree: Bool
    /// The worktree stayed on disk (it had unsaved work).
    var worktreeKept: Bool
    @DefaultEmpty var kept: [String] = []
    var requestId: String?
    var kind: String?
    @DefaultEmpty var prs: [PR] = []
    var reason: String
    /// Closed automatically, because its PR merged to main.
    var auto: Bool
    var closedAt: Double
    /// Its todo-list item: closing counts as done. `plan` is the last one it reported, so its sub-todos still show.
    var completedAt: Double?
    var archivedAt: Double?
    var progress: ItemProgress?
    var plan: ProjectPlan?
}

/// Done / total of a list item's children (plan todos, else live Workers).
struct ItemProgress: Codable, Hashable, Sendable {
    var done: Int
    var total: Int
}

/// `ClosePreviewFacts` (packages/shared): what closing a tab would stop or drop, from real state, never the model.
struct ClosePreviewFacts: Codable, Hashable, Sendable {
    var branch: String?
    /// Uncommitted files in the Session's worktree (0 outside a worktree).
    var uncommitted: Int
    /// Commits not on the upstream, or on no remote when there is none.
    var unpushed: Int
    /// Live Workers (working or waiting); closing stops them.
    var workers: Int
    /// The reported plan while under way ("Share links: running, 3/8 merged").
    var plan: String?
    var working: Bool
    var waiting: Bool
    var gitRead: Bool
}

enum ClosePreviewSummaryStatus: String, LenientEnum {
    case ready, timeout, failed, skipped, unknown
    static let unknownCase = ClosePreviewSummaryStatus.unknown
}

/// `GET /sessions/:id/close-preview`: `active` → confirm first; `lossy` → only "Close & discard" is offered.
struct ClosePreview: Codable, Hashable, Sendable {
    var orchestratorId: String
    var active: Bool
    @DefaultEmpty var reasons: [String] = []
    var facts: ClosePreviewFacts
    var lossy: Bool
    /// 2–4 plain lines from the cheap model, when `summaryStatus == .ready`.
    var summary: String?
    var summaryStatus: ClosePreviewSummaryStatus
    var checkedAt: Double
}

/// `POST /sessions/:id/close` → `CloseSessionResult`. `preview` is set when the tab became active since you looked.
struct CloseSessionResult: Codable, Hashable, Sendable {
    var closed: Bool
    var reason: String?
    var closedId: String?
    var removedWorktree: Bool
    var stoppedWorkers: Int
    var preview: ClosePreview?
}

// MARK: - Automations: reminders and routines (shephrd.ts)

/// When a reminder fires (`ReminderSchedule`), discriminated by `kind`. Unknown kinds decode as `.unknown`.
enum ReminderSchedule: Codable, Hashable, Sendable {
    /// Fires once at this instant (ms epoch).
    case once(at: Double)
    /// Fires every `everyMs` milliseconds.
    case every(everyMs: Double)
    /// Five cron fields, read in the reminder's timezone.
    case cron(expr: String)
    case unknown(String)

    private enum Keys: String, CodingKey { case kind, at, everyMs, expr }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        func d(_ k: Keys) -> Double? { (try? c.decodeIfPresent(Double.self, forKey: k)) ?? nil }
        let kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        switch kind {
        case "once": self = .once(at: d(.at) ?? 0)
        case "every": self = .every(everyMs: d(.everyMs) ?? 0)
        case "cron": self = .cron(expr: ((try? c.decodeIfPresent(String.self, forKey: .expr)) ?? nil) ?? "")
        default: self = .unknown(kind)
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case .once(let at): try c.encode("once", forKey: .kind); try c.encode(at, forKey: .at)
        case .every(let ms): try c.encode("every", forKey: .kind); try c.encode(ms, forKey: .everyMs)
        case .cron(let expr): try c.encode("cron", forKey: .kind); try c.encode(expr, forKey: .expr)
        case .unknown(let kind): try c.encode(kind, forKey: .kind)
        }
    }

    /// `every` and `cron` repeat; `once` (and an unknown kind) does not.
    var isRecurring: Bool {
        switch self {
        case .every, .cron: true
        case .once, .unknown: false
        }
    }
}

enum ReminderStatus: String, LenientEnum {
    case active, done, cancelled, unknown
    static let unknownCase = ReminderStatus.unknown
}

/// Which built-in a reminder is (`Reminder.builtin`); nil for agent/user reminders.
enum ReminderBuiltin: String, LenientEnum {
    /// The Session health check, one per Workspace.
    case health
    /// The PR-ready check (server pr-sweep.ts), one per Workspace: keeps Session PRs ready to merge; never merges.
    case prReady = "pr-ready"
    case unknown
    static let unknownCase = ReminderBuiltin.unknown
}

/// A time-triggered check-in (`Reminder` in packages/shared). When due, the Workspace agent gets `[reminder] …`.
struct Reminder: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var workspaceId: String
    /// The Session/Project it is about; nil for the Workspace.
    var orchestratorId: String?
    var title: String
    /// What the Workspace agent should do when it fires.
    var task: String
    /// The schedule as written ("3d", "every weekday at 10am").
    var when: String
    var schedule: ReminderSchedule
    /// IANA timezone the schedule is read in.
    var timezone: String
    var builtin: ReminderBuiltin?
    /// false = paused (only the built-in can be paused).
    var enabled: Bool
    var status: ReminderStatus
    /// Next fire time; nil when done, cancelled or paused.
    var nextAt: Double?
    var lastAt: Double?
    var runs: Int
    /// One line about the last run, or nil.
    var lastResult: String?
    var createdAt: Double
    /// `workspace agent`, `user`, `shephrd` (built-in), or a pane id.
    var createdBy: String
    /// Its newest run-log entry; only on `Workspace.scheduled`. nil before the first run.
    var lastRun: SchedulerRun?

    var isRecurring: Bool { schedule.isRecurring }
    var isHealthCheck: Bool { builtin == .health }
    var isPrReadyCheck: Bool { builtin == .prReady }
    /// One of Shephrd's own checks: paused rather than cancelled, with its interval menu.
    var isBuiltinCheck: Bool { builtin == .health || builtin == .prReady }
    var nextDate: Date? { nextAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
    var lastDate: Date? { lastAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
}

/// What a routine checks (`Routine.check`), discriminated by `kind`. Unknown kinds decode as `.unknown`.
enum RoutineCheck: Codable, Hashable, Sendable {
    /// Needs no model: true once the PR merged.
    case prMerged(prUrl: String)
    /// One cheap model call that answers true or false.
    case question(String)
    case unknown(String)

    private enum Keys: String, CodingKey { case kind, prUrl, question }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        func s(_ k: Keys) -> String { ((try? c.decodeIfPresent(String.self, forKey: k)) ?? nil) ?? "" }
        let kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        switch kind {
        case "pr-merged": self = .prMerged(prUrl: s(.prUrl))
        case "question": self = .question(s(.question))
        default: self = .unknown(kind)
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case .prMerged(let url): try c.encode("pr-merged", forKey: .kind); try c.encode(url, forKey: .prUrl)
        case .question(let q): try c.encode("question", forKey: .kind); try c.encode(q, forKey: .question)
        case .unknown(let kind): try c.encode(kind, forKey: .kind)
        }
    }
}

enum RoutineStatus: String, LenientEnum {
    case active, fired, expired, cancelled, unknown
    static let unknownCase = RoutineStatus.unknown
}

/// A yes/no check re-run until true (`Routine` in packages/shared; server/src/workspace-agent/routines.ts).
struct Routine: Codable, Hashable, Identifiable, Sendable {
    /// The last time the check ran.
    struct LastCheck: Codable, Hashable, Sendable {
        var at: Double
        var answer: Bool
        var why: String
        var fingerprint: String?
    }
    var id: String
    var workspaceId: String
    /// The Project it watches; nil for a Workspace-wide question.
    var orchestratorId: String?
    var title: String
    var check: RoutineCheck
    var everyMs: Double
    var expiresAt: Double
    var status: RoutineStatus
    var nextAt: Double
    var createdAt: Double
    /// `workspace agent`, or the pane id of the Project agent that added it.
    var createdBy: String
    var checks: Int
    var last: LastCheck?
    /// Its newest run-log entry; only on `Workspace.scheduled`. nil before the first run.
    var lastRun: SchedulerRun?

    var nextDate: Date { Date(timeIntervalSince1970: nextAt / 1000) }
}

enum SchedulerKind: String, LenientEnum {
    case reminder, routine, unknown
    static let unknownCase = SchedulerKind.unknown
}

/// How a run ended (`SchedulerRunStatus` in packages/shared): `fired` is still running.
enum SchedulerRunStatus: String, LenientEnum {
    case fired, ok, failed, cancelled, skipped, unknown
    static let unknownCase = SchedulerRunStatus.unknown
}

enum SchedulerTrigger: String, LenientEnum {
    case schedule, manual, unknown
    static let unknownCase = SchedulerTrigger.unknown
}

/// One run of a reminder or routine (`SchedulerRun` in packages/shared; server/src/workspace-agent/scheduler-runs.ts).
struct SchedulerRun: Codable, Hashable, Identifiable, Sendable {
    var id: Int
    var kind: SchedulerKind
    var itemId: String
    var workspaceId: String
    var startedAt: Double
    /// nil while `fired`.
    var finishedAt: Double?
    var status: SchedulerRunStatus
    var trigger: SchedulerTrigger
    var durationMs: Double?
    /// The result, or the error when `failed`; at most 4096 characters.
    var text: String?
    var truncated: Bool

    var startedDate: Date { Date(timeIntervalSince1970: startedAt / 1000) }
}

/// `GET /workspaces/:id/scheduler/:kind/:itemId/runs`: newest first; `nextBefore` is the next page's `before`.
struct SchedulerRunPage: Codable, Hashable, Sendable {
    @DefaultEmpty var runs: [SchedulerRun] = []
    var nextBefore: Int?
}

/// `GET /workspaces/:id/scheduled`, and `Workspace.scheduled`: what the "Automations" section shows.
struct ScheduledItems: Codable, Hashable, Sendable {
    /// Active reminders (the paused built-in included), soonest first; paused last.
    @DefaultEmpty var reminders: [Reminder] = []
    /// Active routines, soonest first.
    @DefaultEmpty var routines: [Routine] = []
    /// One-off reminders that have fired, newest first (at most 10): kept so their run log stays reachable.
    @DefaultEmpty var finishedReminders: [Reminder] = []
    /// Routines that settled or expired, newest first (at most 10).
    @DefaultEmpty var finishedRoutines: [Routine] = []
}

/// One new Needs-you card (`notify` event; the iPhone gets the same as an APNs push). Sent once per card id; a grouped
/// answer card sends one per answer, `cardId` being the answer's own id. Mirrors `AttentionNotification` (shephrd.ts).
struct AttentionNotification: Codable, Hashable, Sendable {
    var cardId: String
    var workspaceId: String
    var kind: AttentionKind
    var title: String
    var body: String
    var orchestratorId: String?
    var at: Double
}

struct AttentionItem: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var workspaceId: String
    var kind: AttentionKind
    var title: String
    var summary: String
    var at: Double
    /// The live tab the card is about and its pane, checked against the fleet by the server every time it sends the
    /// list: never a closed tab (server card-targets.ts).
    var orchestratorId: String?
    var paneId: String?
    /// Its Session is closed and not reopened: the `ClosedSession.id` whose transcript Open shows, with Reopen.
    var closedId: String?
    var requestId: String?
    /// The card's PR: a PR card's, a Session's open PR on its blocked/done card, or the first PR in a chat card's refs.
    var pr: AttentionPr?
    /// With a `pr`: nil when Merge is offered (`actions` has `merge`), else why not ("draft", "conflicts",
    /// "checks failing", "merged", "closed"), shown as a muted chip in place of the button (server merge-gate.ts).
    var mergeBlocker: String?
    /// With `mergeBlocker` "checks failing": the owner's GitHub Actions can't start jobs (billing, runner), so the
    /// failure isn't the code's. The card offers "Merge anyway" behind a confirm (`POST /attention/merge` `anyway`).
    var mergeInfra: Bool?
    @DefaultEmpty var options: [PromptOption] = []
    /// `answer`, `merge`, `open`, `close`, `dismiss`, `stop` (an orphan system card), and the outcome decisions
    /// `approve`, `request-changes`, `done`, `retry`, `acknowledge`.
    @DefaultEmpty var actions: [String] = []
    /// `plan` / `ops` / `answer`: what the Session delivered.
    var delivery: OutcomeDelivery?
    /// From the Workspace agent's chat: an `answer` card (`answer_question`) or an `approval` that is a decision
    /// (`ask_decision`, id `ask:<requestId>`; `options` are its choices, answered by a tagged chat message).
    var chat: ChatQuestion?
    /// Several chat answers from one burst folded into this card (id `answers:<id>`), newest first.
    /// Deprecated: the server no longer folds answers (each is its own `outcome:<id>` card), so this is never set.
    var group: [AttentionGroupEntry]?
    /// QA media for the card (reported, from the PR body, from the artifact), at most 12: thumbnails and a viewer.
    var media: [AttentionMedia]?
    /// A `blocked` card for a hook-captured prompt (id `prompt:<id>`): answered with `POST /api/prompts/:id/answer`.
    var prompt: PendingPrompt?
    /// A `blocked` card for an agent's `request_secret` (id `vault:<id>`): a secure paste field, saved with
    /// `POST /api/secrets/:id/answer`. The value goes into `secret.target` and never comes back on any wire.
    var secret: SecretRequest?
    /// An idea card (no Workspace: `workspaceId` is "ideas", id `idea:<ideaId>:<item>`): its `options` are answered with
    /// `POST /api/ideas/:id/answer {item, choice, note?}`; approve / request-changes / retry also via `/attention/outcome`.
    var ideaId: String?
    /// The card's body: at most two short plain sentences (server card-text.ts: the agent's own headline, else written
    /// by Haiku, else the summary's first sentence). Nil from an older server: `cardHeadline` falls back the same way.
    var headline: String? = nil
    /// One short line for something the agent didn't verify or the user must check, shown as "⚠ Check: …" above the
    /// buttons. Nil when there's nothing to check.
    var check: String? = nil
    /// Set only on a card in the snoozed list (SSE `attention` `snoozed`, `GET /workspaces/:id/attention/snoozed`).
    var snooze: AttentionSnooze? = nil
    /// True on a visible card that came back from a snooze because something new happened on it (its label says "New").
    var woke: Bool? = nil
    /// A `blocked` card for an agent stuck on a terminal prompt read off its screen (ScreenPrompt.swift): a Workspace's
    /// Lead or Worker (`blocked:<pane>:<prompt id>`) or an idea's agent (`stuck:<ideaId>:<prompt id>`). Answered with
    /// `POST /api/screen-prompts/:id/answer`.
    var screenPrompt: ScreenPrompt? = nil
    /// A `system:orphan:<pgid>` card's process group: its `stop` action (`POST /api/system/orphans/stop`) signals it.
    var orphan: OrphanProcess? = nil
    /// A failed action its Session is fixing, or that came back to you (server recovery.ts).
    var recovery: AttentionRecovery? = nil
    /// The Workspace its Session is in, when the card is listed in another: the one that owns the PR's repo.
    var originWorkspaceId: String? = nil

    /// The card's two short lines: `headline`, else the summary's first sentence (≤ 140 chars).
    var cardHeadline: String {
        if let h = headline?.trimmingCharacters(in: .whitespacesAndNewlines), !h.isEmpty { return h }
        return Self.firstSentence(summary)
    }

    /// What the card keeps under its collapsed Details, in order, each once: the full summary (unless the headline
    /// already says it), the delivery's summary and details, a decision's context.
    var cardDetails: [String] {
        let head = Self.squash(cardHeadline)
        var out: [String] = []
        for t in [summary, delivery?.summary, delivery?.details, chat?.context] {
            guard let t = t?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { continue }
            let k = Self.squash(t)
            if k == head || out.contains(where: { Self.squash($0) == k }) { continue }
            out.append(t)
        }
        return out
    }

    /// The text up to its first sentence end (". " before a capital, so "0.1.0" stays whole), at most 140 characters.
    static func firstSentence(_ text: String, max: Int = 140) -> String {
        let t = text.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
        var end = t.endIndex
        if let r = t.range(of: "[.!?](?=\\s+[\"'(]?[A-Z0-9])", options: .regularExpression) { end = r.upperBound }
        let first = String(t[..<end])
        guard first.count > max else { return first }
        let cut = String(first.prefix(max - 1))
        let word = cut.range(of: " ", options: .backwards).map { String(cut[..<$0.lowerBound]) } ?? cut
        return (word.count > max * 6 / 10 ? word : cut) + "…"
    }

    private static func squash(_ s: String) -> String {
        s.lowercased().filter { $0.isLetter || $0.isNumber }
    }

    /// A decision the Workspace agent asked for in chat: its buttons send a chat reply, not the approval route.
    var isChatDecision: Bool { chat?.isDecision == true }

    /// The chat message a quick reply sends for option `index` (the Reply format the server matches: chat-cards.ts).
    func chatReply(optionIndex index: Int) -> String? {
        guard let chat, chat.isDecision, chat.choices.indices.contains(index) else { return nil }
        let c = chat.choices[index]
        return "Re: \(title) (\(kind.rawValue) \(id)) — \(c.reply ?? c.label)"
    }

    /// The card offers the Merge quick action on its PR (`POST /attention/merge`, two taps: Merge, then Confirm).
    var canMerge: Bool { pr != nil && actions.contains("merge") }

    /// What the card's merge slot shows (see `MergeButtonState`): the one place that maps a PR's status to a button.
    var mergeButtonState: MergeButtonState { MergeButtonState.of(hasPR: pr != nil, canMerge: canMerge, settled: prSettled, blocker: mergeBlocker, infra: mergeInfra == true) }

    /// Merge is held back only by failing checks, which the card's PR row already shows as its status pill: the footer
    /// offers "Fix checks" (the Session is asked to look into them) or stays quiet, never "checks failing" a second time.
    var blockedByChecks: Bool { mergeBlocker == "checks failing" }

    /// The PR is finished: merged, or closed without merging. The card shows "✓ Merged" / "Closed" and Dismiss.
    var prSettled: Bool {
        mergeBlocker == "merged" || mergeBlocker == "closed" || pr?.state == "merged" || pr?.state == "closed"
    }

    /// The phone can dismiss it (`POST /attention/pr-dismiss`): a finished PR's card, or an informational one (an agent's
    /// feedback report). Every other card's Dismiss stays on the Mac.
    var phoneDismissable: Bool { prSettled || kind == .report }

    /// The PR conflicts with its base: the card offers "Fix conflicts" (`POST /attention/fix`).
    var blockedByConflicts: Bool { mergeBlocker == "conflicts" }

    /// What "Fix conflicts" / "Fix checks" asks for, when this card's PR has that problem.
    var fixProblem: AttentionFixProblem? {
        blockedByConflicts ? .conflicts : blockedByChecks ? .checks : nil
    }

    /// What the card's Session is sent by "Fix checks".
    var fixChecksPrompt: String {
        "Look into the failing checks\(pr.map { " on \($0.url)" } ?? ""): find why they fail, fix it, push, and tell me when they're green."
    }

    /// "#12" for the merge confirm ("Squash-merge #12?"), else "this PR".
    var prLabel: String { pr?.number.map { "#\($0)" } ?? "this PR" }

    /// An agent is on it, or it waits on checks: nothing for you to press.
    var isRecovering: Bool { recovery?.status == .fixing || recovery?.status == .waiting }

    /// The outcome decisions this card offers, in button order.
    var decisions: [OutcomeDecisionKind] {
        actions.compactMap { OutcomeDecisionKind(rawValue: $0) }.filter { $0 != .unknown }
    }
}

/// A card's recovery (`AttentionRecovery` in packages/shared): a failed action goes to its Session once before it comes
/// to you. `fixing` / `waiting` cards arrive in the `attention` event's `recovering`; `needsYou` says what to do.
struct AttentionRecovery: Codable, Hashable, Sendable {
    enum Status: String, Codable, Sendable {
        case fixing, waiting, fixed, unknown
        case needsYou = "needs-you"

        init(from decoder: Decoder) throws {
            self = Status(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
        }
    }
    var id: String
    var status: Status
    /// `conflicts`, `checks-failing`, `foreign-repo`…: a string so a code this build doesn't know still decodes.
    var code: String
    var headline: String
    var reason: String?
    var tried: String?
    var userAction: String?
    var orchestratorId: String?
    var sessionName: String?
    var requestId: String?
    var repo: String?
    var attempts: Int
    var startedAt: Double
    var updatedAt: Double
    var deadline: Double?
}

/// `GET /attention/pr-status?id=`: the card again with its PR read fresh (`AttentionPrStatus` in packages/shared).
struct AttentionPrStatus: Codable, Sendable {
    var item: AttentionItem
}

/// What a Needs-you card's merge slot shows for its PR, as a pure mapping of the server's gate (`mergeBlocker`,
/// `mergeInfra`, `actions`). Shared by the Mac card and the phone's.
enum MergeButtonState: Equatable {
    /// No PR, or a blocker this build doesn't name: no merge slot.
    case hidden
    /// Merged or closed: "✓ Merged" / "Closed".
    case settled
    /// Mergeable and green: the primary Merge button, enabled.
    case ready
    /// Not mergeable: the button is off and this one line says why ("Checks failing", "Has conflicts", "Draft").
    case blocked(reason: String)
    /// Checks fail only because Actions couldn't start jobs: the reason, and a "Merge anyway" behind a confirm.
    case blockedInfra(reason: String)

    static func of(hasPR: Bool, canMerge: Bool, settled: Bool, blocker: String?, infra: Bool) -> MergeButtonState {
        guard hasPR else { return .hidden }
        if settled { return .settled }
        if canMerge { return .ready }
        guard let blocker, !blocker.isEmpty else { return .hidden }
        if blocker == "checks failing", infra { return .blockedInfra(reason: "Checks didn't run (Actions)") }
        return .blocked(reason: reason(blocker))
    }

    /// The server's blocker word as the one line the card shows.
    static func reason(_ blocker: String) -> String {
        switch blocker {
        case "checks failing": return "Checks failing"
        case "conflicts": return "Has conflicts"
        case "draft": return "Draft"
        case "other repo": return "Other repo"
        default: return blocker.prefix(1).uppercased() + blocker.dropFirst()
        }
    }
}

/// A refused or failed Merge (`POST /attention/merge`, 400; `AttentionMergeError`): one plain line for the card, what
/// `gh` said (Details only), and the card read again right after.
struct AttentionMergeError: Codable, Sendable {
    var error: String
    var detail: String?
    var item: AttentionItem?
    /// The recovery this failure is in: the card says it, so there is no error line and no Retry.
    var recoveryId: String? = nil
}

/// A snoozed card (`AttentionSnooze` in packages/shared): hidden from Needs you, badges and pushes until `until`
/// (epoch ms), or until the thing behind it changes, whichever comes first.
/// A Needs-you card the server took off by itself and keeps as history (`AttentionCleared`, server cleared.ts): its PR
/// merged or closed (every PR it covers), its request was done or cancelled, a newer card covered the same work
/// (superseded), a feedback card's fix landed, or the Workspace agent resolved it (`resolve_card`, its reason in `note`).
/// Listed under "Cleared (n)", newest first.
struct AttentionCleared: Codable, Hashable, Sendable, Identifiable {
    struct ClearedPr: Codable, Hashable, Sendable {
        var url: String
        var number: Int?
        var repo: String?
        var title: String
    }
    var id: String
    var workspaceId: String
    /// Kept as a string so a kind this build doesn't know still decodes.
    var kind: String
    var title: String
    /// "Merged #155 · auto-dismissed", "Request cancelled · auto-dismissed", "Superseded by “Merge #152, #153?” · auto-dismissed".
    var label: String
    /// `merged`, `closed`, `request-done`, `request-cancelled`, `superseded`, `triaged` (a feedback card with nothing to
    /// fix) or `resolved` (the Workspace agent's `resolve_card`).
    var reason: String
    /// `superseded`: the card that replaced it (`ask:req_…`).
    var supersededBy: String? = nil
    /// `resolved`: the Workspace agent's reason, in full.
    var note: String? = nil
    var prs: [ClearedPr]
    var orchestratorId: String?
    var requestId: String?
    /// When it was cleared (epoch ms).
    var at: Double
}

struct AttentionSnooze: Codable, Hashable, Sendable {
    var until: Double
    /// When it was snoozed.
    var at: Double
}

/// `POST /attention/snooze` and `POST /attention/unsnooze` answer this (`AttentionSnoozeResult`): the snooze now in
/// force, or nil after an unsnooze.
struct AttentionSnoozeResult: Codable, Sendable {
    var ok: Bool
    var snooze: AttentionSnooze?
}

/// What "Fix conflicts" / "Fix checks" asks the card's Session to fix (`POST /attention/fix`).
enum AttentionFixProblem: String, Codable, Sendable {
    case conflicts, checks
}

/// `POST /attention/fix`'s answer: the tab the message went to, and whether a closed Session was reopened for it.
struct AttentionFixResult: Codable, Sendable {
    var ok: Bool
    var sentTo: String
    var reopened: Bool
}

/// One project's standup for the Overview page (`Standup` in packages/shared, `GET /api/standups`, SSE `standups`):
/// one per Workspace (folder), written about the project as a whole from every agent in it. `id` is the Workspace id.
struct Standup: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var workspaceId: String
    /// Something in this project is waiting on you right now.
    var needsYou: Bool = false
    /// Live agents it was built from (the Workspace agent and each live Session).
    var agents: Int = 0
    /// Done since the last standup (24 h): merged PRs and delivered work, newest first; may be empty.
    @DefaultEmpty var done: [String] = []
    /// Doing now; may be empty.
    @DefaultEmpty var doing: [String] = []
    /// Needs you / blocked; empty when nothing is in the way.
    @DefaultEmpty var blocked: [String] = []
    /// Next; may be empty.
    @DefaultEmpty var next: [String] = []
    @DefaultEmpty var prs: [StandupPr] = []
    var lastActiveAt: Double
    var generatedAt: Double
    /// `model` (summarised) or `facts` (built from the facts alone).
    var source: String?
}

struct StandupPr: Codable, Hashable, Sendable {
    var url: String
    var number: Int?
    /// `open`, `draft`, `merged`, `closed`.
    var state: String?
    /// `passing`, `failing`, `pending`, or nil.
    var checks: String?
}

// MARK: - Calls (a live voice call with a Workspace's agent; `packages/shared` `Call*`, docs/API.md "Calls")

/// `POST /api/calls`.
struct CallStartRequest: Codable, Hashable, Sendable {
    var workspaceId: String
    /// What the user is calling about (a Needs-you card's title): the call opens there.
    var topic: String? = nil
}

/// One call: `POST /api/calls` (201) or `GET /api/calls/:id` (without `clientSecret`).
struct CallSession: Codable, Hashable, Sendable, Identifiable {
    /// `call_xxxxxxxx`.
    var id: String
    var workspaceId: String
    var workspaceName: String
    /// `openai`.
    var provider: String
    /// `gpt-realtime-2.1`.
    var model: String
    /// `marin`.
    var voice: String
    /// Short-lived OpenAI client secret (`ek_…`) for this call only. Never the API key. Absent from `GET /calls/:id`.
    var clientSecret: String?
    /// When the client secret stops working (ms epoch).
    var expiresAt: Double
    /// The realtime WebSocket, opened with `Authorization: Bearer <clientSecret>`.
    var url: String
    /// ms epoch.
    var startedAt: Double
    /// Hard cap; the device ends the call at this length (1800).
    var maxDurationSec: Int
    /// The call screen's right rail ("On this call").
    var rail: CallRail
}

struct CallRail: Codable, Hashable, Sendable {
    /// This Workspace's open Needs-you cards.
    @DefaultEmpty var needsYou: [CallRailItem] = []
    /// The Workspace's open PRs.
    @DefaultEmpty var prs: [StandupPr] = []
}

struct CallRailItem: Codable, Hashable, Sendable, Identifiable {
    /// The Needs-you card id.
    var id: String
    var title: String
    var detail: String?
}

/// `POST /api/calls/:id/tool`: a realtime function call, run on the server.
struct CallToolRequest: Codable, Hashable, Sendable {
    /// The realtime function call's `call_id`.
    var callId: String
    var name: String
    /// The arguments JSON text exactly as the model sent it.
    var arguments: String
}

/// Always 200: `output` goes back to the model as `function_call_output`.
struct CallToolResult: Codable, Hashable, Sendable {
    var output: String
    /// Set when the tool did something the user should see on the rail.
    var action: CallAction?
}

struct CallAction: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var label: String
    /// `done` or `failed`.
    var status: String
    /// ms epoch.
    var at: Double
}

struct CallTranscriptLine: Codable, Hashable, Sendable {
    /// `user` or `agent`.
    var who: String
    var text: String
    /// ms epoch.
    var at: Double
}

/// `POST /api/calls/:id/end`.
struct CallEndRequest: Codable, Hashable, Sendable {
    var transcript: [CallTranscriptLine]
    /// `user`, `timeout` or `error`.
    var reason: String?
}

/// `POST /api/calls/:id/resume`: the transcript so far, for a fresh client secret after the socket dropped. Answers
/// `CallSession` (same id, `startedAt` and cap; a new `clientSecret`).
struct CallResumeRequest: Codable, Hashable, Sendable {
    var transcript: [CallTranscriptLine]
}

struct CallEndResult: Codable, Hashable, Sendable {
    var ended: Bool
    var summaryPosted: Bool
}

/// A calls route's error body: `no-key` (503), `provider-error` (502), `not-found` (404), `expired` (410), `budget` (429:
/// today's call spend cap is reached; `message` says so plainly).
struct CallError: Codable, Hashable, Sendable {
    var error: String
    var message: String
}

struct NewTabResult: Codable, Hashable, Sendable {
    var tabId: String
    var paneId: String
}

struct PromptOption: Codable, Hashable, Sendable {
    var key: String
    var label: String
    var description: String?
}

struct ParsedPrompt: Codable, Hashable, Sendable {
    var question: String?
    @DefaultEmpty var options: [PromptOption] = []
    var freeText: Bool?
}

enum PanePrompt: Decodable, Hashable, Sendable {
    case parsing
    case failed(error: String)
    /// `nil` when the screen isn't waiting on a choice.
    case ready(ParsedPrompt?)

    private enum Keys: String, CodingKey { case status, error, prompt }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        switch try c.decode(String.self, forKey: .status) {
        case "parsing": self = .parsing
        case "ready": self = .ready(try c.decodeIfPresent(ParsedPrompt.self, forKey: .prompt))
        default: self = .failed(error: try c.decodeIfPresent(String.self, forKey: .error) ?? "unknown")
        }
    }

    var parsed: ParsedPrompt? { if case .ready(let p) = self { return p } else { return nil } }
}

/// An agent asked for an API key or other secret (`SecretRequest` in packages/shared, server `secrets/`): the user pastes
/// it on the card and the server writes `name=value` into `target`. The agent only hears `{saved: true, name, path}`.
struct SecretRequest: Codable, Hashable, Sendable, Identifiable {
    var id: String
    /// The env var name, e.g. `OPENAI_API_KEY`.
    var name: String
    var why: String
    /// Short markdown: numbered steps to create or find the secret, with links (`howTo` in packages/shared).
    var howTo: String = ""
    /// The env file it goes into (absolute, gitignored).
    var target: String
    /// The file already sets `name`: Save replaces that line.
    var replaces: Bool = false
    /// "Workspace agent", or the Session / Project name.
    var who: String
    var paneId: String?
    var orchestratorId: String?
    var workspaceId: String
    var createdAt: Double
    /// `file`: the user uploads a file (drop, Choose file…, Files picker) instead of pasting; `target` is where it is stored.
    var kind: Kind = .text
    /// `file` only: the extensions the card takes (`[".p8"]`, lower case); empty = any.
    var accept: [String] = []
    /// `file` only: the largest upload in bytes (1 MB).
    var maxBytes: Int = 1_048_576
    /// `file` only: an env file that also gets the file's text under `name`.
    var envTarget: String?

    enum Kind: String, Codable, Hashable, Sendable { case text, file }

    var isFile: Bool { kind == .file }

    /// "`.p8`" or "`.pem` or `.json`", for the card; "any file" when it takes any.
    var acceptLabel: String { accept.isEmpty ? "any file" : accept.joined(separator: " or ") }

    /// Why `filename` (`size` bytes) can't go on this card, as one plain line, or nil when it can. The server checks the
    /// same, so this only saves the trip.
    func problem(filename: String, size: Int) -> String? {
        let ext = (filename as NSString).pathExtension.lowercased()
        if !accept.isEmpty && !accept.contains("." + ext) {
            return "This card takes \(acceptLabel) files, not \(ext.isEmpty ? "a file without an extension" : ".\(ext)")."
        }
        if size == 0 { return "That file is empty." }
        if size > maxBytes { return "That file is \(Self.sizeText(size)); the limit is \(Self.sizeText(maxBytes))." }
        return nil
    }

    static func sizeText(_ bytes: Int) -> String {
        bytes >= 1_000_000 ? String(format: "%.1f MB", Double(bytes) / 1_048_576) : bytes >= 1000 ? "\(Int((Double(bytes) / 1024).rounded())) KB" : "\(bytes) B"
    }

    /// The target with the home folder as `~`.
    var displayTarget: String {
        let home = NSHomeDirectory()
        return target.hasPrefix(home + "/") ? "~" + target.dropFirst(home.count) : target
    }
}

/// `POST /api/secrets/:id/answer`: the pasted value, or `cancel`.
struct SecretAnswer: Encodable, Sendable {
    var value: String?
    var cancel: Bool?
}

/// A prompt a Claude Code Session is waiting on, captured by the shephrd plugin's hooks as structured data
/// (`PendingPrompt` in packages/shared, server `prompts/pending.ts`): an AskUserQuestion call (`question`) or a tool
/// permission request (`permission`). Answered with `POST /api/prompts/:id/answer`; no keys are typed into its pane.
/// `title` / `body` / `options` / `multiSelect` are the first question's; `questions` has all of them.
struct PendingPrompt: Codable, Hashable, Sendable, Identifiable {
    enum Kind: String, LenientEnum {
        case question, permission, unknown
        static let unknownCase = Kind.unknown
    }

    var id: String
    var paneId: String
    var kind: Kind
    var title: String
    var body: String
    @DefaultEmpty var options: [PendingPromptOption] = []
    var multiSelect: Bool
    @DefaultEmpty var questions: [PendingPromptQuestion] = []
    /// Permission: the tool asking and exactly what it wants to run or touch.
    var tool: String?
    var command: String?
    /// Permission: what "Yes, and don't ask again" adds, e.g. `Bash(npm run lint:*)`.
    var alwaysRule: String?
    var freeText: Bool
    var createdAt: Double
    var expiresAt: Double

    private enum Keys: String, CodingKey { case id, paneId, kind, title, body, options, multiSelect, questions, tool, command, alwaysRule, freeText, createdAt, expiresAt }

    init(id: String, paneId: String, kind: Kind, title: String, body: String, options: [PendingPromptOption], multiSelect: Bool = false,
         questions: [PendingPromptQuestion] = [], tool: String? = nil, command: String? = nil, alwaysRule: String? = nil,
         freeText: Bool = true, createdAt: Double = 0, expiresAt: Double = 0) {
        self.id = id; self.paneId = paneId; self.kind = kind; self.title = title; self.body = body
        self.options = options; self.multiSelect = multiSelect; self.tool = tool; self.command = command
        self.alwaysRule = alwaysRule; self.freeText = freeText; self.createdAt = createdAt; self.expiresAt = expiresAt
        self.questions = questions.isEmpty ? [PendingPromptQuestion(header: tool, question: title, options: options, multiSelect: multiSelect)] : questions
    }

    /// Lenient: only `id` and `paneId` are required, so an odd prompt never drops the Orchestrator it rides on.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.decode(String.self, forKey: .id)
        paneId = try c.decode(String.self, forKey: .paneId)
        kind = (try? c.decodeIfPresent(Kind.self, forKey: .kind)) ?? .unknown
        title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? "Question"
        body = (try? c.decodeIfPresent(String.self, forKey: .body)) ?? ""
        _options = try c.decode(DefaultEmpty<PendingPromptOption>.self, forKey: .options)
        multiSelect = (try? c.decodeIfPresent(Bool.self, forKey: .multiSelect)) ?? false
        _questions = try c.decode(DefaultEmpty<PendingPromptQuestion>.self, forKey: .questions)
        tool = try? c.decodeIfPresent(String.self, forKey: .tool)
        command = try? c.decodeIfPresent(String.self, forKey: .command)
        alwaysRule = try? c.decodeIfPresent(String.self, forKey: .alwaysRule)
        freeText = (try? c.decodeIfPresent(Bool.self, forKey: .freeText)) ?? true
        createdAt = (try? c.decodeIfPresent(Double.self, forKey: .createdAt)) ?? 0
        expiresAt = (try? c.decodeIfPresent(Double.self, forKey: .expiresAt)) ?? 0
        if questions.isEmpty { questions = [PendingPromptQuestion(header: tool, question: kind == .permission ? title : body, options: options, multiSelect: multiSelect)] }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(id, forKey: .id); try c.encode(paneId, forKey: .paneId); try c.encode(kind, forKey: .kind)
        try c.encode(title, forKey: .title); try c.encode(body, forKey: .body); try c.encode(options, forKey: .options)
        try c.encode(multiSelect, forKey: .multiSelect); try c.encode(questions, forKey: .questions)
        try c.encodeIfPresent(tool, forKey: .tool); try c.encodeIfPresent(command, forKey: .command)
        try c.encodeIfPresent(alwaysRule, forKey: .alwaysRule); try c.encode(freeText, forKey: .freeText)
        try c.encode(createdAt, forKey: .createdAt); try c.encode(expiresAt, forKey: .expiresAt)
    }
}

/// One choice: `n` is its number; on a permission, `effect` is `allow`, `allow-always` (drawn apart) or `deny`.
struct PendingPromptOption: Codable, Hashable, Sendable {
    enum Effect: String, LenientEnum {
        case allow, allowAlways = "allow-always", deny, unknown
        static let unknownCase = Effect.unknown
    }

    var n: Int
    var label: String
    var description: String?
    var effect: Effect?
}

/// One AskUserQuestion question. `layout` (server: `promptLayout` in server/src/prompts/pending.ts): `buttons` = compact
/// buttons that wrap onto the next line; `boxes` = a full-width box per option with its description (checkboxes when
/// `multiSelect`). A server without it gets the same rule here (`PendingPromptQuestion.layout(for:multiSelect:)`).
struct PendingPromptQuestion: Codable, Hashable, Sendable {
    enum Layout: String, LenientEnum {
        case buttons, boxes, unknown
        static let unknownCase = Layout.unknown
    }

    var header: String?
    var question: String
    @DefaultEmpty var options: [PendingPromptOption] = []
    var multiSelect: Bool
    var layout: Layout

    /// The longest label that still fits on a compact button (`BUTTON_LABEL_MAX` on the server).
    static let buttonLabelMax = 32

    static func layout(for options: [PendingPromptOption], multiSelect: Bool) -> Layout {
        if multiSelect { return .boxes }
        if options.contains(where: { $0.description != nil || $0.label.count > buttonLabelMax }) { return .boxes }
        return .buttons
    }

    private enum Keys: String, CodingKey { case header, question, options, multiSelect, layout }

    init(header: String?, question: String, options: [PendingPromptOption], multiSelect: Bool, layout: Layout? = nil) {
        self.header = header; self.question = question; self.options = options; self.multiSelect = multiSelect
        self.layout = layout ?? Self.layout(for: options, multiSelect: multiSelect)
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        header = try? c.decodeIfPresent(String.self, forKey: .header)
        question = (try? c.decodeIfPresent(String.self, forKey: .question)) ?? ""
        _options = try c.decode(DefaultEmpty<PendingPromptOption>.self, forKey: .options)
        let multi = (try? c.decodeIfPresent(Bool.self, forKey: .multiSelect)) ?? false
        multiSelect = multi
        let sent = try? c.decodeIfPresent(Layout.self, forKey: .layout)
        layout = sent.flatMap { $0 == .unknown ? nil : $0 } ?? Self.layout(for: _options.wrappedValue, multiSelect: multi)
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encodeIfPresent(header, forKey: .header); try c.encode(question, forKey: .question)
        try c.encode(options, forKey: .options); try c.encode(multiSelect, forKey: .multiSelect); try c.encode(layout, forKey: .layout)
    }
}

/// `POST /api/prompts/:id/answer` (`PendingPromptAnswer`): `cancel`, or one answer per question (option numbers or text).
struct PendingPromptAnswer: Encodable, Sendable {
    struct One: Encodable, Sendable {
        var choices: [Int]?
        var text: String?
    }

    var cancel: Bool?
    var answers: [One]?
}

/// The subset of `FeedPost` the app reads (the Group chat is not shown yet).
struct FeedPost: Codable, Hashable, Sendable {
    var id: Int
    var workspaceId: String
    var kind: String
    var paneId: String?
    var orchestratorId: String?
    var author: String
    var text: String
    var ts: Double
}

// MARK: - Shephrd (shephrd.ts)

/// A Session's own todo list (shephrd.ts `SessionTodo`), kept by the agent through the `todo_*` MCP tools.
enum SessionTodoStatus: String, LenientEnum {
    case pending, inProgress = "in_progress", done, declined, unknown
    static let unknownCase = SessionTodoStatus.unknown
}

enum SessionTodoAuthor: String, LenientEnum {
    case agent, orchestrator, user, unknown
    static let unknownCase = SessionTodoAuthor.unknown
}

struct SessionTodoLog: Codable, Hashable, Sendable {
    var at: Double
    var by: SessionTodoAuthor
    var text: String
    /// The subtask that did the work this line records.
    var subtaskId: String?
}

struct SessionTodo: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var title: String
    var status: SessionTodoStatus
    /// Why it was declined; set exactly when `status` is `.declined`.
    var declinedReason: String?
    /// The item this is a subtask of; nil for a top-level item.
    var parentId: String?
    var addedBy: SessionTodoAuthor
    @DefaultEmpty var log: [SessionTodoLog] = []
    var createdAt: Double
    var updatedAt: Double
    var completedAt: Double?

    var isOpen: Bool { status == .pending || status == .inProgress }
}

extension Array where Element == SessionTodo {
    /// Top-level items in list order, each with its subtasks.
    var grouped: [(item: SessionTodo, subtasks: [SessionTodo])] {
        filter { $0.parentId == nil }.map { top in (top, filter { $0.parentId == top.id }) }
    }
    var openCount: Int { filter(\.isOpen).count }
    /// Done or declined: settled, not open.
    var settledCount: Int { count - openCount }
}

enum TodoStatus: String, LenientEnum {
    case queued, running, review, merged, blocked, failed, unknown
    static let unknownCase = TodoStatus.unknown
}

struct Todo: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var title: String
    var detail: String?
    var status: TodoStatus
    var tag: String?
    var assignee: String?
    var paneId: String?
    var pr: Int?
    var meta: String?
    /// When a report first marked it merged (server-stamped).
    var completedAt: Double?
}

enum WaveStatus: String, LenientEnum {
    case queued, running, merged, failed, unknown
    static let unknownCase = WaveStatus.unknown
}

struct Wave: Codable, Hashable, Identifiable, Sendable {
    var n: Int
    var summary: String
    var status: WaveStatus
    var note: String?
    @DefaultEmpty var todos: [Todo] = []
    var completedAt: Double?
    var id: Int { n }
}

enum PRState: String, LenientEnum {
    case draft, review, approved, merged, closed, unknown
    static let unknownCase = PRState.unknown
}

struct PullRequest: Codable, Hashable, Identifiable, Sendable {
    var number: Int
    var title: String
    var url: String?
    var detail: String?
    var state: PRState
    var additions: Int?
    var deletions: Int?
    var id: Int { number }
}

enum PlanStatus: String, LenientEnum {
    case draft, planning, running, review, done, failed, unknown
    static let unknownCase = PlanStatus.unknown
}

struct ProjectPlan: Codable, Hashable, Sendable {
    var orchestratorId: String
    var workspaceId: String
    var title: String
    var status: PlanStatus
    var branch: String?
    var prd: String?
    var prdUrl: String?
    @DefaultEmpty var waves: [Wave] = []
    @DefaultEmpty var pullRequests: [PullRequest] = []
    var finalPr: PullRequest?
    var startedAt: Double?
    var updatedAt: Double?
    var completedAt: Double?

    var allTodos: [Todo] { waves.flatMap(\.todos) }
    var doneCount: Int { allTodos.filter { $0.status == .merged }.count }
    var totalCount: Int { allTodos.count }
    var runningCount: Int { allTodos.filter { $0.status == .running || $0.status == .review }.count }
    var queuedCount: Int { totalCount - doneCount - runningCount }
    /// The wave in flight: the first that isn't merged.
    var currentWave: Wave? { waves.first { $0.status != .merged } }
}

enum MeetingKind: String, LenientEnum, CaseIterable {
    case alignment, run, review, unknown
    static let unknownCase = MeetingKind.unknown
    static var allCases: [MeetingKind] { [.alignment, .run, .review] }
}

enum MeetingStatus: String, LenientEnum {
    case scheduled, live, done, missed, cancelled, unknown
    static let unknownCase = MeetingStatus.unknown
}

struct Meeting: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var workspaceId: String
    var orchestratorId: String?
    var kind: MeetingKind
    var title: String
    var subtitle: String?
    var startsAt: Double
    var durationMin: Int
    var prompt: String?
    var recurrence: String?
    var status: MeetingStatus
    @DefaultEmpty var chips: [String] = []
    var createdAt: Double?
}

struct NewMeetingRequest: Encodable, Sendable {
    var workspaceId: String
    var orchestratorId: String?
    var kind: String
    var title: String
    var startsAt: Double
    var durationMin: Int
    var prompt: String?
    var recurrence: String?
}

struct AlignmentQuestion: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var text: String
    @DefaultEmpty var options: [String] = []
    var answer: String?
    var answeredAt: Double?
}

enum AlignmentStatus: String, LenientEnum {
    case live, paused, done, cancelled, unknown
    static let unknownCase = AlignmentStatus.unknown
}

struct Alignment: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var workspaceId: String
    var orchestratorId: String
    var paneId: String?
    var topic: String
    var meetingId: String?
    var expected: Int?
    @DefaultEmpty var questions: [AlignmentQuestion] = []
    var outcome: String?
    var status: AlignmentStatus
    var startedAt: Double
    var endedAt: Double?

    /// The question being asked: the first one without an answer.
    var current: AlignmentQuestion? { questions.first { $0.answer == nil } }
    var answeredCount: Int { questions.filter { $0.answer != nil }.count }
    /// The total to show: what the agent said it expects, never less than what it has asked.
    var total: Int { max(expected ?? 0, questions.count) }
}

/// The orb's five states (design: "Voice orb states").
enum OrbState: String, CaseIterable, Sendable {
    case listening, composing, searching, connecting, breathing
}

struct WorkerContent: Decodable, Hashable, Identifiable, Sendable {
    var paneId: String
    var kind: String
    var status: AgentStatus
    var messages: [ChatMessage]?
    var terminal: String?
    var id: String { paneId }
}

// MARK: - Workspace agent playbook (playbook.ts)

/// `global` playbook, or one Workspace's override layered on top of it.
enum PlaybookScope: String, LenientEnum {
    case global, workspace, unknown
    static let unknownCase = PlaybookScope.unknown
}

/// What one playbook change did. `undo` is only recorded by `POST /playbook/undo`, never sent in a `PlaybookEdit`.
enum PlaybookOp: String, LenientEnum {
    case replace, setSection = "set-section", appendRule = "append-rule", removeRule = "remove-rule", reset, undo, unknown
    static let unknownCase = PlaybookOp.unknown
}

/// Who made a playbook change.
enum PlaybookAuthor: String, LenientEnum {
    case user, agent, unknown
    static let unknownCase = PlaybookAuthor.unknown
}

/// One recorded edit of a playbook file. `before`/`after` are the full file text; nil means the file didn't exist.
struct PlaybookChange: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var at: Double
    var scope: PlaybookScope
    var workspaceId: String?
    var op: PlaybookOp
    var section: String?
    var rule: String?
    var reason: String
    var by: PlaybookAuthor
    var before: String?
    var after: String?
    var undoneBy: String?
}

/// `GET /playbook?workspaceId=`: the playbook as one Workspace's agent sees it. `history` is newest first (max 50).
struct PlaybookView: Codable, Hashable, Sendable {
    var workspaceId: String?
    var global: String
    var workspace: String?
    var effective: String
    var defaultText: String
    @DefaultEmpty var history: [PlaybookChange] = []
}

/// `PUT /playbook`: one edit (any op except `undo`). `workspaceId` is required when `scope` is `workspace`.
struct PlaybookEdit: Encodable, Sendable {
    var scope: PlaybookScope
    var workspaceId: String?
    var op: PlaybookOp
    var text: String?
    var section: String?
    var body: String?
    var rule: String?
    var reason: String
    var by: PlaybookAuthor?
}

/// What `PUT /playbook` and `POST /playbook/undo` return. `change` is nil when the edit changed nothing.
struct PlaybookEditResult: Decodable, Sendable {
    var view: PlaybookView
    var change: PlaybookChange?
    var removed: [String]?
}

// MARK: - Server-Sent Events

// MARK: Design canvases (packages/shared/src/canvases.ts; docs/API.md "Canvases")

/// A plain JSON value: a canvas node's `props` are untrusted, type-specific data the app never interprets here.
indirect enum CanvasJSON: Codable, Hashable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([CanvasJSON])
    case object([String: CanvasJSON])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(Double.self) { self = .number(v) }
        else if let v = try? c.decode(String.self) { self = .string(v) }
        else if let v = try? c.decode([CanvasJSON].self) { self = .array(v) }
        else { self = .object(try c.decode([String: CanvasJSON].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .string(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        }
    }
}

enum CanvasNodeType: String, LenientEnum {
    case frame = "FRAME", text = "TEXT", image = "IMAGE", rect = "RECT", vector = "VECTOR", group = "GROUP"
    case boolean = "BOOLEAN", ellipse = "ELLIPSE", star = "STAR", polygon = "POLYGON", line = "LINE"
    case unknown
    static let unknownCase = CanvasNodeType.unknown
}

struct CanvasNode: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var type: CanvasNodeType
    var name: String
    var x: Double
    var y: Double
    var w: Double
    var h: Double
    var parentId: String?
    var props: [String: CanvasJSON]

    // `parentId` is a required key on the wire (null at the top level): always encode it.
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(type, forKey: .type)
        try c.encode(name, forKey: .name)
        try c.encode(x, forKey: .x)
        try c.encode(y, forKey: .y)
        try c.encode(w, forKey: .w)
        try c.encode(h, forKey: .h)
        try c.encode(parentId, forKey: .parentId)
        try c.encode(props, forKey: .props)
    }
}

struct CanvasScene: Codable, Hashable, Sendable {
    /// 1 or 2 (`CANVAS_SCHEMA_VERSIONS`); the server refuses any other. The page and `CanvasBridge` still speak 1 only.
    var schemaVersion: Int = 1
    var nodes: [CanvasNode]
    /// v2 (optional, absent on a v1 scene): pages, shared styles and variables, kept as opaque JSON.
    var pages: [CanvasJSON]?
    var styles: [CanvasJSON]?
    var variables: [CanvasJSON]?
}

/// Where a canvas came from (shared: `CanvasSource`), set only by the server's importers. A `figma` canvas is one page of a Figma file
/// and has the larger caps (`CanvasMessage.Caps.figma`); its imported nodes are read-only in the page.
struct CanvasSource: Codable, Hashable, Sendable {
    var kind: String
    var fileKey: String
    var pageId: String
    var fileVersion: String

    var isFigma: Bool { kind == "figma" }
}

/// A canvas without its scene (the list).
struct CanvasSummary: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var workspaceId: String
    var name: String
    var version: Int
    var nodeCount: Int
    var bytes: Int
    var createdAt: Double
    var updatedAt: Double
    var source: CanvasSource?

    var updatedDate: Date { Date(timeIntervalSince1970: updatedAt / 1000) }

    /// `cnv-` + 12 hex (`CANVAS_ID_PATTERN`).
    static func isValidId(_ s: String) -> Bool {
        s.range(of: #"^cnv-[0-9a-f]{12}$"#, options: .regularExpression) != nil
    }
}

/// Named `DesignCanvas` here (shared: `Canvas`): a module-level `Canvas` would shadow SwiftUI's `Canvas` view.
struct DesignCanvas: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var workspaceId: String
    var name: String
    var version: Int
    var nodeCount: Int
    var bytes: Int
    var createdAt: Double
    var updatedAt: Double
    var scene: CanvasScene
    var source: CanvasSource?
}

/// `POST /workspaces/:id/canvases`.
struct CreateCanvasRequest: Codable, Sendable {
    var name: String
    var scene: CanvasScene?
}

/// `PUT /workspaces/:id/canvases/:cid`: compare-and-swap on `baseVersion` (409 `CanvasConflict` when stale).
struct SaveCanvasRequest: Codable, Sendable {
    var baseVersion: Int
    var scene: CanvasScene
    var name: String?
}

/// Edit ops (shared `canvas-ops.ts`; server-side only for now, behind `SHEPHRD_CANVAS_SCHEMA_V2`; the page does not send them yet).
/// Written by hand and not compiled on the box that wrote it (NoMac was out of credit): build it before relying on it.
struct CanvasNodePatch: Codable, Hashable, Sendable {
    var name: String?
    var x: Double?
    var y: Double?
    var w: Double?
    var h: Double?
    /// Shallow merge into the node's props.
    var props: [String: CanvasJSON]?
    var unsetProps: [String]?
}

/// One node of a `restore` (shared `CanvasRestoreEntry`): `index` is its position in the node list after the op.
struct CanvasRestoreEntry: Codable, Hashable, Sendable {
    var node: CanvasNode
    var index: Int
}

/// A tagged union on `op`. `index` is a position in the scene's node list after the op.
enum CanvasOp: Codable, Hashable, Sendable {
    case add(node: CanvasNode, index: Int?)
    case remove(id: String)
    case update(id: String, patch: CanvasNodePatch)
    /// `parentId` nil = top level: always encoded (the server needs the key).
    case move(id: String, parentId: String?, index: Int?)
    /// A whole removed subtree put back in one op (the inverse of `remove`).
    case restore(entries: [CanvasRestoreEntry])

    private enum Keys: String, CodingKey { case op, node, index, id, patch, parentId, entries }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        switch try c.decode(String.self, forKey: .op) {
        case "add": self = .add(node: try c.decode(CanvasNode.self, forKey: .node), index: try c.decodeIfPresent(Int.self, forKey: .index))
        case "remove": self = .remove(id: try c.decode(String.self, forKey: .id))
        case "update": self = .update(id: try c.decode(String.self, forKey: .id), patch: try c.decode(CanvasNodePatch.self, forKey: .patch))
        case "move":
            self = .move(id: try c.decode(String.self, forKey: .id), parentId: try c.decodeIfPresent(String.self, forKey: .parentId), index: try c.decodeIfPresent(Int.self, forKey: .index))
        case "restore": self = .restore(entries: try c.decode([CanvasRestoreEntry].self, forKey: .entries))
        default:
            throw DecodingError.dataCorruptedError(forKey: .op, in: c, debugDescription: "unknown canvas op")
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case .add(let node, let index):
            try c.encode("add", forKey: .op); try c.encode(node, forKey: .node); try c.encodeIfPresent(index, forKey: .index)
        case .remove(let id):
            try c.encode("remove", forKey: .op); try c.encode(id, forKey: .id)
        case .update(let id, let patch):
            try c.encode("update", forKey: .op); try c.encode(id, forKey: .id); try c.encode(patch, forKey: .patch)
        case .move(let id, let parentId, let index):
            try c.encode("move", forKey: .op); try c.encode(id, forKey: .id); try c.encode(parentId, forKey: .parentId); try c.encodeIfPresent(index, forKey: .index)
        case .restore(let entries):
            try c.encode("restore", forKey: .op); try c.encode(entries, forKey: .entries)
        }
    }
}

/// `POST …/:cid/ops`: compare-and-swap on `baseVersion` (409 `CanvasConflict` when stale).
struct ApplyCanvasOpsRequest: Codable, Sendable {
    var baseVersion: Int
    var ops: [CanvasOp]
}

/// The 200 body of `POST …/:cid/ops` (shared `ApplyCanvasOpsResponse`): the saved canvas and the ops that undo the batch.
struct ApplyCanvasOpsResponse: Codable, Sendable {
    var canvas: DesignCanvas
    var inverse: [CanvasOp]
}

/// `POST …/:cid/restore`.
struct RestoreCanvasRequest: Codable, Sendable {
    var version: Int
    var baseVersion: Int
}

/// The 409 body of a save or restore.
struct CanvasConflict: Codable, Sendable {
    var error: String
    var currentVersion: Int
}

struct CanvasVersion: Codable, Hashable, Identifiable, Sendable {
    var canvasId: String
    var version: Int
    var createdAt: Double
    var author: String
    var bytes: Int

    var id: String { "\(canvasId)@\(version)" }
}

/// `PUT …/:cid/assets/:hash`.
struct CanvasAsset: Codable, Hashable, Sendable {
    var hash: String
    var ext: String
    var bytes: Int
}

// MARK: HTML artifacts (packages/shared/src/artifacts.ts; docs/API.md "Artifacts")

enum ArtifactKind: String, LenientEnum {
    case report, plan, mockup, dashboard, comparison, other
    case unknown
    static let unknownCase = ArtifactKind.unknown
}

enum ArtifactFormat: String, LenientEnum {
    case html, markdown
    case unknown
    static let unknownCase = ArtifactFormat.unknown
}

/// A self-contained page an agent published, opened in the in-app browser. Served at `path` (`/api/artifacts/<id>/`).
struct Artifact: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var workspaceId: String
    /// The Project tab that published it; nil for the Workspace agent.
    var orchestratorId: String?
    var ownerName: String?
    var title: String
    var kind: ArtifactKind
    var format: ArtifactFormat
    var summary: String?
    var files: Int
    var bytes: Int
    var version: Int
    var createdAt: Double
    var updatedAt: Double
    var path: String
    /// Quick actions the publisher supplied for this version (nil when it gave none: the server then generates some).
    var suggestedActions: [ArtifactAction]?

    var updatedDate: Date { Date(timeIntervalSince1970: updatedAt / 1000) }

    /// `art-` + 12 hex, as agents write it in chat.
    static let idPattern = try! NSRegularExpression(pattern: #"(?<![\w-])(art-[0-9a-f]{12})(?![\w-])"#)

    /// Every artifact id written in `text`, in order, once each.
    static func ids(in text: String) -> [String] {
        let ns = text as NSString
        var seen = Set<String>()
        return idPattern.matches(in: text, range: NSRange(location: 0, length: ns.length)).compactMap {
            let id = ns.substring(with: $0.range(at: 1))
            return seen.insert(id).inserted ? id : nil
        }
    }

    /// A one-word label for the kind.
    var kindLabel: String {
        switch kind {
        case .report: return "Report"
        case .plan: return "Plan"
        case .mockup: return "Mockup"
        case .dashboard: return "Dashboard"
        case .comparison: return "Comparison"
        case .other, .unknown: return "Page"
        }
    }
}

/// A quick action on an artifact: a button in the viewer's bar that sends `prompt` to the artifact's owner (its Session,
/// or the Workspace agent). `ArtifactAction` in packages/shared/src/artifacts.ts.
struct ArtifactAction: Codable, Hashable, Sendable {
    var label: String
    var prompt: String
}

/// Where an artifact's actions came from (`ArtifactActionsSource`). `nothing` is the wire's `none`.
enum ArtifactActionsSource: String, LenientEnum {
    case publisher, generated
    case nothing = "none"
    case unknown
    static let unknownCase = ArtifactActionsSource.unknown
}

/// `GET /artifact-actions/:id`: the quick actions for the artifact's current version (2–4, or none).
struct ArtifactActions: Codable, Sendable {
    var artifactId: String
    var version: Int
    var source: ArtifactActionsSource
    var actions: [ArtifactAction]
}

/// `POST /artifact-actions/:id`: run action `index` of `version` (409 once the artifact was republished).
struct RunArtifactActionRequest: Codable, Sendable {
    var index: Int
    var version: Int
}

struct RunArtifactActionResult: Codable, Sendable {
    /// `session` or `workspace-agent`.
    var sentTo: String
    var orchestratorId: String?
    /// Who got it ("Speed plan", "Workspace agent"), for the toast.
    var name: String
}

/// One question of a plan page's Needs-you band, as the page answered it (`ArtifactDecisionAnswer` in packages/shared).
struct ArtifactDecisionAnswer: Codable, Equatable, Sendable {
    var id: String
    var question: String
    var answer: String
}

/// `POST /artifacts/:id/decision`: a plan page decides itself (`approve` / `request-changes` only). `ArtifactDecisionRequest`.
struct ArtifactDecisionRequest: Codable, Equatable, Sendable {
    var choice: String
    /// The artifact version the viewer opened; 409 when it isn't the current one.
    var version: Int
    /// The plan and delivery the confirmation was about, from the `ArtifactDecisionState` read for it; 409 when they changed.
    var planId: String
    var deliveredAt: Double
    var note: String?
    var answers: [ArtifactDecisionAnswer]
}

/// `GET /artifacts/:id/decision`: the plan this artifact is. `status` is `draft` / `approved` / `dispatched` / `done`;
/// `decidable` only while its delivery waits for the user's decision.
struct ArtifactDecisionState: Codable, Equatable, Sendable {
    var planId: String
    var requestId: String
    var title: String
    var status: String
    var decidable: Bool
    /// When the plan was last delivered (ms); sent back with the decision. Nil before a delivery.
    var deliveredAt: Double?
}

struct ArtifactDecisionResult: Codable, Equatable, Sendable {
    var ok: Bool
    var status: String
}

enum ServerEvent: Decodable, Sendable {
    case state(FleetState)
    /// Part of the state changed (`FleetState.applying`); a whole `state` follows on anything else.
    case statePatch(workspaces: [WorkspacePatch], updatedAt: Double?)
    case messages(paneIds: [String], sessionId: String, messages: [ChatMessage])
    case feed(FeedPost)
    case plan(ProjectPlan)
    case meetings([Meeting])
    case alignment(Alignment)
    case workspaceAgent(WorkspaceAgentState)
    /// The Supervisor's status or state changed (`SupervisorEvent`, Supervisor.swift); its chat comes on `messages`.
    case supervisor(agent: WorkspaceAgentState, state: SupervisorState)
    /// Prod watch's sources or anomalies changed (`ProdWatchEvent`, ProdWatch.swift): replaces `AppStore.prodWatchState` whole.
    case prodwatch(ProdWatchState)
    /// `items` is the visible list; `snoozed` the Workspace's snoozed cards (nil from a server without snooze);
    /// `cleared` the cards the server took off by itself, newest first (nil from a server without it); `recovering` the
    /// cards an agent is fixing (nil from a server without it).
    case attention(workspaceId: String, items: [AttentionItem], snoozed: [AttentionItem]?, cleared: [AttentionCleared]?, recovering: [AttentionItem]?)
    case request(RequestRecord)
    /// A playbook change was recorded (`workspaceId` nil for the global playbook): the open Playbook sheet re-reads it.
    case playbook(workspaceId: String?)
    /// An artifact was published or republished: upsert it by id.
    case artifact(Artifact)
    /// One Workspace's standup was regenerated: it replaces that Workspace's card on the Overview page (empty: no card).
    case standups(workspaceId: String, standups: [Standup])
    /// The Overview's Slack summary changed (a refresh started or finished): it replaces the card's summary whole.
    case slackSummary(SlackSummary)
    /// The Overview's Action items (Granola, Wispr) changed: it replaces the card's summary whole.
    case actionItems(ActionItemsSummary)
    /// A Needs-you card appeared for the first time: the Mac posts a notification (`Notifications.swift`).
    case notify(AttentionNotification)
    /// Every idea, whole, after any of them changed (`Ideas.swift`; `GET /api/ideas` gives the same list on connect).
    case ideas([Idea])
    /// One agent's MCP servers or skills changed (`Capabilities.swift`, docs/API.md "Agent tools"): replace that agent's whole.
    case capabilities(AgentCapabilities)
    /// The load guard's reading changed (`SystemLoad.swift`): replaces `AppStore.systemLoad` whole.
    case load(SystemLoad)
    /// The Skills registry changed (`Skills.swift`, docs/API.md "Skills"): it replaces `AppStore.skillsOverview` whole.
    case skills(SkillsOverview)
    /// The server is updating itself, or about to exit and come back (`ServerLifecycle`, Updates.swift).
    case serverLifecycle(ServerLifecycle)
    /// Any type this build doesn't know (the PA's events, `playbook` until the app reloads on it, future ones). Ignored.
    case unknown(String)

    private enum Keys: String, CodingKey { case type, state, workspaces, updatedAt, paneIds, sessionId, messages, post, plan, meetings, alignment, agent, workspaceId, items, snoozed, cleared, recovering, request, artifact, standups, notification, ideas, summary, load, skills, phase, step }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "state": self = .state(try c.decode(FleetState.self, forKey: .state))
        case "state-patch":
            self = .statePatch(workspaces: try c.decode([WorkspacePatch].self, forKey: .workspaces),
                               updatedAt: try c.decodeIfPresent(Double.self, forKey: .updatedAt))
        case "messages":
            self = .messages(
                paneIds: try c.decodeIfPresent([String].self, forKey: .paneIds) ?? [],
                sessionId: try c.decodeIfPresent(String.self, forKey: .sessionId) ?? "",
                messages: DecodeIssues.list(c, .messages)
            )
        case "feed": self = .feed(try c.decode(FeedPost.self, forKey: .post))
        case "plan": self = .plan(try c.decode(ProjectPlan.self, forKey: .plan))
        case "meetings": self = .meetings(DecodeIssues.list(c, .meetings))
        case "alignment": self = .alignment(try c.decode(Alignment.self, forKey: .alignment))
        case "workspace-agent": self = .workspaceAgent(try c.decode(WorkspaceAgentState.self, forKey: .agent))
        case "supervisor": self = .supervisor(agent: try c.decode(WorkspaceAgentState.self, forKey: .agent), state: try c.decode(SupervisorState.self, forKey: .state))
        case "prodwatch": self = .prodwatch(try c.decode(ProdWatchState.self, forKey: .state))
        case "attention":
            self = .attention(workspaceId: try c.decode(String.self, forKey: .workspaceId), items: DecodeIssues.list(c, .items),
                              snoozed: c.contains(.snoozed) ? DecodeIssues.list(c, .snoozed) : nil,
                              cleared: c.contains(.cleared) ? DecodeIssues.list(c, .cleared) : nil,
                              recovering: c.contains(.recovering) ? DecodeIssues.list(c, .recovering) : nil)
        case "request": self = .request(try c.decode(RequestRecord.self, forKey: .request))
        case "playbook": self = .playbook(workspaceId: try c.decodeIfPresent(String.self, forKey: .workspaceId))
        case "artifact": self = .artifact(try c.decode(Artifact.self, forKey: .artifact))
        case "standups":
            self = .standups(workspaceId: try c.decode(String.self, forKey: .workspaceId), standups: DecodeIssues.list(c, .standups))
        case "slack-summary": self = .slackSummary(try c.decode(SlackSummary.self, forKey: .summary))
        case "action-items": self = .actionItems(try c.decode(ActionItemsSummary.self, forKey: .summary))
        case "notify": self = .notify(try c.decode(AttentionNotification.self, forKey: .notification))
        case "ideas": self = .ideas(DecodeIssues.list(c, .ideas))
        case "capabilities": self = .capabilities(try c.decode(AgentCapabilities.self, forKey: .agent))
        case "load": self = .load(try c.decode(SystemLoad.self, forKey: .load))
        case "skills": self = .skills(try c.decode(SkillsOverview.self, forKey: .skills))
        case "server-lifecycle":
            self = .serverLifecycle(ServerLifecycle(phase: try c.decode(String.self, forKey: .phase), step: try c.decodeIfPresent(String.self, forKey: .step)))
        default: self = .unknown(type)
        }
    }
}

extension String {
    /// A Session name without the "☁︎ " the server puts on a cloud Session's tab (`cloud/session.ts`); the runner mark draws it.
    var withoutCloudMark: String {
        guard hasPrefix("☁︎") else { return self }
        let rest = dropFirst("☁︎".count).trimmingCharacters(in: .whitespaces)
        return rest.isEmpty ? self : rest
    }
}
