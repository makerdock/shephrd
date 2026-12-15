import SwiftUI

// The smaller catalog renderers: KeyValue, Stat, StatusList, Callout, Card, Row, Code, PRRef, SessionRef, and the
// faint monospace fallback for a node type this build doesn't know.

// MARK: - KeyValue

struct RichKeyValueView: View {
    var props: UiKeyValueProps

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let t = props.title, !t.isEmpty { RichHeader(title: t) }
            RichKeyValueList(items: props.items)
                .padding(.horizontal, 14).padding(.vertical, 10)
                .richBox()
        }
    }
}

/// Key on the left (one measured width for all), value on the right, drawn by its kind; a tone adds a dot.
struct RichKeyValueList: View {
    var items: [UiKeyValueItem]

    var body: some View {
        let keyWidth = min(200, items.map { RichMeasure.width($0.key, size: 12.5) }.max() ?? 60)
        VStack(alignment: .leading, spacing: 7) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                HStack(alignment: .firstTextBaseline, spacing: 14) {
                    Text(item.key).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                        .frame(width: keyWidth, alignment: .leading)
                    HStack(spacing: 6) {
                        if let tone = item.tone, tone != .neutral, item.kind != .status {
                            Circle().fill(tone.color).frame(width: 7, height: 7).accessibilityLabel(tone.label)
                        }
                        RichCellView(cell: item.value ?? .null, kind: item.kind ?? .text)
                    }
                    Spacer(minLength: 0)
                }
            }
        }
    }
}

// MARK: - Stat

struct RichStatView: View {
    var props: UiStatProps

    var body: some View {
        let tone = props.tone ?? .neutral
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                if tone != .neutral { Circle().fill(tone.color).frame(width: 6, height: 6).accessibilityLabel(tone.label) }
                Text(props.label).font(Theme.font(12, .medium)).foregroundStyle(Theme.text).lineLimit(2)
            }
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Text(props.value.text).font(Theme.font(26, .semibold)).monospacedDigit()
                    .foregroundStyle(tone == .neutral ? Theme.textStrong : tone.color)
                if let unit = props.unit, !unit.isEmpty {
                    Text(unit).font(Theme.font(13, .medium)).foregroundStyle(Theme.text)
                }
                if let delta = props.delta, !delta.isEmpty {
                    Text(delta).font(Theme.font(12, .semibold)).monospacedDigit().foregroundStyle(deltaColor(delta))
                        .padding(.leading, 2)
                }
            }
            if let detail = props.detail, !detail.isEmpty {
                Text(detail).font(Theme.font(12)).foregroundStyle(Theme.textFaint).lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .frame(minWidth: 150, maxWidth: 280, alignment: .leading)
        .richBox()
        .accessibilityElement(children: .combine)
    }

    private func deltaColor(_ d: String) -> Color {
        if d.hasPrefix("+") || d.hasPrefix("↑") { return Theme.ok }
        if d.hasPrefix("-") || d.hasPrefix("−") || d.hasPrefix("↓") { return Theme.destructive }
        return Theme.text
    }
}

// MARK: - StatusList

enum RichStatusStyle {
    static func color(_ s: UiStatus) -> Color {
        switch s {
        case .done: return Theme.ok
        case .todo, .skipped: return Theme.textFaint
        case .running, .info: return Theme.textStrong
        case .pending, .unconfirmed, .warning: return Theme.warning
        case .error: return Theme.destructive
        }
    }

    static func symbol(_ s: UiStatus) -> String {
        switch s {
        case .done: return "checkmark.circle.fill"
        case .todo: return "circle"
        case .running: return "circle.dotted"
        case .pending: return "clock"
        case .unconfirmed: return "circle.lefthalf.filled"
        case .warning: return "exclamationmark.triangle.fill"
        case .error: return "xmark.octagon.fill"
        case .info: return "info.circle.fill"
        case .skipped: return "minus.circle"
        }
    }

    static func word(_ s: UiStatus) -> String {
        switch s {
        case .done: return "Done"
        case .todo: return "To do"
        case .running: return "Running"
        case .pending: return "Pending"
        case .unconfirmed: return "Unconfirmed"
        case .warning: return "Warning"
        case .error: return "Error"
        case .info: return "Info"
        case .skipped: return "Skipped"
        }
    }

