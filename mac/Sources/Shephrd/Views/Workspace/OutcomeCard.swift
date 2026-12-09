import AppKit
import SwiftUI

/// The outcome-specific half of a Needs-you card (`NeedsYouCard`) for a Session that delivered a non-PR outcome
/// (`AttentionItem.delivery`):
/// - plan: "Review plan" with the plan one click away (the artifact viewer), Approve / Request changes;
/// - ops: "Needs you to act" with the exact step to run, or the result link, each with a copy button, Done / Retry;
/// - answer: the answer itself, Got it (archives it).
/// `OutcomeDetail` goes in the card's body, `OutcomeActions` in its footer. The delivery's `details` and a file `path`
/// are not here: they sit under the card's collapsed Details (`CardDetailsDisclosure`, CardDetails.swift).
struct OutcomeDetail: View {
    @Environment(AppStore.self) private var store
    var delivery: OutcomeDelivery

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let command = delivery.command {
                CopyBlock(label: "Run this", text: command, mono: true)
            }
            if let link = delivery.link {
                CopyBlock(label: delivery.outcome == .ops ? "Result" : "Link", text: link, mono: false, url: URL(string: link))
            }
            if let id = delivery.artifactId {
                ArtifactLinkRow(id: id, title: store.artifact(id)?.title, verb: delivery.outcome == .plan ? "Open the plan" : "Open the report")
            }
        }
    }
}

/// A labelled value with a copy button (an ops step or its result link); a URL also opens on click.
struct CopyBlock: View {
    @Environment(AppStore.self) private var store
    var label: String
    var text: String
    var mono: Bool
    var url: URL? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(label).font(Theme.font(11, .medium)).foregroundStyle(Theme.textFaint)
            HStack(alignment: .top, spacing: 8) {
                Group {
                    if let url {
                        Button { store.open(url) } label: {
                            Text(text).foregroundStyle(Theme.accent).underline(false)
                                .multilineTextAlignment(.leading)
                        }
                        .buttonStyle(.plain)
                        .help(text)
                    } else {
                        Text(text).foregroundStyle(Theme.textStrong).textSelection(.enabled)
                    }
                }
                .font(mono ? Theme.mono(12) : Theme.font(12.5, .medium))
                .lineLimit(4)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                Button { store.copyToPasteboard(text, what: url == nil ? "the command" : "the link") } label: {
                    Image(systemName: "doc.on.doc").font(.system(size: 11)).foregroundStyle(Theme.text)
                        .frame(width: 24, height: 22).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Copy")
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink1))
        }
    }
}

/// An artifact one click away: opens the in-app viewer.
struct ArtifactLinkRow: View {
    @Environment(AppStore.self) private var store
    var id: String
    var title: String?
    var verb: String

    var body: some View {
        Button { store.openArtifact(id) } label: {
            HStack(spacing: 8) {
                Image(systemName: ArtifactGlyph.symbol).font(.system(size: 12)).foregroundStyle(Theme.icon)
                VStack(alignment: .leading, spacing: 1) {
                    Text(verb).font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.textStrong)
                    Text(title ?? id).font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).lineLimit(1)
                }
                Spacer(minLength: 4)
                Image(systemName: "arrow.up.forward").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.text)
            }
            .padding(.horizontal, 11).padding(.vertical, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle(radius: Theme.radiusLg))
        .help("Open \(id) in the viewer")
    }
}

/// The decision buttons: the first decision is primary (Approve, Done, Got it), the second secondary (Request changes,
/// Retry), which opens a note field first ("what to change" is required, a retry note optional).
struct OutcomeActions: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var item: AttentionItem
    /// The note field is open for the secondary decision. `--render-outcome-cards` starts it open, with a draft.
    @State var noting: OutcomeDecisionKind? = nil
    @State var note = ""
    @State private var sending: OutcomeDecisionKind? = nil
    @State private var error: String? = nil

    var body: some View {
        let decisions = item.decisions
        VStack(alignment: .leading, spacing: 8) {
            if let error {
                Text(error).font(Theme.font(11.5)).foregroundStyle(Theme.destructive).fixedSize(horizontal: false, vertical: true)
            }
            if let noting {
                Group {
                    // An AppKit-backed field doesn't draw off screen: the snapshot shows the draft as text.
                    if snapshot {
                        Text(note).foregroundStyle(Theme.textStrong).frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        TextField(noting == .requestChanges ? "What should change?" : "What went wrong? (optional)", text: $note, axis: .vertical)
                            .textFieldStyle(.plain)
                            .lineLimit(2...5)
                    }
                }
                    .font(Theme.font(12.5))
                    .padding(.horizontal, 10).padding(.vertical, 8)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
                    .onSubmit { send(noting) }
                    .motionTransition(Motion.item)
                HStack(spacing: 8) {
                    Spacer()
                    secondaryButton("Cancel") { withAnimation(Motion.standard) { self.noting = nil; note = ""; error = nil } }
                    primaryButton(noting == .requestChanges ? "Send changes" : "Retry", busy: sending == noting) { send(noting) }
                        .disabled(noting == .requestChanges && note.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            } else {
                HStack(spacing: 8) {
                    if item.chat != nil {
                        ShowInChatButton(item: item)
                    } else if store.canOpenSession(item) {
                        Button { store.openAttention(item) } label: {
                            Image(systemName: "arrow.up.forward.square").font(.system(size: 12)).frame(width: 24, height: 24)
                        }
                        .buttonStyle(CardIconButtonStyle())
                        .help(store.openLabel(item))
                        .accessibilityLabel(store.openLabel(item))
                    }
                    Spacer()
                    ForEach(Array(decisions.dropFirst()), id: \.self) { other in
                        secondaryButton(AppStore.decisionLabel(other, item.kind)) {
                            // Request changes / Retry open a note field first; the rest (Not now, Done) send at once.
                            if other == .requestChanges || other == .retry { withAnimation(Motion.standard) { noting = other; error = nil } } else { send(other) }
                        }
                    }
                    if let first = decisions.first {
                        primaryButton(AppStore.decisionLabel(first, item.kind), busy: sending == first) { send(first) }
                    }
                }
            }
        }
        .motion(Motion.standard, value: error)
        .motion(Motion.quick, value: sending)
    }

    private func send(_ d: OutcomeDecisionKind) {
        guard sending == nil else { return }
        sending = d
        error = nil
        Task {
            let failed = await store.decide(item, d, note: noting == d ? note : nil)
            sending = nil
            if let failed { error = failed } else { noting = nil; note = "" }
        }
    }

    private func primaryButton(_ label: String, busy: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                if busy { Spinner(size: 10, color: Theme.onField) }
                Text(label).font(Theme.font(13, .semibold))
            }
            // Aqua: the one button that answers the card is the aqua field with `onField` text.
            .foregroundStyle(Theme.onField)
            .padding(.horizontal, 18).padding(.vertical, 8)
            .background(Capsule().fill(Theme.field))
            .contentShape(Capsule())
        }
        .buttonStyle(CardPressStyle())
    }

    private func secondaryButton(_ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                .padding(.horizontal, 13).padding(.vertical, 7)
                // Aqua: the other decisions are outlined capsules.
                .background(Capsule().strokeBorder(Theme.line))
                .contentShape(Capsule())
        }
        .buttonStyle(CardPressStyle())
    }
}
