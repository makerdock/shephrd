import SwiftUI
import UIKit

// Messages between agents in a chat (Models/Relay.swift), the Mac's design (RelayViews.swift there): one quiet centered
// line each, like the chat's other notices and never a bubble: "↙ Received a message from Workspace agent ›",
// "↗ Sent a message to Mirror reattach ›". Collapsed by default; a tap opens the whole message under it, selectable, with
// Copy. Long-press the line to copy without opening it.

struct RelayNotice: View {
    let entry: RelayEntry
    /// The Workspace's Sessions, to name a sent message's receiver (`sent.to` is a tab id or a name).
    var sessions: [Orchestrator] = []
    /// Start opened (the `-relayFixture open-…` screens); the chat starts it collapsed.
    var startsOpen = false
    private var fold = FoldChoice()
    @State private var copied = false

    init(entry: RelayEntry, sessions: [Orchestrator] = [], startsOpen: Bool = false) {
        self.entry = entry
        self.sessions = sessions
        self.startsOpen = startsOpen
    }

    private var open: Bool { fold.isOpen(entry.id, default: startsOpen) }

    var body: some View {
        let r = resolved
        VStack(spacing: Theme.Space.s) {
            Button {
                withAnimation(.snappy(duration: 0.25)) { fold.set(entry.id, open: !open) }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: r.received ? "arrow.down.left" : "arrow.up.right").font(.system(size: 10, weight: .semibold))
                    if r.pending { ProgressView().controlSize(.mini) }
                    if r.failure != nil {
                        Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 10)).foregroundStyle(Theme.destructive)
                    }
                    // One Text, so a long name gives way at its end and the lead never wraps. No time on the line: on a
                    // phone it cut the sender's name ("Workspace a…"); it is in the opened message.
                    Text("\(r.line.lead) \(Text(r.line.name).fontWeight(.semibold).foregroundStyle(Theme.text))")
                        .lineLimit(1).truncationMode(.tail)
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                        .rotationEffect(.degrees(open ? 90 : 0))
                }
                .font(.footnote)
                .foregroundStyle(Theme.text2)
                .padding(.horizontal, Theme.Space.m)
                .frame(minHeight: 30)
                .contentShape(Capsule())
            }
            .buttonStyle(RelayPressStyle())
            .frame(maxWidth: .infinity)
            .accessibilityLabel(r.line.text)
            .accessibilityHint(open ? "Hides the message" : "Shows the message")
            .contextMenu {
                Button { copy() } label: { Label("Copy message", systemImage: "doc.on.doc") }
            }
            if open {
                VStack(alignment: .leading, spacing: Theme.Space.m) {
                    MarkdownText(text: entry.body).textSelection(.enabled)
                    if let failure = r.failure {
                        Text(failure).font(.footnote).foregroundStyle(Theme.destructive).textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    HStack {
                        Button { copy() } label: {
                            Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                                .font(.footnote.weight(.medium)).foregroundStyle(Theme.text2)
                                .frame(minHeight: 32)
                        }
                        .buttonStyle(.plain)
                        Spacer(minLength: 0)
                        Text(ChatTime.label(entry.ts)).font(.caption).monospacedDigit().foregroundStyle(Theme.text3)
                    }
                }
                .padding(.horizontal, Theme.Space.l).padding(.vertical, Theme.Space.m)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.surface2, in: RoundedRectangle(cornerRadius: Theme.Radius.row, style: .continuous))
                .transition(.opacity.combined(with: .scale(scale: 0.98, anchor: .top)))
            }
        }
    }

    private func copy() {
        UIPasteboard.general.string = entry.body
        copied = true
        Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
    }

    private struct Resolved {
        var received: Bool
        var line: RelayLine
        var pending = false
        var failure: String?
    }

    private var resolved: Resolved {
        switch entry {
        case .received(_, let relay):
            return Resolved(received: true, line: .received(from: relay.from))
        case .sent(_, let call, let sent, _):
            let failure = SentRelay.failure(call)
            let pending = call.state == .pending
            return Resolved(received: false, line: .sent(to: Self.name(sent.to, result: call.result, sessions: sessions), pending: pending, failed: failure != nil),
                            pending: pending, failure: failure)
        }
    }

    /// The receiver's short name: the tab the result names (`{"sent": "wH:t1"}`) or the call gave, else what it was called.
    static func name(_ to: String?, result: String?, sessions: [Orchestrator]) -> String {
        let obj = result?.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        for ref in [obj?["sent"] as? String, to].compactMap({ $0 }) {
            if let o = sessions.first(where: { $0.id == ref }) { return o.session?.shortName ?? o.displayName }
        }
        return to ?? "a Session"
    }
}

