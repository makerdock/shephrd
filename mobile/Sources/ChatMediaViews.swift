import AVKit
import ImageIO
import SwiftUI
import UIKit

// Images and videos inline in the phone's chat, split by the Mac's own parser (`ChatMediaParser`,
// mac/Sources/Shephrd/Models/ChatMedia.swift, compiled in here). Local files come from the Mac through
// `GET /api/media?path=` (token-gated, read-only, and only for files under Shephrd's data dir or `/tmp/claude-*`; anything
// else is a 404 and shows as a small "Image no longer available" line). Chat images the server stored are
// `/api/media?path=<stored copy>&from=<original>` (server/src/media/chat-media.ts), so they outlive their Session, fetched through `PhoneMediaCache` (Media.swift).
// Needs-you cards draw their media with these same views (`CardMediaView`, CardMediaView.swift); 2 or more sit in one
// sideways row of same-height tiles (`CardMediaStrip`, CardMediaStrip.swift, sized by `StripLayout`). Each tile is a fixed full-width 16:10 box (the size isn't known before the
// bytes arrive), so a thumbnail arriving never re-lays out the list. Tap opens `ChatMediaViewer`.

/// Chat thumbnails by source and size (full width, so larger than the Needs-you strip's), decoded off the main thread
/// with `MediaDecode`. The bytes come through `PhoneMediaCache.data` (Media.swift): the Mac's `/api/media` with the
/// device token and pin, or `https://` directly.
@MainActor
final class ChatMediaCache {
    static let shared = ChatMediaCache()
    private let images = NSCache<NSString, UIImage>()
    /// Images put in by hand (`-cardFixture media`), by source, at any size.
    private var seeded: [String: UIImage] = [:]
    init() { images.countLimit = 200 }

    func cached(_ m: ChatMedia, maxPixel: Int) -> UIImage? { seeded[m.src] ?? images.object(forKey: "\(m.src)|\(maxPixel)" as NSString) }

    /// An image put in by hand for a fixture screenshot, used at every size.
    func seed(_ image: UIImage, for m: ChatMedia) { seeded[m.src] = image }

    func image(_ m: ChatMedia, maxPixel: Int, store: MobileStore) async -> UIImage? {
        if let hit = cached(m, maxPixel: maxPixel) { return hit }
        guard let a = m.attention, let data = await PhoneMediaCache.shared.data(a, store: store) else { return nil }
        let img = await Task.detached(priority: .utility) { MediaDecode.thumbnail(data, maxPixel: maxPixel).map { UIImage(cgImage: $0) } }.value
        if let img { images.setObject(img, forKey: "\(m.src)|\(maxPixel)" as NSString) }
        return img
    }
}

/// A message's markdown with its media inline, in reading order.
struct MediaText: View {
    let text: String

    var body: some View {
        let segments = Self.segments(text)
        if segments.count == 1, case .text(let t) = segments[0] {
            ReplyText(text: t)
        } else {
            let images = segments.flatMap { s -> [ChatMedia] in if case .media(let m) = s { return m.filter { $0.kind == .image } } else { return [] } }
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(segments.enumerated()), id: \.offset) { _, s in
                    switch s {
                    case .text(let t): ReplyText(text: t)
                    case .media(let items): MediaGroup(items: items, siblings: images)
                    }
                }
            }
        }
    }

    @MainActor private static var cache: [String: [ChatMediaSegment]] = [:]

    /// Split once per message text. No disk check here (the files are on the Mac); the route answers 404 instead.
    @MainActor static func segments(_ text: String) -> [ChatMediaSegment] {
        if let hit = cache[text] { return hit }
        let out = ChatMediaParser.segments(text)
        if cache.count > 2000 { cache.removeAll() }
        cache[text] = out
        return out
    }
}

/// A run of media, one under another at full width. `siblings` are the message's images, for paging in the viewer.
/// `columns` 2: two tiles across, each the same 16:10 tile at half width (a Needs-you card, `CardMediaView`).
struct MediaGroup: View {
    let items: [ChatMedia]
    let siblings: [ChatMedia]
    var columns = 1
    @State private var viewing: ChatMedia?

