import AppKit
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

/// `--render-sidebar-tabs <dir>`: the real sidebar (`SidebarView`, on the demo Workspaces and the idea fixtures) in an
/// `NSHostingView` inside a borderless window that is never shown, at 2×, then exits. No server; the prefs are a scratch
/// `UserDefaults` suite.
/// - `tab-workspaces.png`, `tab-ideas.png`: each tab at rest.
/// - `mid-swipe.png`: a swipe from Workspaces toward Ideas, 45% of the way: both pages in view, the switcher's
///   highlight between its segments.
/// - `swipe.gif`: the swipe frame by frame, Workspaces → Ideas → back (the drag, then the settle).
@MainActor
enum SidebarTabsSnapshot {
    static let size = NSSize(width: Theme.sidebarWidth + Theme.panelInset * 2, height: 760)

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let suite = "dev.shephrd.render.sidebar-tabs"
        let defaults = UserDefaults(suiteName: suite) ?? .standard
        defaults.removePersistentDomain(forName: suite)
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = AppStore(demo: true, prefs: defaults)
        DemoData.load(into: store)
        store.connection = .demo
        IdeaFixtures.load(into: store)
        let layout = LayoutPrefs(defaults: defaults)
        let swipe = SidebarSwipe()

        let view = SidebarTabsSnapshotFrame(swipe: swipe)
            .environment(store)
            .environment(layout)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: view)
        host.appearance = NSAppearance(named: .darkAqua)
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host

        func frame() -> CGImage? {
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
            host.layoutSubtreeIfNeeded()
            let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width * 2), pixelsHigh: Int(size.height * 2),
                                       bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                       colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
            guard let rep else { return nil }
            rep.size = size
            host.cacheDisplay(in: host.bounds, to: rep)
            return rep.cgImage
        }
        func png(_ name: String) -> Bool {
            guard let img = frame() else { return false }
            let rep = NSBitmapImageRep(cgImage: img)
            guard let data = rep.representation(using: .png, properties: [:]) else { return false }
            try? data.write(to: out.appendingPathComponent(name))
            print("\(out.appendingPathComponent(name).path)  \(Int(size.width))×\(Int(size.height)) pt")
            return true
        }

        RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        var ok = true
        store.showSidebarTab(.workspaces)
        ok = png("tab-workspaces.png") && ok
        store.showSidebarTab(.ideas)
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        ok = png("tab-ideas.png") && ok
        store.showSidebarTab(.workspaces)
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        swipe.offset = -SidebarPager.pitch * 0.45
        ok = png("mid-swipe.png") && ok

        // The GIF: the fingers drag left, let go past a quarter page, the page settles on Ideas; then back.
        var frames: [CGImage] = []
        let w = SidebarPager.pitch
        func ease(_ t: CGFloat) -> CGFloat { 1 - pow(1 - t, 3) }
        swipe.offset = 0
        for _ in 0..<6 { if let f = frame() { frames.append(f) } }
        for i in 1...10 { swipe.offset = -w * 0.55 * CGFloat(i) / 10; if let f = frame() { frames.append(f) } }
        for i in 1...6 { swipe.offset = -w * (0.55 + 0.45 * ease(CGFloat(i) / 6)); if let f = frame() { frames.append(f) } }
        swipe.offset = 0
        store.showSidebarTab(.ideas)
        for _ in 0..<12 { if let f = frame() { frames.append(f) } }
        for i in 1...10 { swipe.offset = w * 0.5 * CGFloat(i) / 10; if let f = frame() { frames.append(f) } }
        for i in 1...6 { swipe.offset = w * (0.5 + 0.5 * ease(CGFloat(i) / 6)); if let f = frame() { frames.append(f) } }
        swipe.offset = 0
        store.showSidebarTab(.workspaces)
        for _ in 0..<8 { if let f = frame() { frames.append(f) } }
        ok = writeGIF(frames, to: out.appendingPathComponent("swipe.gif")) && ok

        window.contentView = nil
        window.close()
        exit(ok ? 0 : 1)
    }

    private static func writeGIF(_ frames: [CGImage], to url: URL) -> Bool {
        guard !frames.isEmpty,
              let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.gif.identifier as CFString, frames.count, nil)
        else { return false }
        CGImageDestinationSetProperties(dest, [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFLoopCount: 0]] as CFDictionary)
        let props = [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFDelayTime: 1.0 / 30]] as CFDictionary
        for f in frames { CGImageDestinationAddImage(dest, f, props) }
        let ok = CGImageDestinationFinalize(dest)
        print("\(url.path)  \(frames.count) frames")
        return ok
    }
}

/// The sidebar as the window docks it: an inset floating panel on the canvas, with the tabs' swipe driven by the
/// snapshot. `SidebarView` builds its own `SidebarTabs`; this one is the same layout with the injected swipe.
private struct SidebarTabsSnapshotFrame: View {
    var swipe: SidebarSwipe
    var body: some View {
        SidebarView(swipe: swipe)
            .frame(width: Theme.sidebarWidth)
            .frame(maxHeight: .infinity)
            .floatingPanel()
            .padding(Theme.panelInset)
            .background(Theme.canvas)
    }
}