/// The line's press: it dims and settles a touch smaller, so a tap is felt before the message opens.
private struct RelayPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(Capsule().fill(configuration.isPressed ? Theme.accentSoft : .clear))
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

#if DEBUG
/// `-relayFixture [session|workspace|open-session|open-workspace|before-session|before-workspace]`: messages between
/// agents on `RelayFixtures` (Models/RelayFixtures.swift), no server, for screenshots. `session` is a Session's chat and a
/// Worker's, `workspace` the Workspace agent's with what it sent; `open-` opens every line; the `before-` modes draw the
/// same turns the way they were (the relay folded into a one-line report row, a send only a step in the tool row).
struct RelayFixtureScreen: View {
    private static let now = Date().timeIntervalSince1970 * 1000
    private static let sessionId = "w1:t65"
    private static let sessions: [Orchestrator] = [
        #"{"id":"w1:t65","workspaceId":"w1","name":"\#(RelayFixtures.session)","leadPaneId":"p1","status":"working","needsYou":false,"level":"project"}"#,
    ].compactMap { try? JSONDecoder().decode(Orchestrator.self, from: Data($0.utf8)) }

    private var mode: String {
        let args = ProcessInfo.processInfo.arguments
        return args.firstIndex(of: "-relayFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "session"
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) { chat }.padding(16)
            }
            .background(Theme.bg)
            .navigationTitle(mode.hasSuffix("workspace") ? "Workspace agent" : RelayFixtures.session).navigationBarTitleDisplayMode(.inline)
        }
    }

    @ViewBuilder private var chat: some View {
        let session = RelayFixtures.sessionChat(now: Self.now) + RelayFixtures.workerChat(now: Self.now)
        let workspace = RelayFixtures.workspaceChat(now: Self.now, sessionId: Self.sessionId)
        switch mode {
        case "workspace":
            ForEach(workspace) { m in MessageView(message: m, sessions: Self.sessions) }
        case "open-session":
            ForEach(session.compactMap { m in m.relayed.map { (m, $0) } }, id: \.0.id) { m, r in
                RelayNotice(entry: .received(m, r), startsOpen: true)
            }
        case "open-workspace":
            ForEach(workspace.flatMap { m in (m.tools ?? []).enumerated().compactMap { i, t in
                SentRelay.of(t).map { RelayEntry.sent(id: "relay-\(m.id)-\(i)", call: t, sent: $0, ts: m.ts) }
            } }) { e in RelayNotice(entry: e, sessions: Self.sessions, startsOpen: true) }
        case "before-session":
            // As it was: `ReportRow.notice(for:)` sniffed `[from ` and folded the relay into a one-line report row.
            ForEach(RelayFixtures.sessionChat(now: Self.now)) { m in
                if let r = m.relayed {
                    ReportRow(message: m, notice: ChatNotice(kind: .report, summary: r.body.components(separatedBy: "\n").first ?? "", body: r.body))
                } else {
                    MessageView(message: m)
                }
            }
        case "before-workspace":
            // As it was: the send was one step of the tool row.
            ForEach(workspace) { m in
                if let tools = m.tools, !tools.isEmpty { ToolStepsRow(tools: tools) } else { MessageView(message: m) }
            }
        default:
            ForEach(session) { m in MessageView(message: m) }
        }
    }
}
#endif
