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

    private static let collapsedRows = 8

    var body: some View {
        let parsed = ShellCommandCache.parse(command)
        let total = parsed.isPlain ? command.split(separator: "\n", omittingEmptySubsequences: false).count : parsed.rows.count
        VStack(alignment: .leading, spacing: 6) {
            ShellCommandView(command: command, expanded: expanded)
                .equatable()
            if total > Self.collapsedRows || command.utf8.count > 600 {
                Button(expanded ? "Show less" : "Show all") { expanded.toggle() }
                    .buttonStyle(.plain).font(Theme.font(11)).foregroundStyle(Theme.textFaint)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink2))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).stroke(Theme.line, lineWidth: 1))
    }
}
