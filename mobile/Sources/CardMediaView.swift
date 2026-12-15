import SwiftUI

/// A Needs-you card's media (`AttentionItem.media`: what its Session reported, its PR body's images, its artifact's
/// images, an idea's logos), drawn exactly like the chat's (ChatMediaViews.swift): the same 16:10 `MediaTile`s, full card width
/// for a single one, the "Image no longer available" line for a file that is gone, inline muted `VideoTile`s, and `ChatMediaViewer`
/// on a tap (swipe between them, pinch or double-tap to zoom, swipe down or Done to close). With 2 or more items they sit
/// in one sideways-scrolling row of same-height tiles (`CardMediaStrip`); a single one keeps the plain layout. The server stores every
/// local card image like a chat image (server/src/media/chat-media.ts), so a card keeps its screenshots after the
/// Session's worktree or scratchpad is gone. Mirrors the Mac's CardMediaView.swift.
struct CardMediaView: View {
    let media: [AttentionMedia]

    var body: some View {
        let all = ChatMedia.card(media)
        let images = all.filter { $0.kind == .image }
        if all.count >= 2 {
            // Two or more: one sideways row of same-height tiles that snap, every item in it (CardMediaStrip.swift).
            CardMediaStrip(items: all, siblings: images)
        } else {
            // One image or video: today's layout, unchanged.
            MediaGroup(items: all, siblings: images)
        }
    }
}
