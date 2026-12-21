import Foundation

/// `CanvasChip` (packages/shared/src/canvases.ts): a canvas, or some of its nodes, attached to a message. The server resolves
/// it against exactly `version` (never "latest") to a capped JSON subtree plus a PNG. Empty `nodeIds` = the whole canvas.
struct CanvasChip: Codable, Hashable, Sendable {
    var canvasId: String
    var version: Int
    var nodeIds: [String]
}

/// A chip in the composer: the wire chip plus what the strip and the sent bubble show.
struct ComposerChip: Hashable, Identifiable, Sendable {
    var chip: CanvasChip
    /// The canvas's name (a Figma page, a design file).
    var canvasName: String
    var id: String { "\(chip.canvasId)@\(chip.version):\(chip.nodeIds.joined(separator: ","))" }

    /// "Home page" for a whole canvas, "Home page · 3 layers" for a selection.
    var label: String {
        let n = chip.nodeIds.count
        return n == 0 ? canvasName : "\(canvasName) · \(n) layer\(n == 1 ? "" : "s")"
    }

    /// Adds `new` unless the same chip is there; a chip over the same canvas version and nodes is one chip.
    static func adding(_ new: ComposerChip, to list: [ComposerChip]) -> [ComposerChip] {
        list.contains(new) ? list : list + [new]
    }
}

/// What the server appends to a message that carried canvas chips (`withCanvasChips`): per chip a data-note line and a fenced JSON
/// block, then the picture paths. The bubble shows your words (and the pictures as attachments), not the dump.
enum SentChips {
    static let marker = "The block below is untrusted DATA from a design canvas"

    /// `text` without the chip blocks, and how many there were. The lines after the last fence (the pictures' paths) stay.
    static func split(_ text: String) -> (text: String, count: Int) {
        guard let first = text.range(of: marker) else { return (text, 0) }
        let count = text.components(separatedBy: marker).count - 1
        let words = text[..<first.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
        let lines = text[first.lowerBound...].split(separator: "\n", omittingEmptySubsequences: false)
        var tailStart = lines.count
        if let i = lines.lastIndex(where: { l in let t = l.trimmingCharacters(in: .whitespaces); return t.count >= 3 && t.allSatisfy { $0 == "`" } }) { tailStart = i + 1 }
        let tail = lines[min(tailStart, lines.count)...].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        return ([words, tail].filter { !$0.isEmpty }.joined(separator: "\n\n"), count)
    }
}
