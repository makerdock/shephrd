import AppKit
import SwiftUI

/// `--render-notification-open <dir>`: where clicking a Needs-you notification lands, from the demo fixtures, rendered
/// off screen (`ImageRenderer`; no window, no notification posted). It opens the same link the click sends
/// (`Links.attention`, `AppStore.open`), checks where that took the app, then draws:
/// - `notification-before.png`: the Overview, open on lumen-app, before the click.
/// - `notification-open.png`: after the click on the Coinbase card: lumen-app's Workspace agent tab, Needs you on
///   that card (not the PR card it showed before), outlined.
@MainActor
enum NotificationOpenSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        store.selectedWorkspaceId = "wA"
        store.showOverview = true
        guard let ws = store.workspaces.first(where: { $0.id == "wA" }) else { fail("demo fixtures missing") }
        var ok = write(OverviewView(), store: store, size: CGSize(width: 1208, height: 900), to: url.appendingPathComponent("notification-before.png"))

        let card = "blocked:wA:coinbase.lead"
        store.open(Links.attention(cardId: card, workspaceId: "wA"))
        guard !store.showOverview, store.selectedTab == .workspaceAgent, store.attentionCurrent["wA"] == card,
              store.needsYouFocus?.cardId == card else { fail("the click didn't land on its card") }
        ok = write(WorkspaceTabSnapshot(workspace: ws), store: store, size: CGSize(width: 1208, height: 900),
                   to: url.appendingPathComponent("notification-open.png")) && ok
        exit(ok ? 0 : 1)
    }

    private static func fail(_ why: String) -> Never {
        FileHandle.standardError.write(Data("render-notification-open: \(why)\n".utf8))
        exit(1)
    }

    private static func write<V: View>(_ view: V, store: AppStore, size: CGSize, to file: URL) -> Bool {
        let r = ImageRenderer(content: view.frame(width: size.width, height: size.height)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, RenderAppearance.scheme))
        r.scale = 2
        r.proposedSize = ProposedViewSize(size)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
