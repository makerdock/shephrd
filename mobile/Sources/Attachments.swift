import ImageIO
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// Images and files attached in the chat composer: images are picked (photo library, screenshots, camera, paste), shrunk on
// the phone to `ImagePrep.maxSide` on the longest side and re-encoded with no metadata; files (PDF, plain text) are picked
// from the Files app and sent as they are. Each uploads to the Mac right away (`POST /api/workspaces/:id/uploads`, the
// route a pasted text already uses), with its own progress, × to remove and tap-to-retry. Images show as thumbnails and files
// as chips, all one height (`AttachmentMetrics`), wrapping onto rows. Send waits until all are up and passes their Mac paths
// as `attachments`; the agent gets the paths, which Claude Code reads.

/// One image in the composer.
struct ComposerAttachment: Identifiable {
    enum Phase: Equatable {
        case preparing
        case uploading(Double)
        case uploaded(UploadedImage)
        case failed(String)
    }

    let id = UUID()
    var name = "Photo"
    var thumbnail: UIImage?
    var data: Data?
    var contentType = "image/jpeg"
    var phase: Phase = .preparing

    /// A PDF or text file (a chip), as opposed to an image (a thumbnail).
    var isFile: Bool { !contentType.hasPrefix("image/") }
    var bytes: Int { data?.count ?? 0 }
    var sizeLabel: String { ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file) }
    var symbol: String { contentType == "application/pdf" ? "doc.richtext" : "doc.text" }

    var path: String? { if case .uploaded(let u) = phase { return u.path } else { return nil } }
    var failed: Bool { if case .failed = phase { return true } else { return false } }
}

/// The composer's images for one chat, and their uploads.
@MainActor @Observable
final class AttachmentTray {
    static let maxCount = 5

    private(set) var items: [ComposerAttachment] = []

    var isEmpty: Bool { items.isEmpty }
    var room: Int { max(0, Self.maxCount - items.count) }
    /// Every image is on the Mac (nothing preparing, uploading or failed).
    var ready: Bool { items.allSatisfy { $0.path != nil } }
    var paths: [String] { items.compactMap(\.path) }

    /// Adds images (raw bytes from the picker, the camera or the pasteboard), then shrinks and uploads each.
    func add(_ sources: [Data], workspaceId: String, store: MobileStore) {
        for raw in sources.prefix(room) {
            let item = ComposerAttachment()
            items.append(item)
            let id = item.id
            Task {
                let prepared = await Task.detached(priority: .userInitiated) { ImagePrep.prepare(raw) }.value
                guard let i = index(id) else { return }
                guard let prepared else {
                    items[i].phase = .failed("Couldn't read that image")
                    return
                }
                items[i].thumbnail = prepared.thumbnail
                items[i].data = prepared.data
                items[i].contentType = prepared.contentType
                await upload(id, workspaceId: workspaceId, store: store)
            }
        }
    }

    /// Adds files picked from the Files app: a PDF or a plain-text file up to the server's 15 MB, read off the main thread.
    /// One that can't go is shown failed (with why) so it can be removed, not dropped silently.
    func addFiles(_ urls: [URL], workspaceId: String, store: MobileStore) {
        for url in urls.prefix(room) {
            var item = ComposerAttachment()
            item.name = url.lastPathComponent
            item.contentType = FilePrep.contentType(for: url) ?? ""
            items.append(item)
            let id = item.id
            Task {
                let result = await Task.detached(priority: .userInitiated) { FilePrep.read(url) }.value
                guard let i = index(id) else { return }
                switch result {
                case .success(let data):
                    items[i].data = data
                    await upload(id, workspaceId: workspaceId, store: store)
                case .failure(let why):
                    items[i].phase = .failed(why.message)
                }
            }
        }
    }

    func retry(_ id: UUID, workspaceId: String, store: MobileStore) {
        Task { await upload(id, workspaceId: workspaceId, store: store) }
    }

    func remove(_ id: UUID) {
        items.removeAll { $0.id == id }
    }

