import SwiftUI

// `Table`: measured columns (no Grid, so it lays out the same in the lane, in a scroller and off screen), typed cells
// (id / bool / tags / number / date / status), row marks with a gutter glyph so they never rely on colour alone,
// horizontal scrolling for wide tables, a fold after 12 rows, and "Copy as Markdown / CSV / TSV".

struct RichTableView: View {
    var props: UiTableProps
    /// Draws the title and the rounded box. Off inside a `BeforeAfter` pane, which has its own.
    var chrome = true
    var foldAfter = 12
    /// Column widths to use instead of this table's own (a `BeforeAfter` lines its two tables up).
    var layout: RichTableLayout? = nil
    @State private var showAll = false

    var body: some View {
        let layout = self.layout ?? RichTableLayout(props)
        let folded = !showAll && props.rows.count > foldAfter
        let rows = folded ? Array(props.rows.prefix(foldAfter - 2)) : props.rows
        VStack(alignment: .leading, spacing: 8) {
            if chrome || props.title != nil {
                RichHeader(title: props.title) { RichTableCopyMenu(props: props) }
            }
            VStack(alignment: .leading, spacing: 0) {
                ViewThatFits(in: .horizontal) {
                    grid(layout, rows).frame(maxWidth: .infinity, alignment: .leading)
                    RichHScroll { grid(layout, rows) }
                }
                if folded {
                    Rectangle().fill(Theme.lineFaint).frame(height: 1)
                    Button("Show all \(props.rows.count) rows") { showAll = true }
                        .buttonStyle(.plain).font(Theme.font(12, .medium)).foregroundStyle(Theme.accent)
                        .padding(.horizontal, 12).padding(.vertical, 8)
                }
            }
            .richBox(fill: chrome ? Theme.ink1 : Theme.canvas.opacity(0.5))
            .contextMenu { RichTableCopyItems(props: props) }
            if let note = props.note, !note.isEmpty {
                MarkdownText(text: note, size: 12.5, color: Theme.textFaint)
            }
        }
    }

    private func grid(_ layout: RichTableLayout, _ rows: [UiTableRow]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                if layout.gutter { Color.clear.frame(width: RichTableLayout.gutterWidth) }
                ForEach(Array(props.columns.enumerated()), id: \.offset) { i, col in
                    Text(col.label ?? col.key)
                        .font(Theme.font(11.5, .medium)).foregroundStyle(Theme.textFaint).lineLimit(1)
                        .frame(width: layout.widths[i], alignment: layout.alignment(col))
                        .padding(.horizontal, RichTableLayout.pad)
                }
                Spacer(minLength: 0)
            }
            .padding(.vertical, 7)
            .background(Theme.ink1)
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                Rectangle().fill(Theme.lineFaint).frame(height: 1)
                RichTableRowView(columns: props.columns, row: row, layout: layout)
            }
        }
    }
}

/// Column widths and alignment, measured from the header and every cell.
struct RichTableLayout {
    static let pad: CGFloat = 10
    static let gutterWidth: CGFloat = 22
    static let maxColumn: CGFloat = 280
    var widths: [CGFloat]
    var gutter: Bool

    /// `extraRows`: rows of another table with the same columns, measured too so both tables share widths.
    init(_ props: UiTableProps, extraRows: [UiTableRow] = []) {
        let all = props.rows + extraRows
        gutter = all.contains { $0.mark != nil && $0.mark != .unknown }
        widths = props.columns.map { col in
            var w = RichMeasure.width(col.label ?? col.key, size: 11.5, weight: .medium)
            for row in all {
                w = max(w, Self.width(row.cells[col.key] ?? .null, kind: col.kind ?? .text))
            }
            return min(Self.maxColumn, max(18, w))
        }
    }

    func alignment(_ col: UiTableColumn) -> SwiftUI.Alignment {
        switch col.align {
        case .trailing?: return .trailing
        case .leading?: return .leading
        case nil: return col.kind == .number ? .trailing : .leading
        }
    }

    /// The natural width of one cell's content.
    static func width(_ cell: UiCell, kind: UiColumnKind) -> CGFloat {
        if case .null = cell { return 12 }
        switch kind {
        case .bool: return RichCell.bool(cell) != nil ? 14 : RichMeasure.width(cell.text, size: 13)
        case .tags: return tagsWidth(cell)
        case .id: return RichMeasure.width(RichCell.middleTruncated(cell.text), size: 12, mono: true) + 4
        case .mono, .number, .date: return RichMeasure.width(cell.text, size: 12, mono: true)
        case .status: return 13 + RichMeasure.width(cell.text, size: 13)
        case .text:
            if case .tags = cell { return tagsWidth(cell) }
            if case .bool = cell { return 14 }
            return RichMeasure.width(cell.text, size: 13)
        }
    }

