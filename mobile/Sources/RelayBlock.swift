import SwiftUI
import UIKit

// A message one agent sent another, as its own block: the Mac's `RelayBlock` (mac/…/Views/Chat/RelayBlock.swift) in the
// phone's tokens. A header says who wrote to whom ("Workspace agent → Mirror reattach"), the body is readable text, an
// aqua rule on the left on a faint tint sets it apart from your bubbles (ink, on the right), and a long body shows its
// first lines with "Show more" (`RelayClamp`, Models/Relay.swift). The text is selectable; long-press copies all of it.

struct RelayBlock: View {
    let from: ChatRelay.From
    /// The receiver's name, nil when there is none to show.
    var to: String?
    let text: String
    var ts: Double?
    /// The send is still running: a spinner in the header.
    var pending = false
    /// Why the send failed: the warning mark in the header, the reason under the body.
    var failure: String? = nil
    @State private var open: Bool

    init(from: ChatRelay.From, to: String?, text: String, ts: Double?, pending: Bool = false, failure: String? = nil, expanded: Bool = false) {
        self.from = from; self.to = to; self.text = text; self.ts = ts; self.pending = pending; self.failure = failure
        _open = State(initialValue: expanded)
    }

    var body: some View {
        let preview = RelayClamp.preview(text)
        VStack(alignment: .leading, spacing: 8) {
            header
            MarkdownText(text: open ? text : (preview ?? text))
                .frame(maxWidth: .infinity, alignment: .leading)
            if preview != nil {
                Button {
                    withAnimation(Motion.standard) { open.toggle() }
                } label: {
                    HStack(spacing: 4) {
                        Text(open ? "Show less" : "Show more")
                        Image(systemName: open ? "chevron.up" : "chevron.down").font(.system(size: 9, weight: .semibold))
                    }
                    .font(.footnote.weight(.semibold)).foregroundStyle(Theme.link)
                    .frame(minHeight: 30).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(open ? "Show less of the message" : "Show the whole message")
            }
            if let failure {
                Text(failure).font(.footnote).foregroundStyle(Theme.destructive)
                    .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
        }
        .padding(.leading, 14).padding(.trailing, 12).padding(.vertical, 10)
        .background(Theme.accentSoft)
        .overlay(alignment: .leading) { Rectangle().fill(Theme.link).frame(width: 3) }
        .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.row, style: .continuous))
        .frame(maxWidth: .infinity, alignment: .leading)
        .contextMenu {
            Button { UIPasteboard.general.string = text } label: { Label("Copy message", systemImage: "doc.on.doc") }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(to.map { "Message from the \(from.label) to \($0)" } ?? "Message from the \(from.label)")
    }

    private var header: some View {
        HStack(spacing: 6) {
            Image(systemName: from.symbol).font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.link)
                .accessibilityHidden(true)
            Text(from.label).fontWeight(.semibold).foregroundStyle(Theme.text).lineLimit(1).fixedSize()
            if let to {
                Image(systemName: "arrow.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.text3)
                    .accessibilityHidden(true)
                Text(to).fontWeight(.semibold).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail)
            }
            if pending { ProgressView().controlSize(.mini) }
            if failure != nil {
                Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 10)).foregroundStyle(Theme.destructive)
                    .accessibilityLabel("Not sent")
            }
            Spacer(minLength: 6)
            // The time never shrinks or wraps: it keeps its width and the names give way.
            if let ts {
                Text(ChatTime.label(ts)).font(.caption).monospacedDigit().foregroundStyle(Theme.text3).lineLimit(1).fixedSize()
            }
        }
        .font(.footnote)
    }
}

/// The Workspace agent's `send_to_session` (or a `message_project`) in its own chat: the message it sent, as the block
/// the Session shows, "→ <Session>". A spinner while the call runs; a refusal says why under the body.
struct SentRelayBlock: View {
    let call: ToolCall
    let sent: SentRelay
    let ts: Double
    /// The Workspace's Sessions, to name the receiver (`sent.to` is a tab id or a name).
    var sessions: [Orchestrator] = []

    var body: some View {
        RelayBlock(from: .workspaceAgent, to: Self.name(sent.to, result: call.result, sessions: sessions), text: sent.body, ts: ts,
                   pending: call.state == .pending, failure: Self.failure(call))
    }

    /// The receiver's short name: the tab the result names (`{"sent": "wH:t1"}`) or the call gave, else what it was called.
    static func name(_ to: String?, result: String?, sessions: [Orchestrator]) -> String {
        let obj = result?.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        for ref in [obj?["sent"] as? String, to].compactMap({ $0 }) {
            if let o = sessions.first(where: { $0.id == ref }) { return o.session?.shortName ?? o.displayName }
        }
        return to ?? "a Session"
    }

    /// Why the send failed: the tool's error, or the refusal it answered in plain text ("No Session …").
    static func failure(_ call: ToolCall) -> String? {
        let text = call.result?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if call.state == .error { return text.isEmpty ? "The message was not sent." : text }
        guard call.state != .pending, !text.isEmpty else { return nil }
        guard let obj = text.data(using: .utf8).flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) else { return text }
        return obj["error"] as? String
    }
}

#if DEBUG
/// `-relayFixture [session|workspace|open|before-session|before-workspace]`: messages between agents on `RelayFixtures`
/// (Models/RelayFixtures.swift), no server, for screenshots. `session` is a Session's chat and a Worker's, `workspace`
/// the Workspace agent's with what it sent, `open` every block opened; the `before-` modes draw the same turns the way
/// they were (the relay folded into a one-line report row, a send only a step in the tool row).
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
        case "open":
            ForEach(session.compactMap { m in m.relayed.map { (m, $0) } }, id: \.0.id) { m, r in
                RelayBlock(from: r.from, to: r.from == .projectAgent ? "Worker" : RelayFixtures.session, text: r.body, ts: m.ts, expanded: true)
            }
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
            ForEach(session) { m in MessageView(message: m, relayTo: RelayFixtures.session) }
        }
    }
}
#endif
