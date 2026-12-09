import SwiftUI
import UIKit

// The attachments of a sent message, under its bubble: the composer's look (`AttachmentMetrics`, 52 pt) once it is sent.
// Images are rounded thumbnails fetched from the Mac through `GET /api/media?path=` (device token and pin, the route chat
// images already use) that open full screen; files are chips. `SentAttachments.split` (the Mac's
// Models/SentAttachments.swift, compiled in here) finds them in the message text. A file that is gone shows a neutral
// placeholder, never a broken image.

struct SentAttachmentRow: View {
    let items: [SentAttachment]
    @State private var viewing: ChatMedia?

    var body: some View {
        let images = items.filter(\.isImage).map(\.media)
        AttachmentFlow {
            ForEach(items) { a in
                if a.isImage { SentImageThumb(media: a.media) { viewing = a.media } }
                else { SentFileChip(item: a) }
            }
        }
        .fullScreenCover(item: $viewing) { m in
            ChatMediaViewer(items: images.isEmpty ? [m] : images, selection: m.src)
        }
    }
}

struct SentImageThumb: View {
    @Environment(MobileStore.self) private var store
    let media: ChatMedia
    let open: () -> Void
    @State private var image: UIImage?
    @State private var missing = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: AttachmentMetrics.radius, style: .continuous)
        Button(action: open) {
            ZStack {
                Theme.surface2
                if let image {
                    Image(uiImage: image).resizable().scaledToFill()
                } else if missing {
                    Image(systemName: "photo").font(Theme.font(17)).foregroundStyle(Theme.text3)
                } else {
                    ProgressView().controlSize(.small)
                }
            }
            .frame(width: AttachmentMetrics.height, height: AttachmentMetrics.height)
            .clipShape(shape)
            .overlay(shape.strokeBorder(Theme.line, lineWidth: Theme.hairline))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .disabled(image == nil)
        .accessibilityLabel(missing ? "Image no longer available" : "Image, tap to open")
        .task(id: media.src) {
            image = ChatMediaCache.shared.cached(media, maxPixel: 160)
            guard image == nil else { return }
            image = await ChatMediaCache.shared.image(media, maxPixel: 160, store: store)
            if image == nil {
                try? await Task.sleep(for: .seconds(1.5))
                guard !Task.isCancelled else { return }
                image = await ChatMediaCache.shared.image(media, maxPixel: 160, store: store)
            }
            missing = image == nil
        }
    }
}

struct SentFileChip: View {
    let item: SentAttachment

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: item.symbol).font(Theme.font(20)).foregroundStyle(Theme.text2).frame(width: 24, height: 24)
            VStack(alignment: .leading, spacing: 1) {
                Text(item.title).font(Theme.text(.footnote, .medium)).foregroundStyle(Theme.text).lineLimit(1)
                Text(item.ext.uppercased()).font(Theme.text(.caption2)).foregroundStyle(Theme.text3).lineLimit(1)
            }
        }
        .padding(.horizontal, 12)
        .frame(height: AttachmentMetrics.height)
        .frame(maxWidth: AttachmentMetrics.chipMaxWidth)
        .background(Theme.surface2, in: RoundedRectangle(cornerRadius: AttachmentMetrics.radius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: AttachmentMetrics.radius, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
        .accessibilityElement(children: .combine)
    }
}
