import AppKit
import AVKit
import ImageIO
import SwiftUI

// Images and videos inline in the chat (Workspace agent and Session chats): `MediaText` splits a message with
// `ChatMediaParser` (Models/ChatMedia.swift) into markdown runs and `MediaGroupView`s. Thumbnails are decoded and
// downsampled off the main thread and cached per path + mtime (`ChatMediaCache`); each tile's frame comes from the image's
// header before it decodes, so a thumbnail arriving never re-lays out the thread. Click opens `ChatMediaViewerOverlay`.
//
// With This Mac active, the Mac reads local files straight from disk (it runs next to the server), and `/api/media?path=`
// URLs name a local file too. With a remote server active the files are on that box, so every path goes through its
// `/api/media` route with the token and pin (`ChatMedia.remoteURL(on:)`, `APIClient.fetch`), like the iPhone; videos
// are downloaded to a temp file first (`RemoteMediaFile`), since AVFoundation can't send the token.
//
// Needs-you cards draw their media with the same views (`CardMediaView`, CardMediaView.swift): the same thumbnail,
// "Image no longer available" line, inline video and full-size viewer, with the card lane's size cap; a card with 2 or
// more puts them in one sideways row of same-height tiles (`CardMediaStrip`, CardMediaStrip.swift).

// MARK: - Layout

enum MediaLayout {
    /// Widest a thumbnail draws in the chat lane.
    static let maxWidth: CGFloat = 480
    static let maxHeight: CGFloat = 360
    static let captionHeight: CGFloat = 16
    /// A video, or an image whose size isn't known up front (a remote URL): a fixed 16:9 box.
    static let unknownAspect: CGFloat = 9.0 / 16.0
    /// A Needs-you card's single tile (`CardMediaView`): the same rule, capped to the card's lane.
    static let cardMaxSide: CGFloat = 150
    /// A Needs-you card with 2 or more images or videos (`CardMediaStrip`): one sideways row, every tile this tall.
    static let stripHeight: CGFloat = 220
    /// A strip tile's width follows its aspect, within these (a very tall or very wide screenshot is letterboxed). At
    /// most 300 so the next tile always peeks in at the card's edge, even after a 16:9 video.
    static let stripMinWidth: CGFloat = 90
    static let stripMaxWidth: CGFloat = 300

    /// A strip tile for an image of `pixels` (nil: unknown, or a video): `height` tall, the width from the aspect
    /// (16:9 when unknown), clamped to `stripMinWidth`…`stripMaxWidth` (letterboxed past it).
    static func stripSize(pixels: CGSize?, height: CGFloat = stripHeight) -> CGSize {
        guard let p = pixels, p.width > 0, p.height > 0 else {
            return CGSize(width: min(stripMaxWidth, (height / unknownAspect).rounded()), height: height)
        }
        let w = (height * p.width / p.height).rounded()
        return CGSize(width: min(stripMaxWidth, max(stripMinWidth, w)), height: height)
    }

    /// The tile for an image of `pixels` (nil: unknown): 2 pixels per point (screenshots are retina), at most
    /// `maxWidth` × `maxHeight`, aspect kept.
    static func size(pixels: CGSize?, maxWidth: CGFloat = maxWidth, maxHeight: CGFloat = maxHeight) -> CGSize {
        guard let p = pixels, p.width > 0, p.height > 0 else {
            return CGSize(width: maxWidth, height: (maxWidth * unknownAspect).rounded())
        }
        var w = min(maxWidth, max(48, p.width / 2))
        var h = w * p.height / p.width
        if h > maxHeight { h = maxHeight; w = h * p.width / p.height }
        return CGSize(width: w.rounded(), height: h.rounded())
    }
}

// MARK: - Cache

/// Decoded thumbnails and image sizes, keyed by path + modification time (an overwritten screenshot is re-read). Safe
/// from any thread: decoding runs in detached tasks.
final class ChatMediaCache: @unchecked Sendable {
    static let shared = ChatMediaCache()

    private let images = NSCache<NSString, NSImage>()
    private var sizes: [String: CGSize] = [:]
    /// Images put in by hand for off-screen renders (`seed`), by source, at any size.
    private var seeded: [String: NSImage] = [:]
    private let lock = NSLock()
    /// This Mac's own server, for files served by a route other than `/api/media` (`ChatMedia.isServed`).
    private static let local = APIClient()

    init() { images.countLimit = 300 }

