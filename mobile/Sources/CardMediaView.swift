import SwiftUI

/// A Needs-you card's media (`AttentionItem.media`: what its Session reported, its PR body's images, its artifact's
/// images, an idea's logos), drawn exactly like the chat's (ChatMediaViews.swift): the same 16:10 `MediaTile`s, two
/// across, the "Image no longer available" line for a file that is gone, inline muted `VideoTile`s, and `ChatMediaViewer`
/// on a tap (swipe between them, pinch or double-tap to zoom, swipe down or Done to close). The server stores every
/// local card image like a chat image (server/src/media/chat-media.ts), so a card keeps its screenshots after the
/// Session's worktree or scratchpad is gone. Mirrors the Mac's CardMediaView.swift.
struct CardMediaView: View {
    let media: [AttentionMedia]
    @State private var viewing: ChatMedia?

    /// At most this many tiles on a card; "+N more" opens the viewer on the next image.
    static let limit = 4

    var body: some View {
        let all = ChatMedia.card(media)
        let images = all.filter { $0.kind == .image }
        let shown = Array(all.prefix(Self.limit))
        let next = all.dropFirst(Self.limit).first { $0.kind == .image }
        VStack(alignment: .leading, spacing: 6) {
            MediaGroup(items: shown, siblings: images, columns: shown.count > 1 ? 2 : 1)
            if all.count > shown.count {
                Button("+\(all.count - shown.count) more") { viewing = next }
                    .font(.footnote.weight(.medium))
                    .tint(Theme.accent)
                    .disabled(next == nil)
            }
        }
        .fullScreenCover(item: $viewing) { m in
            ChatMediaViewer(items: images, selection: m.src)
        }
    }
}
