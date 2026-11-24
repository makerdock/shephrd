import AppKit
import AVFoundation
import AVKit
import SwiftUI

/// QA media on a Needs-you card (`AttentionItem.media`: what the Session reported, its PR body's images and videos, its
/// artifact's images): `MediaStrip` shows the first three as thumbnails plus "+N", and a click opens `MediaViewer`
/// (full size, ← / → and captions; a video plays inline, muted, with controls).
///
/// Thumbnails are lazy (`.task` on a tile, so only the card on screen loads), decoded off the main thread already
/// downscaled (`MediaDecode.thumbnail`, 320 px), and cached in `MediaCache` by URL. Local files come from
/// `GET /api/media` on the active server; `https://` media loads directly. On a remote server a video is downloaded
/// through `APIClient.fetch` first (`RemoteMediaFile`, ChatMediaViews.swift): AVFoundation can't send the token or pin.

/// Decoded thumbnails and full images by URL, and in-flight loads so a URL is fetched once.
@MainActor
final class MediaCache {
    static let shared = MediaCache()
    private let thumbs = NSCache<NSString, NSImage>()
    private var loading: [String: Task<NSImage?, Never>] = [:]

    init() { thumbs.countLimit = 120 }

    func cached(_ url: URL) -> NSImage? { thumbs.object(forKey: url.absoluteString as NSString) }

    /// Puts a thumbnail in the cache (the `--render-outcome-cards` fixtures).
    func store(_ image: NSImage, for url: URL) { thumbs.setObject(image, forKey: url.absoluteString as NSString) }

    /// A ≤ 320 px thumbnail: an image decoded downscaled, a video's first frame.
    /// `api`: the active server's client, so media on a remote server is read with its token over the pinned session.
    func thumbnail(_ media: AttentionMedia, url: URL, api: APIClient = APIClient()) async -> NSImage? {
        let key = url.absoluteString
        if let hit = thumbs.object(forKey: key as NSString) { return hit }
        if let task = loading[key] { return await task.value }
        let video = media.isVideo
        // A remote server's video, as a temp file AVFoundation can open (a same-origin URL there needs the token).
        let videoURL = video ? await RemoteMediaFile.shared.local(url, api: api) : nil
        let task = Task.detached(priority: .utility) { () -> NSImage? in
            let cg: CGImage?
            if video {
                guard let videoURL else { return nil }
                let gen = AVAssetImageGenerator(asset: AVURLAsset(url: videoURL))
                gen.appliesPreferredTrackTransform = true
                gen.maximumSize = CGSize(width: 320, height: 320)
                cg = try? await gen.image(at: .zero).image
            } else {
                guard let (data, response) = try? await api.fetch(url), (200..<300).contains(response.statusCode) else { return nil }
                cg = MediaDecode.thumbnail(data, maxPixel: 320)
            }
            return cg.map { NSImage(cgImage: $0, size: NSSize(width: $0.width / 2, height: $0.height / 2)) }
        }
        loading[key] = task
        let image = await task.value
        loading[key] = nil
        if let image { thumbs.setObject(image, forKey: key as NSString) }
        return image
    }

    /// The full image for the viewer (not cached: one at a time).
    func full(_ url: URL, api: APIClient = APIClient()) async -> NSImage? {
        await Task.detached(priority: .userInitiated) { () -> NSImage? in
            guard let (data, _) = try? await api.fetch(url), let cg = MediaDecode.full(data) else { return nil }
            return NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
        }.value
    }
}

extension AppStore {
    /// Where a media item is fetched from: same-origin paths on the API server, `https://` as is.
    func mediaURL(_ m: AttentionMedia) -> URL? { MediaDecode.resolve(m.url, base: api.baseURL) }
}

struct MediaStrip: View {
    @Environment(AppStore.self) private var store
    var media: [AttentionMedia]
    @State private var viewing: Int?

    var body: some View {
        HStack(spacing: 6) {
            ForEach(Array(media.prefix(3).enumerated()), id: \.offset) { i, m in
                Button { viewing = i } label: {
                    MediaThumb(media: m, more: i == 2 && media.count > 3 ? media.count - 3 : 0)
                }
                .buttonStyle(.plain)
                .help(m.caption ?? (m.isVideo ? "Play the recording" : "Open the screenshot"))
            }
            Spacer(minLength: 0)
        }
        .sheet(isPresented: Binding(get: { viewing != nil }, set: { if !$0 { viewing = nil } })) {
            MediaViewer(media: media, index: viewing ?? 0) { viewing = nil }
                .environment(store)
        }
    }
}

