import SwiftUI
import UIKit

/// A delivered plan/ops/answer outcome in the phone's inbox (`InboxRow`, when `item.delivery` is set), mirroring the
/// Mac's card (OutcomeCard.swift there):
/// - plan: the summary, "Open the plan" (the artifact viewer), Approve / Request changes (asks what to change);
/// - ops: the step to run or the result link, each with a copy button, Done / Retry;
/// - answer: the answer, Got it (archives it).
/// Each shows the two-line `cardHeadline`; the full summary and `details` are under the collapsed Details
/// (`CardExtras`, CardDetails.swift), with the "⚠ Check" line just above the buttons.
/// The decision goes to `POST /api/attention/outcome`, the one card action on the LAN allowlist (Merge, Dismiss and
/// answering a prompt stay on the Mac).
struct OutcomeRowDetail: View {
    @Environment(MobileStore.self) private var store
    let item: AttentionItem
    let delivery: OutcomeDelivery
    @State private var sending: OutcomeDecisionKind?
    @State private var asking: OutcomeDecisionKind?
    @State private var note = ""
    @State private var failure: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let group = item.group, group.count > 1 {
                AnswerGroupRows(item: item, entries: group)
            } else {
                Text(item.cardHeadline)
                    .font(Theme.text(.subheadline)).foregroundStyle(Theme.text)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
                if let refs = item.chat?.refs, !refs.isEmpty { ChatRefRow(workspaceId: item.workspaceId, refs: refs) }
            }
            if let command = delivery.command { CopyRow(label: "Run this", text: command, mono: true) }
            if let link = delivery.link { CopyRow(label: "Result", text: link, mono: false, url: URL(string: link)) }
            if let id = delivery.artifactId {
                Button {
                    Task { await store.openArtifact(id, workspaceId: item.workspaceId) }
                } label: {
                    Label(delivery.outcome == .plan ? "Open the plan" : "Open the report", systemImage: "doc.richtext")
                        .font(Theme.text(.subheadline, .semibold))
                }
                .tint(Theme.accent)
            }
            if !(item.group.map { $0.count > 1 } ?? false) { CardExtras(item: item) }
            if let failure { Text(failure).font(Theme.text(.footnote)).foregroundStyle(Theme.destructive).motionTransition(Motion.item) }
            HStack(spacing: 8) {
                ForEach(item.decisions, id: \.self) { d in
                    let primary = d == item.decisions.first
                    Button {
                        if d == .requestChanges || d == .retry { asking = d } else { send(d) }
                    } label: {
                        HStack(spacing: 6) {
                            if sending == d { ProgressView().controlSize(.mini) }
                            Text(Self.label(d))
                        }
                    }
                    .buttonStyle(CapsuleButtonStyle(filled: primary, height: 32))
                    .disabled(sending != nil)
                }
            }
        }
        .alert(asking == .requestChanges ? "What should change?" : "Retry", isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil } })) {
            TextField(asking == .requestChanges ? "Your note to the Session" : "What went wrong? (optional)", text: $note, axis: .vertical)
            Button("Cancel", role: .cancel) { asking = nil }
            Button(asking == .requestChanges ? "Send changes" : "Retry") {
                if let d = asking { send(d, note: note) }
                asking = nil
            }
            .disabled(asking == .requestChanges && note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    private func send(_ d: OutcomeDecisionKind, note: String? = nil) {
        sending = d
        failure = nil
        Task {
            failure = await store.decide(item, d, note: note)
            sending = nil
            if failure == nil { self.note = "" }
        }
    }

    static func label(_ d: OutcomeDecisionKind) -> String {
        switch d {
        case .approve: return "Approve"
        case .requestChanges: return "Request changes"
        case .done: return "Done"
        case .retry: return "Retry"
        case .acknowledge: return "Got it"
        case .approveStep: return "Approve"
        case .notNow: return "Not now"
        case .unknown: return "OK"
        }
    }
}

/// A step to run or a result link, with a copy button (a link also opens on tap).
struct CopyRow: View {
    let label: String
    let text: String
    let mono: Bool
    var url: URL? = nil
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(Theme.text(.caption)).foregroundStyle(Theme.text3)
            HStack(alignment: .top, spacing: 8) {
                Group {
                    if let url { Link(text, destination: url).tint(Theme.accent) } else { Text(text).textSelection(.enabled) }
                }
                .font(mono ? .footnote.monospaced() : Theme.text(.footnote, .medium))
                .frame(maxWidth: .infinity, alignment: .leading)
                Button {
                    UIPasteboard.general.string = text
                    copied = true
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc").font(Theme.font(13))
                }
                .accessibilityLabel(copied ? "Copied" : "Copy")
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(Theme.sheet, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
    }
}