    /// Empties the tray for a send, returning what was in it so a failed send can put it back (`restore`).
    func take() -> [ComposerAttachment] {
        defer { items = [] }
        return items
    }

    func restore(_ taken: [ComposerAttachment]) {
        items = Array((taken + items).prefix(Self.maxCount))
    }

    #if DEBUG
    /// Made-up attachments for `-attachmentsFixture` screenshots (AttachmentsFixture.swift); nothing uploads.
    func seed(_ fixture: [ComposerAttachment]) { items = fixture }
    #endif

    private func index(_ id: UUID) -> Int? { items.firstIndex { $0.id == id } }

    private func upload(_ id: UUID, workspaceId: String, store: MobileStore) async {
        guard let i = index(id), let data = items[i].data else { return }
        items[i].phase = .uploading(0)
        let type = items[i].contentType
        do {
            let done = try await store.upload(workspaceId, data: data, contentType: type) { fraction in
                Task { @MainActor [weak self] in
                    guard let self, let j = self.index(id), case .uploading = self.items[j].phase else { return }
                    // The last bit is the Mac cleaning and storing it, so stop short of full until it answers.
                    self.items[j].phase = .uploading(min(fraction, 0.95))
                }
            }
            if let j = index(id) { items[j].phase = .uploaded(done) }
        } catch {
            if let j = index(id) { items[j].phase = .failed(error.localizedDescription) }
        }
    }
}

/// Shrinking and re-encoding before upload, off the main thread.
enum ImagePrep {
    /// Longest side sent to the Mac.
    static let maxSide = 2000
    static let thumbSide = 160

    struct Prepared: @unchecked Sendable {
        var data: Data
        var contentType: String
        var thumbnail: UIImage
    }

    /// The image upright (orientation applied), at most `maxSide` on its longest side, as PNG when it came as a PNG
    /// (screenshots stay sharp) and JPEG otherwise. Re-encoding a bare `CGImage` writes no Exif, GPS or XMP.
    static func prepare(_ raw: Data) -> Prepared? {
        guard let src = CGImageSourceCreateWithData(raw as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        let isPNG = (CGImageSourceGetType(src) as String?).flatMap { UTType($0) }?.conforms(to: .png) == true
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxSide,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { return nil }
        let image = UIImage(cgImage: cg)
        guard let data = isPNG ? image.pngData() : image.jpegData(compressionQuality: 0.8) else { return nil }
        let thumb = image.preparingThumbnail(of: thumbSize(image.size)) ?? image
        return Prepared(data: data, contentType: isPNG ? "image/png" : "image/jpeg", thumbnail: thumb)
    }

    private static func thumbSize(_ s: CGSize) -> CGSize {
        let scale = CGFloat(thumbSide) / max(s.width, s.height, 1)
        return scale >= 1 ? s : CGSize(width: s.width * scale, height: s.height * scale)
    }
}

/// Reading a picked file for upload, off the main thread.
enum FilePrep {
    /// The server's cap on an upload (`MAX_UPLOAD_BYTES`).
    static let maxBytes = 15 * 1024 * 1024

    struct Rejected: Error { var message: String }

    static func contentType(for url: URL) -> String? {
        switch url.pathExtension.lowercased() {
        case "pdf": return "application/pdf"
        case "txt", "text", "md", "log": return "text/plain"
        default: return nil
        }
    }

    static func read(_ url: URL) -> Result<Data, Rejected> {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        guard contentType(for: url) != nil else { return .failure(Rejected(message: "Only PDF and text files can be attached")) }
        if let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > maxBytes {
            return .failure(Rejected(message: "Too large (15 MB at most)"))
        }
        guard let data = try? Data(contentsOf: url) else { return .failure(Rejected(message: "Couldn't read that file")) }
        if data.isEmpty { return .failure(Rejected(message: "That file is empty")) }
        return .success(data)
    }
}

/// The attachments above the composer's field: a thumbnail per image, a chip per file, one height, wrapping onto rows.
struct AttachmentStrip: View {
    let tray: AttachmentTray
    let retry: (UUID) -> Void

