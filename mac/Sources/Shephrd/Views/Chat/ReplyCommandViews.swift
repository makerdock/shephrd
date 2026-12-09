import SwiftUI

/// An agent reply's markdown with its shell commands set apart as command blocks (`ReplyCommands`), in reading order.
/// A reply with no command goes straight to `MarkdownText`.
struct ReplyText: View {
    var text: String
    var workspaceId: String? = nil

    var body: some View {
        let parts = Self.parts(text)
        if parts.count == 1, case .text(let t) = parts[0] {
            MarkdownText(text: t, workspaceId: workspaceId)
        } else {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
                    switch part {
                    case .text(let t): MarkdownText(text: t.trimmingCharacters(in: .newlines), workspaceId: workspaceId)
                    case .command(let c): ReplyCommandBlock(command: c)
                    }
                }
            }
        }
    }

    /// Split once per text: a row drawn again (scrolling, a new message below) doesn't scan it again.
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

/// One command in a reply: the Bash step's formatting (`ShellCommandView`: a row per `&&` `||` `;` `|`, syntax colours,
/// hover copy giving the exact original) on a quiet panel. Long ones open with "Show all".
struct ReplyCommandBlock: View {
    var command: String
    @State private var expanded = false

    var body: some View {
        let parsed = ShellCommandCache.parse(command)
        // Only a block with the toggle may be clipped (`ReplyCommands.collapses`); any other is drawn whole.
        let collapses = ReplyCommands.collapses(command, parsed: parsed)
        VStack(alignment: .leading, spacing: 6) {
            ShellCommandView(command: command, expanded: expanded || !collapses)
                .equatable()
            if collapses {
                Button(expanded ? "Show less" : "Show all") { chatAnimate { expanded.toggle() } }
                    .buttonStyle(.plain).font(Theme.font(11.5, .medium)).foregroundStyle(Theme.text)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 11)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Aqua redesign: a code well, the sidebar's ground with a hairline, radius 12.
        .background(RoundedRectangle(cornerRadius: 12).fill(Theme.canvas))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
    }
}
