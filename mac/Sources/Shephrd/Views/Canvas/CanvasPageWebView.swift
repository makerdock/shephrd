import AppKit
import WebKit

/// What ⌘V does in the canvas page. WebKit strips what the page needs from web paste events (SVG, PNG), so while the canvas web
/// view has focus Swift reads the pasteboard (`CanvasPasteboard.read`) and hands it to `window.shephrdCanvas.paste`.
/// Nothing is read or evaluated unless the canvas is focused and ready; a pasteboard with nothing usable (plain text) is left
/// to the page's own `paste` event. Pure over its inputs, so tests drive it with a fake pasteboard.
struct CanvasPasteHandler {
    var source: any CanvasPasteboardSource
    var evaluate: (String) -> Void

    /// True when the key was taken (the page was handed a payload).
    @discardableResult
    func handle(focused: Bool, ready: Bool) -> Bool {
        guard focused, ready, let payload = CanvasPasteboard.read(source) else { return false }
        evaluate(payload.pasteScript())
        return true
    }
}

/// The canvas's web view. Only adds the ⌘V key-equivalent override; created by `CanvasBrowser` when a canvas is opened (nothing at launch).
final class CanvasPageWebView: WKWebView {
    /// The page said `ready` (set by `CanvasBrowser`).
    var pageReady: () -> Bool = { false }
    /// Replaceable for tests; the real pasteboard otherwise (read only when ⌘V arrives).
    var pasteSource: any CanvasPasteboardSource = CanvasPasteboardAdapter()
    /// Replaceable for tests; by default this view (or one of its subviews, WebKit's content view) is the window's first responder.
    var isFocused: (() -> Bool)?

    /// ⌘V with no other modifier.
    static func isPasteKey(_ event: NSEvent) -> Bool {
        event.type == .keyDown && event.modifierFlags.intersection(.deviceIndependentFlagsMask).subtracting([.capsLock, .function, .numericPad]) == .command
            && event.charactersIgnoringModifiers?.lowercased() == "v"
    }

    private var hasFocus: Bool {
        if let isFocused { return isFocused() }
        guard let responder = window?.firstResponder as? NSView else { return false }
        return responder === self || responder.isDescendant(of: self)
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if Self.isPasteKey(event) {
            let handler = CanvasPasteHandler(source: pasteSource) { [weak self] js in self?.evaluateJavaScript(js, completionHandler: nil) }
            if handler.handle(focused: hasFocus, ready: pageReady()) { return true }
        }
        return super.performKeyEquivalent(with: event)
    }
}
