import AppKit
import SwiftUI

/// `--render-system-chips <dir>`: a Workspace agent chat with Shephrd's own turns (three reports in a row, the Session
/// health check, a context compaction summary) and a quick reply, off screen with `ImageRenderer` on its own fixtures,
/// then exits. No window, no server. The reports and the reminder carry the `notice` the server's parser writes for
/// that text (transcripts/notice.ts); the compaction summary carries none, as history does, so it is known by its
/// opening words (`ChatNotice.of`). Renders:
/// - `system-chips.png`: the thread as the app shows it (only chips and the agent's replies).
/// - `system-chips-open.png`: each chip opened.
@MainActor
enum SystemChipSnapshot {
    static func fixtures(now: Double) -> [ChatMessage] {
        let min = 60_000.0
        return [
            ChatMessage(id: "u1", role: .user, text: "Where are the iPhone chat fixes at?", ts: now - 42 * min),
            ChatMessage(id: "a1", role: .assistant, text: "Two Sessions are on it. I'll tell you when either opens a PR.", ts: now - 41 * min),
            report("r1", "\"iPhone chat replies\" (w13P:t1B) reports [pr-opened]: PR #63 is open: replies and timestamps render like the Mac. (request req_e12f98b9)",
                   summary: "pr-opened: PR #63 is open: replies and timestamps render like the Mac", name: "iPhone chat replies", tabId: "w13P:t1B", ts: now - 30 * min),
            report("r2", "Session \"Project bar scroll\" (fix/project-bar-scroll-4307) [w13P:t19] went idle: tests pass.",
                   summary: "went idle: tests pass", name: "Project bar scroll", tabId: "w13P:t19", ts: now - 29 * min),
            report("r3", "2 updates:\n- \"Docs\" [w13P:t2] was closed automatically: merged.\n- \"API\" [w13P:t3] is blocked, waiting on a decision.",
                   summary: "2 updates · was closed automatically: merged", name: "Docs", tabId: "w13P:t2", ts: now - 28 * min),
            ChatMessage(id: "a2", role: .assistant, text: "PR #63 is up for the iPhone chat replies, and the project bar fix is green. The API Session needs a decision from you.", ts: now - 27 * min),
            reminder(ts: now - 20 * min),
            ChatMessage(id: "a3", role: .assistant, text: "Only the API Session is stuck, on the merge question below.", ts: now - 19 * min),
            ChatMessage(id: "c1", role: .user, text: "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. The user asked for the iPhone chat fixes; two Sessions were started.\n2. PR #63 opened; the API Session is blocked on a merge decision.", ts: now - 12 * min),
            ChatMessage(id: "a4", role: .assistant, text: "**Merge #29 now?** It is green and approved.", ts: now - 11 * min),
            ChatMessage(id: "u2", role: .user, text: "Merge #29", ts: now - 5 * min, replyTo: ReplyRef(id: "ask:req_7", quote: "Merge #29?")),
            ChatMessage(id: "a5", role: .assistant, text: "Merging #29 now.", ts: now - 4 * min),
        ]
    }

    /// A `[report]` turn with the notice the server parses from it.
    private static func report(_ id: String, _ body: String, summary: String, name: String, tabId: String, ts: Double) -> ChatMessage {
        ChatMessage(id: id, role: .user, text: "[report] \(body)", ts: ts,
                    notice: ChatNotice(kind: .report, summary: summary, body: body, name: name, tabId: tabId, title: nil))
    }

    /// The Session health check, as it fires.
    private static func reminder(ts: Double) -> ChatMessage {
        let body = "Session health check: 2 changes since the last check (1 moving · 1 stuck). Act on each:\n- \"API\" [w13P:t3] is stuck: waiting on a decision for 40 min.\n- \"Project bar scroll\" [w13P:t19] is moving again."
        return ChatMessage(id: "rem", role: .user, text: "[reminder] \(body)", ts: ts,
                           notice: ChatNotice(kind: .reminder, summary: "2 changes since the last check (1 moving · 1 stuck). Act on each:",
                                              body: body, name: nil, tabId: nil, title: "Session health check"))
    }

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        store.connection = .demo
        let messages = fixtures(now: Date().timeIntervalSince1970 * 1000)
        var ok = write(Column { TranscriptView(messages: messages) }, store: store, to: url.appendingPathComponent("system-chips.png"))
        ok = write(Column {
            ForEach(ChatEntry.build(messages)) { entry in
                if case .chip(let c) = entry { SystemChipView(chip: c, open: true) }
            }
        }, store: store, to: url.appendingPathComponent("system-chips-open.png")) && ok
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
            FileHandle.standardError.write(Data("render-system-chips: could not render \(file.lastPathComponent)\n".utf8))
            return false
        }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}

private struct Column<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 22) { content }
            .padding(.horizontal, 40).padding(.vertical, 28)
            .frame(width: 840, alignment: .leading)
            .background(Theme.surface)
    }
}
