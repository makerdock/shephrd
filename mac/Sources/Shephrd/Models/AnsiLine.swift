import Foundation

/// A colour from an SGR sequence: one of the 256 palette slots, or true colour.
enum AnsiColor: Equatable, Sendable {
    case indexed(Int)
    case rgb(Int, Int, Int)
}

struct AnsiStyle: Equatable, Sendable {
    var fg: AnsiColor?
    var bg: AnsiColor?
    var bold = false
    var dim = false
    var italic = false
    var underline = false
    var reverse = false
    var strike = false
}

struct AnsiRun: Equatable, Sendable {
    var text: String
    var style: AnsiStyle
}

/// A terminal row as styled runs. The server sends only text and SGR (`server/src/takeover/screen.ts`), and this reads
/// only that: any other escape sequence that still arrives is dropped here too, so a row can never do more than show
/// characters. Pure.
enum AnsiLine {
    static func runs(_ line: String) -> [AnsiRun] {
        var runs: [AnsiRun] = []
        var style = AnsiStyle()
        var text = ""
        func flush() {
            if !text.isEmpty { runs.append(AnsiRun(text: text, style: style)); text = "" }
        }
        let chars = Array(line.unicodeScalars)
        var i = 0
        while i < chars.count {
            let c = chars[i]
            if c == "\u{1B}" {
                // CSI: parameters up to the final byte; SGR (`m`) changes the style, any other final is ignored.
                if i + 1 < chars.count, chars[i + 1] == "[" {
                    var j = i + 2
                    var params = ""
                    while j < chars.count, (0x30...0x3F).contains(chars[j].value) { params.unicodeScalars.append(chars[j]); j += 1 }
                    while j < chars.count, (0x20...0x2F).contains(chars[j].value) { j += 1 }
                    if j < chars.count, (0x40...0x7E).contains(chars[j].value) {
                        if chars[j] == "m" { flush(); apply(params, to: &style) }
                        i = j + 1
                    } else {
                        i = chars.count
                    }
                } else if i + 1 < chars.count, ["]", "P", "X", "^", "_"].contains(chars[i + 1]) {
                    // OSC, DCS, SOS, PM, APC: a string up to BEL or ST (ESC \), dropped whole (an unterminated one runs to the end).
                    var j = i + 2
                    while j < chars.count, chars[j] != "\u{7}", !(chars[j] == "\u{1B}" && j + 1 < chars.count && chars[j + 1] == "\\") { j += 1 }
                    i = j >= chars.count ? chars.count : (chars[j] == "\u{7}" ? j + 1 : j + 2)
                } else {
                    // A lone or non-CSI escape: it and the next character are dropped.
                    i = min(i + 2, chars.count)
                }
                continue
            }
            if c.value < 0x20 || (0x7F...0x9F).contains(c.value) { i += 1; continue }
            text.unicodeScalars.append(c)
            i += 1
        }
        flush()
        return runs
    }

    /// The plain text of a row.
    static func plain(_ line: String) -> String { runs(line).map(\.text).joined() }

    /// The runs with the cell at column `x` drawn as the cursor (reversed); a cursor past the row's end is a reversed blank.
    static func withCursor(_ runs: [AnsiRun], at x: Int) -> [AnsiRun] {
        var out: [AnsiRun] = []
        var col = 0
        var placed = false
        for run in runs {
            if placed { out.append(run); continue }
            let chars = Array(run.text)
            if x >= col + chars.count { out.append(run); col += chars.count; continue }
            let k = x - col
            if k > 0 { out.append(AnsiRun(text: String(chars[..<k]), style: run.style)) }
            var cur = run.style
            cur.reverse.toggle()
            out.append(AnsiRun(text: String(chars[k]), style: cur))
            if k + 1 < chars.count { out.append(AnsiRun(text: String(chars[(k + 1)...]), style: run.style)) }
            placed = true
        }
        if !placed {
            if x > col { out.append(AnsiRun(text: String(repeating: " ", count: x - col), style: AnsiStyle())) }
            out.append(AnsiRun(text: " ", style: AnsiStyle(reverse: true)))
        }
        return out
    }

    private static func apply(_ params: String, to s: inout AnsiStyle) {
        let parts = params.isEmpty ? [0] : params.split(separator: ";", omittingEmptySubsequences: false).map { Int($0.split(separator: ":").first ?? "") ?? 0 }
        var i = 0
        while i < parts.count {
            let p = parts[i]
            switch p {
            case 0: s = AnsiStyle()
            case 1: s.bold = true
            case 2: s.dim = true
            case 3: s.italic = true
            case 4: s.underline = true
            case 7: s.reverse = true
            case 9: s.strike = true
            case 22: s.bold = false; s.dim = false
            case 23: s.italic = false
            case 24: s.underline = false
            case 27: s.reverse = false
            case 29: s.strike = false
            case 30...37: s.fg = .indexed(p - 30)
            case 90...97: s.fg = .indexed(p - 90 + 8)
            case 40...47: s.bg = .indexed(p - 40)
            case 100...107: s.bg = .indexed(p - 100 + 8)
            case 39: s.fg = nil
            case 49: s.bg = nil
            case 38, 48:
                var color: AnsiColor?
                if i + 2 < parts.count, parts[i + 1] == 5 { color = .indexed(min(max(parts[i + 2], 0), 255)); i += 2 }
                else if i + 4 < parts.count, parts[i + 1] == 2 { color = .rgb(min(max(parts[i + 2], 0), 255), min(max(parts[i + 3], 0), 255), min(max(parts[i + 4], 0), 255)); i += 4 }
                if p == 38 { s.fg = color } else { s.bg = color }
            default: break
            }
            i += 1
        }
    }
}
