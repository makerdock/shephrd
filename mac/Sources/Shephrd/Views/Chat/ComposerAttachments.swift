import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// What the composer holds besides the words: pasted, dropped or picked images, and files, each uploaded to the server
/// (Store/Uploads.swift) and shown above the box as a thumbnail or a chip. The text field keeps only what you typed;
/// on send `AttachmentList.message` puts each uploaded path on its own line after the text, which is how the agent reads
/// it (the server's `withAttachments` does the same for the phone) and how the transcript draws it inline.
struct ComposerAttachment: Identifiable, Equatable {
    enum Phase: Equatable {
        case uploading
        /// The server's path.
        case ready(String)
        case failed(String)
    }

    let id: UUID
    var name: String
    var bytes: Int
    var isImage: Bool
    /// A copy on this Mac's disk: the thumbnail, the preview and a retry read it (a pasted image is written to a temp file).
    var file: URL
    var contentType: String
    var phase: Phase = .uploading
    /// Written by the composer for data with no file (a paste); removed with the attachment.
    var ownsFile = false

    var path: String? { if case .ready(let p) = phase { return p } else { return nil } }
    var failure: String? { if case .failed(let why) = phase { return why } else { return nil } }
    var isUploading: Bool { phase == .uploading }

    /// "1.2 MB", "340 KB".
    var sizeLabel: String { ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file) }

    /// The name with its middle cut out when long: `Screenshot 2026-12…5.30.12 PM.png`.
    var shortName: String { ComposerAttachment.truncatedMiddle(name, limit: 26) }

    static func truncatedMiddle(_ s: String, limit: Int) -> String {
        guard s.count > limit else { return s }
        let ext = (s as NSString).pathExtension
        let tail = ext.isEmpty ? 6 : ext.count + 7
        return String(s.prefix(limit - tail - 1)) + "…" + String(s.suffix(tail))
    }

    /// The SF Symbol for a file chip, by type.
    var symbol: String {
        let type = UTType(filenameExtension: (name as NSString).pathExtension)
        if isImage { return "photo" }
        if type?.conforms(to: .pdf) == true { return "doc.richtext" }
        if type?.conforms(to: .archive) == true { return "doc.zipper" }
        if type?.conforms(to: .sourceCode) == true || type?.conforms(to: .json) == true { return "chevron.left.forwardslash.chevron.right" }
        if type?.conforms(to: .text) == true { return "doc.text" }
        return "doc"
    }
}

/// The attachments of one composer, in order: the rules the views and their tests share.
struct AttachmentList: Equatable {
    /// The server's cap on attachments per message (`MAX_ATTACHMENTS`).
    static let maxCount = 5
    private(set) var items: [ComposerAttachment] = []

    var isEmpty: Bool { items.isEmpty }
    var uploading: Int { items.filter(\.isUploading).count }
    var failed: [ComposerAttachment] { items.filter { $0.failure != nil } }
    var isFull: Bool { items.count >= AttachmentList.maxCount }

    /// False once the list is full.
    @discardableResult
    mutating func add(_ a: ComposerAttachment) -> Bool {
        guard !isFull else { return false }
        items.append(a)
        return true
    }

    /// The attachment gone, and its temp file with it.
    mutating func remove(_ id: UUID) {
        guard let i = items.firstIndex(where: { $0.id == id }) else { return }
        let a = items.remove(at: i)
        if a.ownsFile { try? FileManager.default.removeItem(at: a.file) }
    }

    mutating func markReady(_ id: UUID, path: String) { set(id, .ready(path)) }
    mutating func markFailed(_ id: UUID, _ why: String) { set(id, .failed(why)) }
    /// Failed → uploading again; false when it didn't fail.
    @discardableResult
    mutating func retry(_ id: UUID) -> Bool {
        guard items.first(where: { $0.id == id })?.failure != nil else { return false }
        set(id, .uploading)
        return true
    }

    /// Everything gone (after a send).
    mutating func clear() { for a in items { remove(a.id) } }

    private mutating func set(_ id: UUID, _ phase: ComposerAttachment.Phase) {
        guard let i = items.firstIndex(where: { $0.id == id }) else { return }
        items[i].phase = phase
    }

    /// Why a send must wait, or nil when it can go.
    var blocker: String? {
        if uploading > 0 { return "Still uploading. Send again in a moment." }
        if !failed.isEmpty { return "An attachment didn't upload. Retry or remove it, then send." }
        return nil
    }

    /// The message: your words, then each uploaded path on its own line.
    func message(_ text: String) -> String {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return ([t].filter { !$0.isEmpty } + items.compactMap(\.path)).joined(separator: "\n")
    }

    static func isImage(path: String) -> Bool {
        UTType(filenameExtension: (path as NSString).pathExtension)?.conforms(to: .image) == true
    }

