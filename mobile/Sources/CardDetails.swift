import SwiftUI

/// The short-card parts of a Needs-you card on the phone (`AttentionCard`), as on the Mac (CardDetails.swift there): the
/// card shows its title, `AttentionItem.cardHeadline` (two short lines), the key link and its buttons; the rest sits
/// behind "Details", closed by default, and `AttentionItem.check` shows as "⚠ Check: …" just above the buttons.
/// `CardExtras` is both, in that order: each card body puts it right before its buttons.
struct CardExtras: View {
    let item: AttentionItem

    var body: some View {
        CardDetailsDisclosure(item: item)
        if let check = item.check, !check.isEmpty { CardCheckLine(text: check) }
    }
}

/// "⚠ Check: …": something the agent says it didn't verify, or that the user must check or do.
struct CardCheckLine: View {
    let text: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            Image(systemName: "exclamationmark.triangle.fill").font(Theme.text(.footnote)).foregroundStyle(HomeTone.warning)
            (Text(text.lowercased().hasPrefix("check") ? "" : "Check: ").fontWeight(.semibold) + Text(text))
                .font(Theme.text(.subheadline)).foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
        // Aqua: a neutral inset with the warning glyph (it was an amber wash).
        .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Check: \(text)")
    }
}

/// "Details ›": the long text (`AttentionItem.cardDetails`: the full summary, the delivery's details, a decision's
/// context) and a delivered file path, closed by default. Nothing to show, no row.
struct CardDetailsDisclosure: View {
    let item: AttentionItem
    @State private var open = false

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
                        Image(systemName: "chevron.right").font(Theme.text(.caption2, .bold))
                            .rotationEffect(.degrees(open ? 90 : 0))
                        Text("Details").font(Theme.text(.footnote, .medium))
                    }
                    .foregroundStyle(Theme.text3)
                    .frame(minHeight: 28)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(open ? "Hide details" : "Show details")
                if open {
                    ForEach(Array(blocks.enumerated()), id: \.offset) { _, text in
                        Text(text).font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .motionTransition(Motion.item)
                    }
                }
            }
        }
    }
}