    /// `path|mtime`, or nil when the file isn't there.
    static func fileKey(_ path: String) -> String? {
        var st = stat()
        guard stat(path, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { return nil }
        return "\(path)|\(st.st_mtimespec.tv_sec).\(st.st_mtimespec.tv_nsec)"
    }

    /// `api`: the active server's client when it is remote (nil for This Mac), so a path is keyed by its served URL.
    private func key(_ m: ChatMedia, api: APIClient? = nil) -> String? {
        if let api, let u = m.remoteURL(on: api) { return u.absoluteString }
        if m.isServed { return m.src }
        if let p = m.localPath { return Self.fileKey(p) }
        return m.src
    }

    /// The image's pixel size from its header (no decode), for a local file; nil for remote or unreadable. Cheap
    /// enough for the main thread (a stat, and a header read once per path + mtime).
    func pixelSize(_ m: ChatMedia, api: APIClient? = nil) -> CGSize? {
        if let w = m.pixelWidth, let h = m.pixelHeight, w > 0, h > 0 { return CGSize(width: w, height: h) }
        lock.lock(); let seed = seeded[m.src]; lock.unlock()
        if let seed { return seed.representations.first.map { CGSize(width: $0.pixelsWide, height: $0.pixelsHigh) } ?? seed.size }
        if let api, m.remoteURL(on: api) != nil { return nil }
        guard m.kind == .image, let path = m.localPath, let k = Self.fileKey(path) else { return nil }
        lock.lock(); let hit = sizes[k]; lock.unlock()
        if let hit { return hit }
        guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? CGFloat, let h = props[kCGImagePropertyPixelHeight] as? CGFloat
        else { return nil }
        // EXIF orientations 5–8 are rotated a quarter turn.
        let o = props[kCGImagePropertyOrientation] as? Int ?? 1
        let size = o >= 5 ? CGSize(width: h, height: w) : CGSize(width: w, height: h)
        lock.lock(); sizes[k] = size; lock.unlock()
        return size
    }

    /// A thumbnail already decoded at `maxPixel`, so a row built again (scrolling back) draws it in its first frame.
    func cached(_ m: ChatMedia, maxPixel: Int, api: APIClient? = nil) -> NSImage? {
        lock.lock(); let seed = seeded[m.src]; lock.unlock()
        if let seed { return seed }
        guard let k = key(m, api: api) else { return nil }
        return images.object(forKey: "\(k)|\(maxPixel)" as NSString)
    }

    /// The image downsampled to `maxPixel` on its long side, decoded off the main thread.
    /// `api`: the active server's client when it is remote; a path is then fetched from its `/api/media`, not the disk.
    func image(_ m: ChatMedia, maxPixel: Int, api: APIClient? = nil) async -> NSImage? {
        if let hit = cached(m, maxPixel: maxPixel, api: api) { return hit }
        // A remote server's file, or one This Mac serves from another route (an artifact's image, an idea's logo).
        let server = api ?? (m.isServed ? Self.local : nil)
        let served = server.flatMap { m.remoteURL(on: $0) }
        let path = served == nil ? m.localPath : nil, src = m.src
        let decoded: NSImage? = await Task.detached(priority: .utility) { () -> NSImage? in
            if let served, let api = server {
                guard let (data, response) = try? await api.fetch(served), (200..<300).contains(response.statusCode),
                      let cg = MediaDecode.thumbnail(data, maxPixel: maxPixel) else { return nil }
                let img = NSImage(size: NSSize(width: cg.width, height: cg.height))
                img.addRepresentation(NSBitmapImageRep(cgImage: cg))
                return img
            }
            if let path {
                guard let s = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil) else { return nil }
                return Self.downsample(s, maxPixel: maxPixel)
            }
            // The web: `https://` only, like the Needs-you media (`MediaDecode.resolve`).
            guard let url = URL(string: src), url.scheme?.lowercased() == "https",
                  let (data, response) = try? await URLSession.shared.data(from: url),
                  (response as? HTTPURLResponse).map({ (200..<300).contains($0.statusCode) }) ?? true,
                  let cg = MediaDecode.thumbnail(data, maxPixel: maxPixel)
            else { return nil }
            let img = NSImage(size: NSSize(width: cg.width, height: cg.height))
            img.addRepresentation(NSBitmapImageRep(cgImage: cg))
            return img
        }.value
        if let decoded, let k = key(m, api: api) { images.setObject(decoded, forKey: "\(k)|\(maxPixel)" as NSString) }
        return decoded
    }

    /// An image put in by hand for an off-screen render (the card fixtures' thumbnails and logos), used at every size.
    func seed(_ image: NSImage, for m: ChatMedia) {
        lock.lock(); seeded[m.src] = image; lock.unlock()
    }

    /// Synchronous decode for off-screen renders (`--render-media`), which can't wait for a task.
    func preload(_ m: ChatMedia, maxPixel: Int) {
        guard let path = m.localPath, let k = key(m),
              let s = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
              let img = Self.downsample(s, maxPixel: maxPixel) else { return }
        images.setObject(img, forKey: "\(k)|\(maxPixel)" as NSString)
    }

    private static func downsample(_ src: CGImageSource, maxPixel: Int) -> NSImage? {
        guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
        ] as CFDictionary) else { return nil }
        let img = NSImage(size: NSSize(width: cg.width, height: cg.height))
        img.addRepresentation(NSBitmapImageRep(cgImage: cg))
        return img
    }
}

// MARK: - Message text with media

/// A message's markdown with its images and videos drawn inline, in reading order. Plain text (most messages) goes
/// straight to `MarkdownText`.
struct MediaText: View {
    @Environment(AppStore.self) private var store: AppStore?
    var text: String
    var workspaceId: String? = nil
    /// The text runs' width (the media groups size themselves).
    var textMaxWidth: CGFloat = 620

    var body: some View {
        let segments = Self.segments(text, remote: store?.isRemote == true)
        if segments.count == 1, case .text(let t) = segments[0] {
            ReplyText(text: t, workspaceId: workspaceId).frame(maxWidth: textMaxWidth, alignment: .leading)
        } else {
            let images = segments.flatMap { s -> [ChatMedia] in if case .media(let m) = s { return m.filter { $0.kind == .image } } else { return [] } }
            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(segments.enumerated()), id: \.offset) { _, segment in
                    switch segment {
                    case .text(let t):
                        ReplyText(text: t.trimmingCharacters(in: .newlines), workspaceId: workspaceId)
                            .frame(maxWidth: textMaxWidth, alignment: .leading)
                    case .media(let items):
                        MediaGroupView(items: items, siblings: images)
                    }
                }
            }
        }
    }

    /// Split once per message text: a row built again (scrolling, a new message below) doesn't parse again.
    /// Keyed by `remote` too: a remote server's paths can't be checked on this disk, so none is filtered out there.
    @MainActor private static var cache: [String: [ChatMediaSegment]] = [:]

    @MainActor static func segments(_ text: String, remote: Bool = false) -> [ChatMediaSegment] {
        let key = remote ? "remote|" + text : text
        if let hit = cache[key] { return hit }
        let out = ChatMediaParser.segments(text, exists: remote ? nil : { FileManager.default.fileExists(atPath: $0) })
        if cache.count > 2000 { cache.removeAll() }
        cache[key] = out
        return out
    }
}

