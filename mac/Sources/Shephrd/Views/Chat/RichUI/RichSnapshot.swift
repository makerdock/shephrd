import AppKit
import SwiftUI

/// `--render-rich <dir>`: renders the rich UI fixtures (`RichDemo`) off screen with `ImageRenderer`, in the app's dark
/// chat column, and exits. No window, no server.
/// - `rich-example.png`: the prod DB change reply, as `MessageView` draws it in the thread.
/// - `rich-gallery.png`: one of each catalog component, plus an invalid block, a pending block and an unknown node.
/// - `rich-<n>-<type>.png`: each gallery block on its own.
/// With `--messages <file.json>` it instead decodes that `ChatMessage[]` (server output) and renders `<file>.png`.
@MainActor
enum RichSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo

        let now = Date().timeIntervalSince1970 * 1000
        var ok = true

        // `--messages <file.json>`: a `ChatMessage[]` the server produced (e.g. `withRich` output), decoded with the
        // app's own Codable mirrors and drawn as the thread: the end-to-end check of the wire format.
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "--messages"), i + 1 < args.count {
            do {
                let data = try Data(contentsOf: URL(fileURLWithPath: args[i + 1]))
                let messages = try JSONDecoder().decode([ChatMessage].self, from: data)
                let name = ((args[i + 1] as NSString).lastPathComponent as NSString).deletingPathExtension
                ok = write(RichSnapshotColumn { TranscriptView(messages: messages) }, store: store,
                           to: url.appendingPathComponent("\(name).png"))
            } catch {
                FileHandle.standardError.write(Data("render-rich: \(error)\n".utf8))
                ok = false
            }
            exit(ok ? 0 : 1)
        }

        let example = RichDemo.messages(at: now)
        ok = write(RichSnapshotColumn { TranscriptView(messages: example) }, store: store, to: url.appendingPathComponent("rich-example.png")) && ok

        let gallery = [ChatMessage(id: "rich-gallery", role: .assistant, text: "Every rich block the catalog has.", ts: now, tools: nil, prUrl: nil, rich: RichDemo.gallery)]
        ok = write(RichSnapshotColumn { TranscriptView(messages: gallery) }, store: store, to: url.appendingPathComponent("rich-gallery.png")) && ok

        var n = 0
        for segment in RichDemo.gallery {
            let pieces: [(String, RichSegment)]
            switch segment {
            case .ui(let nodes, let source): pieces = nodes.map { (name(of: $0), .ui(nodes: [$0], source: source)) }
            case .invalid: pieces = [("invalid", segment)]
            case .pending: pieces = [("pending", segment)]
            case .markdown, .unknown: pieces = []
            }
            for (label, piece) in pieces {
                n += 1
                let file = url.appendingPathComponent(String(format: "rich-%02d-%@.png", n, label))
                ok = write(RichSnapshotColumn(padding: 24) { RichMessageView(segments: [piece]) }, store: store, to: file) && ok
            }
        }
        exit(ok ? 0 : 1)
    }

    private static func name(of node: UiNode) -> String {
        switch node {
        case .table: return "table"
        case .beforeAfter: return "before-after"
        case .keyValue: return "key-value"
        case .stat: return "stat"
        case .statusList: return "status-list"
        case .callout: return "callout"
        case .card: return "card"
        case .row: return "row"
        case .code: return "code"
        case .markdown: return "markdown"
        case .prRef: return "pr-ref"
        case .sessionRef: return "session-ref"
        case .unknown: return "unknown"
        }
    }

    private static func write<V: View>(_ view: V, store: AppStore, to file: URL) -> Bool {
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, ChatRenderAppearance.scheme))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: 840, height: nil)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
            FileHandle.standardError.write(Data("render-rich: could not render \(file.lastPathComponent)\n".utf8))
            return false
        }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}

/// The chat column as the app draws it: 840 pt wide on the chat surface.
private struct RichSnapshotColumn<Content: View>: View {
    var padding: CGFloat = 40
    @ViewBuilder var content: Content

    var body: some View {
        content
            .padding(.horizontal, padding)
            .padding(.vertical, 28)
            .frame(width: 840, alignment: .leading)
            .background(Theme.surface)
    }
}
