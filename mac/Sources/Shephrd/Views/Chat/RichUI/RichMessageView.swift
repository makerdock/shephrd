import SwiftUI

// An assistant message's `rich` segments, in order: markdown → `MarkdownText`; ui → one native view per catalog node
// (`RichNodeView`); invalid → the raw block as code plus a faint note; pending → a "Rendering…" skeleton while the
// block is still arriving. `MessageView` uses it instead of `MarkdownText` when `message.rich` is non-empty.

struct RichMessageView: View {
    var segments: [RichSegment]
    /// The chat lane: wide enough for most tables, which scroll beyond it.
    var maxWidth: CGFloat = 720

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(Array(segments.enumerated()), id: \.offset) { _, segment in
                RichSegmentView(segment: segment)
            }
        }
        .frame(maxWidth: maxWidth, alignment: .leading)
        .textSelection(.enabled)
    }
}

struct RichSegmentView: View {
    var segment: RichSegment

    var body: some View {
        switch segment {
        case .markdown(let text):
            let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !t.isEmpty { MarkdownText(text: t).frame(maxWidth: 620, alignment: .leading) }
        case .ui(let nodes, _):
            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(nodes.enumerated()), id: \.offset) { _, node in
                    RichNodeView(node: node, depth: 0)
                }
            }
        case .invalid(let text, let error):
            VStack(alignment: .leading, spacing: 6) {
                RichCodeView(props: UiCodeProps(code: text, language: "ui", title: nil, path: nil))
                HStack(spacing: 5) {
                    Image(systemName: "exclamationmark.circle").font(.system(size: 10.5))
                    Text(error.isEmpty ? "This block couldn't be shown as UI." : "Shown as text: \(error)")
                        .font(Theme.font(11.5)).fixedSize(horizontal: false, vertical: true)
                }
                .foregroundStyle(Theme.textFaint)
            }
        case .pending:
            RichPendingView()
        case .unknown:
            EmptyView()
        }
    }
}

/// A block that is still arriving: a dashed skeleton with a spinner.
struct RichPendingView: View {
    var body: some View {
        HStack(spacing: 8) {
            Spinner(size: 11, color: Theme.textFaint)
            Text("Rendering…").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink1.opacity(0.6)))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
        .accessibilityLabel("Rendering a block")
    }
}

/// One catalog node. `depth` stops runaway nesting (the server caps it at 6; this is a second guard).
struct RichNodeView: View {
    var node: UiNode
    var depth: Int = 0
    static let maxDepth = 8

    var body: some View {
        if depth > Self.maxDepth {
            RichUnknownView(type: "nested too deep", raw: "")
        } else {
            switch node {
            case .table(let p): RichTableView(props: p)
            case .beforeAfter(let p): RichBeforeAfterView(props: p)
            case .keyValue(let p): RichKeyValueView(props: p)
            case .stat(let p): RichStatView(props: p)
            case .statusList(let p): RichStatusListView(props: p)
            case .callout(let p): RichCalloutView(props: p)
            case .card(let p, let children): RichCardView(props: p, children: children, depth: depth)
            case .row(let children): RichRowView(children: children, depth: depth)
            case .code(let p): RichCodeView(props: p)
            case .markdown(let text): MarkdownText(text: text, size: 14).frame(maxWidth: 620, alignment: .leading)
            case .prRef(let p): RichPRRefView(props: p)
            case .sessionRef(let p): RichSessionRefView(props: p)
            case .unknown(let type, let raw): RichUnknownView(type: type, raw: raw)
            }
        }
    }
}