/// One run of media, wrapping like a row of chips. `siblings` are the message's images, so the viewer's arrows go
/// through all of them.
struct MediaGroupView: View {
    @Environment(AppStore.self) private var store
    var items: [ChatMedia]
    var siblings: [ChatMedia]
    var alignment: HorizontalAlignment = .leading
    /// The largest tile: the chat lane's by default, a Needs-you card's in `CardMediaView`.
    var maxSize = CGSize(width: MediaLayout.maxWidth, height: MediaLayout.maxHeight)

    var body: some View {
        FlowRow(spacing: 10) {
            ForEach(items) { m in
                switch m.kind {
                case .image:
                    ChatMediaThumb(media: m, api: store.remoteAPI, maxSize: maxSize) {
                        let all = siblings.isEmpty ? [m] : siblings
                        store.mediaViewer = ChatMediaViewerState(items: all, index: all.firstIndex(of: m) ?? 0)
                    }
                case .video:
                    InlineVideo(media: m, maxWidth: maxSize.width)
                }
            }
        }
    }
}

/// A rounded thumbnail with its caption. Its frame is fixed from the image header before anything decodes.
struct ChatMediaThumb: View {
    var media: ChatMedia
    /// The remote server's client (nil for This Mac): `AppStore.remoteAPI`.
    var api: APIClient? = nil
    var open: () -> Void
    private let size: CGSize
    private let maxSize: CGSize
    private let maxPixel: Int
    /// In a card's strip (`CardMediaStrip`): every tile this tall, the caption exactly the tile's width.
    private let stripHeight: CGFloat?
    @State private var image: NSImage?
    @State private var missing = false
    @State private var hover = false

    init(media: ChatMedia, api: APIClient? = nil, maxSize: CGSize = CGSize(width: MediaLayout.maxWidth, height: MediaLayout.maxHeight),
         stripHeight: CGFloat? = nil, open: @escaping () -> Void) {
        self.media = media
        self.api = api
        self.open = open
        self.stripHeight = stripHeight
        let pixels = ChatMediaCache.shared.pixelSize(media, api: api)
        self.maxSize = maxSize
        size = stripHeight.map { MediaLayout.stripSize(pixels: pixels, height: $0) }
            ?? MediaLayout.size(pixels: pixels, maxWidth: maxSize.width, maxHeight: maxSize.height)
        maxPixel = Self.maxPixel(for: size)
        let cached = ChatMediaCache.shared.cached(media, maxPixel: maxPixel, api: api)
        _image = State(initialValue: cached)
        // A file already gone from this Mac shows its placeholder from the first frame, not a big empty box first.
        let gone = cached == nil && api == nil && !media.isRemote
            && media.localPath.map { !FileManager.default.fileExists(atPath: $0) } == true
        _missing = State(initialValue: gone)
    }

    /// The thumbnail's decode size for a tile of `size` (retina), the cache key off-screen renders preload under.
    static func maxPixel(for size: CGSize) -> Int { Int(max(size.width, size.height) * 2) }

    var body: some View {
        if missing && image == nil, let stripHeight {
            // In a card's strip: a tile as tall as the others, so the row keeps its shape.
            MissingMediaTile(media: media, height: stripHeight)
                .help(media.originalPath ?? media.localPath ?? media.src)
                .contextMenu { MediaMenu(media: media) }
        } else if missing && image == nil {
            MissingMediaChip(media: media)
                .help(media.originalPath ?? media.localPath ?? media.src)
                .contextMenu { MediaMenu(media: media) }
        } else {
            thumb
        }
    }

    private var thumb: some View {
        VStack(alignment: .leading, spacing: 5) {
            Button(action: { if !missing { open() } }) {
                ZStack {
                    RoundedRectangle(cornerRadius: MediaShape.radius).fill(Theme.canvas)
                    if let image {
                        Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fit)
                            .transition(.opacity)
                    }
                }
                .frame(width: size.width, height: size.height)
                .clipShape(RoundedRectangle(cornerRadius: MediaShape.radius))
                .overlay(RoundedRectangle(cornerRadius: MediaShape.radius).stroke(hover ? Theme.ink : Theme.line, lineWidth: 1))
                .contentShape(RoundedRectangle(cornerRadius: MediaShape.radius))
            }
            .buttonStyle(.plain)
            .onHover { hover = $0 }
            // The image fading in when it has loaded, and the hairline turning ink on hover. The tile's size is fixed
            // before the image arrives, so nothing in the thread moves.
            .motion(Motion.quick, value: image == nil)
            .motion(Motion.quick, value: hover)
            .accessibilityLabel(media.alt.isEmpty ? "Image \(media.fileName)" : media.alt)
            .help(api == nil ? (media.originalPath ?? media.localPath ?? media.src) : media.src)
            .contextMenu { MediaMenu(media: media) }
            MediaCaption(text: media.caption, width: size.width, minWidth: stripHeight == nil ? min(160, maxSize.width) : 0)
        }
        .task(id: media.src) {
            guard image == nil, !missing else { return }
            image = await ChatMediaCache.shared.image(media, maxPixel: maxPixel, api: api)
            // A dropped connection or a busy server is tried once more before the "no longer available" line.
            if image == nil {
                try? await Task.sleep(for: .seconds(1.5))
                guard !Task.isCancelled else { return }
                image = await ChatMediaCache.shared.image(media, maxPixel: maxPixel, api: api)
            }
            missing = image == nil
        }
    }
}

