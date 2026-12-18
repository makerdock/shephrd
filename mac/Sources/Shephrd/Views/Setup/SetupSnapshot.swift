import AppKit
import SwiftUI

/// `--render-setup <dir> [--live]`: the server setup screen off screen (the whole `RootView`, so the gate is what shows
/// it) in each state, from fixtures; `--live` renders the server at `SHEPHRD_URL` from its own `GET /api/setup`. Then
/// exits. Reads only, never shows a window; preferences and connections are scratch ones.
@MainActor
enum SetupSnapshot {
    private static func tool(_ id: String, _ name: String, _ kind: String, _ edit: (inout SetupTool) -> Void = { _ in }) -> SetupTool {
        var t = SetupTool(id: id, name: name, kind: kind, installed: false, version: nil, signedIn: false, account: nil, ready: false,
                          canStart: true, phase: nil, login: nil, error: nil)
        edit(&t)
        return t
    }

    private static func done(_ account: String) -> (inout SetupTool) -> Void {
        { $0.installed = true; $0.signedIn = true; $0.account = account; $0.ready = true }
    }

    private static func fixture(gh: (inout SetupTool) -> Void = { _ in }, codex: (inout SetupTool) -> Void = { _ in },
                                claude: (inout SetupTool) -> Void = { _ in }, nomac: (inout SetupTool) -> Void = { _ in }) -> SetupStatus {
        let tools = [tool("gh", "GitHub CLI", "github", gh), tool("codex", "Codex", "harness", codex), tool("claude", "Claude Code", "harness", claude),
                     tool("devin", "Devin", "harness") { $0.canStart = false }, tool("nomac", "NoMac", "extra", nomac)]
        return SetupStatus(ready: tools[0].ready && tools[1...2].contains(where: \.ready), tools: tools)
    }

    private static func box(_ edit: (inout InstaboxStatus) -> Void = { _ in }) -> InstaboxStatus {
        var s = InstaboxStatus(cli: "missing", installing: false, account: nil, login: nil, github: .init(set: false, name: "GH_TOKEN"),
                               claude: .init(set: false, name: "CLAUDE_CODE_OAUTH_TOKEN"), ready: false, enabled: false, maxBoxes: 4,
                               dailyUsd: 5, boxes: nil, error: nil)
        edit(&s)
        return s
    }

    static func renderAndExit(to dir: String, live: Bool) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        if live {
            guard let data = try? Data(contentsOf: APIClient.defaultBaseURL.appendingPathComponent("setup")),
                  let s = try? JSONDecoder().decode(SetupStatus.self, from: data) else {
                print("couldn't read GET /api/setup")
                exit(1)
            }
            draw(s, box(), to: url.appendingPathComponent("setup-live.png"), live: true)
            exit(0)
        }
        let ghCode = SetupLogin(url: "https://github.com/login/device", code: "6479-6142", paste: false)
        draw(nil, nil, to: url.appendingPathComponent("0-checking.png"))
        draw(fixture(), box(), to: url.appendingPathComponent("1-nothing-installed.png"))
        draw(fixture(gh: { $0.phase = "installing" }), box(), to: url.appendingPathComponent("2-installing.png"))
        draw(fixture(gh: { $0.installed = true; $0.phase = "signing-in"; $0.login = ghCode }), box(), to: url.appendingPathComponent("3-github-code.png"))
        draw(fixture(gh: done("octocat"), codex: { $0.error = "Installing @openai/codex failed: network timeout at registry.npmjs.org" },
                     claude: { $0.installed = true; $0.phase = "signing-in"; $0.login = SetupLogin(url: "https://claude.ai/oauth/authorize", code: nil, paste: true) }),
             box(), to: url.appendingPathComponent("4-claude-code-and-error.png"))
        draw(fixture(gh: done("octocat"), codex: done("ChatGPT"), nomac: done("Personal")),
             box { $0.cli = "ok"; $0.account = .init(login: "you@example.com", plan: "pro") }, to: url.appendingPathComponent("5-ready.png"))
        draw(fixture(gh: done("octocat"), codex: done("ChatGPT"), nomac: done("Personal")),
             box { $0.cli = "ok"; $0.account = .init(login: "you@example.com", plan: "pro") }, to: url.appendingPathComponent("6-continue.png"), entered: true)
        // First run's last step: the app itself, with no Workspace yet (`EmptyFleetView`).
        draw(fixture(gh: done("octocat"), codex: done("ChatGPT")), box(), to: url.appendingPathComponent("7-first-repo.png"), opened: true)
        exit(0)
    }

    private static func draw(_ status: SetupStatus?, _ instabox: InstaboxStatus?, to file: URL, live: Bool = false, entered: Bool = false,
                             opened: Bool = false) {
        let suite = "dev.shephrd.render-setup"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        defer { defaults.removePersistentDomain(forName: suite) }
        let connections = ConnectionStore(defaults: defaults, vault: MemoryVault())
        let remote = ServerConnection(id: "fixture-remote", name: "example-host", baseURL: URL(string: "https://100.64.0.9:4849")!, fingerprint: nil)
        _ = connections.add(remote, token: "fixture")
        let store = AppStore(demo: false, connections: connections, prefs: defaults, serverId: remote.id)
        store.connection = .online
        store.state = FleetState(herdrConnected: true)
        // Blocked first, so a ready status is drawn as the user gets there: on the screen, with Continue on.
        if let status, !live { store.apply(setup: fixture()); store.apply(setup: status) } else if let status { store.apply(setup: status) }
        if opened { store.finishSetup() }
        let size = NSSize(width: 1280, height: 800)
        let view = RootView(setupInstabox: instabox, setupEntered: entered)
            .environment(store)
            .environment(LayoutPrefs(defaults: defaults))
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, RenderAppearance.scheme)
            .frame(width: size.width, height: size.height)
        let host = NSHostingView(rootView: view)
        host.appearance = RenderAppearance.ns
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = RenderAppearance.ns
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
        try? png.write(to: file)
        print(file.path)
    }
}
