import SwiftUI

// Shared with the iPhone app (mobile/project.yml compiles this file): when a chat transcript is showing its end, for the
// "jump to the newest message" button in both apps' chats. Plain SwiftUI, no AppKit or UIKit.

/// Whether the transcript is showing (about) its end, from two measured positions in the scroll view's own coordinate
/// space: the bottom marker's top edge, and the scroll view's height. Its full height, not less the composer: a jump to
/// the bottom (`scrollTo(anchor: .bottom)`) puts the marker at the full height, under the composer's inset (measured: 476
/// of 477, against 406 above the composer), and a hand scroll to the end puts it at or above 406. Not the scroll
/// geometry's offset and content size: with #18's lazy stack the content size is an estimate (rows not built yet are
/// guessed), measured ~300pt off at the very bottom. Not `onScrollVisibilityChange`
/// either: inside the pager's horizontal scroll view it never reported the marker as visible. A marker the lazy stack
/// has thrown away (scrolled far up) isn't at the bottom (`onDisappear`).
struct ScrollBottomState {
    static let space = "chatScroll"
    var height: CGFloat = 0
    var markerTop: CGFloat = 0
    var markerBuilt = true
    /// Within `slack` of the scroll view's bottom edge counts as the bottom.
    func atBottom(slack: CGFloat = 24) -> Bool { markerBuilt && markerTop <= height + slack }
}

extension View {
    /// On the chat's `ScrollView`: names its coordinate space and records its height.
    func measuresScrollViewport(_ state: Binding<ScrollBottomState>) -> some View {
        coordinateSpace(name: ScrollBottomState.space)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { state.wrappedValue.height = $0 }
    }

    /// On the transcript's bottom marker: records where it is.
    func marksScrollBottom(_ state: Binding<ScrollBottomState>) -> some View {
        onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(ScrollBottomState.space)).minY } action: {
            state.wrappedValue.markerTop = $0
            state.wrappedValue.markerBuilt = true
        }
        // Built again (a lazy stack rebuilds it while the chat loads) at a position it already reported: `onGeometryChange`
        // doesn't fire for an unchanged value, so say so here.
        .onAppear { state.wrappedValue.markerBuilt = true }
        .onDisappear { state.wrappedValue.markerBuilt = false }
    }
}
