import SwiftUI

/// "‹ 7 / 8 ›": the place of the current card in the Workspace's Needs-you feed, in the field's top row to the left of
/// the sidebar toggle. Nothing while the feed holds one card or none. The chevrons are 24 × 24 pt hit targets; the same
/// paging as ←/→, ↑/↓ and ⌥ with them (`needsYouKeyboard`).
struct NeedsYouPager: View {
    @Environment(AppStore.self) private var store
    var workspaceId: String
    var ink: NeedsInk

    var body: some View {
        let count = store.attentionItems(workspaceId).count
        if count > 1 {
            let index = min(store.currentAttentionIndex(workspaceId), count - 1)
            HStack(spacing: 0) {
                button("chevron.left", "Previous (← or ⌥←)", by: -1)
                Text("\(index + 1) / \(count)").font(Theme.mono(11.5)).foregroundStyle(ink.muted).monospacedDigit()
                    .contentTransition(.numericText())
                    .lineLimit(1).fixedSize()
                    .accessibilityLabel("\(index + 1) of \(count)")
                button("chevron.right", "Next (→ or ⌥→)", by: 1)
            }
            .fixedSize()
            .motionTransition(Motion.item)
        }
    }

    private func button(_ system: String, _ help: String, by delta: Int) -> some View {
        Button { withAnimation(Motion.standard) { store.pageAttention(workspaceId, by: delta) } } label: {
            Image(systemName: system).font(.system(size: 10.5, weight: .semibold)).frame(width: 24, height: 24)
        }
        .buttonStyle(FieldIconButtonStyle(ink: ink))
        .focusEffectDisabled()
        .help(help)
        .accessibilityLabel(help)
    }
}
