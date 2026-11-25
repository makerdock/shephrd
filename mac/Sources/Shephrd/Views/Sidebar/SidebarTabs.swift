import SwiftUI

/// The sidebar's Workspaces | Ideas tabs, Arc-style spaces: the switcher on top, the two pages side by side below it.
/// A two-finger horizontal swipe anywhere over them drags the pages with the fingers and, let go past a quarter of a
/// page or flicked, slides to the next tab (`SidebarSwipeCatcher` → `SidebarSwipeTracker`); ⌃⌘1 / ⌃⌘2 and ⌃⌘← / ⌃⌘→
/// (the View menu) switch too. The tab is `AppStore.sidebarTab` (remembered; navigation switches it).
///
/// Performance: this view reads neither the tab nor the drag in its body, so neither re-evaluates it. A drag tick
/// re-evaluates `SidebarPager` and `SidebarTabSwitcher` only (their bodies are a few modifiers); the pages have no
/// inputs, so SwiftUI skips them. At rest nothing here runs (`SidebarTabsTests`).
struct SidebarTabs: View {
    @Environment(AppStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var swipe: SidebarSwipe

    @MainActor init(swipe: SidebarSwipe? = nil) { _swipe = State(initialValue: swipe ?? SidebarSwipe()) }

    var body: some View {
        let _ = RenderProbe.hit("sidebarTabs")
        VStack(spacing: 0) {
            SidebarTabSwitcher(swipe: swipe)
                .padding(.horizontal, 10)
                .padding(.bottom, 8)
            SidebarPager(swipe: swipe)
        }
        .background(SidebarSwipeCatcher(onBegin: begin, onMove: move, onEnd: end))
    }

    private func begin(_ dx: CGFloat) {
        swipe.raw = dx
        swipe.offset = SidebarSwipeTracker.resisted(dx, on: store.sidebarTab)
    }

    private func move(_ dx: CGFloat) {
        swipe.raw += dx
        swipe.offset = SidebarSwipeTracker.resisted(swipe.raw, on: store.sidebarTab)
    }

    private func end(_ velocity: CGFloat) {
        let target = SidebarSwipeTracker.settle(from: store.sidebarTab, offset: swipe.offset, velocity: velocity,
                                                width: SidebarPager.pitch)
        withAnimation(reduceMotion ? nil : SidebarPager.settle) {
            swipe.offset = 0
            swipe.raw = 0
            store.showSidebarTab(target)
        }
    }
}
