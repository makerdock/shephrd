import AppKit
import SwiftUI

/// `--render-queued <dir>`: the chat's "Working… · N queued" row off screen (a never-shown window), decoded from JSON
/// shaped like the server's `workspace-agent` state. Nothing on screen, no server.
/// - `queued-before.png`: the count only, as it was (no list to open).
/// - `queued-collapsed.png`: now, "· 3 queued ›" with a chevron.
/// - `queued-open.png`: the list open: a number, the sender and a one-line preview per row.
/// - `queued-joined.png`: on eve, your second message joined the running turn ("In this turn"), a report waits behind it.
/// - `queued-worst.png`: 60 queued (the server lists 50), a 400-character message, a multi-line report, no spaces,
///   Arabic and emoji, an empty text; the list is capped at six rows and scrolls.
@MainActor
enum QueuedInputsSnapshot {
    static func state(_ queue: [(String, String)]?, queued: Int, joined: Set<Int> = []) -> WorkspaceAgentState {
        let items = queue.map { q in
            q.enumerated().map { i, e in item(i, e, joined: joined.contains(i)) }.joined(separator: ",")
        }
        let json = #"{"workspaceId":"w1","harness":"claude","sessionId":"s","status":"working","approval":null,"queued":\#(queued),"queue":\#(items.map { "[\($0)]" } ?? "null"),"error":null,"lastActivityAt":1}"#
        do { return try JSONDecoder().decode(WorkspaceAgentState.self, from: Data(json.utf8)) } catch {
            FileHandle.standardError.write(Data("render-queued: fixture didn't decode: \(error)\n".utf8)); exit(1)
        }
    }

    private static func item(_ i: Int, _ e: (String, String), joined: Bool) -> String {
        let tail = joined ? #","joined":true}"# : "}"
        return #"{"id":"q\#(i)","kind":"\#(e.0)","text":\#(jsonString(e.1)),"at":1"# + tail
    }

    static func jsonString(_ s: String) -> String {
        (try? String(data: JSONEncoder().encode(s), encoding: .utf8)) ?? "\"\""
    }

    static let three: [(String, String)] = [
        ("message", "Also check the iPhone app for the same indicator"),
        ("report", "Session \"Share links staging\" (wA:share) finished its turn. Its last message: Wave 3 merged."),
        ("reminder", "Standup in 10 minutes"),
    ]

    static let steered: [(String, String)] = [
        ("message", "Run the tests again on the merged branch"),
        ("message", "Only the server ones, the Mac build is still running and takes a while, so leave that one alone"),
        ("report", "Session \"Share links staging\" (wA:share) finished its turn. Its last message: Wave 3 merged."),
    ]

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        var ok = true
        func row(_ s: WorkspaceAgentState, open: Bool) -> some View {
            AgentActivityRow(workspaceId: "w1", state: s, open: open).padding(20).background(Theme.surface)
        }
        ok = write(row(state(nil, queued: 3), open: false), store: store, to: out.appendingPathComponent("queued-before.png")) && ok
        ok = write(row(state(three, queued: 3), open: false), store: store, to: out.appendingPathComponent("queued-collapsed.png")) && ok
        ok = write(row(state(three, queued: 3), open: true), store: store, to: out.appendingPathComponent("queued-open.png")) && ok
        ok = write(row(state(steered, queued: 3, joined: [1]), open: true), store: store, to: out.appendingPathComponent("queued-joined.png")) && ok

        var worst: [(String, String)] = [
            ("message", String(repeating: "Please keep going and also fix the long thing. ", count: 9)),
            ("report", "Session \"Share links staging\" finished its turn.\nIts last message: Wave 3 merged; revoke button queued for wave 4.\nThird line."),
            ("supervisor", "https://example.com/a/very/long/unbroken/path/that/never/ends/and/has/no/spaces/at/all/in/it/anywhere?x=1&y=2&z=3"),
            ("message", "مرحبا، هل يمكنك تشغيل الاختبارات مرة أخرى بعد الدمج؟ 🚀🚀"),
            ("prodwatch", ""),
            ("reminder", "Standup"),
        ]
        for i in 0..<44 { worst.append(("report", "Session \(i) finished its turn")) }
        ok = write(row(state(worst, queued: 60), open: true), store: store, to: out.appendingPathComponent("queued-worst.png")) && ok
        exit(ok ? 0 : 1)
    }

    private static func write<V: View>(_ view: V, store: AppStore, to file: URL) -> Bool {
        let width: CGFloat = 640
        let root = view.frame(width: width, alignment: .topLeading)
            .environment(store).environment(\.renderingSnapshot, true).environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: root)
        host.appearance = NSAppearance(named: .darkAqua)
        host.frame = NSRect(origin: .zero, size: NSSize(width: width, height: max(host.fittingSize.height, 1)))
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        host.frame.size.height = host.fittingSize.height
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return false }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(host.bounds.width))×\(Int(host.bounds.height)) pt")
        return true
    }
}