/// One thumbnail tile: the image (or a video's first frame, with a play badge), "+N" over the last one.
struct MediaThumb: View {
    @Environment(AppStore.self) private var store
    var media: AttentionMedia
    var more = 0
    var size = CGSize(width: 104, height: 68)
    @State private var image: NSImage?

    var body: some View {
        // The cache first, so a thumbnail already decoded shows at once (and in off-screen snapshots).
        let shown = image ?? store.mediaURL(media).flatMap(MediaCache.shared.cached)
        ZStack {
            RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink1)
            if let image = shown {
                Image(nsImage: image).resizable().interpolation(.medium).scaledToFill()
                    .frame(width: size.width, height: size.height).clipped()
            } else {
                Image(systemName: media.isVideo ? "film" : "photo").font(.system(size: 15)).foregroundStyle(Theme.textFaint)
            }
            if media.isVideo {
                Image(systemName: "play.circle.fill").font(.system(size: 20)).foregroundStyle(.white, .black.opacity(0.45))
            }
            if more > 0 {
                RoundedRectangle(cornerRadius: Theme.radiusSm).fill(.black.opacity(0.55))
                Text("+\(more)").font(Theme.font(15, .semibold)).foregroundStyle(.white)
            }
        }
        .frame(width: size.width, height: size.height)
        .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSm))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusSm).strokeBorder(Theme.lineFaint))
        .task(id: media.url) {
            guard let url = store.mediaURL(media) else { return }
            if let hit = MediaCache.shared.cached(url) { image = hit; return }
            image = await MediaCache.shared.thumbnail(media, url: url, api: store.api)
        }
    }
}

/// Full size, one at a time: ← / → (buttons and arrow keys), the caption and "2 of 5". A video plays muted.
struct MediaViewer: View {
    @Environment(AppStore.self) private var store
    var media: [AttentionMedia]
    @State var index: Int
    var onClose: () -> Void
    /// Preset by `--render-outcome-cards` (off screen, `.task` doesn't run).
    @State var image: NSImage?
    @State private var player: AVPlayer?

    var body: some View {
        let m = media[min(index, media.count - 1)]
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Text("\(index + 1) of \(media.count)").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).monospacedDigit()
                Spacer()
                if let url = store.mediaURL(m), !m.isLocal {
                    Button("Open in browser") { store.open(url) }.buttonStyle(.plain).font(Theme.font(12.5)).foregroundStyle(Theme.accent)
                }
                Button { onClose() } label: { Image(systemName: "xmark").font(.system(size: 12, weight: .semibold)) }
                    .buttonStyle(.plain).keyboardShortcut(.cancelAction).help("Close")
            }
            .padding(.horizontal, 16).padding(.vertical, 10)
            ZStack {
                Color.black
                if m.isVideo, let player {
                    VideoPlayer(player: player)
                } else if let image {
                    Image(nsImage: image).resizable().scaledToFit()
                } else {
                    ProgressView().controlSize(.small)
                }
                HStack {
                    arrow("chevron.left", disabled: index == 0) { step(-1) }.keyboardShortcut(.leftArrow, modifiers: [])
                    Spacer()
                    arrow("chevron.right", disabled: index >= media.count - 1) { step(1) }.keyboardShortcut(.rightArrow, modifiers: [])
                }
                .padding(.horizontal, 12)
            }
            if let caption = m.caption {
                Text(caption).font(Theme.font(13)).foregroundStyle(Theme.text).lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16).padding(.vertical, 10)
            }
        }
        .frame(minWidth: 760, idealWidth: 960, minHeight: 540, idealHeight: 700)
        .background(Theme.surface)
        .task(id: index) { await load(m) }
        .onDisappear { player?.pause() }
    }

    private func step(_ d: Int) {
        index = max(0, min(media.count - 1, index + d))
    }

    private func load(_ m: AttentionMedia) async {
        player?.pause()
        player = nil
        image = nil
        guard let url = store.mediaURL(m) else { return }
        if m.isVideo {
            // Moved on (← / →) while a remote video downloaded: that load's task is cancelled, so don't start it.
            guard let file = await RemoteMediaFile.shared.local(url, api: store.api), !Task.isCancelled else { return }
            let p = AVPlayer(url: file)
            p.isMuted = true
            player = p
            p.play()
        } else {
            image = await MediaCache.shared.full(url, api: store.api)
        }
    }

    private func arrow(_ symbol: String, disabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 15, weight: .semibold)).foregroundStyle(.white)
                .frame(width: 34, height: 34).background(Circle().fill(.black.opacity(0.45)))
        }
        .buttonStyle(.plain)
        .opacity(disabled ? 0.25 : 1)
        .disabled(disabled)
    }
}
