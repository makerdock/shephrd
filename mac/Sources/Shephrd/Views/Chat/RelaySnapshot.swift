import AppKit
import SwiftUI

/// `--render-relays <dir>`: messages between agents (`RelayFixtures`) off screen with `ImageRenderer`, then exits. No
/// window, no server. `SHEPHRD_RENDER_APPEARANCE=light` renders the light theme. Renders:
/// - `relays-session.png`, `relays-workspace.png`: each chat as the app opens it, every relay a collapsed line (a
///   Session's and a Worker's chat; the Workspace agent's, with a burst of six sends in a row).
/// - `relays-session-open.png`, `relays-workspace-open.png`: the same chats with every line opened (a 60-line log, a
///   code block, an unbroken URL, a refusal, a send still running).
/// - `relays-before-session.png`, `relays-before-workspace.png`: the same turns drawn the way they were before, your
///   bubble with the raw tag and the one-line "Sent to" row, for the PR's before/after.
@MainActor
enum RelaySnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        store.connection = .demo
        DemoData.load(into: store)
        let now = Date().timeIntervalSince1970 * 1000
        let tab = store.workspaces.flatMap(\.orchestrators).first { $0.session != nil && !$0.isWorkspaceAgent }
            ?? store.workspaces.flatMap(\.orchestrators)[0]
        let session = RelayFixtures.sessionChat(now: now)
        let worker = RelayFixtures.workerChat(now: now)
        let workspace = RelayFixtures.workspaceChat(now: now, sessionId: tab.id)

        func label(_ s: String) -> some View { Text(s).font(Theme.mono(11)).foregroundStyle(Theme.textFaint) }
        /// A chat's items with every relay line opened.
        func opened(_ messages: [ChatMessage]) -> some View {
            VStack(alignment: .leading, spacing: 22) {
                ForEach(ChatItem.build(messages)) { item in
                    if case .relays(_, let entries) = item {
                        RelayGroupView(entries: entries, expanded: true)
                    } else {
                        TranscriptRow(item: item, orchestratorId: tab.id, workspaceId: tab.workspaceId)
                    }
                }
            }
        }
        var ok = write(Column {
            label("Session chat")
            TranscriptView(messages: session, orchestrator: tab)
            label("Worker chat")
            TranscriptView(messages: worker, orchestrator: tab)
        }, store: store, to: url.appendingPathComponent("relays-session.png"))
        ok = write(Column {
            label("Workspace agent chat")
            TranscriptView(messages: workspace)
        }, store: store, to: url.appendingPathComponent("relays-workspace.png")) && ok
        ok = write(Column {
            label("Session chat, every message opened")
            opened(session)
        }, store: store, to: url.appendingPathComponent("relays-session-open.png")) && ok
        ok = write(Column {
            label("Workspace agent chat, every message opened")
            opened(workspace)
        }, store: store, to: url.appendingPathComponent("relays-workspace-open.png")) && ok
        // Before: a relay was your bubble (`MessageView` draws a user turn that way), a send a one-line Session row.
        ok = write(Column {
            label("Session chat (before)")
            ForEach(session) { m in MessageView(message: m, orchestratorId: tab.id, workspaceId: tab.workspaceId) }
        }, store: store, to: url.appendingPathComponent("relays-before-session.png")) && ok
        ok = write(Column {
            label("Workspace agent chat (before)")
            ForEach(Array(workspace.flatMap { $0.tools ?? [] }.filter { SentRelay.of($0) != nil }.enumerated()), id: \.offset) { _, call in SessionChip(call: call) }
        }, store: store, to: url.appendingPathComponent("relays-before-workspace.png")) && ok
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
            FileHandle.standardError.write(Data("render-relays: could not render \(file.lastPathComponent)\n".utf8))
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
