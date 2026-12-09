import AppKit
import SwiftUI

/// `--render-attachments <dir>`: the composer's attachment strip off screen (a borderless window that is never shown) on
/// made-up files: a mixed row of images and files, then the worst case (long names, a failed and an uploading item, eight
/// attachments wrapping onto rows), at a wide and a narrow composer. Nothing is uploaded; images are drawn into the temp folder.
/// - `attachments-mixed.png`, `attachments-worst.png` (560 pt), `attachments-narrow.png` (300 pt).
@MainActor
enum AttachmentsSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let mixed = [image(1, "Screenshot 2026-12-05 at 5.30.12 PM.png"), file("Quarterly report.pdf", 2_400_000),
                     image(2, "IMG_4021.png"), file("notes.txt", 1_200), image(3, "diagram.png")]
        let worst = mixed + [file("a-very-long-name-for-a-design-review-export-final-v7-really-final.pdf", 14_000_000, phase: .failed("Too large (15 MB max)")),
                             image(4, "wide-5120x1440-panorama-screenshot-of-the-whole-desktop.png", phase: .uploading),
                             file("x.txt", 3)]
        var ok = true
        ok = write(mixed, width: 560, to: url.appendingPathComponent("attachments-mixed.png")) && ok
        ok = write(worst, width: 560, to: url.appendingPathComponent("attachments-worst.png")) && ok
        ok = write(worst, width: 300, to: url.appendingPathComponent("attachments-narrow.png")) && ok
        exit(ok ? 0 : 1)
    }

    private static func file(_ name: String, _ bytes: Int, phase: ComposerAttachment.Phase = .ready("/x")) -> ComposerAttachment {
        ComposerAttachment(id: UUID(), name: name, bytes: bytes, isImage: false, file: URL(fileURLWithPath: "/dev/null"),
                           contentType: name.hasSuffix(".pdf") ? "application/pdf" : "text/plain", phase: phase)
    }

    private static func image(_ seed: Int, _ name: String, phase: ComposerAttachment.Phase = .ready("/x")) -> ComposerAttachment {
        let size = NSSize(width: 240, height: seed % 2 == 0 ? 240 : 150)
        let img = NSImage(size: size, flipped: false) { r in
            let hue = CGFloat(seed) * 0.17
            NSGradient(colors: [NSColor(hue: hue, saturation: 0.6, brightness: 0.9, alpha: 1),
                                NSColor(hue: hue + 0.15, saturation: 0.7, brightness: 0.4, alpha: 1)])?.draw(in: r, angle: 45)
            return true
        }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("attach-snap-\(seed).png")
        if let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) {
            try? png.write(to: file)
        }
        return ComposerAttachment(id: UUID(), name: name, bytes: 380_000, isImage: true, file: file, contentType: "image/png", phase: phase)
    }

    private static func write(_ items: [ComposerAttachment], width: CGFloat, to file: URL) -> Bool {
        for a in items where a.isImage { _ = AttachmentThumb.thumbnail(a.file) }
        let view = AttachmentStrip(items: items, onRemove: { _ in }, onRetry: { _ in }, onPreview: { _ in })
            .padding(16)
            .frame(width: width, alignment: .topLeading)
            .background(Theme.canvas)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, ChatRenderAppearance.scheme)
        let host = NSHostingView(rootView: view)
        host.appearance = ChatRenderAppearance.ns
        host.frame = NSRect(origin: .zero, size: NSSize(width: width, height: host.fittingSize.height))
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = ChatRenderAppearance.ns
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.5))
        host.frame.size.height = host.fittingSize.height
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return false }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(host.bounds.width))×\(Int(host.bounds.height)) pt")
        return true
    }
}
