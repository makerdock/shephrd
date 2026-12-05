import SwiftUI

/// Pieces shared by Settings → Prod watch and a Workspace's Prod watch section.

/// A small rounded label: a source's status, an anomaly's state.
struct ProdWatchChip: View {
    var text: String
    var color: Color
    var filled = true

    var body: some View {
        Text(text)
            .font(Theme.font(11.5, .medium))
            .foregroundStyle(color)
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(color.opacity(filled ? 0.14 : 0), in: Capsule())
            .overlay(Capsule().strokeBorder(color.opacity(0.35), lineWidth: filled ? 0 : 1))
    }
}

extension DataSourceStatus {
    var color: Color {
        switch self {
        case .connected: return Theme.ok
        case .detected: return Theme.accent
        case .declined: return Theme.textFaint
        case .error: return Theme.destructive
        case .unknown: return Theme.textFaint
        }
    }
}

extension AnomalyState {
    var color: Color {
        switch self {
        case .open: return Theme.destructive
        case .researching, .triaged: return Theme.warning
        case .fixReady: return Theme.ok
        case .issueOpened: return Theme.merged
        case .dismissed, .resolved, .muted, .unknown: return Theme.textFaint
        }
    }
}

extension AnomalySeverity {
    var color: Color {
        switch self {
        case .high: return Theme.destructive
        case .medium: return Theme.warning
        case .low, .unknown: return Theme.textFaint
        }
    }
}

/// "Sentry · connected": a source as one chip, for the Workspace section.
struct DataSourceChip: View {
    var source: DataSource

    var body: some View {
        HStack(spacing: 5) {
            Circle().fill(source.status.color).frame(width: 6, height: 6)
            Text(source.kind.title).font(Theme.font(12, .medium)).foregroundStyle(source.status == .declined ? Theme.textFaint : Theme.textStrong)
            Text(source.status.title).font(Theme.font(11.5)).foregroundStyle(source.status.color)
        }
        .padding(.horizontal, 8).padding(.vertical, 3)
        .background(Theme.ink1, in: Capsule())
        .overlay(Capsule().strokeBorder(Theme.line))
        .help(source.error ?? source.evidence.joined(separator: "\n"))
    }
}

/// Left-to-right, wrapping rows (chips).
struct ProdWatchFlow: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(width: proposal.width ?? .infinity, subviews).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let laid = arrange(width: bounds.width, subviews)
        for (i, p) in laid.points.enumerated() { subviews[i].place(at: CGPoint(x: bounds.minX + p.x, y: bounds.minY + p.y), proposal: .unspecified) }
    }

    private func arrange(width: CGFloat, _ subviews: Subviews) -> (points: [CGPoint], size: CGSize) {
        var points: [CGPoint] = []
        var x: CGFloat = 0, y: CGFloat = 0, rowH: CGFloat = 0, maxW: CGFloat = 0
        for s in subviews {
            let size = s.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width { x = 0; y += rowH + spacing; rowH = 0 }
            points.append(CGPoint(x: x, y: y))
            x += size.width + spacing
            rowH = max(rowH, size.height)
            maxW = max(maxW, x - spacing)
        }
        return (points, CGSize(width: maxW, height: y + rowH))
    }
}

enum ProdWatchTime {
    /// "5 min ago" for a millisecond epoch.
    static func ago(_ ms: Double, now: Date = Date()) -> String {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .short
        return f.localizedString(for: Date(timeIntervalSince1970: ms / 1000), relativeTo: now)
    }
}