    /// Statuses that also get a word tag, so the state never rests on colour alone.
    static func tagged(_ s: UiStatus) -> Bool { [.pending, .unconfirmed, .warning, .error, .skipped].contains(s) }
}

struct RichStatusListView: View {
    var props: UiStatusListProps

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let t = props.title, !t.isEmpty { RichHeader(title: t) }
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(props.items.enumerated()), id: \.offset) { _, item in
                    RichStatusRow(item: item)
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .richBox()
        }
    }
}

private struct RichStatusRow: View {
    var item: UiStatusItem

    var body: some View {
        let s = item.status
        let color = RichStatusStyle.color(s)
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Group {
                if s == .running {
                    Spinner(size: 12, color: color)
                } else {
                    Image(systemName: RichStatusStyle.symbol(s)).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(color)
                }
            }
            .frame(width: 16)
            .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4.5 }
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(item.text).font(Theme.font(13.5))
                        .foregroundStyle(s == .skipped ? Theme.textFaint : Theme.textStrong)
                        .strikethrough(s == .skipped, color: Theme.textFaint)
                        .fixedSize(horizontal: false, vertical: true)
                    if RichStatusStyle.tagged(s) {
                        Text(RichStatusStyle.word(s)).font(Theme.font(10.5, .semibold)).foregroundStyle(color)
                            .padding(.horizontal, 6).padding(.vertical, 1.5)
                            .background(Capsule().fill(color.opacity(0.14)))
                            .fixedSize()
                    }
                }
                if let d = item.detail, !d.isEmpty {
                    Text(d).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(RichStatusStyle.word(s)): \(item.text)")
    }
}

// MARK: - Callout

struct RichCalloutView: View {
    var props: UiCalloutProps

    var body: some View {
        let tone = props.tone
        HStack(alignment: .top, spacing: 0) {
            Rectangle().fill(tone.color).frame(width: 3)
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: tone.symbol).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(tone.color)
                    .accessibilityLabel(tone.label)
                VStack(alignment: .leading, spacing: 4) {
                    if let t = props.title, !t.isEmpty {
                        Text(t).font(Theme.font(13.5, .semibold)).foregroundStyle(Theme.textStrong)
                    }
                    MarkdownText(text: props.text, size: 13.5, color: props.title == nil ? Theme.textStrong : Theme.text)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
        }
        .fixedSize(horizontal: false, vertical: true)
        .background(tone.color.opacity(tone == .neutral ? 0.06 : 0.09))
        .clipShape(RoundedRectangle(cornerRadius: Theme.radiusMd))
    }
}

// MARK: - Card and Row

struct RichCardView: View {
    var props: UiCardProps
    var children: [UiNode]
    var depth: Int

