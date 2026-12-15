import SwiftUI

/// A Needs-you card's media (`AttentionItem.media`: what its Session reported, its PR body's images, its artifact's
/// images, an idea's logos), drawn exactly like the chat's: `MediaGroupView`'s thumbnails (sized by `MediaLayout`, a single image fills the card's lane, at
/// most `MediaLayout.cardMaxHeight` tall), the "Image no longer available" line for a file that is
/// gone, inline muted video, and the full-size viewer over the window (`ChatMediaViewerOverlay`: zoom, ← →, Esc or a
/// click outside the image to close). With 2 or more items they sit in one sideways-scrolling row of same-height tiles
/// (`CardMediaStrip`, as tall as the lane's width asks); a single one fills the lane. The server stores every local card image like a chat image (chat-media.ts), so a
/// card keeps its screenshots after the Session's worktree or scratchpad is gone.
struct CardMediaView: View {
    var media: [AttentionMedia]
    /// The card's lane width, measured; `MediaLayout.cardLane` until then (and off-screen, where nothing measures).
    @State private var lane = MediaLayout.cardLane

    var body: some View {
        let all = ChatMedia.card(media)
        let images = all.filter { $0.kind == .image }
        Group {
            if all.count >= 2 {
                // Two or more: one sideways row of same-height tiles, every item in it (CardMediaStrip.swift).
                CardMediaStrip(items: all, siblings: images, height: MediaLayout.stripHeight(lane: lane))
            } else {
                // One image or video: the lane's full width, aspect kept, at most `cardMaxHeight` tall.
                MediaGroupView(items: all, siblings: images,
                               maxSize: CGSize(width: lane, height: MediaLayout.cardMaxHeight), fill: true)
            }
        }
        // `minWidth: 0`: the frame is the width the card offers, not the tile's. Without it a tile wider than the lane
        // (the starting value) widens the frame, the measurement reads that back, and `lane` can never shrink.
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width.rounded(.down) } action: { if $0 > 0 { lane = $0 } }
    }
}
