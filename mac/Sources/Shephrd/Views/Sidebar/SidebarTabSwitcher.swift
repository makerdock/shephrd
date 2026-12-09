import SwiftUI

/// "Workspaces | Ideas": a quiet segmented track whose highlight follows a swipe as it happens (it sits between the
/// two segments halfway through one). The tab you're not on shows an amber dot when something on it needs you, since
/// its rows' badges are out of sight.
struct SidebarTabSwitcher: View {
    @Environment(AppStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var swipe: SidebarSwipe

    // Aqua redesign (the mock's `.seg`): a 32 pt `raised` track, radius 10, with a paper thumb, radius 8, inset 3.
    private static let height: CGFloat = 32
    private static let inset: CGFloat = 3

    var body: some View {
        let _ = RenderProbe.hit("sidebarTabSwitcher")
        let tab = store.sidebarTab
        let tabs = SidebarTab.allCases
        // The highlight's position in segments: the tab's index, minus how far the pages have been dragged.
        let progress = CGFloat(tab.index) - swipe.offset / SidebarPager.pitch
        HStack(spacing: 0) {
            ForEach(tabs) { t in
                SidebarTabSegment(tab: t, selected: t == tab, needsYou: t != tab && needsYou(t))
            }
        }
        .padding(Self.inset)
        .background(alignment: .leading) {
            GeometryReader { geo in
                let segment = (geo.size.width - Self.inset * 2) / CGFloat(tabs.count)
                RoundedRectangle(cornerRadius: Theme.radiusMd, style: .continuous)
                    .fill(Theme.page)
                    .frame(width: segment, height: Self.height - Self.inset * 2)
                    .offset(x: Self.inset + segment * min(max(progress, 0), CGFloat(tabs.count - 1)), y: Self.inset)
            }
        }
        .frame(height: Self.height)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).fill(Theme.raised))
        .animation(reduceMotion ? nil : SidebarPager.settle, value: tab)
    }

    private func needsYou(_ t: SidebarTab) -> Bool {
        switch t {
        case .workspaces: store.activeWorkspaces.contains { store.attentionCount($0.id) > 0 }
        case .ideas: !store.ideaCards.isEmpty
        }
    }
}

/// One segment: its title, and the amber dot when the other tab holds something waiting on you.
private struct SidebarTabSegment: View {
    @Environment(AppStore.self) private var store
    var tab: SidebarTab
    var selected: Bool
    var needsYou: Bool

    var body: some View {
        Button {
            store.showSidebarTab(tab)
        } label: {
            HStack(spacing: 5) {
                Text(tab.title)
                    .font(Theme.font(13, .medium))
                    .foregroundStyle(selected ? Theme.textStrong : Theme.text)
                if needsYou {
                    // Aqua redesign: the dot is the aqua "needs you" mark (it was amber).
                    NeedsDot(size: 6)
                        .motionTransition(Motion.overlay)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(needsYou ? "\(tab.title), needs you" : tab.title)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .help("\(tab.title) (⌃⌘\(tab.index + 1)) · swipe with two fingers to switch")
    }
}
