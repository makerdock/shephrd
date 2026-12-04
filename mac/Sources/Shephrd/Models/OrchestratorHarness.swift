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
    /// The `--model` override in effect; nil = the harness's own default.
    var model: String?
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