/// An image whose file is gone (its Session closed before the server stored a copy): one small line with the file name,
/// not a thumbnail-sized empty box.
struct MissingMediaChip: View {
    var media: ChatMedia

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "photo").font(.system(size: 11))
            // One line, even in a card's narrow column: the file name gives way (truncates) first.
            Text(media.unavailable ?? "Image no longer available").font(Theme.font(11.5)).lineLimit(1).layoutPriority(1)
            Text(media.fileName).font(Theme.mono(11)).foregroundStyle(Theme.textFaint)
                .lineLimit(1).truncationMode(.middle)
        }
        .foregroundStyle(Theme.text)
        .padding(.horizontal, 11).padding(.vertical, 5)
        .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
        .frame(maxWidth: 420, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// An image whose file is gone, in a card's strip (`CardMediaStrip`): a tile the strip's height with the same words as
/// `MissingMediaChip`, the file name as its caption.
struct MissingMediaTile: View {
    var media: ChatMedia
    var height: CGFloat
    static let width: CGFloat = 150

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            VStack(spacing: 6) {
                Image(systemName: "photo").font(.system(size: 18))
                Text(media.unavailable ?? "Image no longer available").font(Theme.font(11.5)).multilineTextAlignment(.center)
            }
            .foregroundStyle(Theme.text)
            .padding(.horizontal, 10)
            .frame(width: Self.width, height: height)
            .background(RoundedRectangle(cornerRadius: MediaShape.radius).fill(Theme.canvas))
            .overlay(RoundedRectangle(cornerRadius: MediaShape.radius).stroke(Theme.line, lineWidth: 1))
            MediaCaption(text: media.fileName, width: Self.width, minWidth: 0)
        }
        .accessibilityElement(children: .combine)
    }
}

struct MediaCaption: View {
    var text: String
    var width: CGFloat
    /// A short caption under a narrow tile still gets this much room (no wider than the tile's lane allows).
    var minWidth: CGFloat = 160

    var body: some View {
        Text(text)
            .font(Theme.font(11.5)).foregroundStyle(Theme.text)
            .lineLimit(1).truncationMode(.middle)
            .frame(width: max(width, minWidth), height: MediaLayout.captionHeight, alignment: .leading)
    }
}

/// Open in the default app, reveal in Finder, copy the path. On a remote server only "Copy Path" (the file is on that box).
struct MediaMenu: View {
    @Environment(AppStore.self) private var store: AppStore?
    var media: ChatMedia

    var body: some View {
        if media.isServed {
            // An artifact's image or an idea's logo: on the server, with no file path of its own to open or copy.
            EmptyView()
        } else if store?.isRemote == true, !media.isRemote {
            Button("Copy Path") { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(media.src, forType: .string) }
        } else if let p = media.localPath {
            Button("Open in Default App") { NSWorkspace.shared.open(URL(fileURLWithPath: p)) }
            Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: p)]) }
            Button("Copy Path") { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(p, forType: .string) }
        } else if let u = URL(string: media.src) {
            Button("Open in Browser") { NSWorkspace.shared.open(u) }
            Button("Copy Link") { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(media.src, forType: .string) }
        }
    }
}

// MARK: - Video

/// An inline, muted player with controls in a fixed 16:9 box. Off-screen renders draw a still placeholder, since
/// `ImageRenderer` can't draw `AVPlayerView`.
struct InlineVideo: View {
    @Environment(\.renderingSnapshot) private var snapshot
    @Environment(AppStore.self) private var store: AppStore?
    var media: ChatMedia
    var maxWidth: CGFloat = MediaLayout.maxWidth
    /// In a card's strip (`CardMediaStrip`): a 16:9 box this tall, the caption exactly its width.
    var stripHeight: CGFloat? = nil
    /// On a remote server: the video downloaded through its `/api/media` (`RemoteMediaFile`).
    @State private var downloaded: URL?
    private var size: CGSize {
        stripHeight.map { MediaLayout.stripSize(pixels: nil, height: $0) } ?? MediaLayout.size(pixels: nil, maxWidth: maxWidth)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Group {
                if snapshot || url == nil {
                    // A video's still: black with a white play mark in both appearances, as the player itself is.
                    ZStack {
                        Color.black
                        Image(systemName: "play.circle.fill").font(.system(size: 38)).foregroundStyle(.white.opacity(0.85))
                    }
                } else if let url {
                    MutedPlayerView(url: url)
                }
            }
            .frame(width: size.width, height: size.height)
            .clipShape(RoundedRectangle(cornerRadius: MediaShape.radius))
            .overlay(RoundedRectangle(cornerRadius: MediaShape.radius).stroke(Theme.line, lineWidth: 1))
            .contextMenu { MediaMenu(media: media) }
            MediaCaption(text: media.caption, width: size.width, minWidth: stripHeight == nil ? min(160, maxWidth) : 0)
        }
        .task(id: media.src) {
            guard !snapshot, let api = store?.remoteAPI ?? (media.isServed ? store?.api : nil), let served = media.remoteURL(on: api) else { return }
            downloaded = await RemoteMediaFile.shared.local(served, api: api)
        }
    }

    private var url: URL? {
        if media.isServed { return downloaded }
        if let api = store?.remoteAPI, media.remoteURL(on: api) != nil { return downloaded }
        if let p = media.localPath { return FileManager.default.fileExists(atPath: p) ? URL(fileURLWithPath: p) : nil }
        return URL(string: media.src)
    }
}

