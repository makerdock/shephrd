import AppKit
import SwiftUI

/// `--render-sent-attachments <dir>`: sent bubbles with their attachments, off screen with `ImageRenderer`, then exits. It
/// writes made-up uploads (`<dir>/fixtures/uploads/w1/<16 hex>.png|pdf`, one of them 6000 × 3000 px) and renders, at 840 pt:
/// - `sent-before.png`: the bubble as the chat drew it before (same fill and padding): the words, then the raw upload paths.
/// - `sent-after.png`: the same messages through the chat (`TranscriptView`): thumbnails and file chips under the bubble.
/// - `sent-worst.png`: ten images in one message, a huge one, a file that is gone, a PDF, mixed with words; the gone one
///   shows its neutral placeholder.
@MainActor
enum SentAttachmentsSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        let uploads = url.appendingPathComponent("fixtures/uploads/w1", isDirectory: true)
        try? FileManager.default.createDirectory(at: uploads, withIntermediateDirectories: true)
        func hex(_ n: Int) -> String { String(format: "%016x", 0x727f10ef17df8c6c &+ n &* 0x1010101) }
        func image(_ n: Int, width: Int = 480, height: Int = 320) -> String {
            let path = uploads.appendingPathComponent(hex(n) + ".png").path
            draw(to: path, width: width, height: height, hue: (CGFloat(n) * 0.11).truncatingRemainder(dividingBy: 0.8))
            return path
        }
        func pdf(_ n: Int) -> String {
            let path = uploads.appendingPathComponent(hex(n) + ".pdf").path
            try? Data("%PDF-1.4\n".utf8 + Data(count: 2_400_000)).write(to: URL(fileURLWithPath: path))
            return path
        }
        let gone = uploads.appendingPathComponent(hex(99) + ".png").path
        let now = Date().timeIntervalSince1970 * 1000

        let a = image(1), b = image(2, width: 320, height: 480), report = pdf(3)
        let mixed = [
            ChatMessage(id: "u1", role: .user, text: "we should show the images instead of the url\n\n\(a)\n\(b)", ts: now - 120_000),
            ChatMessage(id: "u2", role: .user, text: "and the report, please\n\n\(report)", ts: now - 60_000),
        ]
        let ten = (10..<20).map { image($0, width: 400, height: 300 + ($0 % 3) * 60) }
        let huge = image(30, width: 6000, height: 3000)
        let worst = [
            ChatMessage(id: "w1", role: .user, text: "ten at once, one huge, one gone, a PDF, and words in between\n\n"
                        + (ten + [huge, gone, report]).joined(separator: "\n"), ts: now - 30_000),
            ChatMessage(id: "w2", role: .user, text: gone, ts: now - 10_000),
        ]

        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        for m in (mixed + worst).flatMap({ SentAttachments.split($0.text).items }) where m.isImage {
            ChatMediaCache.shared.preload(m.media, maxPixel: SentImageThumb.maxPixel)
        }
        var ok = write(Column { OldBubbles(messages: mixed) }, store: store, to: url.appendingPathComponent("sent-before.png"))
        ok = write(Column { TranscriptView(messages: mixed) }, store: store, to: url.appendingPathComponent("sent-after.png")) && ok
        ok = write(Column { TranscriptView(messages: worst) }, store: store, to: url.appendingPathComponent("sent-worst.png")) && ok
        exit(ok ? 0 : 1)
    }

    private static func draw(to path: String, width: Int, height: Int, hue: CGFloat) {
        guard let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return }
        let colors = [NSColor(hue: hue, saturation: 0.6, brightness: 0.9, alpha: 1).cgColor,
                      NSColor(hue: hue + 0.15, saturation: 0.7, brightness: 0.4, alpha: 1).cgColor] as CFArray
        if let g = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: nil) {
            ctx.drawLinearGradient(g, start: .zero, end: CGPoint(x: width, y: height), options: [])
        }
        guard let cg = ctx.makeImage() else { return }
        try? NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
    }

    private static func write<V: View>(_ view: V, store: AppStore, to file: URL) -> Bool {
        let r = ImageRenderer(content: view.environment(store).environment(\.renderingSnapshot, true).environment(\.colorScheme, ChatRenderAppearance.scheme))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: 840, height: nil)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
            FileHandle.standardError.write(Data("render-sent-attachments: could not render \(file.lastPathComponent)\n".utf8))
            return false
        }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}

private struct Column<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        content.padding(.horizontal, 40).padding(.vertical, 28).frame(width: 840, alignment: .leading).background(Theme.surface)
    }
}

/// The user's bubble before this change: all of the text, upload paths included, in the bubble.
private struct OldBubbles: View {
    var messages: [ChatMessage]
    var body: some View {
        VStack(alignment: .trailing, spacing: 14) {
            ForEach(messages) { m in
                MarkdownText(text: m.text.replacingOccurrences(of: "\n", with: "  \n"))
                    .padding(.horizontal, 14).padding(.vertical, 11)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink2))
                    .frame(maxWidth: 460, alignment: .trailing)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}
