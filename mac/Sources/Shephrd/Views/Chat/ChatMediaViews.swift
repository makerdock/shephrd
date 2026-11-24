import AppKit
import AVKit
import ImageIO
import SwiftUI

// Images and videos inline in the chat (Workspace agent and Session chats): `MediaText` splits a message with
// `ChatMediaParser` (Models/ChatMedia.swift) into markdown runs and `MediaGroupView`s. Thumbnails are decoded and
// downsampled off the main thread and cached per path + mtime (`ChatMediaCache`); each tile's frame comes from the image's
// header before it decodes, so a thumbnail arriving never re-lays out the thread. Click opens `ChatMediaViewerOverlay`.
//
// The Mac reads local files straight from disk (it runs next to the server). `/api/media?path=` URLs name a local file
// too. Only the iPhone goes through the server's media route.

// MARK: - Layout

enum MediaLayout {
    /// Widest a thumbnail draws in the chat lane.
    static let maxWidth: CGFloat = 480
    static let maxHeight: CGFloat = 360
    static let captionHeight: CGFloat = 16
    /// A video, or an image whose size isn't known up front (a remote URL): a fixed 16:9 box.
    static let unknownAspect: CGFloat = 9.0 / 16.0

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
    private let lock = NSLock()

    init() { images.countLimit = 300 }

    /// `path|mtime`, or nil when the file isn't there.
    static func fileKey(_ path: String) -> String? {
        var st = stat()
        guard stat(path, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { return nil }
        return "\(path)|\(st.st_mtimespec.tv_sec).\(st.st_mtimespec.tv_nsec)"
    }

    private func key(_ m: ChatMedia) -> String? {
        if let p = m.localPath { return Self.fileKey(p) }
        return m.src
    }

    /// The image's pixel size from its header (no decode), for a local file; nil for remote or unreadable. Cheap
    /// enough for the main thread (a stat, and a header read once per path + mtime).
    func pixelSize(_ m: ChatMedia) -> CGSize? {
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
    func cached(_ m: ChatMedia, maxPixel: Int) -> NSImage? {
        guard let k = key(m) else { return nil }
        return images.object(forKey: "\(k)|\(maxPixel)" as NSString)
    }

    /// The image downsampled to `maxPixel` on its long side, decoded off the main thread.
    func image(_ m: ChatMedia, maxPixel: Int) async -> NSImage? {
        if let hit = cached(m, maxPixel: maxPixel) { return hit }
        let path = m.localPath, src = m.src
        let decoded: NSImage? = await Task.detached(priority: .utility) { () -> NSImage? in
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
        if let decoded, let k = key(m) { images.setObject(decoded, forKey: "\(k)|\(maxPixel)" as NSString) }
        return decoded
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
    var text: String
    var workspaceId: String? = nil
    /// The text runs' width (the media groups size themselves).
    var textMaxWidth: CGFloat = 620

    var body: some View {
        let segments = Self.segments(text)
        if segments.count == 1, case .text(let t) = segments[0] {
            MarkdownText(text: t, workspaceId: workspaceId).frame(maxWidth: textMaxWidth, alignment: .leading)
        } else {
            let images = segments.flatMap { s -> [ChatMedia] in if case .media(let m) = s { return m.filter { $0.kind == .image } } else { return [] } }
            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(segments.enumerated()), id: \.offset) { _, segment in
                    switch segment {
                    case .text(let t):
                        MarkdownText(text: t.trimmingCharacters(in: .newlines), workspaceId: workspaceId)
                            .frame(maxWidth: textMaxWidth, alignment: .leading)
                    case .media(let items):
                        MediaGroupView(items: items, siblings: images)
                    }
                }
            }
        }
    }

    /// Split once per message text: a row built again (scrolling, a new message below) doesn't parse again.
    @MainActor private static var cache: [String: [ChatMediaSegment]] = [:]

    @MainActor static func segments(_ text: String) -> [ChatMediaSegment] {
        if let hit = cache[text] { return hit }
        let out = ChatMediaParser.segments(text, exists: { FileManager.default.fileExists(atPath: $0) })
        if cache.count > 2000 { cache.removeAll() }
        cache[text] = out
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

    var body: some View {
        FlowRow(spacing: 10) {
            ForEach(items) { m in
                switch m.kind {
                case .image:
                    ChatMediaThumb(media: m) {
                        let all = siblings.isEmpty ? [m] : siblings
                        store.mediaViewer = ChatMediaViewerState(items: all, index: all.firstIndex(of: m) ?? 0)
                    }
                case .video:
                    InlineVideo(media: m)
                }
            }
        }
    }
}

/// A rounded thumbnail with its caption. Its frame is fixed from the image header before anything decodes.
struct ChatMediaThumb: View {
    var media: ChatMedia
    var open: () -> Void
    private let size: CGSize
    private let maxPixel: Int
    @State private var image: NSImage?
    @State private var missing = false

    init(media: ChatMedia, open: @escaping () -> Void) {
        self.media = media
        self.open = open
        let pixels = ChatMediaCache.shared.pixelSize(media)
        size = MediaLayout.size(pixels: pixels)
        maxPixel = Int(max(size.width, size.height) * 2)
        _image = State(initialValue: ChatMediaCache.shared.cached(media, maxPixel: maxPixel))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Button(action: { if !missing { open() } }) {
                ZStack {
                    RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink2)
                    if let image {
                        Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fit)
                    } else if missing {
                        VStack(spacing: 6) {
                            Image(systemName: "photo").font(.system(size: 18))
                            Text("Image not found").font(Theme.font(11.5))
                        }
                        .foregroundStyle(Theme.textFaint)
                    }
                }
                .frame(width: size.width, height: size.height)
                .clipShape(RoundedRectangle(cornerRadius: Theme.radiusLg))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).stroke(Theme.line, lineWidth: 1))
                .contentShape(RoundedRectangle(cornerRadius: Theme.radiusLg))
            }
            .buttonStyle(.plain)
            .help(media.localPath ?? media.src)
            .contextMenu { MediaMenu(media: media) }
            MediaCaption(text: media.caption, width: size.width)
        }
        .task(id: media.src) {
            guard image == nil else { return }
            image = await ChatMediaCache.shared.image(media, maxPixel: maxPixel)
            missing = image == nil
        }
    }
}

