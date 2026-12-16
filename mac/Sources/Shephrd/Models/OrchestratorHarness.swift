import Foundation

// Swift mirrors of packages/shared/src/orchestrator-harness.ts: which driver and harness the Workspace agents run
// on (docs/plans/orchestrator-harness.md). The setting applies on each agent's next (re)start, and a switch starts
// a fresh session — conversations don't port across harnesses.

/// `GET /api/orchestrator/harness`.
struct OrchestratorHarnessStatus: Codable, Hashable, Sendable {
    enum Driver: String, Codable, Sendable {
        case sdk
        case acpx
        /// Vercel eve on an OpenAI-compatible model (SubQ by default), run by the server (`eve-agent/`).
        case eve
    }

    enum Harness: String, Codable, Sendable {
        case claude
        case codex
        case devin
        case eve
    }

    /// The driver in effect: the embedded Claude Agent SDK (Claude), acpx driving a harness CLI (Codex, Devin), or eve.
    var driver: Driver
    /// The harness in effect; claude exactly when driver is sdk, eve exactly when driver is eve.
    var harness: Harness
    /// The model override in effect: acpx's `--model`, eve's model id or the Claude SDK's model; nil = the harness's own
    /// default. On the SDK an endpoint model (Settings → General → Workspace agent model) still wins over it.
    var model: String?
    /// What runs while `model` is nil, when the server says (eve's default model). Absent from an older server.
    var defaultModel: String?

    init(driver: Driver, harness: Harness, model: String?, defaultModel: String? = nil) {
        self.driver = driver
        self.harness = harness
        self.model = model
        self.defaultModel = defaultModel
    }

    /// Who runs the Workspace agent, as a person would say it: "Claude Code", "Codex", "Devin" or "eve".
    var harnessName: String {
        switch harness {
        case .claude: return "Claude Code"
        case .codex: return "Codex"
        case .devin: return "Devin"
        case .eve: return "eve"
        }
    }

    /// The model the Workspace agent runs, for display: the override, else what the server says the default is, else
    /// "<harness>'s default" — never an empty string. `endpointModel` is the Claude endpoint's model, which beats the
    /// override on the SDK.
    func runningModel(endpointModel: String? = nil) -> String {
        if driver == .sdk, let e = endpointModel, !e.isEmpty { return e }
        if let m = model, !m.isEmpty { return m }
        if let d = defaultModel, !d.isEmpty { return d }
        return "\(harnessName)'s default"
    }
}

/// One model a harness reports it can run (`GET /api/orchestrator/models`).
struct OrchestratorModelOption: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var name: String?
    var description: String?

    /// "Opus", falling back to the id.
    var title: String { (name?.isEmpty == false ? name : nil) ?? id }
}

/// `GET /api/orchestrator/models`: the harness's own list. Empty when it can't say or no agent is running: the app
/// then shows a text field instead of a menu.
struct OrchestratorModelList: Codable, Hashable, Sendable {
    var driver: OrchestratorHarnessStatus.Driver
    var harness: OrchestratorHarnessStatus.Harness
    var models: [OrchestratorModelOption]
}

/// The one copy of the Workspace agent's harness status that Settings shows. Everything that displays or edits it
/// (General's pickers, the model block) reads this, and it is refetched after every save, when the page appears and when
/// the app comes forward, so a label cannot outlive a change made elsewhere (the phone, a Workspace agent, another
/// window). A failed read keeps what was shown: it never invents a status.
@MainActor @Observable
final class OrchestratorHarnessStore {
    private(set) var status: OrchestratorHarnessStatus?

    init(status: OrchestratorHarnessStatus? = nil) { self.status = status }

    /// What a save answered: the server's stored object, taken as is.
    func apply(_ next: OrchestratorHarnessStatus) { status = next }

    /// An optimistic edit, replaced by the save's answer (`apply`) or put back by the caller when the save fails.
    func show(_ next: OrchestratorHarnessStatus) { status = next }

    /// Read again. `fetch` is `api.orchestratorHarness`.
    func refresh(_ fetch: () async throws -> OrchestratorHarnessStatus) async {
        if let next = try? await fetch(), next != status { status = next }
    }
}

/// `PUT /api/orchestrator/harness`: each field `.keep` (key omitted), `.clear` (JSON null) or `.set(value)`.
struct OrchestratorHarnessUpdate: Encodable, Sendable {
    enum DriverField: Sendable {
        case keep, clear, set(OrchestratorHarnessStatus.Driver)
    }

    enum HarnessField: Sendable {
        case keep, clear, set(OrchestratorHarnessStatus.Harness)
    }

    enum ModelField: Sendable {
        case keep, clear, set(String)
    }

    var driver: DriverField = .keep
    var harness: HarnessField = .keep
    var model: ModelField = .keep

    enum CodingKeys: String, CodingKey { case driver, harness, model }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch driver {
        case .keep: break
        case .clear: try c.encodeNil(forKey: .driver)
        case .set(let v): try c.encode(v, forKey: .driver)
        }
        switch harness {
        case .keep: break
        case .clear: try c.encodeNil(forKey: .harness)
        case .set(let v): try c.encode(v, forKey: .harness)
        }
        switch model {
        case .keep: break
        case .clear: try c.encodeNil(forKey: .model)
        case .set(let v): try c.encode(v, forKey: .model)
        }
    }
}
