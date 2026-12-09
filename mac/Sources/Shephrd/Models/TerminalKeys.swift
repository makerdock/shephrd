import Foundation

/// A key press as the terminal wants it: the bytes a real terminal sends. Pure (no AppKit), so it is tested; the key
/// view fills it from an `NSEvent`. Nothing is interpreted here beyond the encoding: Esc is 0x1B, Return 0x0D, Delete 0x7F,
/// Ctrl+letter is the letter's low five bits, arrows are `ESC [ A–D` (with a modifier `ESC [ 1 ; m X`), Option acts as
/// Meta (`ESC` first), Shift+Tab is `ESC [ Z`.
enum TerminalKeys {
    struct Press {
        var keyCode: UInt16
        var characters: String
        var charactersIgnoringModifiers: String
        var shift = false
        var control = false
        var option = false
        var command = false
    }

    /// The bytes for a press, or nil when it is not for the terminal (⌘-shortcuts, bare modifier keys, function keys).
    static func bytes(for k: Press) -> [UInt8]? {
        if k.command { return nil }
        let esc: [UInt8] = [0x1B]
        // The xterm modifier parameter: 1 + shift(1) + alt(2) + ctrl(4).
        let mod = 1 + (k.shift ? 1 : 0) + (k.option ? 2 : 0) + (k.control ? 4 : 0)
        func csi(_ final: Character, _ n: Int? = nil) -> [UInt8] {
            let body = mod > 1 ? "\(n ?? 1);\(mod)\(final)" : (n.map { "\($0)\(final)" } ?? String(final))
            return Array("\u{1B}[\(body)".utf8)
        }
        func tilde(_ n: Int) -> [UInt8] { Array("\u{1B}[\(n)\(mod > 1 ? ";\(mod)" : "")~".utf8) }
        switch k.keyCode {
        case 36, 76: return k.option || k.shift ? esc + [0x0D] : [0x0D]   // Return, Enter: Option/Shift+Return is a newline in Claude Code
        case 48: return k.shift ? Array("\u{1B}[Z".utf8) : [0x09]
        case 51: return k.option ? esc + [0x7F] : (k.control ? [0x08] : [0x7F])
        case 53: return esc
        case 117: return tilde(3)
        case 123: return csi("D")
        case 124: return csi("C")
        case 125: return csi("B")
        case 126: return csi("A")
        case 115: return csi("H")
        case 119: return csi("F")
        case 116: return tilde(5)
        case 121: return tilde(6)
        default: break
        }
        if k.control, let c = k.charactersIgnoringModifiers.unicodeScalars.first, k.charactersIgnoringModifiers.unicodeScalars.count == 1 {
            let v = c.value
            var b: UInt8?
            switch v {
            case 0x61...0x7A: b = UInt8(v - 0x60)
            case 0x41...0x5A: b = UInt8(v - 0x40)
            case 0x20, 0x40, 0x32: b = 0x00          // Ctrl+Space, Ctrl+@, Ctrl+2
            case 0x5B, 0x33: b = 0x1B                // Ctrl+[
            case 0x5C, 0x34: b = 0x1C
            case 0x5D, 0x35: b = 0x1D
            case 0x5E, 0x36: b = 0x1E
            case 0x5F, 0x2D, 0x37: b = 0x1F
            case 0x3F: b = 0x7F
            default: break
            }
            if let b { return (k.option ? esc : []) + [b] }
        }
        if k.option, !k.charactersIgnoringModifiers.isEmpty, k.charactersIgnoringModifiers.unicodeScalars.allSatisfy({ $0.value >= 0x20 && $0.value != 0x7F && $0.value < 0xF700 }) {
            return esc + Array(k.charactersIgnoringModifiers.utf8)
        }
        guard !k.characters.isEmpty, k.characters.unicodeScalars.allSatisfy({ $0.value >= 0x20 && $0.value != 0x7F && !(0xF700...0xF8FF).contains($0.value) }) else { return nil }
        return Array(k.characters.utf8)
    }

    /// A paste: wrapped in bracketed-paste markers (Claude Code turns them on), so its newlines are text, not Enter.
    /// Line endings become `\r`, what a terminal sends for Return, and the markers can't be forged from inside the text.
    static func paste(_ text: String) -> [UInt8] {
        let clean = text.replacingOccurrences(of: "\u{1B}", with: "").replacingOccurrences(of: "\r\n", with: "\r").replacingOccurrences(of: "\n", with: "\r")
        return Array("\u{1B}[200~\(clean)\u{1B}[201~".utf8)
    }
}
