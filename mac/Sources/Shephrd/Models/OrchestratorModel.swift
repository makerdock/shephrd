import Foundation

// Swift mirrors of packages/shared/src/orchestrator-model.ts: which Anthropic-compatible endpoint the Workspace
// agents run on (docs/API.md "Orchestrator model"). The token goes to the server once and never comes back.

/// `GET /api/orchestrator/model`.
struct OrchestratorModelStatus: Codable, Hashable, Sendable {
    struct EnvOverrides: Codable, Hashable, Sendable {
        var baseUrl: Bool
        var model: Bool
        var token: Bool
    }

    /// The endpoint in effect; nil = Anthropic.
    var baseUrl: String?
    /// The model in effect; nil = the Claude default.
    var model: String?
    /// `file`, `env`, `env-file`, or nil when no token is set.
    var tokenSource: String?
    /// Fields the server's environment decides: read-only here.
    var envOverrides: EnvOverrides?
}

/// `PUT /api/orchestrator/model`: each field `.keep` (key omitted), `.clear` (JSON null) or `.set(value)`.
struct OrchestratorModelUpdate: Encodable, Sendable {
    enum Field: Sendable {
        case keep, clear, set(String)
    }

    var baseUrl: Field = .keep
    var model: Field = .keep
    var token: Field = .keep

    enum CodingKeys: String, CodingKey { case baseUrl, model, token }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch baseUrl {
        case .keep: break
        case .clear: try c.encodeNil(forKey: .baseUrl)
        case .set(let v): try c.encode(v, forKey: .baseUrl)
        }
        switch model {
        case .keep: break
        case .clear: try c.encodeNil(forKey: .model)
        case .set(let v): try c.encode(v, forKey: .model)
        }
        switch token {
        case .keep: break
        case .clear: try c.encodeNil(forKey: .token)
        case .set(let v): try c.encode(v, forKey: .token)
        }
    }
}
