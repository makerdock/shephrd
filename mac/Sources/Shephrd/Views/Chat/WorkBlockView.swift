import SwiftUI

/// Opens every work block (the `--render-chat` expanded render).
private struct ExpandAllWorkKey: EnvironmentKey { static let defaultValue = false }

/// True inside `ImageRenderer` renders, where AppKit-backed controls (TextField) can't draw.
private struct RenderingSnapshotKey: EnvironmentKey { static let defaultValue = false }

extension EnvironmentValues {
    var renderingSnapshot: Bool {
        get { self[RenderingSnapshotKey.self] }
        set { self[RenderingSnapshotKey.self] = newValue }
    }

    var expandAllWork: Bool {
        get { self[ExpandAllWorkKey.self] }
        set { self[ExpandAllWorkKey.self] = newValue }
    }
}

/// "Worked for 2m 14s · 9 steps", folding a run of tool calls. Opens to one row per call.
struct WorkBlockView: View {
    @Environment(\.expandAllWork) private var expandAll
    var block: WorkBlock
    /// The agent is still in this block: spinner and "Working…".
    var live: Bool
    var defaultOpen: Bool
    /// Your own open or closed, over `defaultOpen` (FoldChoice.swift).
    var fold = FoldChoice()
    @State private var hover = false

    private var open: Bool { expandAll || fold.isOpen(block.id, default: defaultOpen) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Aqua redesign: the mocks' quiet meta row ("worked for 4s ›"): one line of muted 12 pt text, ink on hover,
            // the chevron turning as it opens. The hammer glyph is gone; the spinner stays while it works.
            Button { chatAnimate { fold.set(block.id, open: !open) } } label: {
                HStack(spacing: 6) {
                    if live || block.pending {
                        Spinner(size: 10, color: Theme.text)
                    }
                    Text(summary).font(Theme.font(12)).foregroundStyle(hover ? Theme.textStrong : Theme.text)
                    if block.errors > 0 {
                        Text("· \(Fmt.plural(block.errors, "error"))").font(Theme.font(12)).foregroundStyle(Theme.destructive)
                    }
                    FoldChevron(open: open, size: 8, color: hover ? Theme.textStrong : Theme.text)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { hover = $0 }
            .motion(Motion.quick, value: hover)
            .accessibilityLabel(summary)
            .accessibilityHint(open ? "Hides the steps" : "Shows the steps")

            if open {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(block.steps.enumerated()), id: \.offset) { i, step in
                        ToolStepView(step: step, foldId: "\(block.id)/\(i)")
                    }
                }
                .padding(.leading, 12)
                .padding(.top, 10)
                .motionTransition(Motion.item)
                // A step arriving grows the block: that is never animated, so a bottom-pinned chat doesn't chase it.
                .transaction(value: block.steps.count) { $0.animation = nil }
            }
        }
        .frame(maxWidth: 680, alignment: .leading)
    }

    private var summary: String {
        let steps = Fmt.plural(block.steps.count, "step")
        if live { return "Working… · \(steps)" }
        let secs = (block.end - block.start) / 1000
        return secs >= 1 ? "Worked for \(Fmt.span(secs)) · \(steps)" : steps
    }
}

/// One tool call, drawn by `detail.kind` (ovis's work-block rows).
struct ToolStepView: View {
    var step: ToolCall
    /// Names its folds in the chat's `ChatFolds`: the block and the step's place in it.
    var foldId: String? = nil
    @Environment(\.colorScheme) private var scheme
    var more = FoldChoice()

