import AppKit
import SwiftUI

/// `--render-media <dir>`: inline chat media off screen with `ImageRenderer`, then exits. No window, no server. It draws
/// its own fixture images into `<dir>/fixtures/` (a Mac-sized and an iPhone-sized mock screen) and renders:
/// - `media-before.png`: the reply as plain markdown (what the chat drew before: the alt text alone).
/// - `media-chat.png`: the same thread with media inline (markdown images, a bare path, a video, a pasted image), then
///   an image the server stored (drawn from its copy, captioned with the original path) and one already gone (the small
///   "Image no longer available" line).
/// - `media-viewer.png`: the full-size viewer on the first image.
/// - `media-viewer-origin-{dark,light}.png` (the Session, its Workspace and "Started 2 hr. ago" on the first line), `media-viewer-workspace-agent.png`
///   (no Session: the Workspace and when it was sent), `media-viewer-nocaption.png`, `media-viewer-worst.png` (very long Session, Workspace
///   and file names, a long caption with emoji and RTL text), `media-viewer-tiny.png` and `media-viewer-tall.png` (a 24-pixel and a 400×3000 image).
/// - `media-tool.png`: a tool result's image (a Read of a .png) inline after the work block that read it.
@MainActor
enum MediaSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        let fixtures = url.appendingPathComponent("fixtures", isDirectory: true)
        try? FileManager.default.createDirectory(at: fixtures, withIntermediateDirectories: true)
        let mac = fixtures.appendingPathComponent("direction-a.png").path
        let phone = fixtures.appendingPathComponent("direction-a-phone.png").path
        let pasted = fixtures.appendingPathComponent("CleanShot 2026-11-23 at 23.25.53@2x.png").path
        drawMock(to: mac, width: 2880, height: 1800, hue: 0.62, label: "A · Mac")
        drawMock(to: phone, width: 1179, height: 2556, hue: 0.62, label: "A · iPhone")
        drawMock(to: pasted, width: 1600, height: 1000, hue: 0.08, label: "Before")

        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        let now = Date().timeIntervalSince1970 * 1000
        let reply = """
        Here are the two Overview directions. Option A keeps the standups as cards; option B folds them into a timeline.

        ![Overview redesign, option A (Mac)](\(mac))
        ![(iPhone)](\(phone))

        The screen recording of the hover states:

        ![Hover states](\(fixtures.path)/hover.mov)

        Which one should I build?
        """
        // A chat image the server stored before its Session closed (`/api/media?path=<copy>&from=<original>`,
        // server/src/media/chat-media.ts), and one whose file was gone before it could be stored.
        let stored = "/api/media?path=" + (pasted.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")
            + "&from=%2Ftmp%2Fpr70-shots%2Fbefore.png"
        let closed = """
        The Session that took these has closed. Before:

        ![](\(stored))

        After (deleted before Shephrd could keep a copy):

        ![After](/tmp/pr70-shots-gone/after.png)
        """
        let messages = [
            ChatMessage(id: "m1", role: .user, text: "The Overview shows images as text, see \(pasted)", ts: now - 120_000, tools: nil, prUrl: nil),
            ChatMessage(id: "m2", role: .assistant, text: reply, ts: now - 60_000, tools: nil, prUrl: nil),
            ChatMessage(id: "m3", role: .assistant, text: closed, ts: now - 30_000, tools: nil, prUrl: nil),
        ]
        for m in messages { warm(MediaText.segments(m.text)) }

        var ok = write(Column { MarkdownText(text: reply).frame(maxWidth: 620, alignment: .leading) }, store: store,
                       to: url.appendingPathComponent("media-before.png"), width: 840)
        ok = write(Column { TranscriptView(messages: messages) }, store: store, to: url.appendingPathComponent("media-chat.png"), width: 840) && ok
        let images = ChatMediaParser.media(in: reply).filter { $0.kind == .image }
        for m in images { ChatMediaCache.shared.preload(m, maxPixel: 4096) }
        ok = write(ChatMediaViewer(state: ChatMediaViewerState(items: images, index: 0), close: {}, move: { _ in })
                    .frame(width: 1280, height: 800), store: store, to: url.appendingPathComponent("media-viewer.png"), width: 1280) && ok
        let tiny = fixtures.appendingPathComponent("tiny.png").path
        let tall = fixtures.appendingPathComponent("tall.png").path
        let long = fixtures.appendingPathComponent("a-very-long-screenshot-file-name-that-goes-on-and-on-and-on-until-it-has-to-be-cut-in-the-middle-🎉-final-v3.png").path
        drawMock(to: tiny, width: 24, height: 16, hue: 0.3, label: "")
        drawMock(to: tall, width: 400, height: 3000, hue: 0.9, label: "Tall")
        drawMock(to: long, width: 2880, height: 1800, hue: 0.45, label: "Worst case")
        let worstAlt = String(repeating: "Overview redesign with the new header, the project counts and a much longer description than anyone should write. ", count: 4)
            + "🎉🚀 مرحبا بالعالم، هذا وصف طويل للصورة بالعربية ועוד קצת עברית"
        func viewer(_ m: ChatMedia, _ name: String, origin: MediaOrigin? = nil, scheme: ColorScheme = ChatRenderAppearance.scheme) -> Bool {
            ChatMediaCache.shared.preload(m, maxPixel: 4096)
            return write(ChatMediaViewer(state: ChatMediaViewerState(items: [m], index: 0, origin: origin), close: {}, move: { _ in })
                .environment(\.colorScheme, scheme)
                .frame(width: 1280, height: 800), store: store, to: url.appendingPathComponent(name), width: 1280)
        }
        let hours = 3_600_000.0
        let session = MediaOrigin(session: "Fix the login redirect loop", workspace: "shephrd", startedAt: now - 2 * hours, sentAt: now - 60_000)
        let longSession = MediaOrigin(session: "Make the full-screen image viewer show the Project and when the Session started, even when the Session name is absurdly long and goes on",
                                      workspace: "a-workspace-folder-with-a-very-long-name-too", startedAt: now - 26 * hours, sentAt: nil)
        let agent = MediaOrigin(session: nil, workspace: "shephrd", startedAt: nil, sentAt: now - 5 * 60_000)
        let alt = "Overview redesign, option A (Mac)"
        ok = viewer(ChatMedia(src: mac, alt: alt, kind: .image), "media-viewer-origin-dark.png", origin: session, scheme: .dark) && ok
        ok = viewer(ChatMedia(src: mac, alt: alt, kind: .image), "media-viewer-origin-light.png", origin: session, scheme: .light) && ok
        ok = viewer(ChatMedia(src: mac, alt: alt, kind: .image), "media-viewer-workspace-agent.png", origin: agent) && ok
        ok = viewer(ChatMedia(src: mac, alt: "", kind: .image), "media-viewer-nocaption.png", origin: session) && ok
        ok = viewer(ChatMedia(src: long, alt: worstAlt, kind: .image), "media-viewer-worst.png", origin: longSession) && ok
        ok = viewer(ChatMedia(src: tiny, alt: "A 24-pixel image", kind: .image), "media-viewer-tiny.png", origin: session) && ok
        ok = viewer(ChatMedia(src: tall, alt: "A very tall screenshot", kind: .image), "media-viewer-tall.png", origin: session) && ok
        // A tool result's image (a Read of a .png): the server stored it and put its URL on `ToolCall.images`; the
        // chat draws it inline right after the block of steps (`ChatItem.toolMedia`).
        let toolURL = "/api/media?path=" + (phone.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")
        let read = ToolCall(name: "Read", hint: "docs/screens/direction-a-phone.png", id: "t1", state: .ok,
                            detail: .read(file: "docs/screens/direction-a-phone.png", line: nil),
                            images: [ToolImage(url: toolURL, width: 1179, height: 2556)])
        let grep = ToolCall(name: "Grep", hint: "OverviewHeader", id: "t0", state: .ok)
        let toolThread = [
            ChatMessage(id: "u1", role: .user, text: "Does the iPhone screenshot match the new header?", ts: now - 90_000, tools: nil, prUrl: nil),
            ChatMessage(id: "w1", role: .tool, text: "", ts: now - 80_000, tools: [grep, read], prUrl: nil),
            ChatMessage(id: "a1", role: .assistant, text: "Yes: the header in the screenshot is the new one, with the project count under the title.",
                        ts: now - 70_000, tools: nil, prUrl: nil),
        ]
        for m in toolThread.flatMap(\.toolMedia) {
            let s = MediaLayout.size(pixels: ChatMediaCache.shared.pixelSize(m))
            ChatMediaCache.shared.preload(m, maxPixel: Int(max(s.width, s.height) * 2))
        }
        ok = write(Column { TranscriptView(messages: toolThread) }, store: store, to: url.appendingPathComponent("media-tool.png"), width: 840) && ok
        exit(ok ? 0 : 1)
    }

    /// Decode every thumbnail now, at the size `ChatMediaThumb` asks for, so the render shows them.
    private static func warm(_ segments: [ChatMediaSegment]) {
        for case .media(let items) in segments {
            for m in items where m.kind == .image {
                let s = MediaLayout.size(pixels: ChatMediaCache.shared.pixelSize(m))
                ChatMediaCache.shared.preload(m, maxPixel: Int(max(s.width, s.height) * 2))
            }
        }
    }

    /// A mock app screen: a sidebar, a header and a grid of cards, tinted by `hue`.
    private static func drawMock(to path: String, width: Int, height: Int, hue: CGFloat, label: String) {
        guard let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return }
        let w = CGFloat(width), h = CGFloat(height), u = min(w, h) / 40
        func fill(_ r: CGRect, _ c: NSColor, radius: CGFloat = 0) {
            ctx.setFillColor(c.cgColor)
            ctx.addPath(CGPath(roundedRect: r, cornerWidth: radius, cornerHeight: radius, transform: nil))
            ctx.fillPath()
        }
        fill(CGRect(x: 0, y: 0, width: w, height: h), NSColor(hue: hue, saturation: 0.25, brightness: 0.12, alpha: 1))
        let portrait = h > w
        let side = portrait ? 0 : w * 0.16
        if !portrait { fill(CGRect(x: 0, y: 0, width: side, height: h), NSColor(hue: hue, saturation: 0.2, brightness: 0.16, alpha: 1)) }
        fill(CGRect(x: side + u, y: h - u * 4, width: w - side - 2 * u, height: u * 2.4), NSColor(hue: hue, saturation: 0.3, brightness: 0.22, alpha: 1), radius: u / 2)
        let cols = portrait ? 1 : 3, rows = portrait ? 5 : 3
        let gw = (w - side - u * CGFloat(cols + 1)) / CGFloat(cols), gh = (h - u * 6 - u * CGFloat(rows)) / CGFloat(rows)
        for r in 0..<rows {
            for c in 0..<cols {
                let x = side + u + CGFloat(c) * (gw + u), y = u + CGFloat(r) * (gh + u)
                let tone = NSColor(hue: hue + CGFloat(r * cols + c) * 0.04, saturation: 0.55, brightness: 0.55, alpha: 1)
                fill(CGRect(x: x, y: y, width: gw, height: gh), NSColor(hue: hue, saturation: 0.25, brightness: 0.2, alpha: 1), radius: u)
                fill(CGRect(x: x + u, y: y + gh - u * 2, width: gw * 0.5, height: u * 0.8), tone, radius: u / 3)
                fill(CGRect(x: x + u, y: y + u, width: gw - 2 * u, height: gh * 0.45), tone.withAlphaComponent(0.35), radius: u / 2)
            }
        }
        let font = NSFont.systemFont(ofSize: u * 1.6, weight: .semibold)
        let ns = NSGraphicsContext(cgContext: ctx, flipped: false)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = ns
        (label as NSString).draw(at: NSPoint(x: side + u * 1.6, y: h - u * 3.5),
                                 withAttributes: [.font: font, .foregroundColor: NSColor.white])
        NSGraphicsContext.restoreGraphicsState()
        guard let cg = ctx.makeImage() else { return }
        let rep = NSBitmapImageRep(cgImage: cg)
        try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
    }

    private static func write<V: View>(_ view: V, store: AppStore, to file: URL, width: CGFloat) -> Bool {
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, ChatRenderAppearance.scheme))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: width, height: nil)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
            FileHandle.standardError.write(Data("render-media: could not render \(file.lastPathComponent)\n".utf8))
            return false
        }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}

/// The chat column: 840 pt on the chat surface.
private struct Column<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        content
            .padding(.horizontal, 40).padding(.vertical, 28)
            .frame(width: 840, alignment: .leading)
            .background(Theme.surface)
    }
}
