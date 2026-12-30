import AppKit
import ImageIO

/// Fetches the small images a PR comment shows inline (a badge, a deployment icon): `https` only, no cookies, no
/// credentials, a size cap, a timeout, raster formats only (never SVG), kept in memory and never written to disk.
/// Nothing here executes: bytes go to ImageIO and come out as pixels.
actor PRInlineImageStore {
    static let shared = PRInlineImageStore()

    static let maxBytes = 2_000_000
    static let maxPixels = 4096

    private let session: URLSession
    private let cache = NSCache<NSURL, NSData>()
    private var inflight: [URL: Task<Data?, Never>] = [:]
    private var refused: Set<URL> = []

    init() {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpCookieStorage = nil
        cfg.httpShouldSetCookies = false
        cfg.urlCredentialStorage = nil
        cfg.urlCache = nil
        cfg.timeoutIntervalForRequest = 10
        cfg.timeoutIntervalForResource = 20
        cfg.httpAdditionalHeaders = ["Accept": "image/png,image/jpeg,image/gif,image/webp,image/*;q=0.5"]
        session = URLSession(configuration: cfg)
        cache.countLimit = 200
        cache.totalCostLimit = 40_000_000
    }

    /// The image's bytes, or nil when it can't be had (not `https`, too big, not an image, a network error).
    func data(for url: URL) async -> Data? {
        guard PRMarkdown.safeImage(url.absoluteString) != nil, !refused.contains(url) else { return nil }
        if let hit = cache.object(forKey: url as NSURL) { return hit as Data }
        if let running = inflight[url] { return await running.value }
        let session = self.session
        let task = Task<Data?, Never> { await Self.fetch(url, session) }
        inflight[url] = task
        let result = await task.value
        inflight[url] = nil
        if let d = result { cache.setObject(d as NSData, forKey: url as NSURL, cost: d.count) } else { refused.insert(url) }
        return result
    }

    private static func fetch(_ url: URL, _ session: URLSession) async -> Data? {
        var req = URLRequest(url: url)
        req.httpShouldHandleCookies = false
        guard let (data, response) = try? await session.data(for: req),
              let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              http.url?.scheme?.lowercased() == "https",
              data.count > 0, data.count <= maxBytes else { return nil }
        let mime = (http.mimeType ?? "").lowercased()
        guard mime.hasPrefix("image/"), !mime.contains("svg") else { return nil }
        return data
    }

    /// Pixels from bytes with ImageIO (raster only), or nil when they aren't an image or are huge.
    /// Drawn at `size` points when given, else at its pixel size.
    nonisolated static func decode(_ data: Data) -> NSImage? {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(src) > 0,
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? Int, let h = props[kCGImagePropertyPixelHeight] as? Int,
              w > 0, h > 0, w <= maxPixels, h <= maxPixels,
              let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else { return nil }
        // A retina badge is twice as many pixels as points; the line-high size is set at draw time, so the pixel size is only the aspect.
        return NSImage(cgImage: cg, size: NSSize(width: w, height: h))
    }
}