    private var moreId: String? { foldId.map { $0 + "/more" } }
    private var showMore: Bool { more.isOpen(moreId) }

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            stateMark.frame(width: 12).padding(.top, 3)
            VStack(alignment: .leading, spacing: 6) {
                content
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder private var stateMark: some View {
        switch step.state {
        case .pending: Spinner(size: 10, color: Theme.text)
        case .error: Image(systemName: "xmark.circle.fill").font(.system(size: 10)).foregroundStyle(Theme.destructive)
        default: Circle().fill(Theme.iconFaint).frame(width: 5, height: 5).frame(width: 12, height: 10)
        }
    }

    @ViewBuilder private var content: some View {
        switch step.detail {
        case .shell(let command, let description, let output):
            if let description, !description.isEmpty { label(description) }
            VStack(alignment: .leading, spacing: 0) {
                ShellCommandView(command: command, expanded: showMore)
                    .equatable()
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let output, !output.isEmpty {
                    Rectangle().fill(Theme.lineFaint).frame(height: 1)
                    Fold(title: "Output · \(Fmt.plural(output.split(separator: "\n", omittingEmptySubsequences: false).count, "line"))", id: foldId) {
                        Text(output).font(Theme.mono(11)).foregroundStyle(step.state == .error ? Theme.destructive.opacity(0.9) : Theme.text)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.horizontal, 10).padding(.vertical, 7)
                }
            }
            // Aqua redesign: a code well is the sidebar's ground (`Theme.canvas`, light and dark) with a hairline, radius 12.
            .background(RoundedRectangle(cornerRadius: 12).fill(Theme.canvas))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.line))
            .onTapGesture(count: 2) { chatAnimate(Motion.quick) { more.set(moreId, open: !showMore) } }
        case .edit(let file, let before, let after):
            HStack(spacing: 6) { label("Edited"); FileLink(path: file) }
            DiffView(before: before, after: after, id: foldId)
        case .write(let file, let lines):
            HStack(spacing: 6) { label(lines.map { "Wrote \(Fmt.plural($0, "line")) to" } ?? "Wrote"); FileLink(path: file) }
        case .read(let file, let line):
            HStack(spacing: 6) { label("Read"); FileLink(path: file, line: line) }
        case .search(let pattern, let path):
            HStack(spacing: 6) {
                label("Searched")
                Text(pattern).font(Theme.mono(12)).foregroundStyle(Theme.textStrong).lineLimit(1)
                if let path { label("in"); FileLink(path: path) }
            }
        case .todos(let todos):
            label("Updated todos")
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(todos.enumerated()), id: \.offset) { _, t in
                    HStack(alignment: .top, spacing: 8) {
                        todoGlyph(t.status).padding(.top, 2)
                        Text(t.content).font(Theme.font(12.5))
                            .foregroundStyle(t.status == "completed" ? Theme.textFaint : Theme.textStrong)
                            .strikethrough(t.status == "completed", color: Theme.textFaint)
                    }
                }
            }
        case .agent(let description, let prompt, let subagent):
            HStack(spacing: 6) {
                Image(systemName: "person.2").font(.system(size: 10)).foregroundStyle(Theme.icon)
                Text(subagent ?? "Subagent").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong)
                Text(description).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(1)
            }
            if let prompt, !prompt.isEmpty {
                Fold(title: "Prompt", id: foldId) {
                    Text(prompt).font(Theme.font(12)).foregroundStyle(Theme.text).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        case .web(let url, let query):
            HStack(spacing: 6) {
                Image(systemName: "globe").font(.system(size: 10)).foregroundStyle(Theme.icon)
                if let url, let u = URL(string: url) {
                    Text(AttributedString(url, attributes: AttributeContainer().link(u))).font(Theme.font(12.5)).tint(Theme.accent).lineLimit(1)
                } else {
                    Text(query ?? step.hint ?? "web").font(Theme.font(12.5)).foregroundStyle(Theme.textStrong).lineLimit(1)
                }
            }
        case .mcp(let server, let tool, let input) where server == "shephrd":
            // The Workspace agent's housekeeping (list_sessions, recall, update_request): small muted rows.
            HStack(spacing: 6) {
                Image(systemName: tool == "recall" ? "clock.arrow.circlepath" : "list.bullet").font(.system(size: 9.5)).foregroundStyle(Theme.textFaint)
                Text(Self.shephrdLabel(tool, input)).font(Theme.font(12)).foregroundStyle(Theme.textFaint).lineLimit(1)
            }
        case .mcp(let server, let tool, let input):
            HStack(spacing: 6) {
                Image(systemName: "puzzlepiece.extension").font(.system(size: 10)).foregroundStyle(Theme.icon)
                Text("\(server) · \(tool)").font(Theme.mono(12)).foregroundStyle(Theme.textStrong).lineLimit(1)
            }
            if let input, !input.isEmpty {
                Fold(title: "Input", id: foldId) {
                    Text(input).font(Theme.mono(11)).foregroundStyle(Theme.text).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        case .unknown, .none:
            HStack(spacing: 6) {
                Text(step.name).font(Theme.mono(12, .medium)).foregroundStyle(Theme.text)
                if let hint = step.hint, !hint.isEmpty {
                    Text(hint).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).lineLimit(1)
                }
            }
        }
    }

    static func shephrdLabel(_ tool: String, _ input: String?) -> String {
        let obj = input.flatMap { $0.data(using: .utf8) }.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        switch tool {
        case "list_sessions": return "Listed sessions"
        case "recall": return "Recalled “\(obj["query"] as? String ?? "")”"
        case "update_request": return "Marked request \(obj["requestId"] as? String ?? "") \(obj["status"] as? String ?? "")"
        default: return tool.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    private func label(_ s: String) -> some View {
        Text(s).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(2)
    }

    @ViewBuilder private func todoGlyph(_ status: String) -> some View {
        switch status {
        case "completed": Image(systemName: "checkmark.circle.fill").font(.system(size: 11)).foregroundStyle(Theme.ok)
        case "in_progress": Image(systemName: "circle.lefthalf.filled").font(.system(size: 11)).foregroundStyle(Theme.textStrong)
        default: Image(systemName: "circle").font(.system(size: 11)).foregroundStyle(Theme.textFaint)
        }
    }
}

/// A small disclosure: "▸ Output · 12 lines".
struct Fold<Content: View>: View {
    var title: String
    /// Its name in the chat's `ChatFolds`; nil keeps its state in the view.
    var id: String? = nil
    var fold = FoldChoice()
    @ViewBuilder var content: Content
    @Environment(\.expandAllWork) private var expandAll

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { chatAnimate { fold.set(id, open: !fold.isOpen(id)) } } label: {
                HStack(spacing: 5) {
                    FoldChevron(open: isOpen, size: 7.5)
                    Text(title).font(Theme.font(11.5))
                }
                .foregroundStyle(Theme.text)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if isOpen { content.motionTransition(Motion.item) }
        }
    }

    /// The expanded render opens folds too, except long outputs stay shut so the image stays readable.
    private var isOpen: Bool { fold.isOpen(id) || (expandAll && !title.hasPrefix("Output")) }
}

// MARK: - Diff

/// Before → after as red/green lines (LCS line diff), trimmed to the changed region with 2 lines of context.
struct DiffView: View {
    var before: String
    var after: String
    var id: String? = nil
    var fold = FoldChoice()

    var body: some View {
        let showAll = fold.isOpen(id)
        let lines = LineDiff.diff(before, after)
        let shown = showAll ? lines : Array(lines.prefix(40))
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(shown.enumerated()), id: \.offset) { _, l in
                HStack(alignment: .top, spacing: 6) {
                    Text(l.op == .add ? "+" : (l.op == .remove ? "−" : " ")).frame(width: 10)
                    Text(l.text.isEmpty ? " " : l.text).frame(maxWidth: .infinity, alignment: .leading)
                }
                .font(Theme.mono(11))
                // The status colours, which have a light and a dark value (they were two fixed pastel hexes for dark).
                .foregroundStyle(l.op == .add ? Theme.ok : (l.op == .remove ? Theme.destructive : Theme.text))
                .padding(.horizontal, 8).padding(.vertical, 1)
                .background(l.op == .add ? Theme.ok.opacity(0.10) : (l.op == .remove ? Theme.destructive.opacity(0.10) : .clear))
            }
            if lines.count > shown.count {
                Button("Show all \(lines.count) lines") { chatAnimate { fold.set(id, open: true) } }
                    .buttonStyle(.plain).font(Theme.font(11.5, .medium)).foregroundStyle(Theme.accent)
                    .padding(8)
            }
        }
        .padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: 12).fill(Theme.canvas))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.line))
        .clipShape(RoundedRectangle(cornerRadius: 12))
    }
}

