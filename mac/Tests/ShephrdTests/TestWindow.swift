import AppKit
import SwiftUI
import XCTest

/// The only way a test gets a real `NSWindow`. `swift test` runs on the user's own Mac while they work, and a window
/// ordered in at (0, 0) shows up on their screen as an empty frame (seen during #160's ⌘K focus tests). A `TestWindow`
/// is ordered in (so it is visible to AppKit, can be key, lays out and takes events), but:
/// - its frame sits far off every screen (x = -10000), and `constrainFrameRect` is overridden so AppKit can't pull a
///   titled window back on screen when it is ordered front;
/// - it is fully transparent and ignores the mouse;
/// - the test process is an `.accessory` app (no Dock icon, no menu bar) and is never activated;
/// - every window made here is closed in the next `closeAll()` (call it from `tearDown`).
/// `TestWindowGuardTests` fails if a test file outside this one makes or orders in a window itself.
@MainActor
final class TestWindow: NSWindow {
    /// Far off every display, whatever the user's arrangement.
    static let offscreenOrigin = NSPoint(x: -10_000, y: -10_000)

    private static var open: [TestWindow] = []

    /// A window holding `content`, ordered in off screen; `key: true` also makes it the key window.
    static func make<V: View>(_ content: V, size: NSSize, styleMask: NSWindow.StyleMask = [.titled], key: Bool = false) -> TestWindow {
        make(host: NSHostingView(rootView: content), size: size, styleMask: styleMask, key: key)
    }

    /// The same, for an AppKit content view.
    static func make(host: NSView, size: NSSize, styleMask: NSWindow.StyleMask = [.titled], key: Bool = false) -> TestWindow {
        _ = NSApplication.shared
        // Never `.regular` (a Dock icon) and never `activate`: the test runner must not take focus from the user.
        if NSApp.activationPolicy() != .accessory { NSApp.setActivationPolicy(.accessory) }
        let w = TestWindow(contentRect: NSRect(origin: offscreenOrigin, size: size), styleMask: styleMask,
                           backing: .buffered, defer: false)
        w.isReleasedWhenClosed = false
        w.alphaValue = 0
        w.ignoresMouseEvents = true
        w.hasShadow = false
        w.animationBehavior = .none
        w.collectionBehavior = [.transient, .ignoresCycle]
        w.contentView = host
        w.setFrameOrigin(offscreenOrigin)
        show(w, key: key)
        open.append(w)
        return w
    }

    /// Orders `w` in (and makes it key when asked) without moving it on screen or activating the app.
    static func show(_ w: TestWindow, key: Bool) {
        if key { w.makeKeyAndOrderFront(nil) } else { w.orderFront(nil) }
        w.setFrameOrigin(offscreenOrigin)
    }

    /// Closes every window `make` returned. Call from `tearDown`.
    static func closeAll() {
        open.forEach { $0.orderOut(nil); $0.close() }
        open = []
    }

    /// Keep the window where `make` put it: AppKit would otherwise move a titled window onto a screen on orderFront.
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }

    /// Borderless test windows must still be able to hold keyboard focus.
    override var canBecomeKey: Bool { true }

    /// Off every display, AppKit would report no screen, and scroll views (whose animation follows the screen's
    /// display) would never move. Report the main screen so the window behaves as it would on screen.
    override var screen: NSScreen? { NSScreen.main }
}
