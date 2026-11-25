import SwiftUI

/// "Workspaces | Ideas": a quiet segmented track whose highlight follows a swipe as it happens (it sits between the
/// two segments halfway through one). The tab you're not on shows an amber dot when something on it needs you, since
/// its rows' badges are out of sight.
struct SidebarTabSwitcher: View {
    @Environment(AppStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var swipe: SidebarSwipe

    private static let height: CGFloat = 26
    private static let inset: CGFloat = 2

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
                RoundedRectangle(cornerRadius: Theme.radiusSm - 1)
                    .fill(Theme.ink4)
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusSm - 1).strokeBorder(Theme.edge))
                    .frame(width: segment, height: Self.height - Self.inset * 2)
                    .offset(x: Self.inset + segment * min(max(progress, 0), CGFloat(tabs.count - 1)), y: Self.inset)
            }
        }
        .frame(height: Self.height)
        .background(RoundedRectangle(cornerRadius: Theme.radiusSm + 1).fill(Theme.ink1))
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
                    .font(Theme.font(12, .medium))
                    .foregroundStyle(selected ? Theme.textStrong : Theme.text)
                if needsYou {
                    Circle().fill(Theme.warning).frame(width: 5, height: 5)
                        .accessibilityHidden(true)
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
