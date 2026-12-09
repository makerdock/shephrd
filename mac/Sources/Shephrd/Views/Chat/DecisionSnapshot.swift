import AppKit
import SwiftUI

/// `--render-decisions <dir>`: a decision's buttons under its chat message, off screen with `ImageRenderer`, then exits.
/// No window, no server (its own fixtures). Renders:
/// - `decisions-open.png`: the Workspace agent asks to decide; the recommended choice first, filled, its reason under it.
/// - `decisions-picked.png`: after a pick: the buttons collapse to the choice, and the reply follows.
/// - `decisions-session.png`: a Session's `report_to_workspace` with choices (a tool-only message: the question shows).
@MainActor
enum DecisionSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        let now = Date().timeIntervalSince1970 * 1000

        let choices = [
            ChatChoice(key: "c1", label: "Merge", reply: "Merge #31", description: "Checks green, 1 approval, no conflicts with main", recommended: true),
            ChatChoice(key: "c2", label: "Wait for review", reply: nil, description: nil),
            ChatChoice(key: "c3", label: "Close it", reply: nil, description: nil),
        ]
        let open = MessageDecision(requestId: "req_m", card: "ask:req_m", question: "Merge #31 (share links)?", choices: choices, chosen: nil, open: true)
        var picked = open
        picked.chosen = "c1"
        picked.open = false
        let ask = ChatMessage(id: "m2", role: .assistant, text: """
        **#31 share links** is ready: checks are green, one approval, and it rebases cleanly on main. \
        The only open comment was a nit, already fixed.

        Merge it now?
        """, ts: now - 60_000)
        let thread: (MessageDecision, Bool) -> [ChatMessage] = { d, replied in
            var m = ask
            m.decision = d
            var out = [ChatMessage(id: "m1", role: .user, text: "How is the share links PR doing?", ts: now - 120_000), m]
            if replied { out.append(ChatMessage(id: "m3", role: .user, text: d.reply(choices[0]), ts: now - 30_000)) }
            return out
        }

        var ok = write(Column { TranscriptView(messages: thread(open, false)) }, store: store, to: url.appendingPathComponent("decisions-open.png"))
        ok = write(Column { TranscriptView(messages: thread(picked, true)) }, store: store, to: url.appendingPathComponent("decisions-picked.png")) && ok

        let session = MessageDecision(requestId: "req_s", card: "ask:req_s", question: "Where should Session drafts persist?", choices: [
            ChatChoice(key: "c1", label: "SQLite", reply: nil, description: "Already a dependency; survives restarts", recommended: true),
            ChatChoice(key: "c2", label: "JSON file", reply: nil, description: "Simplest, but no concurrent writes"),
            ChatChoice(key: "c3", label: "Keep in memory", reply: nil, description: "No change; drafts drop on restart"),
        ], chosen: nil, open: true)
        let sessionThread = [
            ChatMessage(id: "s1", role: .assistant, text: "Drafts are lost on restart. I compared three ways to keep them.", ts: now - 90_000),
            ChatMessage(id: "s2", role: .assistant, text: "", ts: now - 80_000,
                        tools: [ToolCall(name: "mcp__plugin_shephrd_shephrd__report_to_workspace", hint: "blocked")], decision: session),
        ]
        ok = write(Column { TranscriptView(messages: sessionThread) }, store: store, to: url.appendingPathComponent("decisions-session.png")) && ok
        exit(ok ? 0 : 1)
    }

    private static func write<V: View>(_ view: V, store: AppStore, to file: URL) -> Bool {
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, ChatRenderAppearance.scheme))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: 840, height: nil)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
            FileHandle.standardError.write(Data("render-decisions: could not render \(file.lastPathComponent)\n".utf8))
            return false
        }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}

/// The chat column: 840 pt on the chat surface.
private struct Column<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        content
            .padding(.horizontal, 40).padding(.vertical, 28)
            .frame(width: 840, alignment: .leading)
            .background(Theme.surface)
    }
}
