import AppKit
import SwiftUI

/// `--render-tab-close <dir>`: the tab close button and its confirmation off screen with `ImageRenderer`, on the demo
/// fixtures, then exits. No window, no screen capture, no server.
/// - `tab-hover.png`: the strip with the × on the selected tab and on a hovered idle tab.
/// - `idle-close-before.png` / `idle-close-after.png`: an idle tab (Levanto, done) closed with no confirmation.
/// - `confirm-loading.png`, `confirm-summary.png`, `confirm-facts-only.png`: an active tab with uncommitted work
///   (only "Close & discard"), while the summary loads, with it, and after it timed out.
/// - `confirm-keep.png`: an active tab that loses nothing (waiting on you, plan running): "Close (keep work)".
@MainActor
enum TabCloseSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        store.selectedWorkspaceId = "wA"
        store.select(tab: .project("wA:share"))
        var ok = true
        let strip = ProposedViewSize(width: 1100, height: Theme.tabStripHeight)

        ok = write(StaticStrip(hover: "wA:levanto"), size: strip, store: store, to: url, "tab-hover.png") && ok
        ok = write(StaticStrip(hover: nil), size: strip, store: store, to: url, "idle-close-before.png") && ok
        store.requestClose("wA:levanto")
        ok = write(StaticStrip(hover: nil, toast: store.toast), size: ProposedViewSize(width: 1100, height: nil), store: store, to: url, "idle-close-after.png") && ok

        let sheet = ProposedViewSize(width: 460, height: nil)
        if let share = store.orchestrator("wA:share") {
            store.requestClose(share.id)
            if var req = store.tabClose {
                ok = write(CloseTabSheet(request: req), size: sheet, store: store, to: url, "confirm-loading.png") && ok
                req.summaryLoading = false
                req.preview.summary = AppStore.demoSummary(share)
                req.preview.summaryStatus = .ready
                ok = write(CloseTabSheet(request: req), size: sheet, store: store, to: url, "confirm-summary.png") && ok
                req.preview.summary = nil
                req.preview.summaryStatus = .timeout
                ok = write(CloseTabSheet(request: req), size: sheet, store: store, to: url, "confirm-facts-only.png") && ok
            } else { ok = false }
            store.cancelClose()
        }
        store.requestClose("wA:coinbase")
        if var req = store.tabClose {
            req.summaryLoading = false
            req.preview.summary = [
                "It is fixing the Coinbase schema and stopped to ask whether to backfill the old rows.",
                "Unfinished: the backfill decision and the two remaining todos of its plan.",
                "Nothing is uncommitted; closing drops only the open question.",
            ].joined(separator: "\n")
            req.preview.summaryStatus = .ready
            ok = write(CloseTabSheet(request: req), size: sheet, store: store, to: url, "confirm-keep.png") && ok
        } else { ok = false }
        exit(ok ? 0 : 1)
    }

    private static func write<V: View>(_ view: V, size: ProposedViewSize, store: AppStore, to dir: URL, _ name: String) -> Bool {
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark))
        r.scale = 2
        r.proposedSize = size
        let file = dir.appendingPathComponent(name)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}

/// The tab strip without its ScrollView (which doesn't render off screen), with one tab forced into hover.
private struct StaticStrip: View {
    @Environment(AppStore.self) private var store
    var hover: String?
    var toast: String? = nil

    var body: some View {
        VStack(spacing: 0) {
            HStack(alignment: .bottom, spacing: 2) {
                if let ws = store.selectedWorkspace {
                    WorkspaceAgentTab(workspace: ws, selected: store.selectedTab == .workspaceAgent, count: store.attentionCount(ws.id)) {}
                    Rectangle().fill(Theme.line).frame(width: 1, height: 18).padding(.bottom, 9).padding(.horizontal, 4)
                    ForEach(store.projects(in: ws)) { o in
                        ProjectTab(orchestrator: o, plan: store.plan(for: o), selected: store.selectedTab == .project(o.id),
                                   onClose: {}, forceHover: o.id == hover) {}
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.leading, 8)
            .frame(height: Theme.tabStripHeight)
            .background(Theme.canvas)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
            if let toast {
                Text(toast).font(Theme.font(12.5)).foregroundStyle(Theme.textStrong).fixedSize()
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .background(Capsule().fill(Theme.raised))
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .background(Theme.surface)
            }
        }
    }
}