    /// An attachment for a file on this Mac (a picked, dropped or typed path).
    static func make(file url: URL) -> ComposerAttachment {
        let bytes = ((try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? Int) ?? 0
        let type = UTType(filenameExtension: url.pathExtension)
        return ComposerAttachment(id: UUID(), name: url.lastPathComponent, bytes: bytes, isImage: isImage(path: url.path), file: url,
                                  contentType: type?.preferredMIMEType ?? "application/octet-stream")
    }

    /// An attachment for bytes with no file (a paste): written under the temp folder, so it can be shown and retried.
    static func make(data: Data, contentType: String, name: String? = nil) -> ComposerAttachment? {
        let ext = contentType == "image/jpeg" ? "jpg" : contentType == "image/heic" ? "heic" : contentType == "image/webp" ? "webp"
            : contentType == "text/plain" ? "txt" : "png"
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("shephrd-attachments", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let id = UUID()
        let label = name ?? "Pasted image \(String(id.uuidString.prefix(4))).\(ext)"
        let file = dir.appendingPathComponent("\(id.uuidString).\(ext)")
        guard (try? data.write(to: file)) != nil else { return nil }
        return ComposerAttachment(id: id, name: label, bytes: data.count, isImage: contentType.hasPrefix("image/"), file: file,
                                  contentType: contentType, ownsFile: true)
    }
}

// MARK: - Views

/// The strip above the box: a thumbnail per image, a chip per file.
struct AttachmentStrip: View {
    var items: [ComposerAttachment]
    var onRemove: (UUID) -> Void
    var onRetry: (UUID) -> Void
    var onPreview: (ComposerAttachment) -> Void

    var body: some View {
        AttachmentFlow {
            ForEach(items) { a in
                if a.isImage { AttachmentThumb(a: a, onRemove: onRemove, onRetry: onRetry, onPreview: onPreview) }
                else { AttachmentChip(a: a, onRemove: onRemove, onRetry: onRetry) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct RemoveBadge: View {
    var action: () -> Void
    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark").font(.system(size: 7, weight: .bold)).foregroundStyle(Theme.textStrong)
                .frame(width: 16, height: 16).background(Circle().fill(Theme.ink3)).overlay(Circle().strokeBorder(Theme.line))
        }
        .buttonStyle(.plain).help("Remove").accessibilityLabel("Remove attachment")
    }
}

/// An image, `AttachmentMetrics.height` square and rounded. Click opens the viewer; a spinner while it uploads; a red retry on failure.
struct AttachmentThumb: View {
    var a: ComposerAttachment
    var onRemove: (UUID) -> Void
    var onRetry: (UUID) -> Void
    var onPreview: (ComposerAttachment) -> Void
    @State private var image: NSImage?

    init(a: ComposerAttachment, onRemove: @escaping (UUID) -> Void, onRetry: @escaping (UUID) -> Void, onPreview: @escaping (ComposerAttachment) -> Void) {
        self.a = a
        self.onRemove = onRemove
        self.onRetry = onRetry
        self.onPreview = onPreview
        _image = State(initialValue: AttachmentThumb.cached(a.file))
    }

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: AttachmentMetrics.radius).fill(Theme.ink3)
            if let image { Image(nsImage: image).resizable().scaledToFill() }
            if a.isUploading {
                Color.black.opacity(0.4)
                ProgressView().controlSize(.small).tint(.white)
            }
            if let why = a.failure {
                Color.black.opacity(0.55)
                Button { onRetry(a.id) } label: {
                    Image(systemName: "arrow.clockwise").font(.system(size: 13, weight: .semibold)).foregroundStyle(.white)
                }
                .buttonStyle(.plain).help("Couldn't upload: \(why). Click to retry.")
            }
        }
        .frame(width: AttachmentMetrics.height, height: AttachmentMetrics.height)
        .clipShape(RoundedRectangle(cornerRadius: AttachmentMetrics.radius))
        .overlay(RoundedRectangle(cornerRadius: AttachmentMetrics.radius).strokeBorder(a.failure == nil ? Theme.line : Color.red.opacity(0.8), lineWidth: 1))
        .contentShape(RoundedRectangle(cornerRadius: AttachmentMetrics.radius))
        .onTapGesture { if a.failure == nil { onPreview(a) } }
        .overlay(alignment: .topTrailing) { RemoveBadge { onRemove(a.id) }.offset(x: 5, y: -5) }
        .help(a.name)
        .accessibilityLabel(a.failure.map { "\(a.name), failed: \($0)" } ?? a.name)
        .task(id: a.file) { image = AttachmentThumb.thumbnail(a.file) }
        .padding(.top, AttachmentMetrics.badgeRoom).padding(.trailing, AttachmentMetrics.badgeRoom)
    }

    private static let cache = NSCache<NSString, NSImage>()

    static func cached(_ url: URL) -> NSImage? { cache.object(forKey: url.path as NSString) }

    /// Downsampled, so a 5K screenshot isn't held at full size for a 56 pt tile. Kept per path for the next render.
    static func thumbnail(_ url: URL, maxPixel: Int = 160) -> NSImage? {
        if let hit = cached(url) { return hit }
        guard let made = decode(url, maxPixel: maxPixel) else { return nil }
        cache.setObject(made, forKey: url.path as NSString)
        return made
    }

    private static func decode(_ url: URL, maxPixel: Int) -> NSImage? {
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
              let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, [
                  kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                  kCGImageSourceThumbnailMaxPixelSize: maxPixel,
              ] as CFDictionary) else { return nil }
        return NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
    }
}

/// A file: an icon by type, the name cut in the middle, its size; × and the upload state.
struct AttachmentChip: View {
    var a: ComposerAttachment
    var onRemove: (UUID) -> Void
    var onRetry: (UUID) -> Void

