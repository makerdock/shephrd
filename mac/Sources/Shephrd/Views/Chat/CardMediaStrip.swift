import SwiftUI

/// A Needs-you card's media when it has 2 or more images or videos (`CardMediaView`): one row that scrolls sideways
/// instead of a stack that makes the card very tall. Every tile is `MediaLayout.stripHeight` tall with its width
/// following the aspect (`MediaLayout.stripSize`), its caption on one line under it, and the trailing edge fades so the
/// next tile peeking in reads as "more this way". The tiles are the chat's own (`ChatMediaThumb`, `InlineVideo`), so
/// loading, the "Image no longer available" line and the full-size viewer (← → through the card's images, Esc or a
/// click outside to close) are unchanged.
///
/// The row is a horizontal-only `ScrollView`, so a two-finger sideways swipe on the trackpad scrolls the strip and a
/// vertical one passes through to the card lane. Off-screen renders (`renderingSnapshot`) draw the row clipped, since
/// `ImageRenderer` can't draw a scroll view's content.
struct CardMediaStrip: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    @Environment(\.mediaSource) private var source
    var items: [ChatMedia]
    /// The card's images, for the viewer's arrows.
    var siblings: [ChatMedia]
    var height: CGFloat = MediaLayout.stripHeight

    /// The trailing fade's width. The row ends with as much padding, so the last tile clears the fade once scrolled to.
    static let fade: CGFloat = 28

    var body: some View {
        Group {
            if snapshot {
                // The card's width, the row laid over it at its own width and cut at the edge, as on screen.
                Color.clear
                    .frame(maxWidth: .infinity)
                    .frame(height: height + 5 + MediaLayout.captionHeight)
                    .overlay(alignment: .leading) { row.fixedSize() }
                    .clipped()
            } else {
                ScrollView(.horizontal) { row }
                    .scrollIndicators(.automatic)
            }
        }
        .mask(fadeMask)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(items.count) attachments")
    }

    private var row: some View {
        HStack(alignment: .top, spacing: 10) {
            ForEach(items) { m in
                switch m.kind {
                case .image:
                    ChatMediaThumb(media: m, api: store.remoteAPI, stripHeight: height) {
                        let all = siblings.isEmpty ? [m] : siblings
                        store.mediaViewer = ChatMediaViewerState(items: all, index: all.firstIndex(of: m) ?? 0, origin: store.mediaOrigin(source))
                    }
                case .video:
                    InlineVideo(media: m, stripHeight: height)
                }
            }
        }
        .padding(.trailing, Self.fade)
    }

    private var fadeMask: some View {
        HStack(spacing: 0) {
            Rectangle()
            LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing).frame(width: Self.fade)
        }
    }
}
