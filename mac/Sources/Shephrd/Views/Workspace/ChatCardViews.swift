import AppKit
import SwiftUI

/// The parts of a Needs-you card that came from the Workspace agent's chat (`AttentionItem.chat`, server
/// chat-cards.ts): an answer it gave (`answer_question`) or a decision it asked for (`ask_decision`).
/// - `ChatRefChips`: the PRs, Sessions, artifacts and links it mentions, one click each.
/// - `AnswerGroupList`: several answers from one burst folded into one card (`item.group`), the first three shown.
/// - `ShowInChatButton`: back to the message in the chat (`AppStore.showInChat`, which `ChatView` scrolls to).

/// A request to scroll a chat to a card's message. `nonce` makes the same message scroll again on a second click.
struct ChatFocus: Hashable {
    var messageId: String?
    var at: Double
    var nonce = UUID()
}

extension AppStore {
    /// Opens the chat a card was written in (the Workspace agent tab, or a herdr Workspace agent's tab) and scrolls it
    /// to the card's message.
    func showInChat(_ anchor: ChatAnchor, orchestratorId: String?) {
        if let ws = AppStore.workspaceId(ofAgentPane: anchor.paneId) {
            selectedWorkspaceId = ws
            showOverview = false
            voice = nil
            tabByWorkspace[ws] = .workspaceAgent
        } else if let o = orchestratorId, orchestrator(o) != nil {
            jump(to: o)
        }
        chatFocus[anchor.paneId] = ChatFocus(messageId: anchor.messageId, at: anchor.at)
    }

    /// Opens what a ref points at: a PR or link in the browser, a Session's tab, an artifact in the viewer.
    func openRef(_ ref: ChatCardRef) {
        switch ref.kind {
        case "session": if let id = ref.id, orchestrator(id) != nil { jump(to: id) }
        case "artifact": if let id = ref.id { openArtifact(id) }
        default: if let u = ref.url.flatMap(URL.init(string:)) { open(u) }
        }
    }
}

extension ChatItem {
    /// When the item was written: its message's time, or a work block's start.
    var ts: Double {
        switch self {
        case .text(let m): return m.ts
        case .chip(let c): return c.ts
        case .work(let b): return b.start
        case .session(_, _, let ts): return ts
        case .toolMedia(_, _, let ts): return ts
        case .relay(let m): return m.ts
        case .sentRelay(_, _, _, let ts): return ts
        }
    }

    /// The item a chat card's "Show in chat" scrolls to: the agent's first text at or after the card's message (the
    /// answer around the tool call), else the last item before it.
    static func scrollTarget(_ items: [ChatItem], messages: [ChatMessage], focus: ChatFocus) -> String? {
        let t = focus.messageId.flatMap { id in messages.first { $0.id == id }?.ts } ?? focus.at
        if let id = focus.messageId, items.contains(where: { $0.id == id }) { return id }
        if let hit = items.first(where: { item in
            if case .text(let m) = item { return m.role == .assistant && m.ts >= t - 1000 }
            return false
        }) { return hit.id }
        return items.last { $0.ts <= t }?.id ?? items.last?.id
    }
}

struct ChatRefChips: View {
    @Environment(AppStore.self) private var store
    var refs: [ChatCardRef]

    var body: some View {
        FlowRow(spacing: 6) {
            ForEach(refs, id: \.self) { ref in
                Button { store.openRef(ref) } label: {
                    HStack(spacing: 4) {
                        Image(systemName: Self.symbol(ref.kind)).font(.system(size: 9.5))
                        Text(ref.label).font(Theme.font(11.5, .medium)).lineLimit(1)
                    }
                    .foregroundStyle(Theme.textStrong)
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    // Aqua: aqua marks only what needs you, so a PR chip is the same quiet ink as the others.
                    .background(Capsule().fill(Theme.ink2))
                }
                .buttonStyle(.plain)
                .help(ref.url ?? ref.id ?? ref.label)
            }
        }
    }

    static func symbol(_ kind: String) -> String {
        switch kind {
        case "pr": return "arrow.triangle.pull"
        case "session": return "square.stack"
        case "artifact": return ArtifactGlyph.symbol
        default: return "link"
        }
    }
}

/// "Show in chat": back to the message the card was written in.
struct ShowInChatButton: View {
    @Environment(AppStore.self) private var store
    var item: AttentionItem
    var anchor: ChatAnchor? = nil

    var body: some View {
        if let a = anchor ?? item.chat?.anchor {
            Button { store.showInChat(a, orchestratorId: item.orchestratorId) } label: {
                Image(systemName: "text.bubble").font(.system(size: 12))
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(CardIconButtonStyle())
            .help("Show in chat")
            .accessibilityLabel("Show in chat")
        }
    }
}

/// A burst of answers on one card: each question, its answer (three lines, the rest on click), its refs and a link
/// back to the chat. The first three show; "+N more" opens the rest.
struct AnswerGroupList: View {
    var item: AttentionItem
    var entries: [AttentionGroupEntry]
    @State var expanded = false

    var body: some View {
        let shown = expanded ? entries : Array(entries.prefix(3))
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(shown.enumerated()), id: \.element.id) { i, e in
                if i > 0 { Rectangle().fill(Theme.lineFaint).frame(height: 1).padding(.vertical, 9) }
                AnswerGroupRow(item: item, entry: e)
            }
            if entries.count > 3 {
                Button { withAnimation(Motion.standard) { expanded.toggle() } } label: {
                    Text(expanded ? "Show fewer" : "+\(entries.count - 3) more")
                        .font(Theme.font(12, .medium)).foregroundStyle(Theme.accent)
                }
                .buttonStyle(.plain)
                .padding(.top, 9)
            }
        }
        .padding(.horizontal, 11).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
    }
}

struct AnswerGroupRow: View {
    var item: AttentionItem
    var entry: AttentionGroupEntry
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(entry.title).font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.textStrong)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                Text(Fmt.ago(entry.at)).font(Theme.font(11)).foregroundStyle(Theme.textFaint)
                ShowInChatButton(item: item, anchor: entry.chat.anchor)
            }
            Button { withAnimation(Motion.standard) { open.toggle() } } label: {
                Text(entry.summary).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineSpacing(2)
                    .lineLimit(open ? nil : 3)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)
            .help(open ? "Show less" : "Show all of it")
            if !entry.chat.refs.isEmpty { ChatRefChips(refs: entry.chat.refs) }
        }
    }
}