    var body: some View {
        let tone = props.tone ?? .neutral
        VStack(alignment: .leading, spacing: 12) {
            if props.title != nil || props.subtitle != nil {
                HStack(alignment: .top, spacing: 8) {
                    if tone != .neutral {
                        Circle().fill(tone.color).frame(width: 7, height: 7).padding(.top, 5).accessibilityLabel(tone.label)
                    }
                    RichHeader(title: props.title, subtitle: props.subtitle)
                }
            }
            ForEach(Array(children.enumerated()), id: \.offset) { _, child in
                RichNodeView(node: child, depth: depth + 1)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .richBox(fill: Theme.page, stroke: tone == .neutral ? Theme.line : tone.color.opacity(0.45))
    }
}

/// Children side by side, wrapping onto new lines (a few `Stat`s, chips).
struct RichRowView: View {
    var children: [UiNode]
    var depth: Int

    var body: some View {
        FlowRow(spacing: 10) {
            ForEach(Array(children.enumerated()), id: \.offset) { _, child in
                RichNodeView(node: child, depth: depth + 1)
            }
        }
    }
}

// MARK: - Code

struct RichCodeView: View {
    var props: UiCodeProps
    var foldAfter = 24
    @State private var showAll = false

    var body: some View {
        let lines = props.code.components(separatedBy: "\n").reversedTrimmingEmpty()
        let folded = !showAll && lines.count > foldAfter
        let shown = folded ? Array(lines.prefix(foldAfter - 4)) : lines
        let diff = props.language?.lowercased() == "diff"
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                if let path = props.path, !path.isEmpty {
                    FileLink(path: path, size: 11.5)
                } else if let title = props.title, !title.isEmpty {
                    Text(title).font(Theme.font(12, .medium)).foregroundStyle(Theme.text).lineLimit(1)
                }
                if let lang = props.language, !lang.isEmpty {
                    Text(lang).font(Theme.mono(10.5)).foregroundStyle(Theme.textFaint)
                }
                if diff { diffStat(lines) }
                Spacer(minLength: 8)
                RichCopyButton { props.code }
            }
            .padding(.horizontal, 12).padding(.vertical, 7)
            Rectangle().fill(Theme.lineFaint).frame(height: 1)
            // Lines that fit span the box (so diff tints reach the edge); longer code scrolls.
            ViewThatFits(in: .horizontal) {
                codeLines(shown, diff: diff).frame(maxWidth: .infinity, alignment: .leading)
                RichHScroll { codeLines(shown, diff: diff) }
            }
            if folded {
                Rectangle().fill(Theme.lineFaint).frame(height: 1)
                Button("Show all \(lines.count) lines") { chatAnimate { showAll = true } }
                    .buttonStyle(.plain).font(Theme.font(12, .medium)).foregroundStyle(Theme.accent)
                    .padding(.horizontal, 12).padding(.vertical, 8)
            }
        }
        .richBox(fill: Theme.canvas)
    }

    private func codeLines(_ lines: [String], diff: Bool) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in codeLine(line, diff: diff) }
        }
        .padding(.vertical, 8)
    }

    /// One Text per line, so selection and wrapping behave per line.
    private func codeLine(_ line: String, diff: Bool) -> some View {
        let kind: Character? = diff ? Self.diffKind(line) : nil
        return Text(line.isEmpty ? " " : line)
            .font(Theme.mono(12))
            // The status colours, which have a light and a dark value (they were two pastel hexes for dark only).
            .foregroundStyle(kind == "+" ? Theme.ok : kind == "-" ? Theme.destructive : kind == "@" ? Theme.textFaint : Theme.textStrong)
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 12).padding(.vertical, 1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(kind == "+" ? Theme.ok.opacity(0.10) : kind == "-" ? Theme.destructive.opacity(0.10) : .clear)
    }

    /// `+` / `-` for changed lines (not the `+++` / `---` file headers), `@` for hunk headers and file headers.
    static func diffKind(_ line: String) -> Character? {
        if line.hasPrefix("@@") || line.hasPrefix("+++") || line.hasPrefix("---") || line.hasPrefix("diff ") || line.hasPrefix("index ") { return "@" }
        if line.hasPrefix("+") { return "+" }
        if line.hasPrefix("-") { return "-" }
        return nil
    }

    private func diffStat(_ lines: [String]) -> some View {
        let add = lines.filter { Self.diffKind($0) == "+" }.count
        let del = lines.filter { Self.diffKind($0) == "-" }.count
        return RichDiffStat(additions: add, deletions: del)
    }
}

private extension Array where Element == String {
    /// Drops trailing empty lines (a code string usually ends with "\n").
    func reversedTrimmingEmpty() -> [String] {
        var out = self
        while out.count > 1, out.last?.trimmingCharacters(in: .whitespaces).isEmpty == true { out.removeLast() }
        return out
    }
}

/// `+12 −3`, with k / m suffixes past a thousand.
struct RichDiffStat: View {
    var additions: Int?
    var deletions: Int?

    var body: some View {
        HStack(spacing: 5) {
            if let a = additions { Text("+\(Self.short(a))").foregroundStyle(Theme.ok) }
            if let d = deletions { Text("−\(Self.short(d))").foregroundStyle(Theme.destructive) }
        }
        .font(Theme.mono(11.5, .medium))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(additions ?? 0) additions, \(deletions ?? 0) deletions")
    }

