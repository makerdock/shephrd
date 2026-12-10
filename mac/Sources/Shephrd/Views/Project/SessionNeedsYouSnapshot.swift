import AppKit
import SwiftUI

/// `--render-session-needs-you <dir>`: a Session tab's detail column off screen (`ImageRenderer`; no window) without
/// a card (`before`), with one (`one`), and with two (`two`, the pager), plus `slide`: the bar caught mid-slide, held
/// 60 % of the way in from the right edge. One PNG each.
@MainActor
enum SessionNeedsYouSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        let plan = DemoData.sharePlan()
        // Two more cards for the Coinbase Session, so the pager shows.
        var extra = store.attentionItems("wA").first { $0.orchestratorId == "wA:coinbase" }!
        extra.id = "blocked:wA:coinbase.2"
        extra.title = "Coinbase schema fix: Keep the old index?"
        store.attention["wA"] = (store.attention["wA"] ?? []) + [extra]
        var ok = true
        for (name, session, offset) in [
            ("session-needs-you-before", "wA:share", 0.0),
            ("session-needs-you-one", "wA:feed", 0),
            ("session-needs-you-two", "wA:coinbase", 0),
            ("session-needs-you-slide", "wA:coinbase", 0.6),
        ] {
            ok = write(Column(session: session, plan: plan, slide: offset), store: store, to: url.appendingPathComponent("\(name).png")) && ok
        }
        exit(ok ? 0 : 1)
    }

    private struct Column: View {
        var session: String
        var plan: ProjectPlan
        /// The share of the bar's width still off to the right (the frozen mid-slide frame).
        var slide: Double

        var body: some View {
            VStack(alignment: .leading, spacing: 0) {
                SessionNeedsYouBar(workspaceId: "wA", orchestratorId: session)
                    .offset(x: 380 * slide).opacity(1 - slide * 0.6)
                SessionTodosSection(todos: [], showsEmpty: true)
                TodosSection(plan: plan)
            }
            .padding(.horizontal, DetailColumnMetrics.side)
            .frame(width: 380, height: 900, alignment: .topLeading)
            .clipped()
            .background(Theme.canvas)
        }
    }

    private static func write<V: View>(_ view: V, store: AppStore, to file: URL) -> Bool {
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, SnapshotScheme.current))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: 380, height: 900)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
