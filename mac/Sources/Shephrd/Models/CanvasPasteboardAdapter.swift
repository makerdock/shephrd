import AppKit

/// `CanvasPasteboardSource` over an `NSPasteboard` (the general one by default). The only AppKit in the canvas paste path.
struct CanvasPasteboardAdapter: CanvasPasteboardSource {
    var pasteboard: NSPasteboard = .general

    func data(for type: String) -> Data? { pasteboard.data(forType: NSPasteboard.PasteboardType(type)) }

    func fileURLs() -> [URL] {
        let urls = pasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL]
        return urls ?? []
    }
}