    var body: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10, alignment: .top), count: max(1, columns)),
                  alignment: .leading, spacing: 12) {
            ForEach(items) { m in
                switch m.kind {
                case .image: MediaTile(media: m) { viewing = m }
                case .video: VideoTile(media: m)
                }
            }
        }
        .fullScreenCover(item: $viewing) { m in
            ChatMediaViewer(items: siblings.isEmpty ? [m] : siblings, selection: m.src)
        }
    }
}

private let tileAspect: CGFloat = 10.0 / 16.0

/// A Needs-you card's strip (`CardMediaStrip`, 2 or more items): every tile this tall, its width following the aspect.
/// Mirrors the Mac's `MediaLayout.stripSize`.
enum StripLayout {
    static let height: CGFloat = 180
    static let minWidth: CGFloat = 70
    /// At most this wide, so the next tile always peeks in at the card's edge, even after a 16:9 video.
    static let maxWidth: CGFloat = 280
    /// A gone image's placeholder tile.
    static let missingWidth: CGFloat = 120

    /// `height` tall, the width from `pixels` (nil: unknown, or a video: 16:9), clamped to `minWidth`…`maxWidth`.
    static func width(pixels: CGSize?, height: CGFloat = height) -> CGFloat {
        guard let p = pixels, p.width > 0, p.height > 0 else { return min(maxWidth, (height * 16 / 9).rounded()) }
        return min(maxWidth, max(minWidth, (height * p.width / p.height).rounded()))
    }
}

struct MediaTile: View {
    @Environment(MobileStore.self) private var store
    let media: ChatMedia
    /// In a card's strip (`CardMediaStrip`): this tall, as wide as the image's aspect, the caption the tile's width.
    var stripHeight: CGFloat? = nil
    let open: () -> Void
    @State private var image: UIImage?
    @State private var failed = false
    private let maxPixel = 1200

    init(media: ChatMedia, stripHeight: CGFloat? = nil, open: @escaping () -> Void) {
        self.media = media
        self.stripHeight = stripHeight
        self.open = open
    }

    /// The strip tile's width: the size the server reported, else the decoded image's (it changes the row's width only,
    /// never its height), else 16:9 until it arrives.
    private func stripTileWidth(_ height: CGFloat) -> CGFloat {
        if let w = media.pixelWidth, let h = media.pixelHeight, w > 0, h > 0 {
            return StripLayout.width(pixels: CGSize(width: w, height: h), height: height)
        }
        return StripLayout.width(pixels: image?.size, height: height)
    }

    var body: some View {
        if failed && image == nil, let stripHeight {
            // Gone, in a card's strip: a tile as tall as the others, so the row keeps its shape.
            VStack(alignment: .leading, spacing: 5) {
                VStack(spacing: 6) {
                    Image(systemName: "photo").font(Theme.text(.title3))
                    Text(media.unavailable ?? "Image no longer available").font(Theme.text(.footnote)).multilineTextAlignment(.center)
                }
                .foregroundStyle(Theme.text3)
                .padding(.horizontal, 8)
                .frame(width: StripLayout.missingWidth, height: stripHeight)
                .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
                Text(media.fileName).font(Theme.text(.caption2)).foregroundStyle(Theme.text3).lineLimit(1).truncationMode(.middle)
                    .frame(width: StripLayout.missingWidth, alignment: .leading)
            }
            .accessibilityElement(children: .combine)
        } else if failed && image == nil {
            // Gone (its Session closed before the server stored a copy): one small line with the file name, not an
            // empty full-width box.
            HStack(spacing: 6) {
                Image(systemName: "photo").font(Theme.text(.caption))
                // One line, even in a card's half-width column: the file name gives way first.
                Text(media.unavailable ?? "Image no longer available").font(Theme.text(.footnote)).lineLimit(1).layoutPriority(1)
                Text(media.fileName).font(Theme.text(.footnote)).foregroundStyle(Theme.text3.opacity(0.8)).lineLimit(1).truncationMode(.middle)
            }
            .foregroundStyle(Theme.text3)
            .padding(.horizontal, 10).padding(.vertical, 6)
            .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
            .accessibilityElement(children: .combine)
        } else {
            tile
        }
    }

