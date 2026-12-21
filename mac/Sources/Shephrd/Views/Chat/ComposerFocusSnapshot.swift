import AppKit
import SwiftUI

/// `--render-composer-focus <dir>`: the composer with keyboard focus, in the side chat (380 pt) and in the main chat
/// (900 pt), each also unfocused, off screen in a real window so AppKit draws the focus state as in the app. Nothing is read
/// from or written to a server. Light with `SHEPHRD_RENDER_APPEARANCE=light`, dark otherwise.
/// - `composer-side-focused.png`, `composer-side-idle.png`, `composer-main-focused.png`, `composer-main-idle.png`:
///   the whole view, plus `…-zoom.png`, the bottom 90 pt (the composer) at 3x.
@MainActor
enum ComposerFocusSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let suite = "dev.shephrd.render-composer-focus"
        UserDefaults.standard.removePersistentDomain(forName: suite)
        let prefs = UserDefaults(suiteName: suite) ?? .standard
        let store = AppStore(demo: true, prefs: prefs)
        DemoData.load(into: store)
        store.connection = .demo
        SideChatSnapshot.loadWorkerChats(into: store)
        guard let ws = store.selectedWorkspace else { exit(1) }
        store.setSideChatMount(paneId: AppStore.agentPane(ws.id), workspaceId: ws.id)
        let pane = AppStore.agentPane(ws.id)

        var ok = true
        for focused in [false, true] {
            let name = focused ? "focused" : "idle"
            let side = SideChatPanel().frame(width: 380, height: 640).background(Theme.surface)
            ok = write(side, store: store, size: NSSize(width: 380, height: 640), focused: focused,
                       to: url.appendingPathComponent("composer-side-\(name)")) && ok
            let main = ChatView(paneId: pane, orchestrator: nil, placeholder: "Message the agent…", hint: "",
                                maxWidth: 760, horizontalPadding: 40, style: .regular)
                .frame(width: 900, height: 640)
                .background(Theme.surface)
            ok = write(main, store: store, size: NSSize(width: 900, height: 640), focused: focused,
                       to: url.appendingPathComponent("composer-main-\(name)")) && ok
        }
        UserDefaults.standard.removePersistentDomain(forName: suite)
        exit(ok ? 0 : 1)
    }

    private static func write<V: View>(_ view: V, store: AppStore, size: NSSize, focused: Bool, to file: URL) -> Bool {
        let host = NSHostingView(rootView: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, ChatRenderAppearance.scheme))
        host.appearance = ChatRenderAppearance.ns
        host.frame = NSRect(origin: .zero, size: size)
        let window = KeyWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = ChatRenderAppearance.ns
        window.contentView = host
        // Key, so the field draws its focus state; off to the side so nobody sees it.
        window.setFrameOrigin(NSPoint(x: -10_000, y: -10_000))
        window.makeKeyAndOrderFront(nil)
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.6))
        if focused {
            guard let field = textView(in: host) else { FileHandle.standardError.write(Data("no text view\n".utf8)); return false }
            window.makeFirstResponder(field)
            RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        }
        host.layoutSubtreeIfNeeded()
        host.displayIfNeeded()
        // 3x, so the ring's edges can be told apart.
        let scale: CGFloat = 3
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width * scale), pixelsHigh: Int(size.height * scale),
                                         bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                         colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return false }
        rep.size = size
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        let full = file.appendingPathExtension("png")
        try? png.write(to: full)
        print("\(full.path)  \(Int(size.width))×\(Int(size.height)) pt, focused \(focused), first responder \(type(of: window.firstResponder as Any))")
        // The composer, large: the bottom 90 pt at 3x.
        if let cg = rep.cgImage {
            let crop = CGRect(x: 0, y: CGFloat(cg.height) - 90 * scale, width: CGFloat(cg.width), height: 90 * scale)
            if let part = cg.cropping(to: crop) {
                let zoom = NSBitmapImageRep(cgImage: part)
                try? zoom.representation(using: .png, properties: [:])?.write(to: file.appendingPathExtension("zoom.png"))
            }
        }
        window.close()
        return true
    }

    private static func textView(in view: NSView) -> NSView? {
        if let field = view as? NSTextField, field.isEditable { return field }
        if view is NSTextView { return view }
        for sub in view.subviews { if let found = textView(in: sub) { return found } }
        return nil
    }

    private final class KeyWindow: NSWindow {
        override var canBecomeKey: Bool { true }
    }
}
