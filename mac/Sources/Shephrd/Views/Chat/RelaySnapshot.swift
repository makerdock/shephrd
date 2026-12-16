import AppKit
import SwiftUI

/// `--render-relays <dir>`: messages between agents (`RelayFixtures`) off screen with `ImageRenderer`, then exits. No
/// window, no server. `SHEPHRD_RENDER_APPEARANCE=light` renders the light theme. Renders:
/// - `relays-session.png`: a Session's chat as the app shows it, the Workspace agent's messages as blocks (a long one
///   folded, one with a code block, two back to back, an unbroken URL), and a Worker's chat with its Project agent's.
/// - `relays-workspace.png`: the Workspace agent's chat, what it sent as the same block (sent, beside another tool
///   call, refused, to a very long Project name, still sending).
/// - `relays-open.png`: every block opened ("Show more").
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
            ForEach(session.filter { $0.relayed != nil }) { m in
                RelayMessageRow(message: m, relay: m.relayed!, orchestratorId: tab.id, expanded: true)
            }
            ForEach(ChatItem.build(workspace)) { item in
                if case .sentRelay(_, let call, let sent, let ts) = item { SentRelayRow(call: call, sent: sent, ts: ts, expanded: true) }
            }
        }, store: store, to: url.appendingPathComponent("relays-open.png")) && ok
        // Before: a relay was your bubble (`MessageView` draws a user turn that way), a send a one-line Session row.
        ok = write(Column {
            label("Session chat (before)")
            ForEach(session) { m in MessageView(message: m, orchestratorId: tab.id, workspaceId: tab.workspaceId) }
        }, store: store, to: url.appendingPathComponent("relays-before-session.png")) && ok
        ok = write(Column {
            label("Workspace agent chat (before)")
            ForEach(workspace.flatMap { $0.tools ?? [] }.filter { SentRelay.of($0) != nil }, id: \.self) { call in SessionChip(call: call) }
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
