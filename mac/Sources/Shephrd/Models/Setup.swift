import Foundation

// Swift mirrors of packages/shared/src/setup.ts: what the server's machine has (docs/API.md "Server setup"). Never a token.

struct SetupLogin: Codable, Hashable, Sendable {
    var url: String
    var code: String?
    /// The page shows a code to paste back here, instead of taking `code`.
    var paste: Bool
}

struct SetupTool: Codable, Hashable, Sendable, Identifiable {
    /// `gh`, `claude`, `codex`, `opencode`, `devin`, `nomac`, `paron`; a string, so a newer server's tool still decodes.
    var id: String
    var name: String
    /// `github`, `harness` or `extra`.
    var kind: String
    var installed: Bool
    var version: String?
    /// Nil: couldn't be checked, which never locks the app.
    var signedIn: Bool?
    var account: String?
    var ready: Bool
    var canStart: Bool
    /// `installing` or `signing-in`.
    var phase: String?
    var login: SetupLogin?
    var error: String?
}

struct SetupStatus: Codable, Hashable, Sendable {
    var ready: Bool
    var tools: [SetupTool]
}

struct SetupCodeRequest: Codable, Sendable { var code: String }

extension SetupTool {
    /// Worth a row: Shephrd can install it, or it is already there.
    var isListed: Bool { canStart || installed }

    /// The button's label; nil when there is nothing to press.
    var actionTitle: String? {
        guard canStart, phase == nil, signedIn != true, !(installed && ready) else { return nil }
        if error != nil { return "Try again" }
        return installed ? "Sign in" : "Install"
    }

    var detail: String {
        switch phase {
        case "installing": return "Installing on the server…"
        case "signing-in": return login == nil ? "Starting the sign-in…" : "Waiting for you to sign in…"
        default: break
        }
        if ready {
            if let account { return account }
            return signedIn == nil ? "Installed. The sign-in couldn't be checked." : "Ready"
        }
        if installed { return canStart ? "Installed, not signed in" : "Not signed in. Run \(id) auth login on the server." }
        switch id {
        case "gh": return "Clones repos, pushes branches and opens pull requests."
        case "codex": return "OpenAI's agent, on your ChatGPT plan."
        case "claude": return "Anthropic's agent, on your Claude plan."
        case "nomac": return "Cloud Macs, so agents can build and run iOS and Mac apps."
        case "paron": return "Builds iPhone apps, on a Mac or in an Instabox box."
        default: return "Not installed"
        }
    }
}

extension SetupStatus {
    var listed: [SetupTool] { tools.filter(\.isListed) }
    func listed(_ kind: String) -> [SetupTool] { listed.filter { $0.kind == kind } }
    private func has(_ kind: String) -> Bool { tools.contains { $0.kind == kind && $0.ready } }

    /// What still keeps the app closed, as the footer says it.
    var missing: String? {
        switch (has("github"), has("harness")) {
        case (true, true): return nil
        case (true, false): return "Set up a coding agent to continue."
        case (false, true): return "Set up GitHub to continue."
        case (false, false): return "Set up GitHub and a coding agent to continue."
        }
    }

    /// The one tool whose button is the bright one: the next required step.
    var next: String? {
        if !has("github") { return tools.first { $0.kind == "github" && $0.actionTitle != nil }?.id }
        if !has("harness") { return tools.first { $0.kind == "harness" && $0.actionTitle != nil }?.id }
        return nil
    }

    var isBusy: Bool { tools.contains { $0.phase != nil } }
}