/// `AVPlayerView` with inline controls, muted, never autoplaying; paused when it leaves the screen.
struct MutedPlayerView: NSViewRepresentable {
    var url: URL

    func makeNSView(context: Context) -> AVPlayerView {
        let v = AVPlayerView()
        v.controlsStyle = .inline
        v.showsFullScreenToggleButton = true
        v.videoGravity = .resizeAspect
        let player = AVPlayer(url: url)
        player.isMuted = true
        v.player = player
        return v
    }

    func updateNSView(_ v: AVPlayerView, context: Context) {
        if (v.player?.currentItem?.asset as? AVURLAsset)?.url != url {
            let player = AVPlayer(url: url)
            player.isMuted = true
            v.player = player
        }
    }

    static func dismantleNSView(_ v: AVPlayerView, coordinator: ()) { v.player?.pause() }
}

// MARK: - Viewer

struct ChatMediaViewerState: Equatable {
    var items: [ChatMedia]
    var index: Int

    var current: ChatMedia { items[min(max(index, 0), items.count - 1)] }
    func step(_ by: Int) -> ChatMediaViewerState {
        var s = self
        guard !items.isEmpty else { return s }
        s.index = (index + by + items.count) % items.count
        return s
    }
}

/// The full-size viewer over the whole window: pinch or ⌘+/⌘− to zoom, double-click to toggle fit and 100%, ← → between
/// the message's images (Home / End: first / last), Return to open the file, Esc (or ×, or a click outside the image) to
/// close. The keys come from `ViewerEscape` (a window monitor), so they work wherever key focus is.
struct ChatMediaViewerOverlay: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        if let v = store.mediaViewer {
            // Aqua redesign: closing and stepping go through `Motion`, so the viewer fades out and the next image
            // crossfades in, whoever opened it (the opener's own transaction animates the way in).
            ChatMediaViewer(state: v, close: { chatAnimate { store.mediaViewer = nil } }, move: { step in chatAnimate(Motion.quick) { store.mediaViewer = v.step(step) } })
                .transition(.opacity)
        }
    }
}

struct ChatMediaViewer: View {
    @Environment(\.renderingSnapshot) private var snapshot
    @Environment(AppStore.self) private var store: AppStore?
    var state: ChatMediaViewerState
    var close: () -> Void
    var move: (Int) -> Void
    @State private var image: NSImage?
    @State private var zoom = ZoomCommand()

    init(state: ChatMediaViewerState, close: @escaping () -> Void, move: @escaping (Int) -> Void) {
        self.state = state
        self.close = close
        self.move = move
        _image = State(initialValue: ChatMediaCache.shared.cached(state.current, maxPixel: 4096))
    }

    private var media: ChatMedia { state.current }

    /// Return opens the file only where there is one on this Mac: not for remote or served media (no cap either).
    private var canOpen: Bool { store?.isRemote != true && media.localPath != nil }

    private func openInDefaultApp() {
        if let p = media.localPath { NSWorkspace.shared.open(URL(fileURLWithPath: p)) }
    }

    /// A key from the window monitor. Stepping wraps, like the arrow buttons; Home / End go by the same `move`.
    private func perform(_ action: ViewerKeys.Action) {
        let n = state.items.count
        switch action {
        case .close: close()
        case .move(let by): if n > 1 { move(by) }
        case .first: if n > 1, state.index != 0 { move(-state.index) }
        case .last: if n > 1, state.index != n - 1 { move(n - 1 - state.index) }
        case .zoom(let kind): zoom.send(kind)
        case .open: if canOpen { openInDefaultApp() }
        }
    }

