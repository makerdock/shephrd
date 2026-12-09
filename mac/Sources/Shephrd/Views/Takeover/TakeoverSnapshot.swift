import AppKit
import SwiftUI

/// `--render-takeover <dir>`: the Take over view off screen from fixtures (no server, no terminal), then exits.
/// 1-viewing (view only), 2-in-control (a Claude Code permission prompt, cursor on), 3-held-elsewhere, 4-worst-case (a
/// 400-column line, CJK, emoji, stray escapes, 200 rows, an empty screen), 5-closed (the box was paused), 6-failed.
@MainActor
enum TakeoverSnapshot {
    private static let e = "\u{1B}"
    private static func sgr(_ codes: String, _ text: String) -> String { "\(e)[\(codes)m\(text)\(e)[0m" }

    /// What Claude Code's TUI looks like at a permission prompt, as the server would send it.
    private static var claude: [String] {
        [
            sgr("38;5;209", "╭───────────────────────────────────────────────────────────────────────────────────╮"),
            sgr("38;5;209", "│ ") + sgr("1", "✻ Welcome to Claude Code") + sgr("38;5;209", "                                                          │"),
            sgr("38;5;209", "│ ") + sgr("2", "  /data/work/shephrd") + sgr("38;5;209", "                                                              │"),
            sgr("38;5;209", "╰───────────────────────────────────────────────────────────────────────────────────╯"),
            "",
            sgr("1;36", "●") + " I'll run the server tests before opening the PR.",
            "",
            sgr("1;32", "●") + " " + sgr("1", "Bash") + "(npm test --workspace server)",
            "  " + sgr("2", "⎿  Running…"),
            "",
            sgr("38;5;244", "╭───────────────────────────────────────────────────────────────────────────────────╮"),
            sgr("38;5;244", "│ ") + sgr("1", "Bash command") + sgr("38;5;244", "                                                                      │"),
            sgr("38;5;244", "│   ") + "npm test --workspace server" + sgr("38;5;244", "                                                       │"),
            sgr("38;5;244", "│   ") + sgr("2", "Run the server's test suite") + sgr("38;5;244", "                                                    │"),
            sgr("38;5;244", "│                                                                                   │"),
            sgr("38;5;244", "│ Do you want to proceed?                                                           │"),
            sgr("38;5;244", "│ ") + sgr("1;36", "❯ 1. Yes") + sgr("38;5;244", "                                                                         │"),
            sgr("38;5;244", "│   2. Yes, and don't ask again for npm test commands in /data/work/shephrd         │"),
            sgr("38;5;244", "│   ") + "3. No, and tell Claude what to do differently " + sgr("2", "(esc)") + sgr("38;5;244", "                              │"),
            sgr("38;5;244", "╰───────────────────────────────────────────────────────────────────────────────────╯"),
            sgr("2", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"),
        ]
    }

    private static let cursor = TakeoverCursor(x: 14, y: 16, visible: true)

    private static func worst() -> [String] {
        var rows = [String(repeating: "x", count: 400), "日本語のファイル名 🚀 …  " + "\(e)]0;evil title\u{7}" + "\(e)[2J\(e)[10;10H" + "after-escapes", sgr("1;4;7;38;2;255;0;128;48;5;21", "all the attributes"),
                    "\(e)[31munterminated colour runs to the end of the row", "", ""]
        for i in 1...195 { rows.append("row \(i) " + String(repeating: "·", count: i % 90)) }
        return rows
    }

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        draw("1-viewing", out, TakeoverSession(preview: "p1", lines: claude, cols: 85, cursor: cursor, controlling: false))
        draw("2-in-control", out, TakeoverSession(preview: "p1", lines: claude, cols: 85, cursor: cursor, controlling: true))
        draw("3-held-elsewhere", out, TakeoverSession(preview: "p1", runner: "local", lines: claude, cols: 85, cursor: cursor, controlling: false, heldBy: "other-window",
                                                      notice: "Another window is in control."))
        draw("4-worst-case", out, TakeoverSession(preview: "p1", lines: worst(), cols: 400, cursor: TakeoverCursor(x: 3, y: 2, visible: true), controlling: true), size: NSSize(width: 820, height: 520))
        draw("4b-empty", out, TakeoverSession(preview: "p1", lines: [], cols: 0, cursor: TakeoverCursor(x: 0, y: 0, visible: false), controlling: true))
        draw("5-closed", out, TakeoverSession(preview: "p1", phase: .closed("can't read this terminal: the box is paused"), lines: Array(claude.prefix(9)), cols: 85,
                                              cursor: cursor, controlling: false))
        draw("6-failed", out, TakeoverSession(preview: "p1", phase: .failed("This server has no terminal take-over (it may be older than the app)."), lines: [], cols: 0,
                                              cursor: TakeoverCursor(x: 0, y: 0, visible: false), controlling: false))
        exit(0)
    }

    private static func draw(_ name: String, _ out: URL, _ session: TakeoverSession, size: NSSize = NSSize(width: 820, height: 560)) {
        let view = TakeoverView(session: session) {}.environment(\.renderingSnapshot, true).environment(\.colorScheme, .dark)
            .padding(16).background(Theme.page)
        let host = NSHostingView(rootView: view)
        host.appearance = NSAppearance(named: .darkAqua)
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        try? rep.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent("\(name).png"))
        print(name)
    }
}
