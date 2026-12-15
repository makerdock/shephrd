import AppKit
import SwiftUI

/// `--render-card-media <media.json> <dir>`: a PR's Needs-you card with the media the server produced for it, off screen
/// with `ImageRenderer`, then exits. `media.json` is an `[AttentionMedia]` list as the server serves it on the card (for
/// a merged private-repo PR: `/api/media?path=<stored>&from=<github url>`, the copies github-media.ts fetched), so the
/// render draws the stored files the way This Mac does (from disk). Writes:
/// - `card-media.png`: the PR card with its thumbnails.
/// - `card-media-viewer.png`: the chat's viewer on the card's first image.
/// - `card-media-unsaved.png`: two tiles the server reported but couldn't keep, with its own "Image not kept: …" text.
/// - `card-media-missing.png`: the same card in the narrow lane with images that are really gone, for the one-line
///   "Image no longer available" placeholder (the file name truncates, the label does not wrap).
@MainActor
enum CardMediaSnapshot {
    static func renderAndExit(json: String, to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        guard let data = FileManager.default.contents(atPath: json),
              let media = try? JSONDecoder().decode([AttentionMedia].self, from: data) else {
            FileHandle.standardError.write(Data("render-card-media: can't read \(json)\n".utf8))
            exit(1)
        }
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        store.selectedWorkspaceId = "wA"
        guard var card = store.attentionItems("wA").first(where: { $0.kind == .pr && $0.pr != nil }) else {
            FileHandle.standardError.write(Data("render-card-media: no PR card in the demo fixtures\n".utf8))
            exit(1)
        }
        card.title = "Merge #112 (voice calls with the Workspace agent)"
        card.pr?.number = 112
        card.pr?.title = "feat: voice calls with the Workspace agent (Mac + iPhone)"
        card.media = media
        // ImageRenderer doesn't run `.task`: decode each thumbnail now, as the tile would (This Mac reads the file).
        let images = ChatMedia.card(media).filter { $0.kind == .image }
        for m in images {
            // The single tile fills the lane, the strip's (2 or more items, CardMediaStrip) is as tall as the lane asks.
            let pixels = ChatMediaCache.shared.pixelSize(m)
            ChatMediaCache.shared.preload(m, maxPixel: ChatMediaThumb.maxPixel(for: MediaLayout.size(
                pixels: pixels, maxWidth: MediaLayout.cardLane, maxHeight: MediaLayout.cardMaxHeight, fill: true)))
            ChatMediaCache.shared.preload(m, maxPixel: ChatMediaThumb.maxPixel(for: MediaLayout.stripSize(
                pixels: pixels, height: MediaLayout.stripHeight(lane: MediaLayout.cardLane))))
            ChatMediaCache.shared.preload(m, maxPixel: 4096)
        }
        var ok = write(NeedsYouCard(item: card, index: 0, count: 1), store: store, to: url.appendingPathComponent("card-media.png"), width: renderWidth)
        let viewer = ChatMediaViewer(state: ChatMediaViewerState(items: images, index: 0), close: {}, move: { _ in })
        ok = write(viewer.frame(width: 760, height: 540), store: store, to: url.appendingPathComponent("card-media-viewer.png"), width: 760) && ok
        // Gone for real: the same names, at paths that don't exist and were never stored.
        var gone = card
        gone.media = images.prefix(4).map { m in
            AttentionMedia(kind: "image", url: "/api/media?path=" + ("/tmp/shephrd-gone/" + m.fileName).addingPercentEncoding(withAllowedCharacters: .alphanumerics)!,
                           caption: nil, width: nil, height: nil, source: "pr")
        }
        ok = write(NeedsYouCard(item: gone, index: 0, count: 1), store: store, to: url.appendingPathComponent("card-media-missing.png"), width: renderWidth) && ok
        // A box file the server couldn't pull at report time: its tile says why (`AttentionMedia.unavailable`).
        var unsaved = card
        unsaved.media = images.prefix(2).map { m in
            AttentionMedia(kind: "image", url: "/api/media?path=" + ("unsaved/" + m.fileName).addingPercentEncoding(withAllowedCharacters: .alphanumerics)!,
                           caption: nil, width: nil, height: nil, source: "report", unavailable: "Image not kept: no such file")
        }
        ok = write(NeedsYouCard(item: unsaved, index: 0, count: 1), store: store, to: url.appendingPathComponent("card-media-unsaved.png"), width: renderWidth) && ok
        exit(ok ? 0 : 1)
    }

    /// The card as wide as the Needs-you panel draws it: its media lane, the card's 18 pt padding and `write`'s 16 pt.
    private static let renderWidth = MediaLayout.cardLane + 36 + 32

    private static func write(_ view: some View, store: AppStore, to file: URL, width: CGFloat) -> Bool {
        let r = ImageRenderer(content: view.padding(16).frame(width: width).background(Theme.surface)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, RenderAppearance.scheme))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: width, height: nil)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
            FileHandle.standardError.write(Data("render-card-media: could not render \(file.lastPathComponent)\n".utf8))
            return false
        }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
