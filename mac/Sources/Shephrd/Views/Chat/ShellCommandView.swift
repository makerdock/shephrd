import AppKit
import SwiftUI

extension ShellPalette {
    static func color(_ kind: ShellTokenKind, dark: Bool) -> Color { Color(hex: hex(kind, dark: dark)) }
}

private struct ShellHoverPreviewKey: EnvironmentKey { static let defaultValue = false }

extension EnvironmentValues {
    /// Draws the copy button as if hovered, for the snapshots (which otherwise hide it).
    var shellHoverPreview: Bool {
        get { self[ShellHoverPreviewKey.self] }
        set { self[ShellHoverPreviewKey.self] = newValue }
    }
}

private struct ShellHighlightKey: EnvironmentKey { static let defaultValue = true }

extension EnvironmentValues {
    /// False draws every command as plain monospace (the fallback path), for the before/after snapshots.
    var shellHighlighting: Bool {
        get { self[ShellHighlightKey.self] }
        set { self[ShellHighlightKey.self] = newValue }
    }
}

/// A Bash step's command: one row per top-level segment (`&&`, `||`, `;`, `|`), each continuation led by its operator,
/// tokens coloured by `ShellPalette`. Long segments wrap under their own start (each row is a gutter and a text column).
/// What it can't tokenize draws as one plain monospace string. Copy (hover button and context menu, on both paths) gives
/// the original command.
struct ShellCommandView: View, Equatable {
    var command: String
    var expanded: Bool
    @Environment(\.colorScheme) private var scheme
    @Environment(\.shellHighlighting) private var highlight
    @Environment(\.renderingSnapshot) private var rendering
    @Environment(\.shellHoverPreview) private var hoverPreview
    @State private var hovering = false
    @State private var copied = false

    static func == (a: ShellCommandView, b: ShellCommandView) -> Bool { a.command == b.command && a.expanded == b.expanded }

    private static let collapsedRows = 8
    private static let nbsp = "\u{00A0}"

    var body: some View {
        let parsed = highlight ? ShellCommandCache.parse(command) : .plain(command)
        Group {
            if parsed.isPlain { plain } else { rows(parsed) }
        }
        .overlay(alignment: .topTrailing) {
            if !rendering || hoverPreview { copyButton }
        }
        .onHover { hovering = $0 }
        .contextMenu { Button("Copy command") { Self.copy(command) } }
    }

    private var plain: some View {
        Text("$ " + command)
            .font(Theme.mono(11.5)).foregroundStyle(Theme.textStrong)
            .lineLimit(expanded ? nil : 4)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func rows(_ parsed: ShellCommand) -> some View {
        let dark = scheme == .dark
        let shown = expanded ? parsed.rows : Array(parsed.rows.prefix(Self.collapsedRows))
        return VStack(alignment: .leading, spacing: 2) {
            ForEach(Array(shown.enumerated()), id: \.offset) { index, row in
                HStack(alignment: .firstTextBaseline, spacing: 0) {
                    Text(Self.gutter(row, first: index == 0 && !row.continuation, dark: dark))
                        .font(Theme.mono(11.5)).fixedSize()
                    Text(Self.text(row, dark: dark))
                        .font(Theme.mono(11.5))
                        .lineLimit(expanded ? nil : 3)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            if shown.count < parsed.rows.count {
                Text("… \(parsed.rows.count - shown.count) more")
                    .font(Theme.mono(10.5)).foregroundStyle(Theme.text)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var copyButton: some View {
        Button {
            Self.copy(command)
            copied = true
            Task { try? await Task.sleep(for: .seconds(1.2)); copied = false }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.system(size: 10))
                .foregroundStyle(copied ? Theme.ok : Theme.icon)
                .contentTransition(.symbolEffect(.replace))
                .padding(5).background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.page))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusSm).strokeBorder(Theme.line))
        }
        .buttonStyle(.plain).help(copied ? "Copied" : "Copy command")
        .accessibilityLabel(copied ? "Copied" : "Copy command")
        .opacity(hovering || copied || hoverPreview ? 1 : 0)
        .motion(Motion.quick, value: hovering)
        .motion(Motion.quick, value: copied)
    }

    /// `$ ` for the first row; two spaces of indent and the operator padded to three columns for the rest.
    static func gutter(_ row: ShellRow, first: Bool, dark: Bool) -> AttributedString {
        if first {
            var a = AttributedString("$" + nbsp)
            a.foregroundColor = Color(hex: ShellPalette.promptHex(dark: dark))
            return a
        }
        var a = AttributedString(String(repeating: nbsp, count: 2))
        let op = row.op?.text ?? ""
        var o = AttributedString(op)
        o.foregroundColor = ShellPalette.color(.op, dark: dark)
        a.append(o)
        a.append(AttributedString(String(repeating: nbsp, count: max(1, 3 - op.count))))
        return a
    }

    static func text(_ row: ShellRow, dark: Bool) -> AttributedString {
        var a = AttributedString()
        for t in row.tokens {
            var s = AttributedString(t.text)
            s.foregroundColor = ShellPalette.color(t.kind, dark: dark)
            a.append(s)
        }
        return a
    }

    static func copy(_ command: String) {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(command, forType: .string)
    }
}
