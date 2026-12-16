import AppKit
import SwiftUI

// A message one agent sent another, as its own block (Models/Relay.swift): a small header that says who wrote to whom
// ("Workspace agent → Mirror reattach"), the body as readable text, an accent rule on the left on a faint tint so it
// never reads as your bubble (yours are ink, on the right), and long bodies folded to their first lines with
// "Show more". The same block in both chats: `RelayMessageRow` where the message arrived, `SentRelayRow` under the
// tool call that sent it.

/// The block itself. `trailing` sits at the end of the header (the sent row's details chevron); `footer` under the body
/// (its error, its details).
struct RelayBlock<Trailing: View, Footer: View>: View {
    var from: ChatRelay.From
    /// The receiver's name, nil when there is none to show.
    var to: String?
    /// Opens the receiver (its tab); nil leaves the name as text.
    var openTo: (() -> Void)?
    var text: String
    var ts: Double?
    /// The send is still running: a spinner in the header.
    var pending = false
    /// The send failed: the warning mark in the header (the reason is the footer's).
    var failed = false
    @ViewBuilder var trailing: () -> Trailing
    @ViewBuilder var footer: () -> Footer
    @State private var open: Bool
    @State private var toHover = false

    init(from: ChatRelay.From, to: String?, openTo: (() -> Void)? = nil, text: String, ts: Double?, pending: Bool = false, failed: Bool = false,
         expanded: Bool = false, @ViewBuilder trailing: @escaping () -> Trailing, @ViewBuilder footer: @escaping () -> Footer) {
        self.from = from; self.to = to; self.openTo = openTo; self.text = text; self.ts = ts
        self.pending = pending; self.failed = failed
        self.trailing = trailing; self.footer = footer
        _open = State(initialValue: expanded)
    }

    var body: some View {
        let preview = RelayClamp.preview(text)
        VStack(alignment: .leading, spacing: 8) {
            header
            // Block markdown (lists, code fences), as the agent's replies render.
            ReplyText(text: open ? text : (preview ?? text))
                .frame(maxWidth: .infinity, alignment: .leading)
            if preview != nil {
                Button { chatAnimate { open.toggle() } } label: {
                    HStack(spacing: 4) {
                        Text(open ? "Show less" : "Show more")
                        FoldChevron(open: open, size: 7)
                    }
                    .font(Theme.font(12.5, .medium)).foregroundStyle(Theme.accent)
                    .contentShape(Rectangle())
                }
                .buttonStyle(RelayPressStyle())
                .help(open ? "Fold the message" : "Show the whole message")
                .accessibilityLabel(open ? "Show less of the message" : "Show the whole message")
            }
            footer()
        }
        .padding(.leading, 16).padding(.trailing, 14).padding(.vertical, 11)
        .background(Theme.ink1)
        // The rule: the accent, flush with the block's left edge, clipped by its corners.
        .overlay(alignment: .leading) { Rectangle().fill(Theme.accent).frame(width: 3) }
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .frame(maxWidth: 680, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contextMenu {
            Button { Self.copy(text) } label: { Label("Copy message", systemImage: "doc.on.doc") }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Self.accessibilityLabel(from: from, to: to))
    }

    @ViewBuilder private var header: some View {
        HStack(spacing: 6) {
            Image(systemName: from.symbol).font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.accent)
                .accessibilityHidden(true)
            Text(from.label).font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1).fixedSize()
            if let to {
                Image(systemName: "arrow.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.text)
                    .accessibilityHidden(true)
                if let openTo {
                    Button(action: openTo) {
                        Text(to).font(Theme.font(12.5, .semibold)).foregroundStyle(toHover ? Theme.accent : Theme.textStrong)
                            .lineLimit(1).truncationMode(.tail)
                    }
                    .buttonStyle(RelayPressStyle())
                    .onHover { inside in
                        toHover = inside
                        if inside { NSCursor.pointingHand.push() } else { NSCursor.pop() }
                    }
                    .help("Open its tab")
                    .accessibilityLabel("Open \(to)")
                } else {
                    Text(to).font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.tail)
                }
            }
            if pending { Spinner(size: 10, color: Theme.text) }
            if failed {
                Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 10)).foregroundStyle(Theme.destructive)
                    .accessibilityLabel("Not sent")
            }
            Spacer(minLength: 6)
            if let ts { AgoText(prefix: "", ts: ts).font(Theme.mono(11)).foregroundStyle(Theme.text).lineLimit(1).fixedSize() }
            trailing()
        }
    }

    static func accessibilityLabel(from: ChatRelay.From, to: String?) -> String {
        to.map { "Message from the \(from.label) to \($0)" } ?? "Message from the \(from.label)"
    }

    static func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }
}