    private static func tagsWidth(_ cell: UiCell) -> CGFloat {
        guard let tags = RichCell.tags(cell) else { return RichMeasure.width(cell.text, size: 13) }
        if tags.isEmpty { return 12 }
        return tags.map { RichMeasure.width($0, size: 11.5, weight: .medium) + 14 }.reduce(0, +) + CGFloat(tags.count - 1) * 4
    }
}

private struct RichTableRowView: View {
    var columns: [UiTableColumn]
    var row: UiTableRow
    var layout: RichTableLayout

    var body: some View {
        let mark = row.mark == .unknown ? nil : row.mark
        HStack(alignment: .center, spacing: 0) {
            if layout.gutter {
                Text(glyph(mark))
                    .font(Theme.mono(12, .bold)).foregroundStyle(color(mark))
                    .frame(width: RichTableLayout.gutterWidth)
                    .accessibilityLabel(mark?.rawValue ?? "")
            }
            ForEach(Array(columns.enumerated()), id: \.offset) { i, col in
                let changed = mark == .changed && row.changed.contains(col.key)
                RichCellView(cell: row.cells[col.key] ?? .null, kind: col.kind ?? .text, struck: mark == .removed)
                    .frame(width: layout.widths[i], alignment: layout.alignment(col))
                    .padding(.horizontal, RichTableLayout.pad)
                    .padding(.vertical, 5)
                    .background(changed ? RoundedRectangle(cornerRadius: 4).fill(Theme.warning.opacity(0.16)).padding(.horizontal, 3) : nil)
                    .overlay(alignment: .bottom) {
                        // A second cue besides the fill: a short underline on changed cells.
                        if changed { Rectangle().fill(Theme.warning.opacity(0.7)).frame(height: 1.5).padding(.horizontal, 8) }
                    }
                    .accessibilityHint(changed ? "changed" : "")
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
        .background(tint(mark))
    }

    private func glyph(_ m: UiRowMark?) -> String {
        switch m {
        case .added?: return "+"
        case .removed?: return "−"
        case .changed?: return "•"
        default: return " "
        }
    }

    private func color(_ m: UiRowMark?) -> Color {
        switch m {
        case .added?: return Theme.ok
        case .removed?: return Theme.destructive
        case .changed?: return Theme.warning
        default: return Theme.textFaint
        }
    }

    private func tint(_ m: UiRowMark?) -> Color {
        switch m {
        case .added?: return Theme.ok.opacity(0.08)
        case .removed?: return Theme.destructive.opacity(0.08)
        default: return .clear
        }
    }
}

/// One cell, drawn by its column kind. Also used by `KeyValue` values.
struct RichCellView: View {
    var cell: UiCell
    var kind: UiColumnKind
    var struck = false
    var size: CGFloat = 13

    var body: some View {
        content.strikethrough(struck, color: Theme.destructive.opacity(0.8))
    }

    @ViewBuilder private var content: some View {
        if case .null = cell {
            Text("—").font(Theme.font(size)).foregroundStyle(Theme.iconFaint).accessibilityLabel("empty")
        } else {
            switch kind {
            case .id: RichIdCell(value: cell.text, size: size - 1)
            case .bool:
                if let b = RichCell.bool(cell) { RichBoolMark(value: b) } else { plain(mono: false) }
            case .tags:
                if let tags = RichCell.tags(cell) { RichTagChips(tags: tags) } else { plain(mono: false) }
            case .mono, .date: plain(mono: true)
            case .number: plain(mono: true).monospacedDigit()
            case .status:
                HStack(spacing: 6) {
                    Circle().fill(RichCell.statusColor(cell.text)).frame(width: 7, height: 7)
                    Text(cell.text).font(Theme.font(size)).foregroundStyle(Theme.textStrong).lineLimit(1)
                }
            case .text:
                switch cell {
                case .tags(let t): RichTagChips(tags: t)
                case .bool(let b): RichBoolMark(value: b)
                default: plain(mono: false)
                }
            }
        }
    }

    private func plain(mono: Bool) -> some View {
        Text(cell.text)
            .font(mono ? Theme.mono(size - 1) : Theme.font(size))
            .foregroundStyle(struck ? Theme.text : Theme.textStrong)
            .lineLimit(3)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// ✓ in the ok colour or ✗ faint, with a spoken label.
struct RichBoolMark: View {
    var value: Bool
    var body: some View {
        Image(systemName: value ? "checkmark" : "xmark")
            .font(.system(size: 11, weight: .bold))
            .foregroundStyle(value ? Theme.ok : Theme.textFaint)
            .frame(width: 14)
            .accessibilityLabel(value ? "yes" : "no")
            .help(value ? "true" : "false")
    }
}

struct RichTagChips: View {
    var tags: [String]
    var body: some View {
        if tags.isEmpty {
            Text("—").font(Theme.font(13)).foregroundStyle(Theme.iconFaint).accessibilityLabel("no tags")
        } else {
            HStack(spacing: 4) {
                ForEach(Array(tags.enumerated()), id: \.offset) { _, t in
                    Text(t).font(Theme.font(11.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                        .padding(.horizontal, 7).padding(.vertical, 2)
                        .background(Capsule().fill(Theme.ink3))
                }
            }
        }
    }
}

/// A long id: monospaced, cut in the middle; a click copies the whole value and says so for a moment.
struct RichIdCell: View {
    var value: String
    var size: CGFloat = 12
    @State private var copied = false

    var body: some View {
        Button {
            RichClipboard.copy(value)
            copied = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { copied = false }
        } label: {
            HStack(spacing: 4) {
                Text(RichCell.middleTruncated(value)).font(Theme.mono(size)).foregroundStyle(Theme.textStrong).lineLimit(1)
                if copied {
                    Label("Copied", systemImage: "checkmark").labelStyle(.iconOnly)
                        .font(.system(size: 10, weight: .bold)).foregroundStyle(Theme.ok)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(value)
        .accessibilityLabel("id \(value)")
        .accessibilityHint("Copies the full id")
    }
}

// MARK: - Copy

enum RichTableCopy {
    static func markdown(_ p: UiTableProps) -> String {
        func esc(_ s: String) -> String { s.replacingOccurrences(of: "|", with: "\\|").replacingOccurrences(of: "\n", with: " ") }
        let head = "| " + p.columns.map { esc($0.label ?? $0.key) }.joined(separator: " | ") + " |"
        let sep = "| " + p.columns.map { $0.kind == .number || $0.align == .trailing ? "---:" : "---" }.joined(separator: " | ") + " |"
        let body = p.rows.map { r in "| " + p.columns.map { esc(text(r.cells[$0.key])) }.joined(separator: " | ") + " |" }
        return ([head, sep] + body).joined(separator: "\n")
    }

    static func csv(_ p: UiTableProps) -> String {
        func q(_ s: String) -> String {
            s.contains(where: { $0 == "," || $0 == "\"" || $0 == "\n" }) ? "\"" + s.replacingOccurrences(of: "\"", with: "\"\"") + "\"" : s
        }
        let head = p.columns.map { q($0.label ?? $0.key) }.joined(separator: ",")
        return ([head] + p.rows.map { r in p.columns.map { q(text(r.cells[$0.key])) }.joined(separator: ",") }).joined(separator: "\n")
    }

    static func tsv(_ p: UiTableProps) -> String {
        func clean(_ s: String) -> String { s.replacingOccurrences(of: "\t", with: " ").replacingOccurrences(of: "\n", with: " ") }
        let head = p.columns.map { clean($0.label ?? $0.key) }.joined(separator: "\t")
        return ([head] + p.rows.map { r in p.columns.map { clean(text(r.cells[$0.key])) }.joined(separator: "\t") }).joined(separator: "\n")
    }

    private static func text(_ c: UiCell?) -> String { c?.text ?? "" }
}

struct RichTableCopyItems: View {
    var props: UiTableProps
    var body: some View {
        Button("Copy as Markdown") { RichClipboard.copy(RichTableCopy.markdown(props)) }
        Button("Copy as CSV") { RichClipboard.copy(RichTableCopy.csv(props)) }
        Button("Copy as TSV") { RichClipboard.copy(RichTableCopy.tsv(props)) }
    }
}

/// "Copy ▾" with Markdown / CSV / TSV. Off screen it draws a static look-alike (`Menu` is an AppKit control).
struct RichTableCopyMenu: View {
    @Environment(\.renderingSnapshot) private var snapshot
    var props: UiTableProps

    var body: some View {
        if snapshot {
            label
        } else {
            Menu { RichTableCopyItems(props: props) } label: { label }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .help("Copy as Markdown, CSV or TSV")
        }
    }

    private var label: some View {
        HStack(spacing: 4) {
            Image(systemName: "doc.on.doc").font(.system(size: 10, weight: .medium))
            Text("Copy").font(Theme.font(11.5, .medium))
            Image(systemName: "chevron.down").font(.system(size: 7, weight: .bold))
        }
        .foregroundStyle(Theme.textFaint)
        .padding(.horizontal, 7).padding(.vertical, 3)
        .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink2))
    }
}