    var body: some View {
        AttachmentFlow {
            ForEach(tray.items) { item in
                let remove = { withAnimation(Motion.standard) { tray.remove(item.id) } }
                if item.isFile { AttachmentChip(item: item, remove: remove, retry: { retry(item.id) }).motionTransition(Motion.overlay) }
                else { AttachmentThumb(item: item, remove: remove, retry: { retry(item.id) }).motionTransition(Motion.overlay) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 4)
    }
}

/// The × on an attachment's corner, with a bigger tap target than it looks.
private struct RemoveBadge: View {
    let label: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark")
                .font(.system(size: 9, weight: .heavy))
                // Aqua: an ink dot with a paper ring, in both appearances (it was white on black).
                .foregroundStyle(Theme.onAccent)
                .frame(width: 20, height: 20)
                .background(Theme.accent, in: Circle())
                .overlay(Circle().strokeBorder(Theme.bg, lineWidth: 1.5))
                .frame(width: 32, height: 32)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .offset(x: 10, y: -10)
        .accessibilityLabel(label)
    }
}

/// A file: an icon by type (a ring while it uploads, a warning on failure), the name cut in the middle, its size or why it failed.
struct AttachmentChip: View {
    let item: ComposerAttachment
    let remove: () -> Void
    let retry: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            icon.frame(width: 24, height: 24)
            VStack(alignment: .leading, spacing: 1) {
                Text(item.name).font(.footnote.weight(.medium)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                Text(caption).font(.caption2).foregroundStyle(item.failed ? Theme.destructive : Theme.text3).lineLimit(1)
            }
        }
        .padding(.horizontal, 12)
        .frame(height: AttachmentMetrics.height)
        .frame(maxWidth: AttachmentMetrics.chipMaxWidth)
        .background(Theme.surface2, in: RoundedRectangle(cornerRadius: AttachmentMetrics.radius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: AttachmentMetrics.radius, style: .continuous)
            .strokeBorder(item.failed ? Theme.destructive : Theme.line, lineWidth: item.failed ? 1.5 : Theme.hairline))
        .motion(value: item.failed)
        .contentShape(Rectangle())
        .onTapGesture { if item.failed, item.data != nil { retry() } }
        .overlay(alignment: .topTrailing) { RemoveBadge(label: "Remove \(item.name)", action: remove) }
        .padding(.top, AttachmentMetrics.badgeRoom).padding(.trailing, AttachmentMetrics.badgeRoom)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(label)
    }

    @ViewBuilder private var icon: some View {
        switch item.phase {
        case .preparing: ProgressView().controlSize(.small)
        case .uploading(let f): ProgressRing(fraction: f, track: Theme.surface3, tint: Theme.accent).frame(width: 20, height: 20)
        case .failed: Image(systemName: item.data == nil ? "exclamationmark.triangle" : "arrow.clockwise").font(.system(size: 17, weight: .semibold)).foregroundStyle(Theme.destructive)
        case .uploaded: Image(systemName: item.symbol).font(.system(size: 20)).foregroundStyle(Theme.text2)
        }
    }

    private var caption: String {
        if case .failed(let why) = item.phase { return item.data == nil ? why : "Tap to retry" }
        return item.sizeLabel
    }

    private var label: String {
        switch item.phase {
        case .preparing, .uploading: return "\(item.name), uploading"
        case .uploaded: return "\(item.name), \(item.sizeLabel), ready"
        case .failed(let e): return "\(item.name), upload failed: \(e)\(item.data == nil ? "" : ". Tap to retry")"
        }
    }
}

struct AttachmentThumb: View {
    let item: ComposerAttachment
    let remove: () -> Void
    let retry: () -> Void
    static let side = AttachmentMetrics.height

