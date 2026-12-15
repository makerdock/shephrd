import AppKit
import SwiftUI

/// `--render-replies <dir>`: the reply flow off screen with `ImageRenderer` on its own fixtures, then exits. No window,
/// no server. Renders:
/// - `reply-hover.png`: the Workspace agent's question with Reply showing (as on hover).
/// - `reply-composer.png`: Reply pressed: the quote above the composer, with ×.
/// - `reply-sent.png`: the sent reply in the thread, its quote above the bubble, and the agent's answer.
/// - `reply-needs-you.png`: Reply on a Needs-you card: the card, and the composer quoting it.
@MainActor
enum ReplySnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        let pane = "agent:wA"
        let now = Date().timeIntervalSince1970 * 1000
        let question = ChatMessage(
            id: "msg_7f3a", role: .assistant,
            text: "PR #41 (auth refresh) is green and approved. **Should I merge it now**, or wait for the iOS build on #42?",
            ts: now - 180_000)
        let before = [
            ChatMessage(id: "u1", role: .user, text: "Where are we on the auth refresh?", ts: now - 240_000),
            question,
        ]
        let draft = ReplyDraft(message: question, author: "Workspace agent")
        let reply = ChatMessage(id: "u2", role: .user, text: "Wait for the iOS build, then merge both.", ts: now - 60_000, replyTo: draft.ref)
        let answer = ChatMessage(id: "a2", role: .assistant, text: "Okay. I'll merge #41 and #42 together once the iOS build on #42 is green.", ts: now - 30_000)

        var ok = write(Column {
            Thread(messages: before, paneId: pane, hover: true)
            ReplyComposerMock(paneId: pane, draft: nil)
        }, store: store, to: url.appendingPathComponent("reply-hover.png"))
        ok = write(Column {
            Thread(messages: before, paneId: pane, hover: false)
            ReplyComposerMock(paneId: pane, draft: draft)
        }, store: store, to: url.appendingPathComponent("reply-composer.png")) && ok
        ok = write(Column {
            Thread(messages: before + [reply, answer], paneId: pane, hover: false)
            ReplyComposerMock(paneId: pane, draft: nil)
        }, store: store, to: url.appendingPathComponent("reply-sent.png")) && ok
        // Quick replies to Needs-you cards: each pill says which card it answers; one with no reference stands alone.
        let picks = [
            ChatMessage(id: "p1", role: .user, text: "Merge", ts: now - 120_000, replyTo: ReplyRef(id: "ask:req_481", quote: "Merge #481 (eve badge → Vercel triangle)?")),
            ChatMessage(id: "p2", role: .user, text: "Merge", ts: now - 90_000, replyTo: ReplyRef(id: "ask:req_482", quote: "")),
            ChatMessage(id: "p3", role: .user, text: "you are not using the correct image for everyone of them.", ts: now - 60_000,
                        replyTo: ReplyRef(id: "ask:req_483", quote: "eve badge → Vercel triangle")),
        ]
        ok = write(Column {
            Thread(messages: picks, paneId: pane, hover: false)
        }, store: store, to: url.appendingPathComponent("reply-picks.png")) && ok
        // A card from a Session: Reply goes to that Session's chat, quoting the card.
        let items = DemoData.attentionItems()
        if let item = items.first(where: { $0.kind == .blocked }) ?? items.first {
            let session = item.orchestratorId.flatMap(store.orchestrator)
            let toAgent = session?.isWorkspaceAgent ?? true
            ok = write(Column {
                NeedsYouCard(item: item, index: 0, count: 1).frame(width: Theme.rightPanelWidth)
                ReplyComposerMock(paneId: session?.leadPaneId ?? pane,
                             draft: ReplyDraft(item: item, toWorkspaceAgent: toAgent, author: toAgent ? "Needs you" : session?.displayName ?? "Needs you"))
            }, store: store, to: url.appendingPathComponent("reply-needs-you.png")) && ok
        }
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
            FileHandle.standardError.write(Data("render-replies: could not render \(file.lastPathComponent)\n".utf8))
            return false
        }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}

/// The thread as `ChatView` lays it out, with Reply on (and showing, for `hover`) on the last agent message.
private struct Thread: View {
    var messages: [ChatMessage]
    var paneId: String
    var hover: Bool

    var body: some View {
        let items = ChatItem.build(messages)
        VStack(alignment: .leading, spacing: 22) {
            ForEach(items) { item in
                TranscriptRow(item: item, orchestratorId: nil, workspaceId: "wA", paneId: paneId)
                    .environment(\.replyHoverPreview, hover && item.id == "msg_7f3a")
            }
        }
    }
}

/// A static composer (a TextField doesn't render off screen) with the real `ReplyBar` above it.
private struct ReplyComposerMock: View {
    var paneId: String
    var draft: ReplyDraft?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let draft { ReplyBar(paneId: paneId, draft: draft) }
            HStack(spacing: 10) {
                Text(draft == nil ? "Ask for anything in shephrd…" : "Reply…").font(Theme.font(14.5)).foregroundStyle(Theme.textFaint)
                Spacer()
                Image(systemName: "arrow.up").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.textStrong)
                    .frame(width: 34, height: 34)
                    .background(Circle().fill(Theme.page))
                    .overlay(Circle().strokeBorder(Theme.textStrong.opacity(0.85), lineWidth: 1.5))
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink1))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
        .padding(.top, 18)
    }
}

/// The chat column: 840 pt on the chat surface.
private struct Column<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 22) { content }
            .padding(.horizontal, 40).padding(.vertical, 28)
            .frame(width: 840, alignment: .leading)
            .background(Theme.surface)
    }
}
