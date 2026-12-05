import Foundation

/// How this Mac runs Shephrd, chosen once in onboarding (`Views/Setup/MacModeView.swift`) and changed in Settings →
/// General. Persisted in UserDefaults (`macMode`).
///
/// - `local`: today's app. "This Mac" (the server on 127.0.0.1:4848, `scripts/install-launchd.sh`) is a connection, and
///   paired remote servers sit next to it in the switcher.
/// - `client`: this Mac only connects to paired servers (a full-scope `shephrd://pair` device, docs/API.md "Device
///   scopes"). "This Mac" is not a connection at all: no store, no request and no event stream ever goes to localhost,
///   the app doesn't update itself through a local server, and nothing asks for a local herdr. The app never starts or
///   stops the local LaunchAgent in either mode: a server already installed here is left alone (Settings says how to
///   remove it).
///
/// Local is only ever chosen explicitly: in onboarding ("Run locally on this Mac"), in Settings (confirmed), or kept from
/// before this setting existed (`initial`).
enum MacMode: String, Codable, Sendable, CaseIterable {
    case local
    case client

    static let key = "macMode"

    /// The LaunchAgent `scripts/install-launchd.sh` writes for the local server.
    static var launchAgentURL: URL {
        FileManager.default.homeDirectoryForCurrentUser.appending(path: "Library/LaunchAgents/dev.shephrd.server.plist")
    }

    static func launchAgentInstalled() -> Bool { FileManager.default.fileExists(atPath: launchAgentURL.path) }

    /// UserDefaults keys only an app that has run before writes: the active server, the paired list, the servers that
    /// passed setup.
    static let legacyKeys = ["activeServerId", "serverConnections", "setupReadyServers"]

    /// The mode to start in. A saved choice wins. An install from before this setting (it has run before, or the local
    /// server's LaunchAgent is installed) stays `local` without being asked, and that is saved so it is decided once.
    /// A fresh install returns nil: onboarding asks.
    static func initial(defaults: UserDefaults, launchAgentInstalled: () -> Bool = MacMode.launchAgentInstalled) -> MacMode? {
        if let raw = defaults.string(forKey: key), let mode = MacMode(rawValue: raw) { return mode }
        let ranBefore = legacyKeys.contains { defaults.object(forKey: $0) != nil }
        guard ranBefore || launchAgentInstalled() else { return nil }
        defaults.set(MacMode.local.rawValue, forKey: key)
        return .local
    }
}
