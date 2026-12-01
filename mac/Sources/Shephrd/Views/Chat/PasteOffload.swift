import AppKit
import SwiftUI

/// Paste offloading (Composer.swift): a large paste never reaches the text field. It is uploaded as a `text/plain` file
/// (`POST /workspaces/:id/uploads`) and only its path goes into the message, like a dropped image. An AppKit text field
/// typesets the whole pasted string on the main thread to size itself, which hangs the app on a big paste, and a file
/// reference reads better than a wall of text.
enum PasteOffload {
    /// At least this many characters, or this many lines, before a paste is offloaded to a file.
    static let minChars = 1500
    static let minLines = 30

    /// Whether this pasted text should become a file reference instead of going into the box. Never walks more than
    /// `minChars` characters, so a huge paste is as cheap to judge as a small one.
    static func shouldOffload(_ text: String) -> Bool {
        if text.index(text.startIndex, offsetBy: minChars, limitedBy: text.endIndex) != nil { return true }
        // `isNewline` also counts "\r\n" (one Character). A trailing newline ends the last line; it doesn't start another.
        let breaks = text.reduce(0) { $0 + ($1.isNewline ? 1 : 0) }
        let lines = text.last?.isNewline == true ? breaks : breaks + 1
        return lines >= minLines
    }

    /// ⌘V, ⇧⌘V and ⌥⇧⌘V (macOS's "Paste and Match Style"). ⌥⌘V and anything with ⌃ are not pastes.
    static func isPasteKey(_ event: NSEvent) -> Bool {
        guard event.type == .keyDown else { return false }
        let flags = event.modifierFlags
        guard flags.contains(.command), !flags.contains(.control) else { return false }
        if flags.contains(.option) && !flags.contains(.shift) { return false }
        // `charactersIgnoringModifiers` keeps ⇧ (a "V"), and on a non-Latin layout only `characters` is the Latin letter.
        return event.charactersIgnoringModifiers?.lowercased() == "v" || event.characters?.lowercased() == "v"
    }

    /// The pasteboard's text when it is large enough to offload, else nil (a small or absent text pastes as usual).
    static func textToOffload(on pasteboard: NSPasteboard) -> String? {
        guard let text = pasteboard.string(forType: .string), shouldOffload(text) else { return nil }
        return text
    }

    /// `text` with `path` on its own line at the end, and the next line started so what is typed next doesn't join the
    /// path. Everything already in the box is kept as it is, including what was typed during the upload.
    static func adding(path: String, to text: String) -> String {
        let separator = text.isEmpty || text.last?.isNewline == true ? "" : "\n"
        return text + separator + path + "\n"
    }
}

/// Behind the composer's text field: takes a large paste before the field sees it. SwiftUI's `TextField` has no paste
/// hook, and once the text is in the field the slow typeset has already happened, so this watches key-downs.
///
/// Equatable without the closure (a new one every render): a re-render that changes nothing here doesn't update the view,
/// so it adds nothing to a layout pass. The key is everything the closure reads that isn't the composer's own `@State`.
struct PasteCatcher: NSViewRepresentable, Equatable {
    /// The Workspace a paste uploads to; nil lets every paste through (a composer that can't upload, or is disabled).
    var workspaceId: String?
    /// The store it uploads through (another one after a server switch).
    var store: ObjectIdentifier
    /// What to do with a large paste.
    var onPaste: (String) -> Void

    static func == (a: PasteCatcher, b: PasteCatcher) -> Bool { a.workspaceId == b.workspaceId && a.store == b.store }

    func makeNSView(context: Context) -> PasteCatcherView { PasteCatcherView() }

    // Whenever the key changes, so the view never acts on an old workspace, store or disabled state.
    func updateNSView(_ view: PasteCatcherView, context: Context) { view.onPaste = workspaceId == nil ? nil : onPaste }

    static func dismantleNSView(_ view: PasteCatcherView, coordinator: ()) {
        view.onPaste = nil
        view.stopWatching()
    }
}

/// The monitor sees every window's key events, so `handle` takes one only when it went to this view's own window and
/// that window's first responder is the text editor this view sits behind. Both are read from AppKit at the moment of
/// the key press, so with several windows or composers exactly one can match.
final class PasteCatcherView: NSView {
    var onPaste: ((String) -> Void)?
    /// A private pasteboard in tests, so they never touch the user's clipboard.
    var pasteboard = NSPasteboard.general
    private var monitor: Any?
    var isWatching: Bool { monitor != nil }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    // One monitor while in a window, none outside one.
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard window != nil else { return stopWatching() }
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self else { return event }
            return self.handle(event)
        }
    }

    func stopWatching() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }

    deinit {
        if let monitor { NSEvent.removeMonitor(monitor) }
    }

    /// Nil when the event was a large paste into this composer (swallowed), else the event.
    func handle(_ event: NSEvent) -> NSEvent? {
        guard let onPaste, PasteOffload.isPasteKey(event),
              let window, event.window === window, editorIsFocused(in: window),
              let text = PasteOffload.textToOffload(on: pasteboard) else { return event }
        // Holding ⌘V down pastes once.
        if !event.isARepeat { onPaste(text) }
        return nil
    }

    /// The window's first responder is the text editor drawn over this view. Checked by place, not by SwiftUI's
    /// `@FocusState`, which reaches a view only on its next render.
    private func editorIsFocused(in window: NSWindow) -> Bool {
        guard let editor = window.firstResponder as? NSTextView, editor.window === window else { return false }
        let shown = convert(editor.visibleRect, from: editor)
        return bounds.insetBy(dx: -4, dy: -4).contains(NSPoint(x: shown.midX, y: shown.midY))
    }
}
