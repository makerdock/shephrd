import Foundation

// Swift mirrors of packages/shared/src/instabox.ts: Settings → Instabox (docs/API.md "Instabox"). No token ever comes back.

struct InstaboxStatus: Codable, Hashable, Sendable {
    struct Account: Codable, Hashable, Sendable {
        var login: String
        var plan: String?
    }

    /// A sign-in waiting for the user: open `url`, enter `code`.
    struct Login: Codable, Hashable, Sendable {
        var url: String
        var code: String
    }

    struct Secret: Codable, Hashable, Sendable {
        var set: Bool
        var name: String
    }

    /// `ok` or `missing`: the `instabox` CLI on the server's machine.
    var cli: String
    /// The server is installing the CLI; the sign-in follows by itself.
    var installing: Bool
    var account: Account?
    var login: Login?
    var github: Secret
    var claude: Secret
    /// Signed in with both Secrets: boxes can run.
    var ready: Bool
    /// Every Session the orchestrator starts runs in a box.
    var enabled: Bool
    var maxBoxes: Int
    var dailyUsd: Double
    var boxes: Int?
    var error: String?
}

struct InstaboxSettingsRequest: Codable, Sendable {
    var enabled: Bool?
    var maxBoxes: Int?
    var dailyUsd: Double?
}

struct InstaboxTokenRequest: Codable, Sendable {
    var token: String
}

struct InstaboxTokenResponse: Codable, Sendable {
    var status: InstaboxStatus
    /// GitHub only: the open Workspaces' repos this token can't see.
    var unreachable: [String]
    /// GitHub only: the user, then the orgs the token lists.
    var owners: [String]
}