    var body: some View {
        HStack(spacing: 8) {
            ZStack {
                if a.isUploading { ProgressView().controlSize(.small) }
                else if a.failure != nil { Image(systemName: "exclamationmark.triangle").foregroundStyle(Color.red.opacity(0.9)) }
                else { Image(systemName: a.symbol).foregroundStyle(Theme.text) }
            }
            .font(.system(size: 15)).frame(width: 22)
            VStack(alignment: .leading, spacing: 1) {
                Text(a.shortName).font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                Text(a.failure ?? a.sizeLabel).font(Theme.font(11)).foregroundStyle(a.failure == nil ? Theme.textFaint : Color.red.opacity(0.9)).lineLimit(1)
            }
            if a.failure != nil {
                Button("Retry") { onRetry(a.id) }.buttonStyle(.plain).font(Theme.font(11.5, .medium)).foregroundStyle(Theme.accent)
            }
        }
        .padding(.horizontal, 12).frame(height: AttachmentMetrics.height).frame(maxWidth: AttachmentMetrics.chipMaxWidth)
        .background(RoundedRectangle(cornerRadius: AttachmentMetrics.radius).fill(Theme.ink3))
        .overlay(RoundedRectangle(cornerRadius: AttachmentMetrics.radius).strokeBorder(a.failure == nil ? Theme.line : Color.red.opacity(0.8)))
        .overlay(alignment: .topTrailing) { RemoveBadge { onRemove(a.id) }.offset(x: 5, y: -5) }
        .help(a.name)
        .padding(.top, AttachmentMetrics.badgeRoom).padding(.trailing, AttachmentMetrics.badgeRoom)
    }
}

// MARK: - The sent message

/// The files a sent message names: the server's own `<dataDir>/uploads/<workspace>/<id>.pdf|txt`, one per line (what
/// `AttachmentList.message` wrote). They leave the bubble's words and show as chips.
enum SentFiles {
    private static let line = try! NSRegularExpression(pattern: #"^\s*(/[^\n]*/uploads/[^/\n]+/[0-9a-f]{16}\.(?:pdf|txt))\s*$"#)

    static func split(_ text: String) -> (text: String, files: [String]) {
        guard text.contains("/uploads/") else { return (text, []) }
        var files: [String] = [], kept: [Substring] = []
        for l in text.split(separator: "\n", omittingEmptySubsequences: false) {
            let s = String(l)
            if let m = line.firstMatch(in: s, range: NSRange(location: 0, length: (s as NSString).length)) {
                let p = (s as NSString).substring(with: m.range(at: 1))
                if !files.contains(p) { files.append(p) }
            } else { kept.append(l) }
        }
        guard !files.isEmpty else { return (text, []) }
        return (kept.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines), files)
    }
}

/// A file in a sent message: its type, and its size when the file is readable here (a server on this Mac).
struct SentFileChip: View {
    var path: String

    private var isPDF: Bool { path.hasSuffix(".pdf") }

    var body: some View {
        let size = (try? FileManager.default.attributesOfItem(atPath: path))?[.size] as? Int
        HStack(spacing: 8) {
            Image(systemName: isPDF ? "doc.richtext" : "doc.text").font(.system(size: 15)).foregroundStyle(Theme.text).frame(width: 22)
            VStack(alignment: .leading, spacing: 1) {
                Text(isPDF ? "PDF document" : "Text file").font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong)
                Text(size.map { ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .file) } ?? (path as NSString).pathExtension.uppercased())
                    .font(Theme.font(11)).foregroundStyle(Theme.textFaint)
            }
        }
        .padding(.horizontal, 12).frame(height: AttachmentMetrics.height).frame(maxWidth: AttachmentMetrics.chipMaxWidth)
        .background(RoundedRectangle(cornerRadius: AttachmentMetrics.radius).fill(Theme.ink3))
        .overlay(RoundedRectangle(cornerRadius: AttachmentMetrics.radius).strokeBorder(Theme.line))
    }
}
