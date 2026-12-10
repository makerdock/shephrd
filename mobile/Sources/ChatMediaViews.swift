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
                    Image(systemName: "photo").font(.title3)
                    Text(media.unavailable ?? "Image no longer available").font(.footnote).multilineTextAlignment(.center)
                }
                .foregroundStyle(Theme.text3)
                .padding(.horizontal, 8)
                .frame(width: StripLayout.missingWidth, height: stripHeight)
                .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
                Text(media.fileName).font(.caption2).foregroundStyle(Theme.text3).lineLimit(1).truncationMode(.middle)
                    .frame(width: StripLayout.missingWidth, alignment: .leading)
            }
            .accessibilityElement(children: .combine)
        } else if failed && image == nil {
            // Gone (its Session closed before the server stored a copy): one small line with the file name, not an
            // empty full-width box.
            HStack(spacing: 6) {
                Image(systemName: "photo").font(.caption)
                // One line, even in a card's half-width column: the file name gives way first.
                Text(media.unavailable ?? "Image no longer available").font(.footnote).lineLimit(1).layoutPriority(1)
                Text(media.fileName).font(.footnote).foregroundStyle(Theme.text3.opacity(0.8)).lineLimit(1).truncationMode(.middle)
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
            Text(media.caption).font(.caption2).foregroundStyle(Theme.text3).lineLimit(1).truncationMode(.middle)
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
                    Label("Not available", systemImage: "video").font(.footnote).foregroundStyle(.white.opacity(0.7))
                } else {
                    ProgressView().tint(.white)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            Text(media.caption).font(.caption2).foregroundStyle(Theme.text3).lineLimit(1).truncationMode(.middle)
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
    @Environment(MobileStore.self) private var store
    /// Set by the chat, the card or the sent attachments this was opened from (the cover inherits the environment).
    @Environment(\.mediaSource) private var source
    let items: [ChatMedia]
    @State var selection: String

    var body: some View {
        let index = items.firstIndex { $0.src == selection } ?? 0
        // The file name and caption sit in the bottom bar (`ViewerCaptionBar`); the top one counts the images.
        FullScreenViewer(title: items.count > 1 ? "\(index + 1) of \(items.count)" : "", drivesOwnDrag: true) {
            TabView(selection: $selection) {
                ForEach(items) { m in
                    ViewerPage(media: m).tag(m.src)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: items.count > 1 ? .automatic : .never))
            .ignoresSafeArea()
        } bottom: {
            ViewerCaptionBar(media: items[index], origin: store.mediaOrigin(source)).id(items[index].src)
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

/// What the full-screen viewer says along its foot, on a gradient: first where the image came from (the Session in its
/// Workspace and "Started 2 hr. ago"; with no Session, the Workspace and when it was sent), then the file name and the
/// caption, clamped to 3 lines (a tap expands it). Nothing when there is none of it. Mirrors the Mac's `ViewerCaptionBar`.
struct ViewerCaptionBar: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let media: ChatMedia
    var origin: MediaOrigin? = nil
    @State private var expanded = false
    @State private var showsExactTime = false

    var body: some View {
        let name = media.fileName.trimmingCharacters(in: .whitespacesAndNewlines)
        let caption = media.alt.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = origin?.title ?? "", whenText = origin?.whenText()
        if !name.isEmpty || !caption.isEmpty || !title.isEmpty || whenText != nil {
            VStack(alignment: .leading, spacing: 3) {
                if !title.isEmpty || whenText != nil {
                    HStack(spacing: 8) {
                        if !title.isEmpty { Text(title).font(.subheadline.weight(.semibold)).lineLimit(1) }
                        if let whenText {
                            // A tap on it swaps in the exact time (no hover on a phone).
                            Text(showsExactTime ? (origin?.whenHelp() ?? whenText) : whenText)
                                .font(.footnote).foregroundStyle(.white.opacity(0.6))
                                .lineLimit(1).fixedSize().layoutPriority(1)
                                .onTapGesture { showsExactTime.toggle() }
                        }
                    }
                }
                if !name.isEmpty {
                    Text(name).font(.caption.weight(.medium)).foregroundStyle(.white.opacity(0.9)).lineLimit(1).truncationMode(.middle)
                }
                if !caption.isEmpty {
                    let text = Text(caption).font(.footnote).foregroundStyle(.white.opacity(0.85))
                        .lineLimit(expanded ? nil : 3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .fixedSize(horizontal: false, vertical: true)
                    if expanded { ScrollView { text }.frame(maxHeight: 200) } else { text }
                }
            }
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 18).padding(.top, 24).padding(.bottom, 12)
            .background(alignment: .bottom) {
                LinearGradient(colors: [.clear, .black.opacity(0.75)], startPoint: .top, endPoint: .bottom)
                    .ignoresSafeArea(edges: .bottom).allowsHitTesting(false)
            }
            .contentShape(Rectangle())
            .onTapGesture { withAnimation(reduceMotion ? Motion.reduced : Motion.quick) { expanded.toggle() } }
            .accessibilityElement(children: .combine)
            .accessibilityHint(expanded ? "Double tap to fold" : "Double tap to read all")
            .transition(.opacity)
        }
    }
}

extension EnvironmentValues {
    /// Where the media below sits (set by a chat, a card): the full-screen viewer opened from it says where it came from.
    @Entry var mediaSource: MediaSource? = nil
}

extension MobileStore {
    /// The viewer's first line for media at `source`: its Session (none for the Workspace agent) and Workspace, and when the
    /// Session started, else when the image was sent.
    func mediaOrigin(_ source: MediaSource?) -> MediaOrigin? {
        guard let source else { return nil }
        let o = source.orchestratorId.flatMap { id in workspaces.lazy.flatMap(\.orchestrators).first { $0.id == id } }
        let wsId = source.workspaceId ?? o?.workspaceId
        let workspace = wsId.flatMap { id in workspaces.first { $0.id == id } }?.displayName
        let isSession = o.map { !$0.isWorkspaceAgent } ?? false
        let origin = MediaOrigin(session: isSession ? o?.displayName : nil, workspace: workspace,
                                 startedAt: isSession ? o?.startedAt : nil, sentAt: source.sentAt)
        return origin.isEmpty ? nil : origin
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
        // A tap on the black around the image closes the viewer; a tap on the image does nothing (a double tap zooms).
        let single = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.singleTap(_:)))
        single.require(toFail: tap)
        s.addGestureRecognizer(single)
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
        @MainActor @objc func singleTap(_ g: UITapGestureRecognizer) {
            guard let iv = imageView, let image = iv.image, image.size.width > 0, image.size.height > 0 else { return }
            let b = iv.bounds
            // Where `.scaleAspectFit` draws the image inside the (screen-sized) image view, in the image view's own space,
            // so it holds zoomed in too.
            let k = min(b.width / image.size.width, b.height / image.size.height)
            let drawn = CGRect(x: b.midX - image.size.width * k / 2, y: b.midY - image.size.height * k / 2,
                               width: image.size.width * k, height: image.size.height * k)
            if !drawn.contains(g.location(in: iv)) { dismissal?.tapOut() }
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
