import AVKit
import SwiftUI
import UIKit

/// QA media on a Needs-you row (`AttentionItem.media`), mirroring the Mac's MediaViews.swift: `MediaStrip` shows the
/// first three as thumbnails plus "+N"; a tap opens `MediaViewer` full screen (swipe or ← / →, captions, a video plays
/// inline, muted, with controls).
///
/// Local files come from the Mac's `GET /api/media` over the pinned connection with the device token
/// (`MobileStore.imageData`), and `https://` media loads directly. Thumbnails are lazy (`.task` on a tile, inside the
/// inbox's `LazyVStack`), decoded off the main thread already downscaled (`MediaDecode.thumbnail`), and cached. A local
/// video is downloaded to a temp file first, so playback keeps the token and the pin; it shows a film tile until opened.

@MainActor
final class PhoneMediaCache {
    static let shared = PhoneMediaCache()
    private let thumbs = NSCache<NSString, UIImage>()
    private var files: [String: URL] = [:]

    func cached(_ key: String) -> UIImage? { thumbs.object(forKey: key as NSString) }

    /// The bytes of a media item: from the Mac for a same-origin URL, else from the web.
    func data(_ m: AttentionMedia, store: MobileStore) async -> Data? {
        if m.isLocal { return await store.imageData(URL(string: m.url)!) }
        guard let url = URL(string: m.url), url.scheme == "https" else { return nil }
        return try? await URLSession.shared.data(from: url).0
    }

    func thumbnail(_ m: AttentionMedia, store: MobileStore) async -> UIImage? {
        if let hit = cached(m.url) { return hit }
        let image: UIImage?
        if m.isVideo {
            guard !m.isLocal, let url = URL(string: m.url) else { return nil }
            image = await Task.detached(priority: .utility) { () -> UIImage? in
                let gen = AVAssetImageGenerator(asset: AVURLAsset(url: url))
                gen.appliesPreferredTrackTransform = true
                gen.maximumSize = CGSize(width: 360, height: 360)
                return (try? await gen.image(at: .zero).image).map { UIImage(cgImage: $0) }
            }.value
        } else {
            guard let data = await data(m, store: store) else { return nil }
            image = await Task.detached(priority: .utility) { MediaDecode.thumbnail(data, maxPixel: 360).map { UIImage(cgImage: $0) } }.value
        }
        if let image { thumbs.setObject(image, forKey: m.url as NSString) }
        return image
    }

    /// A playable URL: a remote video as is, a local one downloaded once to a temp file.
    func playable(_ m: AttentionMedia, store: MobileStore) async -> URL? {
        guard m.isLocal else { return URL(string: m.url) }
        if let f = files[m.url] { return f }
        guard let data = await data(m, store: store) else { return nil }
        let ext = (m.url.removingPercentEncoding ?? m.url).split(separator: ".").last.map(String.init) ?? "mp4"
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).\(ext.prefix(4))")
        guard (try? data.write(to: file)) != nil else { return nil }
        files[m.url] = file
        return file
    }
}

struct MediaStrip: View {
    let media: [AttentionMedia]
    @State private var viewing: Int?

    var body: some View {
        HStack(spacing: 6) {
            ForEach(Array(media.prefix(3).enumerated()), id: \.offset) { i, m in
                Button { viewing = i } label: { MediaThumb(media: m, more: i == 2 && media.count > 3 ? media.count - 3 : 0) }
                    .buttonStyle(.plain)
                    .accessibilityLabel(m.caption ?? (m.isVideo ? "Recording" : "Screenshot"))
            }
            Spacer(minLength: 0)
        }
        .fullScreenCover(isPresented: Binding(get: { viewing != nil }, set: { if !$0 { viewing = nil } })) {
            MediaViewer(media: media, index: viewing ?? 0)
        }
    }
}

/// One tile, 64 pt tall and as wide as the image's aspect ratio asks (44–96 pt, so three always fit the row): a phone
/// screenshot isn't cropped to a sliver of its middle. A file that won't load (its worktree was removed) says so instead
/// of a blank tile.
struct MediaThumb: View {
    @Environment(MobileStore.self) private var store
    let media: AttentionMedia
    var more = 0
    @State private var image: UIImage?
    @State private var missing = false

    private static let height: CGFloat = 64

