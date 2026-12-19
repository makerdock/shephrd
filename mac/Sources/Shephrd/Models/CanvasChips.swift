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