enum LineDiff {
    enum Op { case same, add, remove }
    struct Line: Hashable { var op: Op; var text: String }

    /// Longest-common-subsequence diff over lines. Large inputs (over ~250k cell table) fall back to remove-all/add-all.
    static func diff(_ a: String, _ b: String, context: Int = 2) -> [Line] {
        let x = a.components(separatedBy: "\n"), y = b.components(separatedBy: "\n")
        let n = x.count, m = y.count
        var out: [Line] = []
        if n * m > 250_000 {
            out = x.map { Line(op: .remove, text: $0) } + y.map { Line(op: .add, text: $0) }
            return out
        }
        var t = Array(repeating: Array(repeating: 0, count: m + 1), count: n + 1)
        for i in stride(from: n - 1, through: 0, by: -1) {
            for j in stride(from: m - 1, through: 0, by: -1) {
                t[i][j] = x[i] == y[j] ? t[i + 1][j + 1] + 1 : max(t[i + 1][j], t[i][j + 1])
            }
        }
        var i = 0, j = 0
        while i < n && j < m {
            if x[i] == y[j] { out.append(Line(op: .same, text: x[i])); i += 1; j += 1 }
            else if t[i + 1][j] >= t[i][j + 1] { out.append(Line(op: .remove, text: x[i])); i += 1 }
            else { out.append(Line(op: .add, text: y[j])); j += 1 }
        }
        while i < n { out.append(Line(op: .remove, text: x[i])); i += 1 }
        while j < m { out.append(Line(op: .add, text: y[j])); j += 1 }
        // Keep only changes plus `context` lines around them.
        let changed = out.indices.filter { out[$0].op != .same }
        guard !changed.isEmpty else { return [] }
        let keep = Set(changed.flatMap { max(0, $0 - context)...min(out.count - 1, $0 + context) })
        return out.indices.filter(keep.contains).map { out[$0] }
    }
}
