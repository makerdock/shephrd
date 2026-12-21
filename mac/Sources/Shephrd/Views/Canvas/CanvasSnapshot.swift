import AppKit
import SwiftUI

/// `--render-canvas <dir>`: the Workspace page's canvas list and the viewer's chrome (saved, saving, changed elsewhere) off
/// screen from fixtures, then exits. The page area is blank here (an off-screen web view does not draw into a bitmap, and
/// the real page is built separately); never an on-screen window.
@MainActor
enum CanvasSnapshot {
    private struct NoService: CanvasService {
        func canvas(workspaceId: String, id: String) async throws -> DesignCanvas { throw URLError(.cancelled) }
        func save(workspaceId: String, id: String, baseVersion: Int, scene: CanvasScene) async throws -> DesignCanvas { throw URLError(.cancelled) }
        func asset(workspaceId: String, id: String, hash: String) async throws -> Data { throw URLError(.cancelled) }
    }

    private static func summary(_ n: Int, _ name: String, nodes: Int, ago: Double, v: Int) -> CanvasSummary {
        let t = Date().timeIntervalSince1970 * 1000 - ago * 60_000
        return CanvasSummary(id: "cnv-" + String(format: "%012x", 0xa1b2c3d4e5 + n), workspaceId: "wA", name: name, version: v, nodeCount: nodes,
                             bytes: nodes * 300, createdAt: t - 600_000, updatedAt: t)
    }

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        guard let ws = store.workspaces.first(where: { $0.id == "wA" }) else { exit(1) }
        store.canvases[ws.id] = [
            summary(1, "Onboarding flow", nodes: 42, ago: 8, v: 14),
            summary(2, "Pricing page, three layouts side by side for the Q4 launch review", nodes: 118, ago: 60 * 5, v: 3),
            summary(3, "日本語のキャンバス 🎨", nodes: 1, ago: 60 * 24 * 3, v: 1),
        ]
        draw("1-list", NSHostingView(rootView: WorkspaceCanvasesSection(workspace: ws).padding(14).frame(width: 340, alignment: .topLeading)
            .environment(store).environment(\.renderingSnapshot, true).background(Theme.surface)), out)
        store.canvases[ws.id] = []
        draw("2-list-empty", NSHostingView(rootView: WorkspaceCanvasesSection(workspace: ws).padding(14).frame(width: 340, alignment: .topLeading)
            .environment(store).environment(\.renderingSnapshot, true).background(Theme.surface)), out)

        let fixture = FileManager.default.temporaryDirectory.appendingPathComponent("canvas-snapshot-\(UUID().uuidString)")
        try? FileManager.default.createDirectory(at: fixture, withIntermediateDirectories: true)
        try? "<!doctype html><body></body>".write(to: fixture.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
        let states: [(String, CanvasViewerModel.Status, Int)] = [
            ("3-viewer-saved", .saved, 2), ("4-viewer-saving", .saving, 0), ("5-viewer-conflict", .conflict(currentVersion: 15), 1),
            ("6-viewer-save-failed", .saveFailed("The server is unreachable."), 0)]
        for (name, status, sel) in states {
            let m = CanvasViewerModel(ref: CanvasRef(workspaceId: ws.id, id: "cnv-a1b2c3d4e6", name: "Onboarding flow"), service: NoService(),
                                      browser: CanvasBrowser(directory: fixture, persistent: false))
            m.showForSnapshot(status: status, version: 14, selection: sel)
            draw(name, NSHostingView(rootView: CanvasViewer(model: m).frame(width: 900, height: 360)
                .environment(store).environment(\.renderingSnapshot, true).background(Theme.surface)), out)
        }
        try? FileManager.default.removeItem(at: fixture)
        let ref = CanvasRef(workspaceId: ws.id, id: "cnv-a1b2c3d4e6", name: "Onboarding flow")
        let phases: [(String, SheetExportModel.Phase)] = [
            ("7-export-idle", .idle), ("8-export-working", .working),
            ("9-export-saved", .done(what: "Saved Onboarding flow.html", note: "12 Figma nodes are copies · 2 images missing")),
            ("10-export-failed", .failed("Couldn't export: the server is unreachable."))]
        for (name, phase) in phases {
            let m = SheetExportModel(ref: ref, service: OfflineSheetExport())
            m.showForSnapshot(phase)
            draw(name, NSHostingView(rootView: SheetExportButton(model: m).padding(14).frame(width: 640, alignment: .trailing)
                .environment(store).environment(\.renderingSnapshot, true).background(Theme.surface)), out)
        }
        exit(0)
    }

    private static func draw<V: View>(_ name: String, _ host: NSHostingView<V>, _ out: URL) {
        host.appearance = RenderAppearance.ns
        host.frame = NSRect(origin: .zero, size: host.fittingSize)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        try? rep.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent("\(name).png"))
        print(name)
    }
}