    var body: some View {
        ZStack {
            if let t = item.thumbnail {
                Image(uiImage: t).resizable().scaledToFill()
            } else {
                Theme.surface2
            }
            overlay
        }
        .frame(width: Self.side, height: Self.side)
        .clipShape(RoundedRectangle(cornerRadius: AttachmentMetrics.radius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: AttachmentMetrics.radius, style: .continuous).strokeBorder(item.failed ? Theme.destructive : Theme.line, lineWidth: item.failed ? 1.5 : Theme.hairline))
        .contentShape(Rectangle())
        .onTapGesture { if item.failed { retry() } }
        .overlay(alignment: .topTrailing) { RemoveBadge(label: "Remove image", action: remove) }
        .padding(.top, AttachmentMetrics.badgeRoom).padding(.trailing, AttachmentMetrics.badgeRoom)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(label)
    }

    // The scrims and marks here sit over a photo, so they stay black and white in both appearances.
    @ViewBuilder private var overlay: some View {
        switch item.phase {
        case .preparing:
            Color.black.opacity(0.35)
            ProgressView().tint(.white).controlSize(.small)
        case .uploading(let f):
            Color.black.opacity(0.35)
            ProgressRing(fraction: f).frame(width: 24, height: 24)
        case .failed:
            Color.black.opacity(0.45)
            VStack(spacing: 2) {
                Image(systemName: "arrow.clockwise").font(.system(size: 15, weight: .bold))
                Text("Retry").font(.system(size: 10, weight: .semibold))
            }
            .foregroundStyle(.white)
        case .uploaded:
            EmptyView()
        }
    }

    private var label: String {
        switch item.phase {
        case .preparing: return "Image, preparing"
        case .uploading(let f): return "Image, uploading \(Int(f * 100)) percent"
        case .uploaded: return "Image, ready"
        case .failed(let e): return "Image, upload failed: \(e). Tap to retry"
        }
    }
}

/// A small determinate ring.
struct ProgressRing: View {
    let fraction: Double
    var track = Color.white.opacity(0.35)
    var tint = Color.white
    var body: some View {
        ZStack {
            Circle().stroke(track, lineWidth: 3)
            Circle().trim(from: 0, to: max(0.04, fraction)).stroke(tint, style: StrokeStyle(lineWidth: 3, lineCap: .round)).rotationEffect(.degrees(-90))
        }
        .animation(Motion.quick, value: fraction)
    }
}

/// The camera, for "Take Photo" (only offered where there is one: not in the Simulator).
struct CameraPicker: UIViewControllerRepresentable {
    let done: (Data?) -> Void

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let p = UIImagePickerController()
        p.sourceType = .camera
        p.delegate = context.coordinator
        return p
    }

    func updateUIViewController(_ vc: UIImagePickerController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(done) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let done: (Data?) -> Void
        init(_ done: @escaping (Data?) -> Void) { self.done = done }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            // Shrunk and re-encoded later (ImagePrep); a high-quality JPEG here keeps it simple.
            done((info[.originalImage] as? UIImage)?.jpegData(compressionQuality: 0.95))
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { done(nil) }
    }

    static var available: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }
}

extension PhotosPickerItem {
    /// The picked image's bytes (HEIC, JPEG, PNG… as stored); `ImagePrep` decodes any of them.
    func imageData() async -> Data? { try? await loadTransferable(type: Data.self) }
}

/// The pasteboard's images as bytes, for "Paste Image".
enum PastedImages {
    static var available: Bool { UIPasteboard.general.hasImages }

    static func read() -> [Data] {
        let pb = UIPasteboard.general
        var out: [Data] = []
        for item in pb.items {
            if let d = item[UTType.png.identifier] as? Data { out.append(d); continue }
            if let d = item[UTType.jpeg.identifier] as? Data { out.append(d); continue }
            if let d = item[UTType.heic.identifier] as? Data { out.append(d); continue }
            if let img = item[UTType.image.identifier] as? UIImage, let d = img.pngData() { out.append(d) }
        }
        if out.isEmpty { out = (pb.images ?? []).compactMap { $0.pngData() } }
        return out
    }
}