    private var tile: some View {
        let stripWidth = stripHeight.map { stripTileWidth($0) }
        return VStack(alignment: .leading, spacing: 5) {
            Button(action: open) {
                box(stripWidth: stripWidth)
                    .overlay {
                        if let image {
                            Image(uiImage: image).resizable().scaledToFit()
                        } else {
                            ProgressView()
                        }
                    }
                    .background(Theme.surface2)
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
            }
            .buttonStyle(.plain)
            .disabled(image == nil)
            .accessibilityLabel(media.alt.isEmpty ? "Image" : media.alt)
            Text(media.caption).font(Theme.text(.caption2)).foregroundStyle(Theme.text3).lineLimit(1).truncationMode(.middle)
                .frame(width: stripWidth, alignment: .leading)
        }
        .task(id: media.src) {
            if image == nil { image = ChatMediaCache.shared.cached(media, maxPixel: maxPixel) }
            guard image == nil else { return }
            image = await ChatMediaCache.shared.image(media, maxPixel: maxPixel, store: store)
            // A dropped connection or a busy Mac is tried once more before the "no longer available" line.
            if image == nil {
                try? await Task.sleep(for: .seconds(1.5))
                guard !Task.isCancelled else { return }
                image = await ChatMediaCache.shared.image(media, maxPixel: maxPixel, store: store)
            }
            failed = image == nil
        }
    }
}

extension MediaTile {
    /// The tile's empty box: a fixed size in a strip, else the full-width 16:10 box.
    @ViewBuilder fileprivate func box(stripWidth: CGFloat?) -> some View {
        if let stripWidth, let stripHeight {
            Color.clear.frame(width: stripWidth, height: stripHeight)
        } else {
            Color.clear
                .aspectRatio(1 / tileAspect, contentMode: .fit)
                .frame(maxWidth: .infinity)
        }
    }
}

/// An inline muted player with controls, in a fixed 16:9 box (`stripHeight` tall in a card's strip).
struct VideoTile: View {
    @Environment(MobileStore.self) private var store
    let media: ChatMedia
    var stripHeight: CGFloat? = nil
    @State private var player: AVPlayer?
    @State private var failed = false

    var body: some View {
        let stripWidth = stripHeight.map { StripLayout.width(pixels: nil, height: $0) }
        VStack(alignment: .leading, spacing: 5) {
            Group {
                if let stripWidth, let stripHeight {
                    Color.black.frame(width: stripWidth, height: stripHeight)
                } else {
                    Color.black.aspectRatio(16.0 / 9.0, contentMode: .fit).frame(maxWidth: .infinity)
                }
            }
            .overlay {
                if let player {
                    VideoPlayer(player: player)
                } else if failed {
                    Label("Not available", systemImage: "video").font(Theme.text(.footnote)).foregroundStyle(.white.opacity(0.7))
                } else {
                    ProgressView().tint(.white)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            Text(media.caption).font(Theme.text(.caption2)).foregroundStyle(Theme.text3).lineLimit(1).truncationMode(.middle)
                .frame(width: stripWidth, alignment: .leading)
        }
        .task(id: media.src) {
            guard player == nil else { return }
            guard let a = media.attention, let file = await PhoneMediaCache.shared.playable(a, store: store) else { failed = true; return }
            let p = AVPlayer(url: file)
            p.isMuted = true
            player = p
        }
        .onDisappear { player?.pause() }
    }
}

/// Full screen: swipe between the message's images, pinch or double-tap to zoom, Done or a swipe down to close
/// (`FullScreenViewer`; not while zoomed in).
struct ChatMediaViewer: View {
    let items: [ChatMedia]
    @State var selection: String

    var body: some View {
        let index = items.firstIndex { $0.src == selection } ?? 0
        FullScreenViewer(title: items[index].caption, subtitle: items.count > 1 ? "\(index + 1) of \(items.count)" : nil,
                         drivesOwnDrag: true) {
            TabView(selection: $selection) {
                ForEach(items) { m in
                    ViewerPage(media: m).tag(m.src)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: items.count > 1 ? .automatic : .never))
            .ignoresSafeArea()
        }
        // A hardware keyboard: esc closes it (as VoiceOver's escape does), ← / → the previous / next image.
        .escapeDismisses([
            KeyBinding(.previousItem, enabled: index > 0) { step(-1) },
            KeyBinding(.nextItem, enabled: index < items.count - 1) { step(1) },
        ])
    }

    private func step(_ delta: Int) {
        let ids = items.map(\.src)
        if let next = ShortcutCatalog.adjacent(ids, from: selection, by: delta) { withAnimation(Motion.standard) { selection = next } }
    }
}

private struct ViewerPage: View {
    @Environment(MobileStore.self) private var store
    let media: ChatMedia
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image { ZoomableImage(image: image) } else { ProgressView().tint(.white) }
        }
        .task(id: media.src) {
            image = ChatMediaCache.shared.cached(media, maxPixel: 1200)
            if let full = await ChatMediaCache.shared.image(media, maxPixel: 4096, store: store) { image = full }
        }
    }
}

