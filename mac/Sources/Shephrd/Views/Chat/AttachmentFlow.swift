import SwiftUI

/// What every composer attachment shares, on the Mac and the iPhone (compiled into both): one height for a thumbnail and a
/// chip, one corner radius, one gap. Thumbnails are `height` square; chips are `height` tall and cut their name at `chipMaxWidth`.
enum AttachmentMetrics {
    static let height: CGFloat = 52
    static let radius: CGFloat = 10
    static let gap: CGFloat = 8
    static let chipMaxWidth: CGFloat = 220
    /// Room the × badge sticks out above and beside its item, kept in every item so the rows stay even.
    static let badgeRoom: CGFloat = 6
}

/// Items left to right, wrapping to a new row when the next one doesn't fit. Equal-height items sit on a shared baseline
/// per row, rows are `AttachmentMetrics.gap` apart, and a row that wraps starts flush left like the one above.
struct AttachmentFlow: Layout {
    var spacing: CGFloat = AttachmentMetrics.gap

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(width: proposal.width ?? .infinity, subviews)
        let w = rows.map { $0.reduce(0) { $0 + $1.size.width } + spacing * CGFloat(max(0, $0.count - 1)) }.max() ?? 0
        let h = rows.reduce(0) { $0 + ($1.map(\.size.height).max() ?? 0) } + spacing * CGFloat(max(0, rows.count - 1))
        return CGSize(width: w, height: h)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in arrange(width: bounds.width, subviews) {
            var x = bounds.minX
            let rowHeight = row.map(\.size.height).max() ?? 0
            for item in row {
                subviews[item.index].place(at: CGPoint(x: x, y: y + (rowHeight - item.size.height) / 2), proposal: ProposedViewSize(item.size))
                x += item.size.width + spacing
            }
            y += rowHeight + spacing
        }
    }

    private struct Placed { var index: Int; var size: CGSize }

    private func arrange(width: CGFloat, _ subviews: Subviews) -> [[Placed]] {
        var rows: [[Placed]] = [[]]
        var x: CGFloat = 0
        for (i, s) in subviews.enumerated() {
            var size = s.sizeThatFits(.unspecified)
            if width.isFinite { size.width = min(size.width, width) }
            if x > 0, x + size.width > width { rows.append([]); x = 0 }
            rows[rows.count - 1].append(Placed(index: i, size: size))
            x += size.width + spacing
        }
        return rows.filter { !$0.isEmpty }
    }
}
