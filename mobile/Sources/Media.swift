import AVKit
import SwiftUI
import UIKit

/// Fetching media on the phone, for the chat's and the Needs-you cards' images (ChatMediaViews.swift,
/// CardMediaView.swift: one set of views for both) and an idea's images (`IdeaImage`).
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
