import Foundation
import ImageIO

// ⌘V in the design canvas page. WebKit strips what we need from web paste events, so Swift reads the pasteboard and hands the
// page `window.shephrdCanvas.paste({svg?, png?, html?})` (mac/web/canvas/README.md). Pure on purpose: Foundation and ImageIO
// only (no AppKit), so the iPhone app can share it later through mobile/project.yml. The NSPasteboard side is
// `CanvasPasteboardAdapter.swift`; tests use a fake `CanvasPasteboardSource`.
//
// The pasteboard is untrusted input (anything the user copied from anywhere), and the result is run inside the page, so:
// - one image at most reaches the page, picked in a strict priority: SVG, PNG, TIFF (converted to PNG), then an image file
//   (a copied file URL; its bytes are read here, capped before they are read);
// - `public.html` rides along untouched (a later Figma ticket reads it), dropped only when over its cap;
// - PNG bytes and pixel dimensions, and SVG bytes, are capped; a PNG must carry the PNG signature and a sane IHDR;
// - an SVG is rebuilt from an allowlist of elements and attributes, or rejected (never "mostly cleaned").

/// What the page's `paste` takes. Keys that are nil are left out of the JSON.
struct CanvasPastePayload: Codable, Equatable {
    /// Sanitized SVG markup.
    var svg: String?
    /// Base64 PNG (no data: prefix).
    var png: String?
    /// The pasteboard's `public.html`, as it was.
    var html: String?

    var isEmpty: Bool { svg == nil && png == nil && html == nil }

    /// The JSON the page expects.
    func json() -> String {
        let enc = JSONEncoder()
        enc.outputFormatting = [.sortedKeys]
        guard let data = try? enc.encode(self), let s = String(data: data, encoding: .utf8) else { return "{}" }
        return s
    }

    /// The call to evaluate in the canvas page. JSON is JavaScript, but the line separators are escaped anyway.
    func pasteScript() -> String {
        let j = json().replacingOccurrences(of: "\u{2028}", with: "\\u2028").replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        return "window.shephrdCanvas && window.shephrdCanvas.paste(\(j))"
    }
}

enum CanvasPasteLimits {
    static let svgBytes = 2 * 1024 * 1024
    static let pngBytes = 16 * 1024 * 1024
    /// A TIFF or an image file is converted, so its source may be larger than the PNG that comes out.
    static let sourceImageBytes = 48 * 1024 * 1024
    static let htmlBytes = 4 * 1024 * 1024
    static let maxSide = 8192
    static let maxPixels = 40_000_000
    static let svgElements = 20_000
    static let svgDepth = 64
}

/// The pasteboard as the reader needs it.
protocol CanvasPasteboardSource {
    /// The bytes of a pasteboard type (a UTI such as `public.png`), if present.
    func data(for type: String) -> Data?
    /// File URLs on the pasteboard (a copied file in Finder).
    func fileURLs() -> [URL]
    /// Up to `maxBytes` of a file, nil when it is larger, unreadable or not a regular file.
    func fileData(at url: URL, maxBytes: Int) -> Data?
}

extension CanvasPasteboardSource {
    func fileData(at url: URL, maxBytes: Int) -> Data? {
        guard url.isFileURL,
              let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
              values.isRegularFile == true, let size = values.fileSize, size <= maxBytes,
              let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        guard let data = try? handle.read(upToCount: maxBytes + 1), data.count <= maxBytes else { return nil }
        return data
    }
}

