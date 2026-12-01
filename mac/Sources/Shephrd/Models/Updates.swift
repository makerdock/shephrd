import Foundation

// Swift mirrors of packages/shared/src/update.ts (docs/API.md "Updates").

struct UpdateChange: Codable, Hashable, Sendable {
    var commit: String
    var subject: String
}

struct UpdateTarget: Codable, Hashable, Sendable {
    var commit: String?
    /// `current`, `available`, `custom` (has work that isn't in main) or `unknown`.
    var state: String
    var changes: [UpdateChange] = []
    var behind: Int
    var canApply: Bool
    var blocked: String?

    /// The one line Settings shows. `blocked` is shown beside it.
    var summary: String {
        switch state {
        case "current": return canApply ? "Updated on disk. Restart to use it." : "Up to date"
        case "available": return "\(behind) \(behind == 1 ? "change" : "changes") behind main"
        case "custom": return "A branch build: it has work that isn't in main, so it isn't updated"
        default: return "Built from a commit this server doesn't know"
        }
    }

    var short: String? { commit.map { String($0.prefix(7)) + ($0.hasSuffix("-dirty") ? " (edited)" : "") } }
}

struct UpdateStatus: Codable, Hashable, Sendable {
    struct Running: Codable, Hashable, Sendable {
        /// `server` or `app`.
        var target: String
        var step: String
    }

    struct Build: Codable, Hashable, Sendable {
        var commit: String
        var path: String
    }

    var server: UpdateTarget
    var app: UpdateTarget?
    var latest: UpdateChange?
    var checkedAt: Double?
    var running: Running?
    /// A built app on this Mac, ready to install.
    var build: Build?
    var error: String?
}
