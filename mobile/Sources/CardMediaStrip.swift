import SwiftUI

/// A Needs-you card's media when it has 2 or more images or videos (`CardMediaView`): one row that scrolls sideways
/// instead of a stack that makes the card very tall. Every tile is `StripLayout.height` tall with its width following
/// the aspect, its caption on one line under it; tiles snap into place, and the trailing edge fades so the next tile
/// peeking in reads as "more this way". The tiles are the chat's own (`MediaTile`, `VideoTile`), so loading and the
/// "Image no longer available" line are unchanged; a tap opens `ChatMediaViewer` on the card's images (swipe between
/// them). Mirrors the Mac's CardMediaStrip.swift.
///
/// It sits inside `NeedsYouDeck`'s sideways pager: a swipe on the strip scrolls the strip, a swipe anywhere else on the
/// card turns the page.
struct CardMediaStrip: View {
    let items: [ChatMedia]
    /// The card's images, for paging in the viewer.
    let siblings: [ChatMedia]
    var height: CGFloat = StripLayout.height
    @State private var viewing: ChatMedia?

    /// The trailing fade's width. The row ends with as much margin, so the last tile clears the fade once scrolled to.
    static let fade: CGFloat = 24

    var body: some View {
        ScrollView(.horizontal) {
            HStack(alignment: .top, spacing: 10) {
                ForEach(items) { m in
                    switch m.kind {
                    case .image: MediaTile(media: m, stripHeight: height) { viewing = m }
                    case .video: VideoTile(media: m, stripHeight: height)
                    }
                }
            }
            .scrollTargetLayout()
        }
        .scrollTargetBehavior(.viewAligned)
        .scrollIndicators(.hidden)
        .contentMargins(.trailing, Self.fade, for: .scrollContent)
        .mask {
            HStack(spacing: 0) {
                Rectangle()
                LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing).frame(width: Self.fade)
            }
        }
        .fullScreenCover(item: $viewing) { m in
            ChatMediaViewer(items: siblings.isEmpty ? [m] : siblings, selection: m.src)
        }
    }
}
