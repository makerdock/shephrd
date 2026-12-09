import SwiftUI

/// The two tab pages side by side, one sidebar wide each with a gutter between, slid to the current tab plus the live
/// drag. The pager's own body reads nothing that changes, so it never re-evaluates: the slide is `SidebarTrackOffset`
/// (a modifier, so the pages are opaque `content` to it and a drag tick or a tab switch never re-evaluates them), and
/// each page's clickability is `SidebarPageState`. The track is an `offset` (a render effect: no relayout while
/// dragging) inside a clip. The page off to the side takes no clicks and is hidden from VoiceOver.
struct SidebarPager: View {
    var swipe: SidebarSwipe

    /// A swipe's release and a switch from the keyboard or the switcher: quick, barely any overshoot.
    /// Aqua redesign: it is `Motion.standard` now (it was a spring of its own), so the sidebar moves like the rest.
    static let settle: Animation = Motion.standard
    /// The gutter between the pages, seen mid-swipe; a page's step is its width plus this.
    static let gap: CGFloat = 16
    static var pitch: CGFloat { Theme.sidebarWidth + gap }

    var body: some View {
        let _ = RenderProbe.hit("sidebarPager")
        let width = Theme.sidebarWidth
        HStack(alignment: .top, spacing: Self.gap) {
            SidebarWorkspacesPage()
                .frame(width: width)
                .modifier(SidebarPageState(tab: .workspaces))
            SidebarIdeasPage()
                .frame(width: width)
                .modifier(SidebarPageState(tab: .ideas))
        }
        .frame(width: width, alignment: .leading)
        .modifier(SidebarTrackOffset(swipe: swipe))
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .clipped()
    }
}

/// Slides the track to the current tab plus the live drag; animates a tab switch.
private struct SidebarTrackOffset: ViewModifier {
    @Environment(AppStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var swipe: SidebarSwipe

    func body(content: Content) -> some View {
        let _ = RenderProbe.hit("sidebarTrack")
        let tab = store.sidebarTab
        content
            .offset(x: -CGFloat(tab.index) * SidebarPager.pitch + swipe.offset)
            .animation(reduceMotion ? nil : SidebarPager.settle, value: tab)
    }
}

/// The page off to the side: no clicks, not read out.
private struct SidebarPageState: ViewModifier {
    @Environment(AppStore.self) private var store
    var tab: SidebarTab

    func body(content: Content) -> some View {
        let active = store.sidebarTab == tab
        content
            .allowsHitTesting(active)
            .accessibilityHidden(!active)
    }
}
