import AppKit
import Foundation
import UniformTypeIdentifiers

// Images dropped on, pasted into or attached in the composer (Composer.swift): uploaded through `POST /api/workspaces/:id/uploads`, the same route
// the iPhone's composer uses, which stores a cleaned copy (no Exif/GPS, HEIC as JPEG) under `<dataDir>/uploads/`. The
// returned path goes into the message text on its own line: Claude Code reads it, and the chat draws it inline.

extension APIClient {
    /// `POST /api/workspaces/:id/uploads`: one image as raw bytes (`image/png`, `image/jpeg`, `image/heic`, `image/webp`),
    /// or a large paste as UTF-8 `text/plain` (PasteOffload.swift).
    func upload(workspaceId: String, data: Data, contentType: String) async throws -> UploadedImage {
        var req = request("POST", workspaceId == Supervisor.id ? "supervisor/uploads" : "workspaces/\(workspaceId)/uploads", timeout: APIClient.slowTimeout)
        req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        if APIClient.readOnly { throw URLError(.cancelled) }
        let (body, response) = try await session.upload(for: req, from: data)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            let message = (try? JSONDecoder().decode([String: String].self, from: body))?["error"] ?? String(decoding: body, as: UTF8.self)
            throw APIError.http(status: http.statusCode, body: message)
        }
        return try JSONDecoder().decode(UploadedImage.self, from: body)
    }
}

enum DroppedImages {
    /// At most this many per drop (the server takes five per message from the phone; the Mac puts paths in the text).
    static let maxCount = 5
    static let types: [UTType] = [.fileURL, .image]

    /// The bytes and type of one dropped item: an image file (png, jpeg, heic, webp as they are; anything else image-like
    /// as PNG), or image data (a browser image, a screenshot thumbnail). Nil for anything that isn't an image.
    static func load(_ provider: NSItemProvider) async -> (Data, String)? {
        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier),
           let url = await withCheckedContinuation({ (c: CheckedContinuation<URL?, Never>) in
               _ = provider.loadObject(ofClass: URL.self) { url, _ in c.resume(returning: url) }
           }) {
            return file(url)
        }
        for type in [UTType.png, .jpeg, .heic, .tiff, .image] where provider.hasItemConformingToTypeIdentifier(type.identifier) {
            let data = await withCheckedContinuation { (c: CheckedContinuation<Data?, Never>) in
                _ = provider.loadDataRepresentation(forTypeIdentifier: type.identifier) { d, _ in c.resume(returning: d) }
            }
            guard let data else { continue }
            return passThrough(data, type) ?? png(data).map { ($0, "image/png") }
        }
        return nil
    }

    /// An image file's bytes and type (png, jpeg, heic, webp as they are; anything else image-like as PNG), or nil.
    static func file(_ url: URL) -> (Data, String)? {
        guard let type = UTType(filenameExtension: url.pathExtension), type.conforms(to: .image),
              let data = try? Data(contentsOf: url) else { return nil }
        return passThrough(data, type) ?? png(data).map { ($0, "image/png") }
    }

    /// The images ⌘V would paste into the composer (PasteCatcherView): image files copied in Finder (at most
    /// `maxCount`), else one image put there as data (a screenshot taken with ⌃⇧⌘4, a browser's Copy Image). None while
    /// the pasteboard also has text, so a rich-text selection with a picture in it still pastes as words.
    static func onPasteboard(_ pb: NSPasteboard) -> [(Data, String)] {
        let urls = (pb.readObjects(forClasses: [NSURL.self], options: [
            .urlReadingFileURLsOnly: true, .urlReadingContentsConformToTypes: [UTType.image.identifier],
        ]) as? [URL]) ?? []
        if !urls.isEmpty { return urls.prefix(maxCount).compactMap(file) }
        guard pb.string(forType: .string) == nil else { return [] }
        for type in [UTType.png, .jpeg, .heic, .tiff] {
            guard let data = pb.data(forType: NSPasteboard.PasteboardType(type.identifier)) else { continue }
            if let image = passThrough(data, type) ?? png(data).map({ ($0, "image/png") }) { return [image] }
        }
        return []
    }

    private static func passThrough(_ data: Data, _ type: UTType) -> (Data, String)? {
        if type.conforms(to: .png) { return (data, "image/png") }
        if type.conforms(to: .jpeg) { return (data, "image/jpeg") }
        if type.conforms(to: .heic) || type.conforms(to: .heif) { return (data, "image/heic") }
        if type.conforms(to: .webP) { return (data, "image/webp") }
        return nil
    }

    private static func png(_ data: Data) -> Data? {
        NSBitmapImageRep(data: data)?.representation(using: .png, properties: [:])
    }
}
