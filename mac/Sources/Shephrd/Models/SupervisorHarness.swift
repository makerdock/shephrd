import Foundation

// Swift mirrors of `SupervisorHarnessStatus` / `SupervisorHarnessUpdate` in packages/shared/src/shephrd.ts: the harness
// and model the Supervisor runs on (`GET`/`PUT /api/supervisor/harness`). Lenient on purpose: every field is optional or
// a plain string, so a server that adds a harness (or an older one that sends less) never fails the whole screen.

/// `GET /api/supervisor/harness`. Default Claude Code on claude-fable-5-2; eve is not offered for the Supervisor.
struct SupervisorHarnessStatus: Codable, Hashable, Sendable {
    /// `sdk` exactly when the harness is claude; Codex and Devin run on `acpx`.
    var driver: String?
    var harness: String?
    /// The model in effect; nil on acpx = the harness's own default.
    var model: String?
    /// What `model` falls back to when cleared, when the server says.
    var defaultModel: String?

    init(driver: String? = nil, harness: String? = nil, model: String? = nil, defaultModel: String? = nil) {
        self.driver = driver
        self.harness = harness
        self.model = model
        self.defaultModel = defaultModel
    }

    /// The harnesses the Supervisor can run on, in the order the picker lists them. eve is deliberately absent.
    static let harnesses: [(id: String, title: String)] = [("claude", "Claude Code"), ("codex", "Codex"), ("devin", "Devin")]

    /// "Claude Code", "Codex", "Devin"; an id this app doesn't know shows as is, and a missing one as "Claude Code" (the default).
    var harnessName: String {
        let id = (harness ?? "claude")
        return Self.harnesses.first { $0.id == id }?.title ?? id
    }

    /// The model on screen, never empty: the override, else the server's default, else "<harness>'s default".
    func runningModel() -> String {
        if let m = model, !m.isEmpty { return m }
        if let d = defaultModel, !d.isEmpty { return d }
        return "\(harnessName)'s default"
    }

    /// The driver that goes with a harness: the SDK for Claude, acpx for the rest.
    static func driver(for harness: String) -> String { harness == "claude" ? "sdk" : "acpx" }
}

/// `PUT /api/supervisor/harness`: each field `.keep` (key omitted), `.clear` (JSON null = the default) or `.set(value)`.
struct SupervisorHarnessUpdate: Encodable, Sendable {
    enum Field: Sendable, Equatable {
        case keep, clear, set(String)
    }

    var driver: Field = .keep
    var harness: Field = .keep
    var model: Field = .keep

    enum CodingKeys: String, CodingKey { case driver, harness, model }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        for (field, key) in [(driver, CodingKeys.driver), (harness, .harness), (model, .model)] {
            switch field {
            case .keep: break
            case .clear: try c.encodeNil(forKey: key)
            case .set(let v): try c.encode(v, forKey: key)
            }
        }
    }

    /// A harness switch: the driver follows, and the model goes back to the default (an id from one harness means nothing
    /// to another).
    static func switching(to harness: String) -> SupervisorHarnessUpdate {
        SupervisorHarnessUpdate(driver: .set(SupervisorHarnessStatus.driver(for: harness)), harness: .set(harness), model: .clear)
    }

    /// A model pick on the current harness; empty = back to the default.
    static func model(_ id: String) -> SupervisorHarnessUpdate {
        let want = id.trimmingCharacters(in: .whitespaces)
        return SupervisorHarnessUpdate(model: want.isEmpty ? .clear : .set(want))
    }
}

/// What Settings knows about the Supervisor's harness: not asked yet, answered, or the server has no such route.
enum SupervisorHarnessAvailability: Equatable, Sendable {
    case loading
    case available
    /// 404/405: a server from before the Supervisor owned its harness. The control says so instead of failing.
    case unsupported
}

/// The one copy of the Supervisor's harness status that Settings shows. A failed read (offline) keeps what was shown and
/// records `readError`; it never invents a status.
@MainActor @Observable
final class SupervisorHarnessStore {
    private(set) var status: SupervisorHarnessStatus?
    private(set) var availability: SupervisorHarnessAvailability = .loading
    private(set) var readError: String?

    init(status: SupervisorHarnessStatus? = nil, availability: SupervisorHarnessAvailability? = nil, readError: String? = nil) {
        self.status = status
        self.availability = availability ?? (status == nil ? .loading : .available)
        self.readError = readError
    }

    func apply(_ next: SupervisorHarnessStatus) { status = next; availability = .available; readError = nil }
    func show(_ next: SupervisorHarnessStatus) { status = next }

    /// Read again. `fetch` is `api.supervisorHarness`.
    func refresh(_ fetch: () async throws -> SupervisorHarnessStatus) async {
        do {
            apply(try await fetch())
        } catch let APIClient.APIError.http(code, _) where code == 404 || code == 405 {
            status = nil
            availability = .unsupported
            readError = nil
        } catch {
            readError = AddWorkspaceSheet.message(error)
        }
    }
}

/// A model id for a narrow row: long ids keep their start and end ("claude-opus-5-5-2026…-preview").
func clippedModelName(_ id: String, limit: Int = 30) -> String {
    guard id.count > limit else { return id }
    let head = id.prefix((limit - 1) * 2 / 3), tail = id.suffix(limit - 1 - head.count)
    return "\(head)…\(tail)"
}
