import SwiftUI

/// Where a card's Merge stands after its confirm tap (`MobileStore.merges`, by PR URL).
enum CardMerge: Equatable {
    case merging, merged
    case failed(String)
}

/// A refused or failed merge as the card shows it (`MobileStore.mergeFailures`): one plain line, and `gh`'s own words
/// behind Details only.
struct CardMergeFailure: Equatable {
    var message: String
    var detail: String?
}

/// The Merge quick action under a Needs-you card's PR, the phone's version of the Mac's `MergeControl`
/// (mac/…/Views/Chat/PRCard.swift). Merging is an outward action, so it always takes two taps: **Merge**, then
/// "Squash-merge #n?" with **Confirm** (or ×), which reverts by itself after a few seconds. Then a spinner, "Merged #n",
/// or one plain line ("Can't merge: it conflicts with main.") with `gh`'s words behind Details, and Retry only while the
/// PR could still merge. A PR the Mac says can't be merged (`AttentionItem.mergeBlocker`) shows the reason as a muted
/// chip instead of the button.
/// Live (the card reads its PR again when it comes into view, `AttentionCard`): a PR merged or closed elsewhere shows
/// "✓ Merged #n" / "Closed #n" with Dismiss (`/api/attention/pr-dismiss`); conflicts offer "Fix conflicts" and failing
/// checks "Fix checks" (`/api/attention/fix`: its Session, reopened if it closed), never the reason twice.
struct CardMergeRow: View {
    @Environment(MobileStore.self) private var store
    let item: AttentionItem
    /// The confirm row is showing. Starts true only for previews and screenshots.
    @State var armed = false
    @State private var fixError: String?
    @State private var showDetail = false

    var body: some View {
        let progress = item.pr.flatMap { store.merges[$0.url] }
        VStack(alignment: .leading, spacing: 8) {
            if !item.prSettled, let failure = failure(progress) { failureLine(failure) }
            Group {
                if item.prSettled {
                    settledRow
                } else if item.canMerge || progress != nil {
                    control(progress, anyway: item.mergeInfra == true && !item.canMerge)
                } else {
                    // The reason in one visible line (`MergeButtonState`, Wire.swift), with Fix or Merge anyway beside it.
                    switch item.mergeButtonState {
                    case .blocked(let reason):
                        HStack(spacing: 8) {
                            MergeBlockedChip(reason: reason)
                            if item.fixProblem != nil, canFix { fixButton }
                        }
                    case .blockedInfra(let reason):
                        VStack(alignment: .leading, spacing: 8) {
                            MergeBlockedChip(reason: reason)
                            control(nil, anyway: true)
                        }
                    case .ready, .settled, .hidden:
                        EmptyView()
                    }
                }
            }
            if let fixError {
                Text(fixError).font(.footnote).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
            }
        }
        .motion(Motion.quick, value: armed)
        .motion(Motion.quick, value: progress)
        .motion(Motion.quick, value: item.mergeBlocker)
        .motion(value: fixError)
        .motion(value: item.prSettled)
        .sensoryFeedback(.success, trigger: progress == .merged)
    }

    /// The store's refusal for this PR; a bare `.failed` shows its text.
    private func failure(_ progress: CardMerge?) -> CardMergeFailure? {
        if let url = item.pr?.url, let f = store.mergeFailures[url] { return f }
        if case .failed(let e)? = progress { return CardMergeFailure(message: e, detail: nil) }
        return nil
    }

    /// "⚠ Can't merge: it conflicts with main.  Details": `gh`'s words only when asked for.
    private func failureLine(_ f: CardMergeFailure) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(HomeTone.warning)
                Text(f.message).font(.footnote.weight(.medium)).foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                if f.detail != nil {
                    Button(showDetail ? "Hide" : "Details") { withAnimation(Motion.standard) { showDetail.toggle() } }
                        .font(.footnote).foregroundStyle(Theme.text3).buttonStyle(.plain)
                }
            }
            if showDetail, let d = f.detail {
                Text(d).font(.caption.monospaced()).foregroundStyle(Theme.text2)
                    .lineLimit(8).fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .motionTransition(Motion.item)
            }
        }
        .motionTransition(Motion.item)
    }

    /// "✓ Merged #n" (or "Closed #n") and Dismiss: the PR is finished, the card is yours to clear.
    private var settledRow: some View {
        let merged = item.mergeBlocker == "merged" || item.pr?.state == "merged"
        return HStack(spacing: 8) {
            Label(merged ? "Merged \(item.prLabel)" : "Closed \(item.prLabel)", systemImage: merged ? "checkmark.circle.fill" : "xmark.circle")
                .font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                .padding(.horizontal, 12).frame(minHeight: 34)
                .background(Theme.surface2, in: Capsule())
            Spacer(minLength: 4)
            Button("Dismiss", systemImage: "xmark") { Task { await store.dismissSettled(item) } }
                .buttonStyle(CapsuleButtonStyle(filled: true, height: 34))
        }
    }

    /// "Fix conflicts" / "Fix checks": a live Session is asked; a closed one is reopened to receive it.
    private var canFix: Bool { liveSession != nil || item.closedId != nil }

    private var fixButton: some View {
        let conflicts = item.fixProblem == .conflicts
        let sending = store.fixing.contains(item.id)
        return Button {
            fixError = nil
            Task { fixError = await store.fix(item) }
        } label: {
            if sending { ProgressView().controlSize(.small) } else {
                Label(conflicts ? "Fix conflicts" : "Fix checks", systemImage: conflicts ? "arrow.triangle.merge" : "wrench.and.screwdriver")
            }
        }
        .buttonStyle(CapsuleButtonStyle(filled: false, height: 34))
        .disabled(sending)
        .accessibilityHint(conflicts ? "Asks the Session to bring main in, resolve the conflicts and push" : "Asks the Session to look into the failing checks")
    }

    /// The card's Session, while its tab is open (the server never sends a closed one's id).
    private var liveSession: String? {
        guard let id = item.orchestratorId, store.workspace(item.workspaceId)?.orchestrators.contains(where: { $0.id == id }) == true else { return nil }
        return id
    }

    @ViewBuilder private func control(_ progress: CardMerge?, anyway: Bool = false) -> some View {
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
        case .failed:
            // The plain line (and Details) is `failureLine`, above; here only the way back in.
            VStack(alignment: .leading, spacing: 8) {
                if armed { confirmRow(anyway: anyway) } else {
                    Button("Retry merge", systemImage: "arrow.clockwise") {
                        store.clearMerge(item)
                        armed = true
                    }
                    .buttonStyle(CapsuleButtonStyle(filled: false, height: 34))
                }
            }
        case nil:
            if armed { confirmRow(anyway: anyway) } else {
                Button(anyway ? "Merge anyway" : "Merge", systemImage: "arrow.triangle.merge") { armed = true }
                    .buttonStyle(CapsuleButtonStyle(filled: !anyway, height: 34))
                    .accessibilityHint(anyway ? "Asks you to confirm before it merges \(item.prLabel) although its checks didn't run" : "Asks you to confirm before it squash-merges \(item.prLabel)")
            }
        }
    }

    /// "Squash-merge #n?  ×  Confirm": the second tap merges.
    private func confirmRow(anyway: Bool) -> some View {
        HStack(spacing: 8) {
            Text(anyway ? "Merge \(item.prLabel) anyway?" : "Squash-merge \(item.prLabel)?").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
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
                Task { await store.merge(item, anyway: anyway) }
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
