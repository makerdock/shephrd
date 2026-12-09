import AppKit
import SwiftUI

/// Takes the keyboard for the takeover: every key press becomes the bytes a terminal would send (`TerminalKeys`), and ⌘V a
/// bracketed paste. Inactive (not in control), it passes every key on, so the app's own shortcuts keep working.
struct TerminalKeyCatcher: NSViewRepresentable {
    var active: Bool
    /// Bumped to take the focus (a click on the terminal).
    var focusTick: Int
    var onBytes: ([UInt8]) -> Void

    func makeNSView(context: Context) -> KeyView { KeyView() }

    func updateNSView(_ view: KeyView, context: Context) {
        view.active = active
        view.onBytes = onBytes
        let wantsFocus = active && (!context.coordinator.wasActive || context.coordinator.tick != focusTick)
        context.coordinator.wasActive = active
        context.coordinator.tick = focusTick
        if wantsFocus { DispatchQueue.main.async { view.window?.makeFirstResponder(view) } }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }
    final class Coordinator { var wasActive = false; var tick = 0 }

    final class KeyView: NSView {
        var active = false
        var onBytes: ([UInt8]) -> Void = { _ in }

        override var acceptsFirstResponder: Bool { true }

        override func keyDown(with event: NSEvent) {
            guard active else { return super.keyDown(with: event) }
            let f = event.modifierFlags
            let press = TerminalKeys.Press(keyCode: event.keyCode, characters: event.characters ?? "", charactersIgnoringModifiers: event.charactersIgnoringModifiers ?? "",
                                           shift: f.contains(.shift), control: f.contains(.control), option: f.contains(.option), command: f.contains(.command))
            if let bytes = TerminalKeys.bytes(for: press) { onBytes(bytes) } else { super.keyDown(with: event) }
        }

        override func performKeyEquivalent(with event: NSEvent) -> Bool {
            guard active else { return false }
            let f = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if f == .command, event.charactersIgnoringModifiers == "v" { paste(nil); return true }
            // Ctrl chords and Tab/Esc would otherwise be taken by the window (Ctrl+Tab, the key-view loop): deliver them as keys.
            if f.contains(.control), !f.contains(.command), event.keyCode == 48 || event.keyCode == 53 { keyDown(with: event); return true }
            return false
        }

        @objc func paste(_ sender: Any?) {
            guard active, let text = NSPasteboard.general.string(forType: .string), !text.isEmpty else { return }
            onBytes(TerminalKeys.paste(text))
        }
    }
}
