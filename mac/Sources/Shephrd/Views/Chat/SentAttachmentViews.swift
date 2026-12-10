import AppKit
import SwiftUI

// The attachments of a sent message, under its bubble: the composer's look (52 pt, `AttachmentMetrics`) once it is sent.
// Images are rounded thumbnails that open in the chat's viewer (`ChatMediaViewerOverlay`); files are chips with an icon
// and their size. `SentAttachments.split` (Models/SentAttachments.swift) finds them in the message text.
//
// Thumbnails come from this Mac's disk when the file is there, else through the server's `/api/media` route (the token and
// pin of a remote server; This Mac's own server otherwise): the path of a server on another box is not on this disk. A
// file that is gone shows a neutral placeholder, never a broken image.

struct SentAttachmentRow: View {
    var items: [SentAttachment]

    var body: some View {
        let images = items.filter(\.isImage).map(\.media)
        AttachmentFlow {
            ForEach(items) { a in
                if a.isImage { SentImageThumb(media: a.media, siblings: images) }
                else { SentFileChip(item: a) }
            }
        }
    }
}

/// An image in a sent message: a 52 pt rounded thumbnail, a spinner while it loads, a photo glyph when it is gone.
struct SentImageThumb: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    @Environment(\.mediaSource) private var source
    var media: ChatMedia
    var siblings: [ChatMedia]
    @State private var image: NSImage?
    @State private var missing = false

    /// A thumbnail already decoded (a row built again, or an off-screen render's preload) draws in its first frame.
    init(media: ChatMedia, siblings: [ChatMedia]) {
        self.media = media
        self.siblings = siblings
        _image = State(initialValue: ChatMediaCache.shared.cached(media, maxPixel: Self.maxPixel))
    }

    static let maxPixel = 160
    private static let localServer = APIClient()

    /// Nil: read from this disk. Else the server to ask: a remote one, or This Mac's own for a path that isn't on this disk.
    private var api: APIClient? {
        if let remote = store.remoteAPI { return remote }
        if let p = media.localPath, !FileManager.default.fileExists(atPath: p) { return Self.localServer }
        return nil
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: AttachmentMetrics.radius)
        Button(action: open) {
            ZStack {
                shape.fill(Theme.canvas)
                if let image {
                    Image(nsImage: image).resizable().scaledToFill().transition(.opacity)
                } else if missing || snapshot {
                    Image(systemName: "photo").font(.system(size: 16)).foregroundStyle(Theme.text)
                } else {
                    ProgressView().controlSize(.small)
                }
            }
            .frame(width: AttachmentMetrics.height, height: AttachmentMetrics.height)
            .clipShape(shape)
            .overlay(shape.strokeBorder(Theme.line, lineWidth: 1))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .motion(Motion.quick, value: image == nil)
        .disabled(image == nil)
        .help(missing ? "Image no longer available" : media.fileName)
        .accessibilityLabel(missing ? "Image no longer available" : "Image \(media.fileName)")
        .task(id: media.src) {
            image = ChatMediaCache.shared.cached(media, maxPixel: Self.maxPixel, api: api)
            guard image == nil else { return }
            image = await ChatMediaCache.shared.image(media, maxPixel: Self.maxPixel, api: api)
            // A dropped connection or a busy server is tried once more before the placeholder.
            if image == nil {
                try? await Task.sleep(for: .seconds(1.5))
                guard !Task.isCancelled else { return }
                image = await ChatMediaCache.shared.image(media, maxPixel: Self.maxPixel, api: api)
            }
            missing = image == nil
        }
    }

    private func open() {
        let all = siblings.isEmpty ? [media] : siblings
        store.mediaViewer = ChatMediaViewerState(items: all, index: all.firstIndex(of: media) ?? 0, origin: store.mediaOrigin(source))
    }
}

/// A file in a sent message: its type, and its size when the file is readable here (a server on this Mac).
struct SentFileChip: View {
    var item: SentAttachment

    var body: some View {
        let size = (try? FileManager.default.attributesOfItem(atPath: (item.path as NSString).expandingTildeInPath))?[.size] as? Int
        HStack(spacing: 8) {
            Image(systemName: item.symbol).font(.system(size: 15)).foregroundStyle(Theme.text).frame(width: 22)
            VStack(alignment: .leading, spacing: 1) {
                Text(item.title).font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                Text(size.map { ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .file) } ?? item.ext.uppercased())
                    .font(Theme.mono(11)).foregroundStyle(Theme.text).lineLimit(1)
            }
        }
        .padding(.horizontal, 12).frame(height: AttachmentMetrics.height).frame(maxWidth: AttachmentMetrics.chipMaxWidth)
        .background(RoundedRectangle(cornerRadius: AttachmentMetrics.radius).fill(Theme.page))
        .overlay(RoundedRectangle(cornerRadius: AttachmentMetrics.radius).strokeBorder(Theme.line))
        .help(item.path)
        .accessibilityElement(children: .combine)
    }
}
