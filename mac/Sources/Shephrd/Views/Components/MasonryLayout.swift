import SwiftUI

/// A Pinterest-style masonry grid: equal-width columns, each child at its natural height, every next child placed in
/// the shortest column (the leftmost on a tie), so the first cards read left to right across the top and no column
/// has a gap.
///
/// The column count follows the width it is offered: as many columns of at least `minColumnWidth` as fit, capped at
/// `maxColumns`, never fewer than one. Shared with the iPhone app (mobile/project.yml), so it uses no Theme.
/// The packing itself is `MasonryLayout.pack`, a pure function the unit tests check.
struct MasonryLayout: Layout {
    var minColumnWidth: CGFloat
    var maxColumns: Int = 4
    /// Between columns.
    var spacing: CGFloat = 16
    /// Between cards in a column.
    var rowSpacing: CGFloat = 16

    /// How many columns fit `width`.
    static func columnCount(width: CGFloat, minColumnWidth: CGFloat, maxColumns: Int, spacing: CGFloat) -> Int {
        guard width.isFinite, width > 0, minColumnWidth > 0 else { return 1 }
        let fit = Int(((width + spacing) / (minColumnWidth + spacing)).rounded(.down))
        return max(1, min(maxColumns, fit))
    }

    /// Where each child goes: its column and its top, given the children's heights in order. Also the tallest
    /// column's height (the grid's height).
    static func pack(heights: [CGFloat], columns: Int, rowSpacing: CGFloat) -> (slots: [(column: Int, y: CGFloat)], height: CGFloat) {
        let n = max(1, columns)
        var tops = [CGFloat](repeating: 0, count: n)
        var slots: [(column: Int, y: CGFloat)] = []
        slots.reserveCapacity(heights.count)
        for h in heights {
            // The shortest column; `min(by:)` keeps the first (leftmost) on a tie.
            let c = tops.indices.min { tops[$0] < tops[$1] } ?? 0
            slots.append((c, tops[c]))
            tops[c] += h + rowSpacing
        }
        let height = tops.map { $0 > 0 ? $0 - rowSpacing : 0 }.max() ?? 0
        return (slots, height)
    }

    func columnCount(for width: CGFloat) -> Int {
        Self.columnCount(width: width, minColumnWidth: minColumnWidth, maxColumns: maxColumns, spacing: spacing)
    }

    private struct Arrangement {
        var columnWidth: CGFloat
        var slots: [(column: Int, y: CGFloat)]
        var size: CGSize
    }

    /// Measures every child at the column width and packs them. Not cached: a card can change height (new text)
    /// without the subviews changing, and a page holds a handful of cards.
    private func arrange(width: CGFloat, subviews: Subviews) -> Arrangement {
        let columns = columnCount(for: width)
        let columnWidth = width.isFinite ? max(0, (width - spacing * CGFloat(columns - 1)) / CGFloat(columns)) : minColumnWidth
        let heights = subviews.map { $0.sizeThatFits(ProposedViewSize(width: columnWidth, height: nil)).height }
        let packed = Self.pack(heights: heights, columns: columns, rowSpacing: rowSpacing)
        let used = columnWidth * CGFloat(columns) + spacing * CGFloat(columns - 1)
        return Arrangement(columnWidth: columnWidth, slots: packed.slots, size: CGSize(width: used, height: packed.height))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        // No width offered (an ideal-size query): one column at the minimum width.
        arrange(width: proposal.width ?? minColumnWidth, subviews: subviews).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let a = arrange(width: bounds.width, subviews: subviews)
        for (s, slot) in zip(subviews, a.slots) {
            let x = bounds.minX + CGFloat(slot.column) * (a.columnWidth + spacing)
            s.place(at: CGPoint(x: x, y: bounds.minY + slot.y), anchor: .topLeading,
                    proposal: ProposedViewSize(width: a.columnWidth, height: nil))
        }
    }
}
