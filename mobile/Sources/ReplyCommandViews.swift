import SwiftUI
import UIKit

/// An agent reply's markdown with its shell commands set apart as command blocks (`ReplyCommands`, shared with the Mac),
/// in reading order. A reply with no command goes straight to `MarkdownText`.
struct ReplyText: View {
    let text: String

    var body: some View {
        let parts = Self.parts(text)
        if parts.count == 1, case .text(let t) = parts[0] {
            MarkdownText(text: t)
        } else {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
                    switch part {
                    case .text(let t): MarkdownText(text: t.trimmingCharacters(in: .newlines))
                    case .command(let c): ReplyCommandBlock(command: c)
                    }
                }
            }
        }
    }

    @MainActor private static var cache: [String: [ReplyPart]] = [:]

    @MainActor static func parts(_ text: String) -> [ReplyPart] {
        guard ReplyCommands.mightContainCommand(text) else { return [.text(text)] }
        if let hit = cache[text] { return hit }
        let out = ReplyCommands.split(text)
        if cache.count > 2000 { cache.removeAll() }
        cache[text] = out
        return out
    }
}

/// One command in a reply, formatted like the Mac's: a row per top-level `&&` `||` `;` `|`, syntax colours
/// (`ShellPalette`), and a copy button that is always there and copies the exact original.
struct ReplyCommandBlock: View {
    let command: String
    @Environment(\.colorScheme) private var scheme
    @State private var expanded = false
    @State private var copied = false

    private static let collapsedRows = ReplyCommands.collapsedRows
    private static let nbsp = "\u{00A0}"

    var body: some View {
        let parsed = ShellCommandCache.parse(command)
        // Only a block with the toggle may be clipped (`ReplyCommands.collapses`); any other is drawn whole.
        let collapses = ReplyCommands.collapses(command, parsed: parsed)
        let open = expanded || !collapses
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 8) {
                content(parsed, open: open)
                Button {
                    UIPasteboard.general.string = command
                    withAnimation(Motion.quick) { copied = true }
                    Task { try? await Task.sleep(for: .seconds(1.2)); withAnimation(Motion.quick) { copied = false } }
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc").font(Theme.text(.caption2))
                        .foregroundStyle(copied ? Theme.done : Theme.text3)
                        .frame(width: 32, height: 32).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copied ? "Copied" : "Copy command")
            }
            if collapses {
                Button(expanded ? "Show less" : "Show all") { withAnimation(Motion.standard) { expanded.toggle() } }
                    .buttonStyle(.plain).font(Theme.text(.caption)).foregroundStyle(Theme.text3)
            }
        }
        .padding(.leading, 12).padding(.trailing, 4).padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .contextMenu { Button("Copy command", systemImage: "doc.on.doc") { UIPasteboard.general.string = command } }
    }

    @ViewBuilder private func content(_ parsed: ShellCommand, open: Bool) -> some View {
        let dark = scheme == .dark
        if parsed.isPlain {
            Text("$" + Self.nbsp + command)
                .font(.caption.monospaced()).foregroundStyle(Theme.text)
                .lineLimit(open ? nil : 4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 4)
        } else {
            let shown = open ? parsed.rows : Array(parsed.rows.prefix(Self.collapsedRows))
            VStack(alignment: .leading, spacing: 2) {
                ForEach(Array(shown.enumerated()), id: \.offset) { index, row in
                    HStack(alignment: .firstTextBaseline, spacing: 0) {
                        Text(Self.gutter(row, first: index == 0 && !row.continuation, dark: dark)).font(.caption.monospaced()).fixedSize()
                        Text(Self.text(row, dark: dark))
                            .font(.caption.monospaced())
                            .lineLimit(open ? nil : 3)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                if shown.count < parsed.rows.count {
                    Text("… \(parsed.rows.count - shown.count) more").font(.caption2.monospaced()).foregroundStyle(Theme.text3)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 4)
        }
    }

    static func gutter(_ row: ShellRow, first: Bool, dark: Bool) -> AttributedString {
        if first {
            var a = AttributedString("$" + nbsp)
            a.foregroundColor = Color(rgb: ShellPalette.promptHex(dark: dark))
            return a
        }
        var a = AttributedString(String(repeating: nbsp, count: 2))
        let op = row.op?.text ?? ""
        var o = AttributedString(op)
        o.foregroundColor = Color(rgb: ShellPalette.hex(.op, dark: dark))
        a.append(o)
        a.append(AttributedString(String(repeating: nbsp, count: max(1, 3 - op.count))))
        return a
    }

    static func text(_ row: ShellRow, dark: Bool) -> AttributedString {
        var a = AttributedString()
        for t in row.tokens {
            var s = AttributedString(t.text)
            s.foregroundColor = Color(rgb: ShellPalette.hex(t.kind, dark: dark))
            a.append(s)
        }
        return a
    }
}