struct MediaCaption: View {
    var text: String
    var width: CGFloat

    var body: some View {
        Text(text)
            .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
            .lineLimit(1).truncationMode(.middle)
            .frame(width: max(width, 160), height: MediaLayout.captionHeight, alignment: .leading)
    }
}

/// Open in the default app, reveal in Finder, copy the path.
struct MediaMenu: View {
    var media: ChatMedia

    var body: some View {
        if let p = media.localPath {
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
    var media: ChatMedia
    private var size: CGSize { MediaLayout.size(pixels: nil) }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Group {
                if snapshot || url == nil {
                    ZStack {
                        Color.black
                        Image(systemName: "play.circle.fill").font(.system(size: 38)).foregroundStyle(.white.opacity(0.85))
                    }
                } else if let url {
                    MutedPlayerView(url: url)
                }
            }
            .frame(width: size.width, height: size.height)
            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusLg))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).stroke(Theme.line, lineWidth: 1))
            .contextMenu { MediaMenu(media: media) }
            MediaCaption(text: media.caption, width: size.width)
        }
    }

    private var url: URL? {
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
        s.index = (index + by + items.count) % items.count
        return s
    }
}

/// The full-size viewer over the whole window: pinch or ⌘+/⌘− to zoom, double-click to toggle fit and 100%, ← → between
/// the message's images, Esc (or ×, or a click outside the image) to close.
struct ChatMediaViewerOverlay: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        if let v = store.mediaViewer {
            ChatMediaViewer(state: v, close: { store.mediaViewer = nil }, move: { store.mediaViewer = v.step($0) })
                .transition(.opacity)
        }
    }
}

struct ChatMediaViewer: View {
    @Environment(\.renderingSnapshot) private var snapshot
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