enum CanvasPasteboard {
    static let svgTypes = ["public.svg-image", "image/svg+xml"]
    static let pngType = "public.png"
    static let tiffType = "public.tiff"
    static let htmlType = "public.html"
    static let imageFileExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "tif", "tiff", "heic", "heif", "bmp", "webp"]

    /// The payload for what is on the pasteboard, nil when nothing usable is there.
    static func read(_ source: CanvasPasteboardSource) -> CanvasPastePayload? {
        var payload = CanvasPastePayload()
        if let svg = svg(from: source) {
            payload.svg = svg
        } else if let png = png(from: source) {
            payload.png = png.base64EncodedString()
        }
        if let data = source.data(for: htmlType), data.count <= CanvasPasteLimits.htmlBytes, let html = String(data: data, encoding: .utf8), !html.isEmpty {
            payload.html = html
        }
        return payload.isEmpty ? nil : payload
    }

    // MARK: priority

    private static func svg(from source: CanvasPasteboardSource) -> String? {
        for type in svgTypes {
            if let data = source.data(for: type), let clean = CanvasSVGSanitizer.sanitize(data) { return clean }
        }
        return nil
    }

    private static func png(from source: CanvasPasteboardSource) -> Data? {
        if let data = source.data(for: pngType), validPNG(data) { return data }
        if let data = source.data(for: tiffType), let png = convertToPNG(data) { return png }
        for url in source.fileURLs() where imageFileExtensions.contains(url.pathExtension.lowercased()) {
            guard let data = source.fileData(at: url, maxBytes: CanvasPasteLimits.sourceImageBytes) else { continue }
            if validPNG(data) { return data }
            if let png = convertToPNG(data) { return png }
        }
        return nil
    }

    // MARK: PNG

    private static let signature: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]

    /// Signature, an IHDR first, sizes within the caps. Reads the header only, never decodes the pixels.
    static func validPNG(_ data: Data) -> Bool {
        guard data.count >= 33, data.count <= CanvasPasteLimits.pngBytes else { return false }
        let b = [UInt8](data.prefix(33))
        guard Array(b[0..<8]) == signature, Array(b[12..<16]) == Array("IHDR".utf8) else { return false }
        func be32(_ at: Int) -> Int { Int(b[at]) << 24 | Int(b[at + 1]) << 16 | Int(b[at + 2]) << 8 | Int(b[at + 3]) }
        guard be32(8) == 13 else { return false }
        return withinCaps(width: be32(16), height: be32(20))
    }

    static func withinCaps(width: Int, height: Int) -> Bool {
        width > 0 && height > 0 && width <= CanvasPasteLimits.maxSide && height <= CanvasPasteLimits.maxSide
            && width * height <= CanvasPasteLimits.maxPixels
    }

    /// TIFF (or any raster ImageIO reads) → PNG bytes, nil when it is not an image, is over the caps, or the PNG comes out too big.
    static func convertToPNG(_ data: Data) -> Data? {
        guard data.count <= CanvasPasteLimits.sourceImageBytes,
              let src = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(src) > 0,
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
              let w = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
              let h = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
              withinCaps(width: w, height: h),
              let image = CGImageSourceCreateImageAtIndex(src, 0, nil) else { return nil }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, "public.png" as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, image, nil)
        guard CGImageDestinationFinalize(dest) else { return nil }
        let png = out as Data
        return validPNG(png) ? png : nil
    }
}

// MARK: - SVG

/// Rebuilds an SVG from an allowlist, or returns nil. Rejected outright: a DOCTYPE or ENTITY, `script`, `foreignObject`, event
/// handler attributes, `javascript:` anywhere, and any reference that leaves the document (an `href` that is not `#id`, an
/// `<image>` whose href is not a `data:image/` raster, `url(...)` that is not `#id` or `data:`, `@import`). Elements that are
/// merely unknown are dropped with their children, and so are attributes with a namespace prefix.
enum CanvasSVGSanitizer {
    static let elements: Set<String> = [
        "svg", "g", "defs", "symbol", "use", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan",
        "textPath", "image", "title", "desc", "style", "linearGradient", "radialGradient", "stop", "clipPath", "mask", "pattern",
        "marker", "filter", "feBlend", "feColorMatrix", "feComposite", "feFlood", "feGaussianBlur", "feMerge", "feMergeNode",
        "feOffset", "feDropShadow", "feMorphology", "feComponentTransfer", "feFuncR", "feFuncG", "feFuncB", "feFuncA",
    ]
    static let rejected: Set<String> = ["script", "foreignObject", "iframe", "object", "embed", "animate", "set", "animateTransform", "animateMotion", "handler", "audio", "video", "canvas"]
    static let textElements: Set<String> = ["text", "tspan", "textPath", "title", "desc", "style"]

    static func sanitize(_ data: Data) -> String? {
        guard !data.isEmpty, data.count <= CanvasPasteLimits.svgBytes, let text = String(data: data, encoding: .utf8) else { return nil }
        let head = text.lowercased()
        if head.contains("<!doctype") || head.contains("<!entity") || head.contains("<!element") { return nil }
        let builder = Builder()
        let parser = XMLParser(data: Data(text.utf8))
        parser.shouldProcessNamespaces = false
        parser.shouldResolveExternalEntities = false
        parser.delegate = builder
        guard parser.parse(), !builder.failed, builder.sawRoot, builder.depth == 0 else { return nil }
        return builder.out
    }

