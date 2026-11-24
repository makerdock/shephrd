import SwiftUI

/// A Needs-you card's media (`AttentionItem.media`: what its Session reported, its PR body's images, its artifact's
/// images, an idea's logos), drawn exactly like the chat's: `MediaGroupView`'s thumbnails (sized by `MediaLayout`, capped
/// at `MediaLayout.cardMaxSide` so two fit across the card), the "Image no longer available" line for a file that is
/// gone, inline muted video, and the full-size viewer over the window (`ChatMediaViewerOverlay`: zoom, ← →, Esc or a
/// click outside the image to close). The server stores every local card image like a chat image (chat-media.ts), so a
/// card keeps its screenshots after the Session's worktree or scratchpad is gone.
struct CardMediaView: View {
    @Environment(AppStore.self) private var store
    var media: [AttentionMedia]

    /// At most this many tiles on a card; "+N more" opens the viewer on the next image.
    static let limit = 4

    var body: some View {
        let all = ChatMedia.card(media)
        let images = all.filter { $0.kind == .image }
        let shown = Array(all.prefix(Self.limit))
        VStack(alignment: .leading, spacing: 6) {
            MediaGroupView(items: shown, siblings: images,
                           maxSize: CGSize(width: MediaLayout.cardMaxSide, height: MediaLayout.cardMaxSide))
            if all.count > shown.count {
                let next = all.dropFirst(Self.limit).first { $0.kind == .image }
                Button("+\(all.count - shown.count) more") {
                    if let next { store.mediaViewer = ChatMediaViewerState(items: images, index: images.firstIndex(of: next) ?? 0) }
                }
                .buttonStyle(.plain)
                .font(Theme.font(12, .medium))
                .foregroundStyle(Theme.accent)
                .disabled(next == nil)
                .help("Show the rest in the viewer")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
