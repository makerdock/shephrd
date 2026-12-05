import Foundation

/// Settings → Keys & secrets (`packages/shared/src/keys.ts`, docs/API.md "Keys & secrets"): every credential the server
/// reads, metadata only. `GET /api/keys` (the Mac) and `GET /api/keys/phone` (the iPhone, read-only, no hints) →
/// `KeysStatus`; `PUT /api/keys/:id` with `KeySetRequest`, `DELETE /api/keys/:id`, `POST /api/keys/:id/revoke` with
/// `KeyRevokeRequest` → the new `KeysStatus`. No value ever comes back. Foundation only: compiled into the phone
/// (`mobile/project.yml`).
struct KeysStatus: Codable, Sendable {
    var keys: [KeyEntry]
    var devices: [LanDevice]
}

struct KeyLocation: Codable, Hashable, Sendable {
    /// `server-env`, `env-file`, `host-env-file`, `app-file`, `cli-login`, `instabox-secret`, `project-env`, `key-file`
    /// (a string, so a newer server's kind still decodes).
    var kind: String
    var label: String
    /// `~`-abbreviated; nil for the server's environment and Instabox.
    var path: String?

    /// "Shephrd env file · ~/.shephrd/.env".
    var display: String { path.map { "\(label) · \($0)" } ?? label }
}

struct KeyActions: Codable, Hashable, Sendable {
    var set: Bool
    var remove: Bool
    var revoke: Bool
}

struct KeyEntry: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var title: String
    var name: String?
    var usedBy: [String]
    /// nil: the server couldn't tell (a CLI that isn't installed or didn't answer).
    var set: Bool?
    /// `…abcd` at most; always nil on the phone.
    var hint: String?
    var location: KeyLocation?
    var sources: [KeyLocation]
    /// ms since 1970.
    var changedAt: Double?
    var breaks: String
    var actions: KeyActions
    var revokeNote: String?
    var note: String?

    var changedDate: Date? { changedAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
    /// A request_secret-saved or indexed env line rather than a catalog key.
    var isFileKey: Bool { id.hasPrefix("file-") }
}

struct KeySetRequest: Codable, Sendable {
    var value: String
}

struct KeyRevokeRequest: Codable, Sendable {
    var confirm: Bool = true
}