    var body: some View {
        ZStack {
            Color.black.opacity(0.9).contentShape(Rectangle()).onTapGesture(perform: close)
            Group {
                if let image {
                    if snapshot {
                        Image(nsImage: image).resizable().aspectRatio(contentMode: .fit).padding(.horizontal, 72).padding(.vertical, 64)
                    } else {
                        ZoomableImage(image: image, command: zoom, onClose: close, onMove: move)
                            .padding(.horizontal, 64).padding(.top, 56).padding(.bottom, 24)
                    }
                } else if !snapshot {
                    ProgressView().controlSize(.small)
                }
            }
            if state.items.count > 1 {
                HStack {
                    ViewerButton(symbol: "chevron.left", help: "Previous (←)") { move(-1) }
                    Spacer()
                    ViewerButton(symbol: "chevron.right", help: "Next (→)") { move(1) }
                }
                .padding(.horizontal, 16)
            }
            VStack {
                HStack(spacing: 10) {
                    Text(media.caption).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                        .lineLimit(1).truncationMode(.middle)
                    if state.items.count > 1 {
                        Text("\(state.index + 1) of \(state.items.count)").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                    }
                    Spacer()
                    ViewerButton(symbol: "minus.magnifyingglass", help: "Zoom out (⌘−)") { zoom.send(.out) }
                    ViewerButton(symbol: "plus.magnifyingglass", help: "Zoom in (⌘+)") { zoom.send(.in) }
                    ViewerButton(symbol: "arrow.up.left.and.arrow.down.right", help: "Fit (⌘0)") { zoom.send(.fit) }
                    if let p = media.localPath {
                        ViewerButton(symbol: "arrow.up.forward.app", help: "Open in Default App") { NSWorkspace.shared.open(URL(fileURLWithPath: p)) }
                    }
                    ViewerButton(symbol: "xmark", help: "Close (Esc)", action: close)
                }
                .padding(.horizontal, 18).padding(.top, 14)
                Spacer()
            }
        }
        .onExitCommand(perform: close)
        .task(id: media.src) {
            image = ChatMediaCache.shared.cached(media, maxPixel: 4096)
            if image == nil { image = await ChatMediaCache.shared.image(media, maxPixel: 4096) }
        }
    }
}

private struct ViewerButton: View {
    var symbol: String
    var help: String
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.textStrong)
                .frame(width: 30, height: 30)
                .background(Circle().fill(Color.white.opacity(0.12)))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .help(help)
    }
}

/// A zoom request from the toolbar to the scroll view, as a counter so the same command twice still fires.
struct ZoomCommand: Equatable {
    enum Kind { case `in`, out, fit }
    var kind: Kind = .fit
    var serial = 0
    mutating func send(_ k: Kind) { kind = k; serial += 1 }
}

/// `NSScrollView` magnification: pinch, scroll when zoomed, centred when smaller than the view. Takes key focus for
/// ← → Esc and ⌘+ ⌘− ⌘0.
struct ZoomableImage: NSViewRepresentable {
    var image: NSImage
    var command: ZoomCommand
    var onClose: () -> Void
    var onMove: (Int) -> Void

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
        v.onMove = onMove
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
    var onMove: ((Int) -> Void)?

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

    override func mouseDown(with event: NSEvent) {
        if event.clickCount == 2 {
            if abs(magnification - 1) < 0.01 { fit() } else {
                setMagnification(1, centeredAt: documentView?.convert(event.locationInWindow, from: nil) ?? .zero)
            }
        } else {
            super.mouseDown(with: event)
        }
    }

    override func keyDown(with event: NSEvent) {
        let cmd = event.modifierFlags.contains(.command)
        switch (event.keyCode, event.charactersIgnoringModifiers) {
        case (53, _): onClose?()                       // Esc
        case (123, _): onMove?(-1)                     // ←
        case (124, _): onMove?(1)                      // →
        case (_, "=" ), (_, "+"): if cmd { zoom(by: 1.25) } else { super.keyDown(with: event) }
        case (_, "-"): if cmd { zoom(by: 0.8) } else { super.keyDown(with: event) }
        case (_, "0"): if cmd { fit() } else { super.keyDown(with: event) }
        default: super.keyDown(with: event)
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
