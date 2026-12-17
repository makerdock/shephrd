import AppKit
import SwiftUI

// Messages between agents in a chat (Models/Relay.swift): one quiet, centered line each, like the chat's other notices
// and never a bubble: "↙ Received a message from Workspace agent · 40m ago ›", "↗ Sent a message to Mirror reattach".
// Collapsed by default; a click opens the whole message under the line, in place, selectable, with Copy. Relays in a
// row are one `ChatItem.relays` and stack tight.

/// Relays in a row: their lines, 6 pt apart.
struct RelayGroupView: View {
    var entries: [RelayEntry]
    /// Start every line opened (the `--render-relays` snapshot); the thread starts them collapsed.
    var expanded = false

    var body: some View {
        VStack(spacing: 6) {
            ForEach(entries) { e in RelayNoticeRow(entry: e, startsOpen: expanded) }
        }
        .frame(maxWidth: .infinity)
    }
}

/// One relay: the centered line, and the message under it when opened.
struct RelayNoticeRow: View {
    @Environment(AppStore.self) private var store
    var entry: RelayEntry
    var startsOpen = false
    /// Kept by the chat (`ChatFolds`), so a line you opened stays open when the lazy stack builds its row again.
    private var fold = FoldChoice()
    @State private var hover = false
    @State private var copied = false

    init(entry: RelayEntry, startsOpen: Bool = false) {
        self.entry = entry
        self.startsOpen = startsOpen
    }

    private var open: Bool { fold.isOpen(entry.id, default: startsOpen) }