    var body: some View {
        let shown = image ?? PhoneMediaCache.shared.cached(media.url)
        let aspect: CGFloat? = shown.map { $0.size.width / max($0.size.height, 1) }
            ?? media.width.flatMap { w in media.height.map { CGFloat(w) / CGFloat(max($0, 1)) } }
        let width = aspect.map { min(96, max(44, (Self.height * $0).rounded())) } ?? 96
        ZStack {
            RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Theme.surface2)
            if let image = shown {
                Image(uiImage: image).resizable().scaledToFill().frame(width: width, height: Self.height).clipped()
            } else if missing {
                VStack(spacing: 2) {
                    Image(systemName: "photo").font(.footnote)
                    // Under "+N" the count says enough.
                    if more == 0 { Text("No longer available").font(.system(size: 9)).multilineTextAlignment(.center).lineLimit(2) }
                }
                .foregroundStyle(Theme.text3).padding(.horizontal, 4)
            } else {
                Image(systemName: media.isVideo ? "film" : "photo").foregroundStyle(Theme.text3)
            }
            if media.isVideo { Image(systemName: "play.circle.fill").font(.system(size: 20)).foregroundStyle(.white, .black.opacity(0.45)) }
            if more > 0 {
                Color.black.opacity(0.55)
                Text("+\(more)").font(.subheadline.weight(.semibold)).foregroundStyle(.white)
            }
        }
        .frame(width: width, height: Self.height)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .task(id: media.url) {
            image = await PhoneMediaCache.shared.thumbnail(media, store: store)
            // A local video has no thumbnail until it is opened; that isn't a missing file.
            missing = image == nil && !(media.isVideo && media.isLocal)
        }
    }
}

/// Full screen, one at a time: swipe or ← / → between them, the caption under it, Done or a swipe down to close
/// (`FullScreenViewer`, shared with the chat's image viewer).
struct MediaViewer: View {
    let media: [AttentionMedia]
    @State var index: Int

    var body: some View {
        FullScreenViewer(title: "\(index + 1) of \(media.count)") {
            TabView(selection: $index) {
                ForEach(Array(media.enumerated()), id: \.offset) { i, m in
                    MediaPage(media: m, active: i == index).tag(i)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            // Under the top bar, not behind it: the image's top stays in view.
            .padding(.top, 52)
        } bottom: {
            HStack(spacing: 12) {
                Button { index = max(0, index - 1) } label: { Image(systemName: "chevron.left") }.disabled(index == 0)
                    .accessibilityLabel("Previous")
                Text(media[index].caption ?? "").font(.footnote).foregroundStyle(.white.opacity(0.85)).lineLimit(3)
                    .frame(maxWidth: .infinity)
                Button { index = min(media.count - 1, index + 1) } label: { Image(systemName: "chevron.right") }.disabled(index >= media.count - 1)
                    .accessibilityLabel("Next")
            }
            .tint(.white)
            .padding(12)
            .background(.black.opacity(0.6))
        }
    }
}

/// One page: the full image (decoded off the main thread), or the video, muted, playing only while it is the page shown.
struct MediaPage: View {
    @Environment(MobileStore.self) private var store
    let media: AttentionMedia
    let active: Bool
    @State private var image: UIImage?
    @State private var player: AVPlayer?
    @State private var missing = false

    var body: some View {
        ZStack {
            // Clear: the black behind it is `FullScreenViewer`'s, which fades as you swipe down to close.
            Color.clear
            if missing {
                VStack(spacing: 8) {
                    Image(systemName: "photo").font(.title)
                    Text(media.isVideo ? "This recording is no longer available" : "This image is no longer available").font(.subheadline.weight(.medium))
                    Text("Its file was removed, or it is on a private repo's branch.").font(.footnote).foregroundStyle(.white.opacity(0.5))
                }
                .multilineTextAlignment(.center)
                .foregroundStyle(.white.opacity(0.75))
                .padding(24)
            } else if media.isVideo {
                if let player { VideoPlayer(player: player) } else { ProgressView().tint(.white) }
            } else if let image {
                Image(uiImage: image).resizable().scaledToFit()
            } else {
                ProgressView().tint(.white)
            }
        }
        .task(id: active) {
            guard active else { player?.pause(); return }
            if media.isVideo {
                if player == nil, let url = await PhoneMediaCache.shared.playable(media, store: store) {
                    let p = AVPlayer(url: url)
                    p.isMuted = true
                    player = p
                }
                missing = player == nil
                player?.play()
            } else if image == nil {
                if let data = await PhoneMediaCache.shared.data(media, store: store) {
                    image = await Task.detached(priority: .userInitiated) { MediaDecode.full(data).map { UIImage(cgImage: $0) } }.value
                }
                missing = image == nil
            }
        }
    }
}
