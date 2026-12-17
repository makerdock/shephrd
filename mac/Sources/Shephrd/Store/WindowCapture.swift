import AppKit

/// "Attach Screenshot" (⇧⌘2): Shephrd's own window as a PNG. It draws the window's content view into a bitmap
/// (`cacheDisplay`), so it reads only this app's views and needs no Screen Recording permission, unlike a capture of the screen.
@MainActor
enum WindowCapture {
    /// A PNG of `view` as drawn now; nil for a view with no size.
    static func png(of view: NSView) -> Data? {
        let bounds = view.bounds
        guard bounds.width > 0, bounds.height > 0, let rep = view.bitmapImageRepForCachingDisplay(in: bounds) else { return nil }
        view.cacheDisplay(in: bounds, to: rep)
        return rep.representation(using: .png, properties: [:])
    }

    /// `Shephrd Screenshot 2026-12-16 at 3.04.05 PM.png`, in macOS's own screenshot style.
    static func name(for date: Date, timeZone: TimeZone = .current) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = timeZone
        f.dateFormat = "yyyy-MM-dd 'at' h.mm.ss a"
        return "Shephrd Screenshot \(f.string(from: date)).png"
    }

    /// Captures `window` first (so the shot shows what you were looking at), then queues it on the side chat's composer,
    /// which opens the panel (`AppStore.queueSideChatImage`).
    static func attach(_ window: NSWindow?, to store: AppStore) {
        guard let view = window?.contentView, let data = png(of: view) else {
            store.toast = "Couldn't take a screenshot"
            return
        }
        store.queueSideChatImage(data, name: name(for: Date()))
    }
}