    var body: some View {
        let r = resolved
        VStack(spacing: 8) {
            Button { chatAnimate { fold.set(entry.id, open: !open) } } label: {
                HStack(spacing: 5) {
                    Image(systemName: r.received ? "arrow.down.left" : "arrow.up.right")
                        .font(.system(size: 9.5, weight: .semibold))
                    if r.pending { Spinner(size: 9, color: Theme.text) }
                    if r.failure != nil {
                        Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 9.5)).foregroundStyle(Theme.destructive)
                    }
                    // One Text, so a long name gives way at its end and the lead never wraps.
                    Text("\(r.line.lead) \(Text(r.line.name).fontWeight(.semibold).foregroundStyle(Theme.textStrong))")
                        .lineLimit(1).truncationMode(.tail)
                    Text("·")
                    AgoText(prefix: "", ts: entry.ts).lineLimit(1).fixedSize()
                    FoldChevron(open: open, size: 8, color: hover ? Theme.textStrong : Theme.text)
                }
                .font(Theme.font(12))
                .foregroundStyle(hover ? Theme.textStrong : Theme.text)
                .frame(maxWidth: 560)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { hover = $0 }
            .motion(Motion.quick, value: hover)
            .help(open ? "Hide the message" : "Show the message")
            .accessibilityLabel(r.line.text)
            .accessibilityHint(open ? "Hides the message" : "Shows the message")
            if open {
                VStack(alignment: .leading, spacing: 10) {
                    // Block markdown and command blocks, as the agent's replies render; a log keeps its lines.
                    ForEach(Array(RelayPart.split(entry.body).enumerated()), id: \.offset) { _, part in
                        switch part {
                        case .prose(let t): ReplyText(text: t).frame(maxWidth: .infinity, alignment: .leading)
                        case .code(let c): RelayCodeBlock(code: c)
                        }
                    }
                    if let failure = r.failure {
                        Text(failure).font(Theme.font(12.5)).foregroundStyle(Theme.destructive)
                            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                    }
                    HStack(spacing: 16) {
                        Button { copy() } label: {
                            Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                        }
                        .help("Copy the whole message")
                        if let action = r.action {
                            Button { store.perform(action) } label: { Label("Open \(r.line.name)", systemImage: "arrow.right") }
                                .help("Open its tab")
                        }
                        Spacer(minLength: 0)
                    }
                    .buttonStyle(.plain)
                    .labelStyle(.titleAndIcon)
                    .font(Theme.font(12, .medium))
                    .foregroundStyle(Theme.text)
                }
                .padding(.horizontal, 16).padding(.vertical, 12)
                .frame(maxWidth: 620, alignment: .leading)
                .chatWell()
                .motionTransition(Motion.item)
            }
        }
        .frame(maxWidth: .infinity)
        // An opened message gets air below it, so the next line reads as the next message, not its caption.
        .padding(.bottom, open ? 10 : 0)
        .contextMenu {
            Button { copy() } label: { Label("Copy message", systemImage: "doc.on.doc") }
        }
        .task(id: r.ids) { if !r.ids.isEmpty { await store.loadSessionRecords(r.ids) } }
    }

    private func copy() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(entry.body, forType: .string)
        copied = true
        Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
    }

    /// What the line says and does, from the turn or the call.
    private struct Resolved {
        var received: Bool
        var line: RelayLine
        var pending = false
        var failure: String?
        var action: SessionRowAction?
        /// Session ids to ask the server about (a sent message's receiver, once its tab is gone).
        var ids: [String] = []
    }

    private var resolved: Resolved {
        switch entry {
        case .received(_, let relay):
            return Resolved(received: true, line: .received(from: relay.from))
        case .sent(_, let call, let sent, _):
            let input = SentRelay.input(call)
            let outcome = SessionToolOutcome.parse(tool: sent.tool, state: call.state, result: call.result)
            let ids = Self.ids(store.sessionIds(outcome: outcome, input: input), to: sent.to) { id in store.workspace(of: id) != nil }
            let tab = ids.lazy.compactMap { id in self.store.workspace(of: id)?.orchestrators.first { $0.id == id } }.first
            let name = sent.tool == "message_project" && tab == nil
                ? (sent.to.map(SessionNames.shorten) ?? "a Project")
                : store.sessionName(ids: ids, input: input, resultShortName: SessionChip.resultField(call, "shortName"))
            let failure: String? = { if case .failed(let m) = outcome { return m } else { return nil } }() ?? SentRelay.failure(call)
            let pending = call.state == .pending
            return Resolved(received: false, line: .sent(to: name, pending: pending, failed: failure != nil), pending: pending,
                            failure: failure, action: failure == nil ? (store.sessionRowAction(outcome) ?? tab.map { .tab($0.id) }) : nil, ids: ids)
        }
    }

    /// The Session ids the call is about, with the receiver the call named when it is a tab id (or a tab this app has:
    /// a still-running send has no result to name it yet).
    static func ids(_ ids: [String], to: String?, known: (String) -> Bool) -> [String] {
        guard let to, SessionNames.isId(to) || known(to), !ids.contains(to) else { return ids }
        return ids + [to]
    }
}

/// A fence with no shell command in it (a log, a diff, output): as-is, monospace, on the command block's panel. Lines
/// don't wrap (a too-long one is cut at the panel's edge; Copy still takes it whole). Past 24 lines it shows the first
/// 24 and "Show all N lines". No scroll view: a nested one fights the chat's own scroll, and `ImageRenderer` can't draw it.
struct RelayCodeBlock: View {
    var code: String
    @State private var all = false
    static let preview = 24

    var body: some View {
        let lines = code.components(separatedBy: "\n")
        let long = lines.count > Self.preview
        VStack(alignment: .leading, spacing: 8) {
            Text(all || !long ? code : lines.prefix(Self.preview).joined(separator: "\n"))
                .font(Theme.mono(12)).foregroundStyle(Theme.text)
                .lineSpacing(2)
                .fixedSize(horizontal: true, vertical: true)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .clipped()
            if long {
                Button { chatAnimate { all.toggle() } } label: {
                    HStack(spacing: 4) {
                        Text(all ? "Show less" : "Show all \(lines.count) lines")
                        FoldChevron(open: all, size: 8)
                    }
                    .font(Theme.font(11.5, .medium)).foregroundStyle(Theme.text)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 11)
        .background(RoundedRectangle(cornerRadius: 12).fill(Theme.canvas))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 12))
    }
}