    /// Anything that could reach out of the document or run code.
    static func hostileValue(_ value: String) -> Bool {
        let squashed = value.lowercased().filter { !$0.isWhitespace && !$0.isNewline && $0 != "\0" }
        if squashed.contains("javascript:") || squashed.contains("vbscript:") || squashed.contains("@import") || squashed.contains("expression(") { return true }
        // every url(...) must point to a fragment or a data: URI
        var rest = Substring(squashed)
        while let r = rest.range(of: "url(") {
            var arg = rest[r.upperBound...]
            while let f = arg.first, f == "'" || f == "\"" { arg = arg.dropFirst() }
            if !(arg.hasPrefix("#") || arg.hasPrefix("data:image/")) { return true }
            rest = rest[r.upperBound...]
        }
        return false
    }

    private final class Builder: NSObject, XMLParserDelegate {
        var out = ""
        var failed = false
        var sawRoot = false
        var depth = 0
        private var count = 0
        private var skipDepth = 0   // inside a dropped element
        private var open: [String] = []
        private var styleText = ""   // a <style>'s text can arrive in pieces; it is checked whole at its end tag

        func parser(_ parser: XMLParser, didStartElement name: String, namespaceURI: String?, qualifiedName: String?, attributes: [String: String]) {
            count += 1
            if count > CanvasPasteLimits.svgElements || depth + skipDepth >= CanvasPasteLimits.svgDepth { return reject(parser) }
            if CanvasSVGSanitizer.rejected.contains(name) { return reject(parser) }
            if skipDepth > 0 { skipDepth += 1; return }
            if !sawRoot {
                guard name == "svg" else { return reject(parser) }
                sawRoot = true
            }
            guard CanvasSVGSanitizer.elements.contains(name) else { skipDepth = 1; return }
            var attrs: [(String, String)] = []
            for (key, value) in attributes.sorted(by: { $0.key < $1.key }) {
                let lower = key.lowercased()
                if lower.hasPrefix("on") { return reject(parser) }
                if CanvasSVGSanitizer.hostileValue(value) { return reject(parser) }
                if lower == "href" || lower == "xlink:href" {
                    let v = value.trimmingCharacters(in: .whitespacesAndNewlines)
                    let ok = v.hasPrefix("#")
                        || (name == "image" && ["data:image/png", "data:image/jpeg", "data:image/gif", "data:image/webp"].contains { v.lowercased().hasPrefix($0) })
                    if !ok { return reject(parser) }
                    attrs.append(("href", v))
                    continue
                }
                if lower == "xmlns" || lower.hasPrefix("xmlns:") { continue }   // re-added on the root
                if key.contains(":") && key != "xml:space" { continue }       // inkscape:, sodipodi:, …
                attrs.append((key, value))
            }
            if name == "svg" && depth == 0 { attrs.append(("xmlns", "http://www.w3.org/2000/svg")) }
            out += "<" + name
            for (k, v) in attrs { out += " \(k)=\"\(Self.escape(v, attr: true))\"" }
            out += ">"
            open.append(name)
            depth += 1
        }

        func parser(_ parser: XMLParser, didEndElement name: String, namespaceURI: String?, qualifiedName: String?) {
            if skipDepth > 0 { skipDepth -= 1; return }
            if name == "style", CanvasSVGSanitizer.hostileValue(styleText) { return reject(parser) }
            if name == "style" { styleText = "" }
            guard open.popLast() != nil else { return }
            out += "</\(name)>"
            depth -= 1
        }

        func parser(_ parser: XMLParser, foundCharacters string: String) {
            guard skipDepth == 0, let top = open.last else { return }
            if CanvasSVGSanitizer.textElements.contains(top) {
                if top == "style" { styleText += string }
                out += Self.escape(string, attr: false)
            }
        }

        func parser(_ parser: XMLParser, foundCDATA CDATABlock: Data) {
            guard skipDepth == 0, let top = open.last, CanvasSVGSanitizer.textElements.contains(top), let s = String(data: CDATABlock, encoding: .utf8) else { return }
            if top == "style" { styleText += s }
            out += Self.escape(s, attr: false)
        }

        func parser(_ parser: XMLParser, parseErrorOccurred parseError: Error) { failed = true }

        private func reject(_ parser: XMLParser) { failed = true; parser.abortParsing() }

        static func escape(_ s: String, attr: Bool) -> String {
            var r = s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
            if attr { r = r.replacingOccurrences(of: "\"", with: "&quot;") }
            return r
        }
    }
}
