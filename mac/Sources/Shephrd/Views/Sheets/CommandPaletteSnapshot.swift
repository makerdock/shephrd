import AppKit
import SwiftUI

/// `--render-command-palette <dir>`: the ⌘K palette off screen with `ImageRenderer`, on the demo fixtures (plus the
/// Overview's two extra Workspaces), then exits. No window, no server. The search field is drawn as text
/// (`renderingSnapshot`), since an AppKit text field doesn't render off screen.
/// - `command-palette.png`: an empty query, lumen-app open; Workspaces you opened most recently come first.
/// - `command-palette-query.png`: "lvs" typed, a fuzzy match for levanto-sage.
@MainActor
enum CommandPaletteSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        // A scratch suite, so the render never reads or writes the app's own preferences.
        let prefs = UserDefaults(suiteName: "dev.shephrd.snapshot.palette") ?? .standard
        prefs.removePersistentDomain(forName: "dev.shephrd.snapshot.palette")
        let store = AppStore(demo: true, prefs: prefs)
        DemoData.load(into: store)
        store.connection = .demo
        store.state?.workspaces += OverviewSnapshot.moreWorkspaces()
        // Opened simfleet, then levanto-sage, then lumen-app (open now).
        for id in ["wD", "wC", "wA"] { store.select(workspace: id) }
        var ok = write(query: "", store: store, to: url.appendingPathComponent("command-palette.png"))
        ok = write(query: "lvs", store: store, to: url.appendingPathComponent("command-palette-query.png")) && ok
        exit(ok ? 0 : 1)
    }

    static let size = CGSize(width: 760, height: 600)

    private static func write(query: String, store: AppStore, to file: URL) -> Bool {
        let view = CommandPalette(query: query)
            .frame(width: size.width, height: size.height)
            .background(Theme.surface)
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            // `--light` after the directory renders the light appearance.
            .environment(\.colorScheme, FloatingShellSnapshot.light ? .light : .dark))
        r.scale = 2
        r.proposedSize = ProposedViewSize(size)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
