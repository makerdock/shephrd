import SwiftUI

/// The Merge quick action on any Needs-you card that carries a PR (a PR card, a Session's blocked or done card, a chat
/// decision or answer whose refs name one). Mergeable: the shared `MergeControl` (Merge, then "Squash-merge #n? × Confirm"
/// in place, the same `/attention/merge` path as the chat's PR card). Not mergeable: the server's reason
/// (`AttentionItem.mergeBlocker`) as a muted chip. It stays a `MergeControl` once a merge has started, so the card
/// shows the spinner, the ✓ or the error until the feed drops it.
/// A blocked PR says why in one visible line ("Checks failing", "Has conflicts", "Draft": `MergeButtonState`), next to
/// "Fix checks" / "Fix conflicts" when a Session can take it. When the checks failed only because Actions couldn't run
/// (billing, runner: `AttentionItem.mergeInfra`) there is no code to fix, so it offers "Merge anyway" instead, with its
/// own inline confirm; the press is the approval and the server applies `merge_pr`'s gate (`mayPassInfraFailures`) before it merges.
/// Live: the PR is read again whenever the card comes into view (`NeedsYouCard`, `AppStore.refreshCardPr`), so a PR
/// merged or closed elsewhere shows "✓ Merged #n" / "Closed" (Dismiss is next to it), and a conflicting one offers
/// "Fix conflicts" (`FixButton`) instead of a Merge that would fail.
struct CardMergeSlot: View {
    @Environment(AppStore.self) private var store
    var item: AttentionItem
    @Binding var armed: Bool

    var body: some View {
        // The mapping is `MergeButtonState` (Wire.swift, unit-tested); a merge in flight keeps the control on screen
        // so the spinner, the ✓ or the error shows until the feed drops the card.
        let inFlight = store.mergeProgress[AppStore.mergeKey(item)] != nil
        switch item.mergeButtonState {
        case .settled:
            SettledPRBadge(item: item)
        case .ready:
            MergeControl(item: item, label: item.prLabel, detail: detail, armed: $armed)
        case _ where inFlight:
            MergeControl(item: item, label: item.prLabel, detail: detail, anyway: item.mergeInfra == true, armed: $armed)
        case .blocked(let reason):
            // The reason in words (the PR row's pill alone is easy to miss), and Fix when a Session can take it.
            HStack(spacing: 8) {
                MergeBlockedChip(reason: reason)
                if store.canFix(item) { FixButton(item: item) }
            }
        case .blockedInfra(let reason):
            // Checks never ran (billing or runner), so a Session can't fix them: say so, and offer Merge anyway.
            HStack(spacing: 8) {
                if !armed { MergeBlockedChip(reason: reason) }
                MergeControl(item: item, label: item.prLabel, detail: detail, anyway: true, armed: $armed)
            }
        case .hidden:
            EmptyView()
        }
    }

    /// `owner/repo#n · title`, the confirm's tooltip.
    private var detail: String {
        [item.pr.map { "\($0.repo ?? "")#\($0.number.map(String.init) ?? "")" }, item.pr?.title ?? item.title]
            .compactMap { $0 }.joined(separator: " · ")
    }
}

/// Why a card's PR can't be merged ("conflicts", "draft", "checks failing"), muted, where Merge would be.
struct MergeBlockedChip: View {
    var reason: String

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: "lock.fill").font(.system(size: 9.5, weight: .semibold))
            Text(reason).font(Theme.font(12, .medium)).lineLimit(1)
        }
        .foregroundStyle(Theme.textFaint)
        .padding(.horizontal, 11).padding(.vertical, 6)
        .background(Capsule().strokeBorder(Theme.line))
        .fixedSize()
        .help("Can't merge yet: \(reason)")
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Can't merge: \(reason)")
    }
}

/// "Fix conflicts" / "Fix checks": asks the card's Session to fix its PR (`AppStore.fix`, `POST /attention/fix`); a
/// closed Session is reopened for it.
struct FixButton: View {
    @Environment(AppStore.self) private var store
    var item: AttentionItem

    var body: some View {
        let conflicts = item.fixProblem == .conflicts
        let sending = store.fixing.contains(item.id)
        Button { store.fix(item) } label: {
            HStack(spacing: 5) {
                if sending { Spinner(size: 10, color: Theme.textStrong) } else {
                    Image(systemName: conflicts ? "arrow.triangle.merge" : "wrench.and.screwdriver").font(.system(size: 10.5, weight: .semibold))
                }
                Text(conflicts ? "Fix conflicts" : "Fix checks").font(Theme.font(13, .medium)).lineLimit(1)
            }
            .foregroundStyle(Theme.textStrong)
            .padding(.horizontal, 13).padding(.vertical, 7)
            // Aqua: a secondary action is an outlined capsule.
            .background(Capsule().strokeBorder(Theme.line))
            .contentShape(Capsule())
            .fixedSize()
        }
        .buttonStyle(CardPressStyle())
        .disabled(sending)
        .help(help)
    }

    private var help: String {
        let base = item.pr?.base ?? "main"
        let who = item.orchestratorId.flatMap(store.orchestrator) != nil ? "the Session" : "the closed Session (it reopens)"
        return item.fixProblem == .conflicts
            ? "Ask \(who) to bring \(base) in, resolve the conflicts and push"
            : "Ask \(who) to fix the failing checks"
    }
}

/// Kept for callers from before conflicts had a fix: the same button.
typealias FixChecksButton = FixButton

/// A PR that is finished: "✓ Merged #n" or "Closed #n", where Merge would be. The card's Dismiss sits beside it.
struct SettledPRBadge: View {
    var item: AttentionItem

    var body: some View {
        let merged = item.mergeBlocker == "merged" || item.pr?.state == "merged"
        HStack(spacing: 5) {
            Image(systemName: merged ? "checkmark.circle.fill" : "xmark.circle").font(.system(size: 11.5))
                .foregroundStyle(merged ? Theme.merged : Theme.textFaint)
            Text(merged ? "Merged \(item.prLabel)" : "Closed \(item.prLabel)").font(Theme.font(12.5, .semibold))
                .foregroundStyle(Theme.textStrong).lineLimit(1)
        }
        .padding(.vertical, 7)
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(merged ? "Merged \(item.prLabel)" : "Closed without merging, \(item.prLabel)")
    }
}
