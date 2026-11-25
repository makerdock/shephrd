import SwiftUI

/// A Needs-you card's media (`AttentionItem.media`: what its Session reported, its PR body's images, its artifact's
/// images, an idea's logos), drawn exactly like the chat's: `MediaGroupView`'s thumbnails (sized by `MediaLayout`, capped
/// at `MediaLayout.cardMaxSide` so two fit across the card), the "Image no longer available" line for a file that is
/// gone, inline muted video, and the full-size viewer over the window (`ChatMediaViewerOverlay`: zoom, ← →, Esc or a
/// click outside the image to close). With 2 or more items they sit in one sideways-scrolling row of same-height tiles
/// (`CardMediaStrip`); a single one keeps the plain layout. The server stores every local card image like a chat image (chat-media.ts), so a
/// card keeps its screenshots after the Session's worktree or scratchpad is gone.
struct CardMediaView: View {
    var media: [AttentionMedia]

    var body: some View {
        let all = ChatMedia.card(media)
        let images = all.filter { $0.kind == .image }
        if all.count >= 2 {
            // Two or more: one sideways row of same-height tiles, every item in it (CardMediaStrip.swift).
            CardMediaStrip(items: all, siblings: images)
        } else {
            // One image or video: today's layout, unchanged.
            MediaGroupView(items: all, siblings: images,
                           maxSize: CGSize(width: MediaLayout.cardMaxSide, height: MediaLayout.cardMaxSide))
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
