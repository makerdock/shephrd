import Foundation
import ImageIO

/// Decoding QA media off the main thread, shared by the Mac and the iPhone app (compiled into both, like Wire.swift).
/// Thumbnails are decoded already downscaled (`CGImageSourceCreateThumbnailAtIndex`), so a 4K screenshot never costs a
/// full-size bitmap in the Needs-you list; the viewer decodes the full image only when it is opened.
enum MediaDecode {
    /// A thumbnail no larger than `maxPixel` on its long side, or nil when the data isn't an image.
    static func thumbnail(_ data: Data, maxPixel: Int) -> CGImage? {
        guard let src = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
        ]
        return CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary)
    }

    /// The full image, decoded now (not lazily on first draw on the main thread).
    static func full(_ data: Data) -> CGImage? {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        return CGImageSourceCreateImageAtIndex(src, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
    }

    /// A media URL as the app fetches it: same-origin paths against the server's base, `https://` as is.
    static func resolve(_ url: String, base: URL) -> URL? {
        if url.hasPrefix("/") { return URL(string: url, relativeTo: base)?.absoluteURL }
        guard let u = URL(string: url), u.scheme?.lowercased() == "https" else { return nil }
        return u
    }
}
