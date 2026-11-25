import SwiftUI

/// Wraps children onto new lines.
///
/// Shared with the iPhone app (mobile/project.yml) for prompt and decision buttons. A child wider than the row is
/// offered the row's width instead of overflowing it, so a long label wraps inside its button rather than clipping.
struct FlowRow: Layout {
    var spacing: CGFloat = 8
    /// The gap between wrapped lines; `spacing` when nil.
    var lineSpacing: CGFloat? = nil

    private var lineGap: CGFloat { lineSpacing ?? spacing }

    /// A child's size, its width capped to the row's.
    private func size(of s: LayoutSubview, in width: CGFloat) -> CGSize {
        let ideal = s.sizeThatFits(.unspecified)
        guard width.isFinite, ideal.width > width else { return ideal }
        return s.sizeThatFits(ProposedViewSize(width: width, height: nil))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, rowH: CGFloat = 0, maxX: CGFloat = 0
        for s in subviews {
            let size = size(of: s, in: width)
            if x > 0 && x + size.width > width { x = 0; y += rowH + lineGap; rowH = 0 }
            x += size.width + spacing
            rowH = max(rowH, size.height)
            maxX = max(maxX, x - spacing)
        }
        return CGSize(width: maxX, height: y + rowH)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, rowH: CGFloat = 0
        for s in subviews {
            let size = size(of: s, in: bounds.width)
            if x > bounds.minX && x + size.width > bounds.maxX { x = bounds.minX; y += rowH + lineGap; rowH = 0 }
            s.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowH = max(rowH, size.height)
        }
    }
}