/// `UIScrollView` zoom: pinch, double-tap to toggle 1× and 2.5×, image centred. At 1×, a drag down closes the viewer
/// (`FullScreenViewer`'s swipe-down, fed from a pan recognizer here: a SwiftUI drag over the scroll view took its pinch
/// and double-tap); zoomed in, a drag pans the image.
private struct ZoomableImage: UIViewRepresentable {
    @Environment(\.viewerDismissal) private var dismissal
    let image: UIImage

    func makeUIView(context: Context) -> UIScrollView {
        let s = UIScrollView()
        s.minimumZoomScale = 1
        s.maximumZoomScale = 6
        s.showsVerticalScrollIndicator = false
        s.showsHorizontalScrollIndicator = false
        s.delegate = context.coordinator
        let iv = UIImageView(image: image)
        iv.contentMode = .scaleAspectFit
        iv.translatesAutoresizingMaskIntoConstraints = false
        s.addSubview(iv)
        NSLayoutConstraint.activate([
            iv.widthAnchor.constraint(equalTo: s.frameLayoutGuide.widthAnchor),
            iv.heightAnchor.constraint(equalTo: s.frameLayoutGuide.heightAnchor),
            iv.leadingAnchor.constraint(equalTo: s.contentLayoutGuide.leadingAnchor),
            iv.trailingAnchor.constraint(equalTo: s.contentLayoutGuide.trailingAnchor),
            iv.topAnchor.constraint(equalTo: s.contentLayoutGuide.topAnchor),
            iv.bottomAnchor.constraint(equalTo: s.contentLayoutGuide.bottomAnchor),
        ])
        context.coordinator.imageView = iv
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.doubleTap(_:)))
        tap.numberOfTapsRequired = 2
        s.addGestureRecognizer(tap)
        let pan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.pan(_:)))
        pan.delegate = context.coordinator
        s.addGestureRecognizer(pan)
        return s
    }

    func updateUIView(_ s: UIScrollView, context: Context) {
        if context.coordinator.imageView?.image !== image { context.coordinator.imageView?.image = image }
        context.coordinator.dismissal = dismissal
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator: NSObject, UIScrollViewDelegate, UIGestureRecognizerDelegate {
        weak var imageView: UIImageView?
        var dismissal: ViewerDismissal?
        func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }

        /// The swipe-down starts only at 1× and only for a drag that is mostly downward: sideways goes to the pages.
        func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
            guard let pan = g as? UIPanGestureRecognizer, let s = pan.view as? UIScrollView else { return true }
            guard dismissal != nil, s.zoomScale <= s.minimumZoomScale + 0.01 else { return false }
            let v = pan.velocity(in: s)
            return pan.numberOfTouches == 1 && v.y > 0 && v.y > abs(v.x) * 1.2
        }

        /// Alongside the scroll view's own pan (at 1× it has nothing to scroll): exclusive, that one won and this never ran.
        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            other === (g.view as? UIScrollView)?.panGestureRecognizer
        }

        @MainActor @objc func pan(_ g: UIPanGestureRecognizer) {
            guard let dismissal else { return }
            // In window points: the scroll view itself moves with the drag.
            let t = g.translation(in: nil)
            switch g.state {
            case .changed: dismissal.changed(CGSize(width: t.x, height: t.y))
            case .ended, .cancelled, .failed:
                // As SwiftUI's `predictedEndTranslation`: where a flick at this speed would come to rest.
                dismissal.ended(predictedEnd: t.y + g.velocity(in: nil).y * 0.25)
            default: break
            }
        }
        @objc func doubleTap(_ g: UITapGestureRecognizer) {
            guard let s = g.view as? UIScrollView else { return }
            if s.zoomScale > 1.01 { s.setZoomScale(1, animated: true); return }
            let p = g.location(in: imageView)
            let w = s.bounds.width / 2.5, h = s.bounds.height / 2.5
            s.zoom(to: CGRect(x: p.x - w / 2, y: p.y - h / 2, width: w, height: h), animated: true)
        }
    }
}