extension RelayBlock where Trailing == EmptyView, Footer == EmptyView {
    init(from: ChatRelay.From, to: String?, openTo: (() -> Void)? = nil, text: String, ts: Double?, expanded: Bool = false) {
        self.init(from: from, to: to, openTo: openTo, text: text, ts: ts, expanded: expanded, trailing: { EmptyView() }, footer: { EmptyView() })
    }
}

/// A pressed link in the block dims a step, as the chat's other plain buttons do.
private struct RelayPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.6 : 1)
    }
}

/// A message another agent sent into this chat (`ChatMessage.relayed`): from the Workspace agent into a Session, or
/// from a Project agent into its Worker. The receiver is this chat's own agent.
struct RelayMessageRow: View {
    @Environment(AppStore.self) private var store
    var message: ChatMessage
    var relay: ChatRelay
    var orchestratorId: String?
    var expanded = false

    var body: some View {
        RelayBlock(from: relay.from, to: recipient, text: relay.body, ts: message.ts, expanded: expanded)
    }

    /// This chat's agent: the Session's short name for the Workspace agent's message, "Worker" for a Project agent's.
    private var recipient: String {
        if relay.from == .projectAgent { return "Worker" }
        guard let id = orchestratorId, let o = store.workspace(of: id)?.orchestrators.first(where: { $0.id == id }) else { return "this Session" }
        return o.session?.shortName ?? SessionNames.shorten(store.title(of: o))
    }
}

/// The Workspace agent's `send_to_session` (or a `message_project`) in its own chat: the message it sent, as the same
/// block the Session shows, "→ <Session>" linking to its tab. While the call runs a spinner; a refusal says why under the
/// body. The chevron opens the rest of the call (branch, ids, the result), as a Session row's does.
struct SentRelayRow: View {
    @Environment(AppStore.self) private var store
    var call: ToolCall
    var sent: SentRelay
    var ts: Double
    var expanded = false
    @State private var detailsOpen = false

    var body: some View {
        let input = SessionChip.input(call)
        let outcome = SessionToolOutcome.parse(tool: sent.tool, state: call.state, result: call.result)
        let ids = Self.ids(store.sessionIds(outcome: outcome, input: input), to: sent.to) { id in store.workspace(of: id) != nil }
        let tab: Orchestrator? = ids.lazy.compactMap { id in self.store.workspace(of: id)?.orchestrators.first { $0.id == id } }.first
        let name = sent.tool == "message_project" && tab == nil
            ? (sent.to.map(SessionNames.shorten) ?? "a Project")
            : store.sessionName(ids: ids, input: input, resultShortName: SessionChip.resultField(call, "shortName"))
        let action = store.sessionRowAction(outcome) ?? tab.map { .tab($0.id) }
        let failure: String? = { if case .failed(let m) = outcome { return m } else { return nil } }()
        RelayBlock(from: .workspaceAgent, to: name, openTo: action.map { a in { store.perform(a) } }, text: sent.body, ts: ts,
                   pending: call.state == .pending, failed: failure != nil, expanded: expanded) {
            Button { chatAnimate { detailsOpen.toggle() } } label: {
                FoldChevron(open: detailsOpen, size: 8).frame(width: 20, height: 20).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(detailsOpen ? "Hide details" : "Show details")
            .accessibilityLabel(detailsOpen ? "Hide details of the message to \(name)" : "Show details of the message to \(name)")
        } footer: {
            if let failure {
                Text(failure).font(Theme.font(12.5)).foregroundStyle(Theme.destructive)
                    .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
            if detailsOpen {
                details(SessionRowDetail.items(tool: sent.tool, input: input, result: call.result, outcome: outcome,
                                               record: store.sessionRecord(ids), tab: tab, name: name)
                    // The message is the block's body: not again here.
                    .filter { $0.label != "Message" })
                    .motionTransition(Motion.item)
            }
        }
        .task(id: ids + [tab == nil ? "gone" : "live"]) { await store.loadSessionRecords(ids) }
    }

    /// The Session ids the call is about, with the receiver the call named when it is a tab id (or a tab this app has:
    /// a still-running send has no result to name it yet).
    static func ids(_ ids: [String], to: String?, known: (String) -> Bool) -> [String] {
        guard let to, SessionNames.isId(to) || known(to), !ids.contains(to) else { return ids }
        return ids + [to]
    }

    @ViewBuilder private func details(_ items: [SessionRowDetail]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(items) { item in
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text(item.label).font(Theme.font(12, .medium)).foregroundStyle(Theme.textFaint)
                        .frame(width: 72, alignment: .leading)
                    if let url = item.url.flatMap(URL.init(string:)) {
                        Link(item.value, destination: url).font(Theme.mono(12)).lineLimit(1).truncationMode(.middle)
                    } else {
                        Text(item.value)
                            .font(item.mono ? Theme.mono(12) : Theme.font(12.5))
                            .foregroundStyle(item.isError ? Theme.destructive : Theme.text)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 0)
                }
            }
        }
        .padding(.top, 2)
    }
}