    static func short(_ n: Int) -> String {
        if n >= 1_000_000 { return String(format: "%.1fm", Double(n) / 1_000_000).replacingOccurrences(of: ".0m", with: "m") }
        if n >= 1_000 { return String(format: "%.1fk", Double(n) / 1_000).replacingOccurrences(of: ".0k", with: "k") }
        return "\(n)"
    }
}

// MARK: - PRRef / SessionRef

/// The app's `PRChip` look, with the state and a compact diff stat from the props.
struct RichPRRefView: View {
    var props: UiPRRefProps
    @Environment(AppStore.self) private var store

    private var number: Int? { props.url.split(separator: "/").last.flatMap { Int($0) } }
    private var repo: String? {
        let parts = props.url.split(separator: "/")
        guard let i = parts.firstIndex(where: { $0.contains("github.com") }), parts.count > i + 2 else { return nil }
        return "\(parts[i + 1])/\(parts[i + 2])"
    }

    var body: some View {
        Button { store.showPR(url: props.url, workspaceId: nil, orchestratorId: nil) } label: {
            HStack(spacing: 10) {
                Image(systemName: props.state == .merged ? "arrow.triangle.merge" : "arrow.triangle.pull")
                    .font(.system(size: 11)).foregroundStyle(stateColor)
                Text(props.title ?? repo ?? "Pull request").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                Spacer(minLength: 12)
                if props.additions != nil || props.deletions != nil {
                    RichDiffStat(additions: props.additions, deletions: props.deletions)
                }
                if let number {
                    Text(verbatim: "#\(number)").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                }
                if let state = props.state, state != .unknown {
                    Text(state.rawValue).font(Theme.font(11, .semibold)).foregroundStyle(stateColor)
                        .padding(.horizontal, 6).padding(.vertical, 1.5)
                        .background(Capsule().fill(stateColor.opacity(0.14)))
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 11)
            .frame(maxWidth: 620)
            .background(RoundedRectangle(cornerRadius: 12).fill(Theme.canvas))
        }
        .buttonStyle(.plain)
        .contextMenu { if let u = URL(string: props.url) { Button { NSWorkspace.shared.open(u) } label: { Label("Open on GitHub", systemImage: "arrow.up.right.square") } } }
        .help(props.url)
    }

    private var stateColor: Color {
        switch props.state {
        case .open?: return Theme.ok
        case .merged?: return Theme.merged
        case .closed?: return Theme.destructive
        case .draft?, .unknown?, nil: return Theme.icon
        }
    }
}

/// The `SessionChip` look: a Session's name, branch badge and status; a click opens its tab when the app has it.
struct RichSessionRefView: View {
    @Environment(AppStore.self) private var store
    var props: UiSessionRefProps

    var body: some View {
        let target = props.tabId.flatMap { store.orchestrator($0) }
        HStack(spacing: 8) {
            BotIcon(size: 12, color: Theme.icon)
            if let o = target {
                Button { store.jump(to: o.id) } label: {
                    Text(props.name).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                }
                .buttonStyle(.plain)
                .help("Open its tab")
            } else {
                Text(props.name).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
            }
            if let branch = props.branch, !branch.isEmpty { BranchBadge(branch: branch) }
            if let status = props.status, !status.isEmpty {
                HStack(spacing: 5) {
                    Circle().fill(RichCell.statusColor(status)).frame(width: 6, height: 6)
                    Text(status).font(Theme.font(12)).foregroundStyle(Theme.text)
                }
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 7)
        .background(Capsule().fill(Theme.canvas))
        .fixedSize()
    }
}

// MARK: - Unknown

/// A node type this build doesn't know: its JSON, faint and monospaced.
struct RichUnknownView: View {
    var type: String
    var raw: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(type.isEmpty ? "Unsupported block" : "Unsupported block: \(type)")
                .font(Theme.font(11.5, .medium)).foregroundStyle(Theme.textFaint)
            Text(raw).font(Theme.mono(11.5)).foregroundStyle(Theme.textFaint).lineLimit(8)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 12).padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [3, 3])))
    }
}
