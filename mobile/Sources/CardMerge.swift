import SwiftUI

/// Where a card's Merge stands after its confirm tap (`MobileStore.merges`, by PR URL).
enum CardMerge: Equatable {
    case merging, merged
    case failed(String)
}

/// The Merge quick action under a Needs-you card's PR, the phone's version of the Mac's `MergeControl`
/// (mac/…/Views/Chat/PRCard.swift). Merging is an outward action, so it always takes two taps: **Merge**, then
/// "Squash-merge #n?" with **Confirm** (or ×), which reverts by itself after a few seconds. Then a spinner, "Merged #n",
/// or the error inline with Retry. A PR the Mac says can't be merged (`AttentionItem.mergeBlocker`) shows the reason as a
/// muted chip instead of the button.
/// Except failing checks: the PR row above already shows them, so the card offers "Fix checks" (sent to its live
/// Session) or nothing, never the reason twice.
struct CardMergeRow: View {
    @Environment(MobileStore.self) private var store
    let item: AttentionItem
    /// The confirm row is showing. Starts true only for previews and screenshots.
    @State var armed = false

    var body: some View {
        let progress = item.pr.flatMap { store.merges[$0.url] }
        Group {
            if item.canMerge || progress != nil {
                control(progress)
            } else if item.blockedByChecks {
                if let session = liveSession {
                    Button("Fix checks", systemImage: "wrench.and.screwdriver") {
                        Task { await store.send(.session(session), text: item.fixChecksPrompt) }
                    }
                    .buttonStyle(CapsuleButtonStyle(filled: false, height: 34))
                    .accessibilityHint("Asks the Session to look into the failing checks")
                }
            } else if let reason = item.mergeBlocker {
                MergeBlockedChip(reason: reason)
            }
        }
        .animation(.snappy(duration: 0.2), value: armed)
        .animation(.snappy(duration: 0.2), value: progress)
        .sensoryFeedback(.success, trigger: progress == .merged)
    }

    /// The card's Session, while its tab is open (the server never sends a closed one's id).
    private var liveSession: String? {
        guard let id = item.orchestratorId, store.workspace(item.workspaceId)?.orchestrators.contains(where: { $0.id == id }) == true else { return nil }
        return id
    }

    @ViewBuilder private func control(_ progress: CardMerge?) -> some View {
        switch progress {
        case .merging:
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Merging \(item.prLabel)…").font(.subheadline.weight(.medium)).foregroundStyle(Theme.text2)
            }
            .frame(minHeight: 34)
        case .merged:
            Label("Merged \(item.prLabel)", systemImage: "checkmark.circle.fill")
                .font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                .padding(.horizontal, 12).frame(minHeight: 34)
                .background(Theme.surface2, in: Capsule())
        case .failed(let error):
            VStack(alignment: .leading, spacing: 8) {
                Label("Couldn't merge: \(error)", systemImage: "exclamationmark.triangle.fill")
                    .font(.footnote).foregroundStyle(Theme.destructive)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                if armed { confirmRow } else {
                    Button("Retry merge", systemImage: "arrow.clockwise") {
                        store.clearMerge(item)
                        armed = true
                    }
                    .buttonStyle(CapsuleButtonStyle(filled: false, height: 34))
                }
            }
        case nil:
            if armed { confirmRow } else {
                Button("Merge", systemImage: "arrow.triangle.merge") { armed = true }
                    .buttonStyle(CapsuleButtonStyle(filled: true, height: 34))
                    .accessibilityHint("Asks you to confirm before it squash-merges \(item.prLabel)")
            }
        }
    }

    /// "Squash-merge #n?  ×  Confirm": the second tap merges.
    private var confirmRow: some View {
        HStack(spacing: 8) {
            Text("Squash-merge \(item.prLabel)?").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                .lineLimit(1).minimumScaleFactor(0.85)
            Spacer(minLength: 4)
            Button("Cancel", systemImage: "xmark") { armed = false }
                .labelStyle(.iconOnly)
                .font(.footnote.weight(.semibold)).foregroundStyle(Theme.text2)
                .frame(width: 34, height: 34)
                .background(Theme.surface2, in: Circle())
                .buttonStyle(.plain)
            Button("Confirm", systemImage: "lock.open.fill") {
                armed = false
                Task { await store.merge(item) }
            }
            .buttonStyle(CapsuleButtonStyle(filled: true, height: 34))
        }
        .task {
            // An unanswered confirm reverts, so a stray tap later never merges.
            try? await Task.sleep(for: .seconds(6))
            if !Task.isCancelled { armed = false }
        }
    }
}

/// Why a card's PR can't be merged ("conflicts", "draft", "checks failing"), muted, where Merge would be.
struct MergeBlockedChip: View {
    let reason: String

    var body: some View {
        Label(reason, systemImage: "lock.fill")
            .font(.footnote.weight(.medium)).foregroundStyle(Theme.text3)
            .padding(.horizontal, 12).frame(minHeight: 30)
            .overlay(Capsule().strokeBorder(Theme.line))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Can't merge: \(reason)")
    }
}
