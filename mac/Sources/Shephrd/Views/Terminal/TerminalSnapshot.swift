import AppKit
import SwiftUI

/// `--render-terminal <dir>`: a Workspace's tab strip with a Terminal tab and its page, off screen from fixtures (no server, no shell), then exits.
/// 1-session (pwd, ls, cd, git status), 2-running (a `sleep 100` waiting for ⌃C), 3-stopped, 4-worst-case (a long line,
/// binary junk, CJK and 5,000 lines), 5-no-token (the error a missing or wrong token shows), 6-shell-ended.
@MainActor
enum TerminalSnapshot {
    private static let home = "/Users/dev"

    private static let session = """
    ~ $ pwd
    /Users/dev
    ~ $ cd work/shephrd
    ~/work/shephrd $ ls
    CLAUDE.md  CONTEXT.md  README.md  docs  mac  mobile  packages  server
    ~/work/shephrd $ git status
    On branch main
    Your branch is up to date with 'origin/main'.

    nothing to commit, working tree clean
    ~/work/shephrd $ tail -n 3 ~/.shephrd/server.log
    [shephrd] listening on http://localhost:4848
    [stats] chat polls 41, screen reads 3, fallbacks 0
    [http] POST /api/terminals/9f2c41/run ok in 3 ms

    """

    private static func worst() -> String {
        var s = "~ $ cat huge.min.js\n" + String(repeating: "var a=function(){return 1};", count: 4000) + "\n"
        s += "~ $ head -c 64 /dev/urandom\n\u{FFFD}\u{FFFD}k\u{FFFD}\u{FFFD}\u{FFFD}Q\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}8\u{FFFD}\u{FFFD}\n"
        s += "~ $ echo 日本語のファイル名 🚀 …\n日本語のファイル名 🚀 …\n~ $ seq 1 5000\n"
        for i in 1...5000 { s += "\(i)\n" }
        return s
    }

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let cwd = home + "/work/shephrd"
        // The demo store's first Workspace gets the Terminal tab; the strip draws it next to its Projects.
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        guard let ws = store.selectedWorkspace else { exit(1) }
        store.terminalOrder[ws.id] = ["t1", "t2"]
        store.terminalSessions["t2"] = TerminalSession(cwd: home, home: home, output: "~ $ htop\n")
        func shot(_ name: String, _ session: TerminalSession) {
            store.terminalSessions["t1"] = session
            store.select(tab: .terminal("t1"))
            draw(name, out, store, session)
        }
        shot("1-session", TerminalSession(cwd: cwd, home: home, output: session))
        shot("2-running", TerminalSession(cwd: cwd, home: home, output: session + "~/work/shephrd $ sleep 100\n", running: true, input: ""))
        let stopped = TerminalSession(cwd: cwd, home: home, output: session + "~/work/shephrd $ sleep 100\n", input: "git log --oneline -5")
        stopped.apply(.state(running: false, cwd: cwd, exit: 130, command: nil))
        shot("3-stopped", stopped)
        shot("4-worst-case", TerminalSession(cwd: cwd, home: home, output: worst()))
        shot("5-no-token", TerminalSession(preview: .failed("This server didn't accept the app's token. Pair this Mac with it again."), cwd: "", home: "", output: ""))
        shot("6-shell-ended", TerminalSession(preview: .closed("Shell exited (code 0)"), cwd: cwd, home: home, output: session + "~/work/shephrd $ exit\n"))
        drawSheet("7-instabox-session-sheet", out, store, ws)
        exit(0)
    }

    /// The sheet the + menu's "Instabox Session…" opens (an NSMenu itself can't be drawn off screen).
    private static func drawSheet(_ name: String, _ out: URL, _ store: AppStore, _ ws: Workspace) {
        let host = NSHostingView(rootView: NewProjectSheet(workspace: ws, kind: .instabox).environment(store).environment(\.renderingSnapshot, true).environment(\.colorScheme, ChatRenderAppearance.scheme).background(Theme.canvas))
        host.appearance = ChatRenderAppearance.ns
        host.frame = NSRect(x: 0, y: 0, width: 420, height: host.fittingSize.height)
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        try? rep.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent("\(name).png"))
        print(name)
    }

    private static func draw(_ name: String, _ out: URL, _ store: AppStore, _ session: TerminalSession) {
        let page = VStack(spacing: 0) { TabStripView().environment(store); TerminalScreen(session: session) }
        let host = NSHostingView(rootView: page.environment(\.renderingSnapshot, true).environment(\.colorScheme, ChatRenderAppearance.scheme))
        host.appearance = ChatRenderAppearance.ns
        host.frame = NSRect(x: 0, y: 0, width: 1700, height: 500)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        // The text view lays out lazily: one pass of the run loop lets it finish before the picture is taken.
        RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        try? rep.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent("\(name).png"))
        print(name)
    }
}