    var body: some View {
        ZStack {
            // The full-size viewer is always dark (a black scrim under a photo), in light mode too: its text and
            // buttons are fixed light inks (`ViewerInk`), not the theme's, which would be dark on the scrim in light.
            Color.black.opacity(0.9).contentShape(Rectangle()).onTapGesture(perform: close)
            Group {
                if let image {
                    if snapshot {
                        Image(nsImage: image).resizable().aspectRatio(contentMode: .fit).padding(.horizontal, 72).padding(.top, 64).padding(.bottom, ViewerCaptionBar.hasText(media) ? 120 : 64)
                    } else {
                        ZoomableImage(image: image, command: zoom, onClose: close)
                            .padding(.horizontal, 64).padding(.top, 56).padding(.bottom, ViewerCaptionBar.hasText(media) ? 96 : 24)
                    }
                } else if !snapshot {
                    ProgressView().controlSize(.small).tint(ViewerInk.strong)
                }
            }
            // One identity per image, so stepping crossfades and the opening image settles in from slightly small.
            .id(media.src)
            .motionTransition(Motion.overlay)
            if state.items.count > 1 {
                HStack {
                    ViewerButton(symbol: "chevron.left", help: "Previous (←)", key: "←") { move(-1) }
                    Spacer()
                    ViewerButton(symbol: "chevron.right", help: "Next (→)", key: "→") { move(1) }
                }
                .padding(.horizontal, 16)
            }
            VStack {
                HStack(spacing: 10) {
                    if state.items.count > 1 {
                        Text("\(state.index + 1) of \(state.items.count)").font(Theme.mono(12)).foregroundStyle(ViewerInk.muted)
                            .contentTransition(.numericText())
                    }
                    Spacer()
                    ViewerButton(symbol: "minus.magnifyingglass", help: "Zoom out (⌘−)", key: "⌘−") { zoom.send(.out) }
                    ViewerButton(symbol: "plus.magnifyingglass", help: "Zoom in (⌘+)", key: "⌘+") { zoom.send(.in) }
                    ViewerButton(symbol: "arrow.up.left.and.arrow.down.right", help: "Fit (⌘0)", key: "⌘0") { zoom.send(.fit) }
                    if canOpen {
                        ViewerButton(symbol: "arrow.up.forward.app", help: "Open in Default App (↩)", label: "Open", key: "↩", action: openInDefaultApp)
                    }
                    ViewerButton(symbol: "xmark", help: "Close (Esc)", key: "esc", action: close)
                }
                .padding(.horizontal, 18).padding(.top, 14)
                Spacer()
            }
            // Over the image's foot, never over a click that should close: only the bar's own text takes clicks.
            VStack {
                Spacer()
                ViewerCaptionBar(media: media).id(media.src)
            }
        }
        .motion(Motion.quick, value: image == nil)
        // The keys work wherever key focus is: before the image has loaded (always a moment on a remote server) and
        // while the composer's field kept focus (there only Esc: the field keeps every other key).
        .background(ViewerEscape(canOpen: canOpen, onAction: perform))
        .task(id: media.src) {
            let api = store?.remoteAPI
            image = ChatMediaCache.shared.cached(media, maxPixel: 4096, api: api)
            if image == nil { image = await ChatMediaCache.shared.image(media, maxPixel: 4096, api: api) }
        }
    }
}

/// The image's file name and its caption (the markdown alt text) along the foot of the viewer, on a gradient so it reads
/// on any image. The caption clamps to 3 lines; a click expands it (and folds it back). Nothing when it has neither.
/// A click on the bar never closes the viewer: it takes the click itself.
struct ViewerCaptionBar: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var media: ChatMedia
    @State private var expanded = false

    /// The title is the file name; a path or URL with none (an empty name) shows no title.
    static func title(_ m: ChatMedia) -> String { m.fileName.trimmingCharacters(in: .whitespacesAndNewlines) }
    static func caption(_ m: ChatMedia) -> String { m.alt.trimmingCharacters(in: .whitespacesAndNewlines) }
    static func hasText(_ m: ChatMedia) -> Bool { !title(m).isEmpty || !caption(m).isEmpty }

    var body: some View {
        let title = Self.title(media), caption = Self.caption(media)
        if !title.isEmpty || !caption.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                if !title.isEmpty {
                    Text(title).font(Theme.font(13, .semibold)).foregroundStyle(ViewerInk.strong)
                        .lineLimit(1).truncationMode(.middle)
                }
                if !caption.isEmpty {
                    let text = Text(caption).font(Theme.font(13)).foregroundStyle(ViewerInk.strong.opacity(0.85))
                        .lineLimit(expanded ? nil : 3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                    // Folded: the text itself (a ScrollView would also not draw in the off-screen renders).
                    if expanded { ScrollView { text }.frame(maxHeight: 220) } else { text }
                }
            }
            .frame(maxWidth: 720, alignment: .leading)
            .padding(.horizontal, 24).padding(.top, 28).padding(.bottom, 18)
            .frame(maxWidth: .infinity)
            .background(alignment: .bottom) {
                LinearGradient(colors: [.clear, .black.opacity(0.78)], startPoint: .top, endPoint: .bottom)
                    .allowsHitTesting(false)
            }
            .contentShape(Rectangle())
            .onTapGesture { withAnimation(reduceMotion ? Motion.reduced : Motion.quick) { expanded.toggle() } }
            .help(expanded ? "Click to fold" : "Click to expand")
            .accessibilityElement(children: .combine)
            .transition(.opacity)
        }
    }
}

private struct ViewerButton: View {
    var symbol: String
    var help: String
    /// A word beside the icon (the primary action), else the icon alone.
    var label: String?
    /// The shortcut, drawn as a key cap on the button (the tooltip says it too, but nobody waits for a tooltip).
    var key: String?
    var action: () -> Void
    @State private var hover = false

    init(symbol: String, help: String, label: String? = nil, key: String? = nil, action: @escaping () -> Void) {
        self.symbol = symbol
        self.help = help
        self.label = label
        self.key = key
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: symbol).font(.system(size: 13, weight: .medium)).foregroundStyle(ViewerInk.strong)
                if let label { Text(label).font(Theme.font(12, .medium)).foregroundStyle(ViewerInk.strong).lineLimit(1) }
                if let key { ViewerKeyCap(key) }
            }
            .padding(.horizontal, key == nil && label == nil ? 0 : 8)
            .frame(minWidth: 32, minHeight: 32)
            .background(Capsule().fill(Color.white.opacity(hover ? 0.24 : 0.12)))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .motion(Motion.quick, value: hover)
        .help(help)
        .accessibilityLabel(help)
    }
}

/// A key cap: the shortcut on its button. Hidden from VoiceOver (the button's label already names the key).
struct ViewerKeyCap: View {
    var key: String
    init(_ key: String) { self.key = key }

    var body: some View {
        Text(key).font(Theme.mono(10, .medium)).foregroundStyle(ViewerInk.muted).lineLimit(1).fixedSize()
            .padding(.horizontal, 4).frame(minWidth: 18, minHeight: 16)
            .background(RoundedRectangle(cornerRadius: 4, style: .continuous).fill(Color.white.opacity(0.08)))
            .overlay(RoundedRectangle(cornerRadius: 4, style: .continuous).strokeBorder(Color.white.opacity(0.22), lineWidth: 1))
            .accessibilityHidden(true)
    }
}

