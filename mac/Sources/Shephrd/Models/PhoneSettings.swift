import Foundation

/// The iPhone's Settings page (`packages/shared/src/phone-settings.ts`, docs/API.md "Phone settings"):
/// `GET /api/settings/phone` → `PhoneSettings`, `PUT /api/settings/phone` with a `PhoneSettingsUpdate` → the new
/// `PhoneSettings`. Both are on the phone's LAN allowlist. Secret-free: keys and tokens are only "set / not set", and
/// no endpoint URL, token or Instabox sign-in can be written. Foundation only: compiled into the phone (`mobile/project.yml`).
struct PhoneSettings: Codable, Sendable {
    /// The primary harness per level: what new agents and new Workers start on.
    var agents: HarnessSettings
    /// Every kind `agents` may take, as the server knows them (raw values; an unknown one is skipped by the picker).
    var agentKinds: [String]
    var orchestrator: Orchestrator
    /// Instabox; nil when the server couldn't read it.
    var sandbox: Sandbox?
    /// The Supervisor may write (instruct agents, open Workspaces). nil from an older server = true.
    var supervisorWrites: Bool?

    struct Orchestrator: Codable, Sendable, Equatable {
        /// `claude`, `codex`, `devin` or `eve` (strings, so a newer server's harness still decodes).
        var harness: String
        var driver: String
        var harnesses: [String]
        /// Codex / Devin `--model` or eve's model override; nil = the harness default. Always nil on Claude.
        var model: String?
        var endpoint: Endpoint
        var eve: Eve
    }

    /// Claude's Anthropic-compatible endpoint: only its host, model and whether a token is saved.
    struct Endpoint: Codable, Sendable, Equatable {
        var provider: String
        var model: String?
        var tokenSet: Bool
        var modelPinned: Bool
    }

    struct Eve: Codable, Sendable, Equatable {
        var defaultModel: String
        var provider: String
        var keySet: Bool
    }

    /// Instabox as the phone sees it: no account, sign-in code or Secret name.
    struct Sandbox: Codable, Sendable, Equatable {
        var installed: Bool
        var signedIn: Bool
        var githubSet: Bool
        var claudeSet: Bool
        var ready: Bool
        var enabled: Bool
        var maxBoxes: Int
        var dailyUsd: Double
        var maxBoxesLimit: Int
        var dailyUsdLimit: Double
        var boxes: Int?
        var error: String?
    }

    /// "Claude Code", "Codex", "Devin", "eve"; any other harness capitalized.
    static func harnessName(_ raw: String) -> String {
        switch raw {
        case "claude": return "Claude Code"
        case "codex": return "Codex"
        case "devin": return "Devin"
        case "eve": return "eve (OpenAI-compatible)"
        default: return raw.capitalized
        }
    }
}

/// `PUT /api/settings/phone`: only the fields set are sent. A model field is `.keep` (key omitted), `.clear` (JSON
/// null: the harness default) or `.set(id)`.
struct PhoneSettingsUpdate: Encodable, Sendable {
    enum ModelField: Sendable, Equatable {
        case keep, clear, set(String)
    }

    var orchestratorKind: TabAgentKind?
    var workerKind: TabAgentKind?
    var harness: String?
    var model: ModelField = .keep
    var endpointModel: ModelField = .keep
    var sandboxEnabled: Bool?
    var maxBoxes: Int?
    var dailyUsd: Double?

    private struct Key: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }
        init(_ s: String) { stringValue = s }
        init?(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    func encode(to encoder: Encoder) throws {
        var root = encoder.container(keyedBy: Key.self)
        if orchestratorKind != nil || workerKind != nil {
            var c = root.nestedContainer(keyedBy: Key.self, forKey: Key("agents"))
            try c.encodeIfPresent(orchestratorKind, forKey: Key("orchestrator"))
            try c.encodeIfPresent(workerKind, forKey: Key("worker"))
        }
        if harness != nil || model != .keep || endpointModel != .keep {
            var c = root.nestedContainer(keyedBy: Key.self, forKey: Key("orchestrator"))
            try c.encodeIfPresent(harness, forKey: Key("harness"))
            try Self.encode(model, "model", in: &c)
            try Self.encode(endpointModel, "endpointModel", in: &c)
        }
        if sandboxEnabled != nil || maxBoxes != nil || dailyUsd != nil {
            var c = root.nestedContainer(keyedBy: Key.self, forKey: Key("sandbox"))
            try c.encodeIfPresent(sandboxEnabled, forKey: Key("enabled"))
            try c.encodeIfPresent(maxBoxes, forKey: Key("maxBoxes"))
            try c.encodeIfPresent(dailyUsd, forKey: Key("dailyUsd"))
        }
    }

    private static func encode(_ field: ModelField, _ key: String, in c: inout KeyedEncodingContainer<Key>) throws {
        switch field {
        case .keep: break
        case .clear: try c.encodeNil(forKey: Key(key))
        case let .set(id): try c.encode(id, forKey: Key(key))
        }
    }
}
