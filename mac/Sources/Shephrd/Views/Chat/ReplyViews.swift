import AppKit
import SwiftUI

// Replies (docs/API.md "Replies"): Reply on any chat message (a hover button, the context menu) or Needs-you card puts
// a quote above the composer; the sent message carries a `[reply to <id>] "<quote>"` header the agent reads, and the
// transcript draws the quote above your bubble (tap it to scroll to the original).

extension AppStore {
    /// Reply to a message in `paneId`'s chat: the quote goes above that chat's composer, which takes focus.
    func startReply(to message: ChatMessage, in paneId: String, author: String) {
        replyDrafts[paneId] = ReplyDraft(message: message, author: author)
        composerFocusToken &+= 1
    }

    /// Reply to a Needs-you card in its agent's chat: the Session it came from (a Project tab), or the Workspace
    /// agent's (in the `Re:` format, so a decision card resolves). Opens that tab so the composer is in view.
    func startReply(to item: AttentionItem) {
        if let oid = item.orchestratorId, let o = orchestrator(oid), !o.isWorkspaceAgent {
            replyDrafts[o.leadPaneId] = ReplyDraft(item: item, toWorkspaceAgent: false, author: o.displayName)
            jump(to: oid)
        } else {
            replyDrafts[AppStore.agentPane(item.workspaceId)] = ReplyDraft(item: item, toWorkspaceAgent: true)
            openWorkspaceAgentTab(item.workspaceId)
        }
        composerFocusToken &+= 1
    }

    /// Who wrote `message`, for the quote bar: "You", or the agent of the chat it is in.
    func replyAuthor(_ message: ChatMessage, orchestratorId: String?, paneId: String) -> String {
        if message.role == .user { return "You" }
        if AppStore.workspaceId(ofAgentPane: paneId) != nil { return "Workspace agent" }
        guard let o = orchestratorId.flatMap(orchestrator) else { return "Agent" }
        if o.isWorkspaceAgent { return "Workspace agent" }
        if paneId != o.leadPaneId, let handle = o.agents.first(where: { $0.paneId == paneId })?.handle { return "@\(handle)" }
        return o.displayName
    }

    /// The quote above a sent reply was tapped: scroll to the original when it is loaded, else say why not.
    func showReplied(_ ref: ReplyRef, in paneId: String) {
        if let m = messages(for: paneId).first(where: { $0.id == ref.id }) {
            chatFocus[paneId] = ChatFocus(messageId: m.id, at: m.ts)
        } else if attention.values.contains(where: { $0.contains { $0.id == ref.id } }) {
            toast = "That was a Needs-you card"
        } else {
            toast = "The original isn't loaded"
        }
    }
}

/// What Reply on a message does; set by `MessageView`, read by the bubble's text view for its right-click menu.
private struct ReplyActionKey: EnvironmentKey {
    static let defaultValue: (() -> Void)? = nil
}

/// Off-screen renders (ReplySnapshot.swift) can't hover: this shows the Reply button as if the message were hovered.
private struct ReplyHoverPreviewKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var replyAction: (() -> Void)? {
        get { self[ReplyActionKey.self] }
        set { self[ReplyActionKey.self] = newValue }
    }
    var replyHoverPreview: Bool {
        get { self[ReplyHoverPreviewKey.self] }
        set { self[ReplyHoverPreviewKey.self] = newValue }
    }
}

/// The small quote above a reply bubble: ↩ and one line of the original. Tap scrolls to it.
struct ReplyQuoteView: View {
    @Environment(AppStore.self) private var store
    var ref: ReplyRef
    /// The chat it is in; nil off screen (no tap).
    var paneId: String?
    /// No capsule: a quiet line of text, for a quick reply's pill, which is already a capsule.
    var plain = false
    @State private var hover = false

    var body: some View {
        Button { if let paneId { store.showReplied(ref, in: paneId) } } label: {
            HStack(spacing: 6) {
                if !plain { Image(systemName: "arrowshape.turn.up.left.fill").font(.system(size: 9)).foregroundStyle(Theme.text) }
                Text(ref.quote).font(Theme.font(12)).foregroundStyle(hover ? Theme.textStrong : Theme.text).lineLimit(1).truncationMode(.tail)
            }
            // Aqua redesign: a hairline capsule (it was a tinted bar with an accent edge).
            .padding(.leading, plain ? 0 : 10).padding(.trailing, plain ? 0 : 12).padding(.vertical, plain ? 0 : 5)
            .overlay { if !plain { Capsule().strokeBorder(hover ? Theme.ink : Theme.line) } }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .motion(Motion.quick, value: hover)
        .help("Show the message this replies to")
        .frame(maxWidth: 420, alignment: .trailing)
    }
}

/// The Reply button that shows while a message is hovered.
struct ReplyHoverButton: View {
    var visible: Bool
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "arrowshape.turn.up.left").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.text)
                .frame(width: 26, height: 26)
                .background(Circle().fill(Theme.page))
                .overlay(Circle().strokeBorder(Theme.line))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .help("Reply")
        .accessibilityLabel("Reply")
        .opacity(visible ? 1 : 0)
        .allowsHitTesting(visible)
        .motion(Motion.quick, value: visible)
    }
}
