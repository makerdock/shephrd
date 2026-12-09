import SwiftUI

// `BeforeAfter`: one card with a Before pane and an After pane. The server has already marked the after rows
// (added / changed + changed keys, removed rows appended), so this only draws: panes side by side when neither holds a
// table and they fit, otherwise stacked; a legend "+2 added · 1 changed · 1 removed" in the header.

struct RichBeforeAfterView: View {
    var props: UiBeforeAfterProps

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            RichHeader(title: props.title ?? "Before → after") { legend }
            if props.before.table != nil || props.after.table != nil {
                VStack(alignment: .leading, spacing: 14) { panes }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .top, spacing: 14) {
                        RichSidePane(side: props.before, defaultLabel: "Before", isAfter: false).frame(minWidth: 220, maxWidth: .infinity, alignment: .leading)
                        Image(systemName: "arrow.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.iconFaint)
                            .padding(.top, 4)
                        RichSidePane(side: props.after, defaultLabel: "After", isAfter: true).frame(minWidth: 220, maxWidth: .infinity, alignment: .leading)
                    }
                    VStack(alignment: .leading, spacing: 14) { panes }
                }
            }
        }
        .padding(14)
        .richBox()
    }

    @ViewBuilder private var panes: some View {
        let shared = sharedLayout
        RichSidePane(side: props.before, defaultLabel: "Before", isAfter: false, layout: shared)
        RichSidePane(side: props.after, defaultLabel: "After", isAfter: true, layout: shared)
    }

    /// When both sides hold a table with the same columns, one set of widths (and the gutter) for both, so the
    /// columns line up between Before and After.
    private var sharedLayout: RichTableLayout? {
        guard let b = props.before.table, let a = props.after.table, b.columns.map(\.key) == a.columns.map(\.key) else { return nil }
        return RichTableLayout(a, extraRows: b.rows)
    }

    /// Counts from the after table's marks; nothing when nothing is marked.
    @ViewBuilder private var legend: some View {
        let rows = props.after.table?.rows ?? []
        let counts: [(mark: UiRowMark, glyph: String, word: String, color: Color)] = [
            (.added, "+", "added", Theme.ok), (.changed, "•", "changed", Theme.warning), (.removed, "−", "removed", Theme.destructive),
        ]
        let parts: [(String, Color)] = counts.compactMap { c in
            let n = rows.filter { $0.mark == c.mark }.count
            return n > 0 ? ("\(c.glyph)\(n) \(c.word)", c.color) : nil
        }
        if !parts.isEmpty {
            HStack(spacing: 6) {
                ForEach(Array(parts.enumerated()), id: \.offset) { i, p in
                    if i > 0 { Text("·").foregroundStyle(Theme.textFaint) }
                    Text(p.0).foregroundStyle(p.1)
                }
            }
            .font(Theme.font(12, .medium))
            .accessibilityElement(children: .combine)
        }
    }
}

/// One side: its label as a small tag, its note, then any table, key-value items and text.
private struct RichSidePane: View {
    var side: UiSide
    var defaultLabel: String
    var isAfter: Bool
    var layout: RichTableLayout? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text((side.label ?? defaultLabel).uppercased())
                    .font(Theme.font(10.5, .semibold)).tracking(0.6)
                    .foregroundStyle(isAfter ? Theme.onInk : Theme.text)
                    .padding(.horizontal, 7).padding(.vertical, 2)
                    // Aqua redesign: "after" is an ink badge, "before" a quiet one (it was tinted in the accent).
                    .background(Capsule().fill(isAfter ? Theme.ink : Theme.ink2))
                if let note = side.note, !note.isEmpty {
                    Text(note).font(Theme.font(12)).foregroundStyle(Theme.text)
                }
            }
            if let text = side.text, !text.isEmpty {
                MarkdownText(text: text, size: 13.5)
            }
            if let items = side.items, !items.isEmpty {
                RichKeyValueList(items: items)
            }
            if let table = side.table {
                RichTableView(props: table, chrome: false, layout: layout)
            }
        }
    }
}
