import ImageIO
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// Images attached in the chat composer: picked (photo library, screenshots, camera, paste), shrunk on the phone to
// `ImagePrep.maxSide` on the longest side and re-encoded with no metadata, then uploaded to the Mac right away
// (`POST /api/workspaces/:id/uploads`), each with its own progress, × to remove and tap-to-retry. Send waits until all
// are up and passes their Mac paths as `attachments`; the agent gets the paths, which Claude Code reads.

/// One image in the composer.
struct ComposerAttachment: Identifiable {
    enum Phase: Equatable {
        case preparing
        case uploading(Double)
        case uploaded(UploadedImage)
        case failed(String)
    }

    let id = UUID()
    var thumbnail: UIImage?
    var data: Data?
    var contentType = "image/jpeg"
    var phase: Phase = .preparing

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
    static let maxSide = 2048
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
        guard let data = isPNG ? image.pngData() : image.jpegData(compressionQuality: 0.85) else { return nil }
        let thumb = image.preparingThumbnail(of: thumbSize(image.size)) ?? image
        return Prepared(data: data, contentType: isPNG ? "image/png" : "image/jpeg", thumbnail: thumb)
    }

    private static func thumbSize(_ s: CGSize) -> CGSize {
        let scale = CGFloat(thumbSide) / max(s.width, s.height, 1)
        return scale >= 1 ? s : CGSize(width: s.width * scale, height: s.height * scale)
    }
}

/// The row of thumbnails above the composer's field.
struct AttachmentStrip: View {
    let tray: AttachmentTray
    let retry: (UUID) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(tray.items) { item in
                    AttachmentThumb(item: item, remove: { withAnimation(.snappy) { tray.remove(item.id) } }, retry: { retry(item.id) })
                }
            }
            .padding(.top, 10).padding(.horizontal, 2)
        }
        .scrollClipDisabled()
    }
}

struct AttachmentThumb: View {
    let item: ComposerAttachment
    let remove: () -> Void
    let retry: () -> Void
    static let side: CGFloat = 60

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
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(item.failed ? Theme.destructive : Theme.line, lineWidth: item.failed ? 1.5 : Theme.hairline))
        .contentShape(Rectangle())
        .onTapGesture { if item.failed { retry() } }
        .overlay(alignment: .topTrailing) {
            Button(action: remove) {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .heavy))
                    .foregroundStyle(.white)
                    .frame(width: 20, height: 20)
                    .background(Color.black.opacity(0.7), in: Circle())
                    .overlay(Circle().strokeBorder(Color.white.opacity(0.9), lineWidth: 1))
                    .frame(width: 32, height: 32) // a bigger tap target than it looks
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .offset(x: 10, y: -10)
            .accessibilityLabel("Remove image")
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(label)
    }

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
    var body: some View {
        ZStack {
            Circle().stroke(Color.white.opacity(0.35), lineWidth: 3)
            Circle().trim(from: 0, to: max(0.04, fraction)).stroke(Color.white, style: StrokeStyle(lineWidth: 3, lineCap: .round)).rotationEffect(.degrees(-90))
        }
        .animation(.linear(duration: 0.15), value: fraction)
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
