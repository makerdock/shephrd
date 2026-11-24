import SwiftUI

/// The Merge quick action on any Needs-you card that carries a PR (a PR card, a Session's blocked or done card, a chat
/// decision or answer whose refs name one). Mergeable: the shared `MergeControl` (Merge, then "Squash-merge #n? × Confirm"
/// in place, the same `/attention/merge` path as the chat's PR card). Not mergeable: the server's reason
/// (`AttentionItem.mergeBlocker`) as a muted chip. It stays a `MergeControl` once a merge has started, so the card
/// shows the spinner, the ✓ or the error until the feed drops it.
/// Now: the PR row above already shows why (its checks, Draft, Conflicts or Merged pill), so the footer doesn't say it
/// again: failing checks with a live Session offer "Fix checks", anything else is a compact lock with the reason in its
/// tooltip (`MergeBlockedIcon`), which keeps a narrow sidebar's footer on one or two clean rows.
struct CardMergeSlot: View {
    @Environment(AppStore.self) private var store
    var item: AttentionItem
    @Binding var armed: Bool

    var body: some View {
        if item.canMerge || store.mergeProgress[AppStore.mergeKey(item)] != nil {
            MergeControl(item: item, label: item.prLabel, detail: detail, armed: $armed)
        } else if item.pr != nil, let reason = item.mergeBlocker {
            if store.canFixChecks(item) { FixChecksButton(item: item) } else { MergeBlockedIcon(reason: reason) }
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

/// Why Merge is held back, as a compact lock where it would be: the reason is in the tooltip, since the PR row above
/// already shows it as a pill.
struct MergeBlockedIcon: View {
    var reason: String

    var body: some View {
        Image(systemName: "lock.fill").font(.system(size: 10, weight: .semibold))
            .foregroundStyle(Theme.textFaint)
            .frame(width: 28, height: 28)
            .background(Circle().strokeBorder(Theme.line))
            .help("Can't merge yet: \(reason)")
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Can't merge: \(reason)")
    }
}

/// "Fix checks": asks the card's Session to look into its PR's failing checks (`AppStore.fixChecks`).
struct FixChecksButton: View {
    @Environment(AppStore.self) private var store
    var item: AttentionItem

    var body: some View {
        Button { store.fixChecks(item) } label: {
            HStack(spacing: 5) {
                Image(systemName: "wrench.and.screwdriver").font(.system(size: 10.5, weight: .semibold))
                Text("Fix checks").font(Theme.font(13, .medium)).lineLimit(1)
            }
            .foregroundStyle(Theme.textStrong)
            .padding(.horizontal, 12).padding(.vertical, 7)
            .background(Capsule().fill(Theme.ink3))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .help("Ask the Session to look into the failing checks")
    }
}
