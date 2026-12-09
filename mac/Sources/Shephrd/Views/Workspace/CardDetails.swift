import SwiftUI

/// The short-card parts of a Needs-you card (`NeedsYouCard`): the card shows its title, `AttentionItem.cardHeadline`
/// (two short lines), the key link and its buttons; everything else sits behind `CardDetailsDisclosure`, closed by
/// default. `CardCheckLine` lifts the one thing the agent didn't verify or the user must check above the buttons.
/// The iPhone has its own copy (mobile/Sources/CardDetails.swift).

/// "⚠ Check: …": something the agent says it didn't verify, or that the user must check or do (`AttentionItem.check`).
struct CardCheckLine: View {
    var text: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 10.5)).foregroundStyle(Theme.warning)
            (Text(Self.label(text)).font(Theme.font(12.5, .semibold)) + Text(text).font(Theme.font(12.5)))
                .foregroundStyle(Theme.textStrong)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 10).padding(.vertical, 7)
        // Aqua: the warning stays small (its icon); the line itself is a hairline box.
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Check: \(text)")
    }

    /// "Check: " before the line, unless it already starts with "Check …" ("Check the TestFlight app …").
    static func label(_ text: String) -> String { text.lowercased().hasPrefix("check") ? "" : "Check: " }
}

/// "Details ›": the card's long text (`AttentionItem.cardDetails`: the full summary, the delivery's details, a decision's
/// context) and a delivered file path, closed by default. Nothing to show, no row.
struct CardDetailsDisclosure: View {
    var item: AttentionItem
    @State private var open: Bool

    init(item: AttentionItem, open: Bool = false) {
        self.item = item
        _open = State(initialValue: open)
    }

    private var blocks: [String] {
        var b = item.cardDetails
        if item.delivery?.artifactId == nil, let path = item.delivery?.path { b.append(path) }
        return b
    }

    var body: some View {
        let blocks = blocks
        if !blocks.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Button {
                    withAnimation(Motion.standard) { open.toggle() }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "chevron.right").font(.system(size: 9, weight: .bold))
                            .rotationEffect(.degrees(open ? 90 : 0))
                        Text("Details").font(Theme.font(12, .medium))
                    }
                    .foregroundStyle(Theme.textFaint)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(open ? "Hide the details" : "Show the full report: logs, IDs, warnings")
                if open {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(Array(blocks.enumerated()), id: \.offset) { _, text in
                            Text(text).font(Theme.font(12)).foregroundStyle(Theme.text).lineSpacing(2)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .padding(.leading, 14)
                    .motionTransition(Motion.item)
                }
            }
        }
    }
}