/// The viewer's inks: fixed, since it is dark in both appearances.
private enum ViewerInk {
    static let strong = Color(hex: 0xF0F4F4)
    static let muted = Color(hex: 0x94A0A1)
}

/// The corner of an inline image or video tile (Aqua redesign: 12, between a row's 10 and a card's 18).
enum MediaShape {
    static let radius: CGFloat = 12
}

/// A zoom request from the toolbar to the scroll view, as a counter so the same command twice still fires.
struct ZoomCommand: Equatable {
    enum Kind { case `in`, out, fit }
    var kind: Kind = .fit
    var serial = 0
    mutating func send(_ k: Kind) { kind = k; serial += 1 }
}

/// What a key does in the viewer, decided apart from any `NSEvent` so it can be tested.
enum ViewerKeys {
    enum Action: Equatable {
        case close, first, last, open
        case move(Int)
        case zoom(ZoomCommand.Kind)
    }

    /// `textFocus`: a text field or editor is first responder, so every key but Esc stays the field's. `canOpen`: the
    /// image is a local file (Return and ⌘O do nothing, and pass through, when not). Arrow keys carry `.numericPad` and
    /// `.function`, so only ⌘, ⌥, ⌃ and ⇧ count as modifiers.
    static func action(keyCode: UInt16, characters: String?, modifiers: NSEvent.ModifierFlags, textFocus: Bool, canOpen: Bool) -> Action? {
        if keyCode == 53 { return .close }
        if textFocus { return nil }
        let mods = modifiers.intersection([.command, .option, .control, .shift])
        if mods.isEmpty {
            switch keyCode {
            case 123: return .move(-1)                // ←
            case 124: return .move(1)                 // →
            case 115: return .first                   // Home
            case 119: return .last                    // End
            case 36, 76: return canOpen ? .open : nil // Return, keypad Enter
            default: return nil
            }
        }
        guard mods == .command || mods == [.command, .shift] else { return nil }
        switch characters {
        case "=", "+": return .zoom(.in)
        case "-": return .zoom(.out)
        case "0": return .zoom(.fit)
        case "o" where mods == .command: return canOpen ? .open : nil
        default: return nil
        }
    }
}

/// The viewer's keys (Esc, ← →, Home / End, Return or ⌘O, ⌘+ ⌘− ⌘0), by a key-down monitor while it is in a window: only
/// that window's keys, and swallowed, so the field or list under the viewer never sees them. The chat underneath is left as
/// it was (scroll position included). A focused text field keeps everything but Esc.
struct ViewerEscape: NSViewRepresentable {
    var canOpen = false
    var onAction: (ViewerKeys.Action) -> Void
    func makeNSView(context: Context) -> ViewerEscapeView { ViewerEscapeView() }
    func updateNSView(_ v: ViewerEscapeView, context: Context) { v.onAction = onAction; v.canOpen = canOpen }
    static func dismantleNSView(_ v: ViewerEscapeView, coordinator: ()) {
        v.onAction = nil
        v.stopWatching()
    }
}

final class ViewerEscapeView: NSView {
    var onAction: ((ViewerKeys.Action) -> Void)?
    var canOpen = false
    private var monitor: Any?
    var isWatching: Bool { monitor != nil }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard window != nil else { return stopWatching() }
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in self?.handle(event) ?? event }
    }

    func stopWatching() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }

    deinit { if let monitor { NSEvent.removeMonitor(monitor) } }

    /// Nil when it was one of this window's viewer keys (swallowed), else the event.
    func handle(_ event: NSEvent) -> NSEvent? {
        guard event.type == .keyDown, let onAction, let window, event.window === window else { return event }
        let responder = window.firstResponder
        let textFocus = responder is NSText || responder is NSTextField
        guard let action = ViewerKeys.action(keyCode: event.keyCode, characters: event.charactersIgnoringModifiers,
                                             modifiers: event.modifierFlags, textFocus: textFocus, canOpen: canOpen) else { return event }
        onAction(action)
        return nil
    }
}

/// `NSScrollView` magnification: pinch, scroll when zoomed, centred when smaller than the view. Its keys (← → Esc ⌘+ ⌘−
/// ⌘0) come from the window's `ViewerEscape` monitor, so it has no key handling of its own.
struct ZoomableImage: NSViewRepresentable {
    var image: NSImage
    var command: ZoomCommand
    var onClose: () -> Void

    final class Coordinator { var serial = 0; var image: NSImage? }
    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> ViewerScrollView {
        let v = ViewerScrollView()
        v.contentView = CenteringClipView()
        v.drawsBackground = false
        v.hasHorizontalScroller = true
        v.hasVerticalScroller = true
        v.autohidesScrollers = true
        v.scrollerStyle = .overlay
        v.allowsMagnification = true
        v.minMagnification = 0.02
        v.maxMagnification = 8
        v.documentView = NSImageView()
        return v
    }

    func updateNSView(_ v: ViewerScrollView, context: Context) {
        v.onClose = onClose
        if context.coordinator.image !== image, let iv = v.documentView as? NSImageView {
            context.coordinator.image = image
            iv.image = image
            iv.imageScaling = .scaleProportionallyUpOrDown
            // Retina pixels: a 2880-pixel screenshot is 1440 points at 100%.
            let scale = v.window?.backingScaleFactor ?? 2
            iv.frame = NSRect(x: 0, y: 0, width: image.size.width / scale, height: image.size.height / scale)
            DispatchQueue.main.async { v.fit(); v.window?.makeFirstResponder(v) }
        }
        if context.coordinator.serial != command.serial {
            context.coordinator.serial = command.serial
            switch command.kind {
            case .in: v.zoom(by: 1.25)
            case .out: v.zoom(by: 0.8)
            case .fit: v.fit()
            }
        }
    }
}

