import AppKit
import SwiftUI

/// Syntax colours for a shell command, per colour scheme. Hex so the contrast can be tested (`ShellSyntaxTests`):
/// every kind but comments and the prompt reads at 4.5:1 or better on the chat's page colour.
enum ShellPalette {
    static func hex(_ kind: ShellTokenKind, dark: Bool) -> UInt32 {
        if dark {
            switch kind {
            case .space, .plain: return 0xECECEE  // Theme.textStrong
            case .command: return 0x7CB7FF
            case .subcommand: return 0xB69CFF
            case .flag: return 0xF2B866
            case .string: return 0x8EDCA1
            case .op: return 0xF28BA8
            case .path: return 0x6FD6D0
            case .variable: return 0xE8E08A
            case .comment: return 0x7C7C82
            }
        }
        switch kind {
        case .space, .plain: return 0x1D1D1F
        case .command: return 0x0B57D0
        case .subcommand: return 0x6B3FD1
        case .flag: return 0xA85A00
        case .string: return 0x1B7F3B
        case .op: return 0xC2185B
        case .path: return 0x007A7A
        case .variable: return 0x7A6A00
        case .comment: return 0x7A7A80
        }
    }

    /// The `$` prompt, dimmed.
    static func promptHex(dark: Bool) -> UInt32 { dark ? 0x7C7C82 : 0x7A7A80 }

    static func color(_ kind: ShellTokenKind, dark: Bool) -> Color { Color(hex: hex(kind, dark: dark)) }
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
/// What it can't tokenize draws as one plain monospace string. Copy (button and context menu) gives the original command.
struct ShellCommandView: View, Equatable {
    var command: String
    var expanded: Bool
    @Environment(\.colorScheme) private var scheme
    @Environment(\.shellHighlighting) private var highlight
    @Environment(\.renderingSnapshot) private var rendering
    @State private var hovering = false

    static func == (a: ShellCommandView, b: ShellCommandView) -> Bool { a.command == b.command && a.expanded == b.expanded }

    private static let collapsedRows = 8
    private static let nbsp = "\u{00A0}"

    var body: some View {
        let parsed = highlight ? ShellCommandCache.parse(command) : .plain(command)
        Group {
            if parsed.isPlain { plain } else { rows(parsed) }
        }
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
                    .font(Theme.mono(10.5)).foregroundStyle(Theme.textFaint)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .topTrailing) {
            if !rendering { copyButton }
        }
        .onHover { hovering = $0 }
    }

    private var copyButton: some View {
        Group {
            Button { Self.copy(command) } label: {
                Image(systemName: "doc.on.doc").font(.system(size: 10)).foregroundStyle(Theme.icon)
                    .padding(4).background(RoundedRectangle(cornerRadius: 4).fill(Theme.raised))
            }
            .buttonStyle(.plain).help("Copy command").opacity(hovering ? 1 : 0)
        }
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