final class ViewerScrollView: NSScrollView {
    var onClose: (() -> Void)?

    override var acceptsFirstResponder: Bool { true }

    /// Fit inside the view, never above 100%.
    func fit() {
        guard let doc = documentView, doc.frame.width > 0, doc.frame.height > 0, bounds.width > 0 else { return }
        let m = min(1, bounds.width / doc.frame.width, bounds.height / doc.frame.height)
        magnification = max(minMagnification, m)
    }

    func zoom(by f: CGFloat) {
        let c = NSPoint(x: contentView.bounds.midX, y: contentView.bounds.midY)
        setMagnification(min(maxMagnification, max(minMagnification, magnification * f)), centeredAt: c)
    }

    /// True when a window point is on the dark area around the image rather than the image itself. The scroll view
    /// fills nearly the whole overlay, so a backdrop click usually lands here, not on the SwiftUI backdrop behind it.
    func isBackground(_ locationInWindow: NSPoint) -> Bool {
        guard let doc = documentView else { return true }
        return !doc.bounds.contains(doc.convert(locationInWindow, from: nil))
    }

    override func mouseDown(with event: NSEvent) {
        if event.clickCount == 1, isBackground(event.locationInWindow) {
            onClose?()
        } else if event.clickCount == 2 {
            if abs(magnification - 1) < 0.01 { fit() } else {
                setMagnification(1, centeredAt: documentView?.convert(event.locationInWindow, from: nil) ?? .zero)
            }
        } else {
            super.mouseDown(with: event)
        }
    }

    override func layout() {
        super.layout()
        // Opened before the view had a size: fit once it does.
        if magnification == 1, let doc = documentView, doc.frame.width > bounds.width || doc.frame.height > bounds.height,
           !didFit, bounds.width > 0 {
            didFit = true
            fit()
        }
    }
    private var didFit = false
}

/// Keeps the image centred while it is smaller than the view.
final class CenteringClipView: NSClipView {
    override func constrainBoundsRect(_ proposed: NSRect) -> NSRect {
        var r = super.constrainBoundsRect(proposed)
        guard let doc = documentView else { return r }
        if r.width > doc.frame.width { r.origin.x = (doc.frame.width - r.width) / 2 }
        if r.height > doc.frame.height { r.origin.y = (doc.frame.height - r.height) / 2 }
        return r
    }
}

// MARK: - Remote servers

extension ChatMedia {
    /// Where this file is served on a remote server: its `/api/media?path=` route, resolved against `api`. The path is
    /// sent as written (`~` is expanded by the server, to its own home). Nil for an http(s) URL, which loads as before.
    func remoteURL(on api: APIClient) -> URL? {
        if isRemote { return nil }
        if src.hasPrefix("/api/media?") || src.hasPrefix("api/media?") || isServed {
            return MediaDecode.resolve(src.hasPrefix("/") ? src : "/" + src, base: api.baseURL)
        }
        // Like the server's `mediaUrl` (encodeURIComponent).
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-_.!~*'()")
        guard src.hasPrefix("/") || src.hasPrefix("~/"), let q = src.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        return MediaDecode.resolve("/api/media?path=" + q, base: api.baseURL)
    }
}

extension AppStore {
    /// The active server's client when it is remote, nil for This Mac (whose files are read from disk).
    var remoteAPI: APIClient? { isRemote ? api : nil }
}

/// Videos on a remote server, downloaded once through `APIClient.fetch` (token + pinned TLS) into a temp file that
/// `AVPlayer` / `AVAssetImageGenerator` can open: neither can add an `Authorization` header or pin a certificate.
/// Kept for the app's run, by URL; the files live in the temp dir and the system clears them.
@MainActor
final class RemoteMediaFile {
    static let shared = RemoteMediaFile()
    private var files: [String: URL] = [:]
    private var loading: [String: Task<URL?, Never>] = [:]

    /// `url` as a local file: downloaded when it is on `api`'s remote server, `url` itself otherwise.
    func local(_ url: URL, api: APIClient) async -> URL? {
        guard api.isRemote, api.isSameOrigin(url) else { return url }
        let key = url.absoluteString
        if let hit = files[key], FileManager.default.fileExists(atPath: hit.path) { return hit }
        if let task = loading[key] { return await task.value }
        let ext = Self.pathExtension(url)
        let task = Task.detached(priority: .utility) { () -> URL? in
            guard let (data, response) = try? await api.fetch(url), (200..<300).contains(response.statusCode) else { return nil }
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("shephrd-media", isDirectory: true)
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let file = dir.appendingPathComponent(UUID().uuidString).appendingPathExtension(ext)
            do { try data.write(to: file) } catch { return nil }
            return file
        }
        loading[key] = task
        let file = await task.value
        loading[key] = nil
        if let file { files[key] = file }
        return file
    }

    /// The media file's extension, so AVFoundation knows the container: the `path` query's for `/api/media`, else the URL's.
    nonisolated static func pathExtension(_ url: URL) -> String {
        let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "path" }?.value ?? url.path
        let ext = (path as NSString).pathExtension
        return ext.isEmpty ? "mp4" : ext.lowercased()
    }
}
