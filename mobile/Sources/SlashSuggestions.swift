import SwiftUI

// The chat composer's `/` skill suggestions (docs/API.md "Composer skills"). The list is read when the field first shows
// a `/`, kept per Workspace and read again after `staleAfter` or once a `skills` / `capabilities` event arrives. The
// rules (when it opens, filtering, what a tap inserts) are `SlashSuggest`, shared with the Mac and tested there.

extension MobileStore {
    /// A list older than this is read again the next time the field shows a `/`.
    static let composerSkillsStaleAfter: TimeInterval = 30

    func composerSkills(for workspaceId: String) -> ComposerSkills { composerSkills[workspaceId] ?? .empty }

    /// The field has a `/query`: read the list when it was never read, is stale, or an event cleared it. A failed read
    /// keeps the last list (an older server has no route: the suggestions just never appear).
    func touchComposerSkills(_ workspaceId: String) {
        if let at = composerSkillsReadAt[workspaceId], Date().timeIntervalSince(at) <= Self.composerSkillsStaleAfter { return }
        guard let client else { return }
        composerSkillsReadAt[workspaceId] = Date()
        Task {
            guard let list = try? await client.composerSkills(workspaceId), isCurrent(client) else { return }
            if composerSkills[workspaceId] != list { composerSkills[workspaceId] = list }
        }
    }
}

/// A compact list of up to `rows` skills above the field: name, source badge and one line, each a 44 pt tap target.
struct SlashSuggestionList: View {
    let result: SlashResult
    let onPick: (SlashItem) -> Void

    var body: some View {
        VStack(spacing: 0) {
            ForEach(Array(result.items.enumerated()), id: \.element.id) { i, item in
                if i > 0 { Divider().overlay(Theme.line) }
                Button { onPick(item) } label: { row(item) }
                    .buttonStyle(.plain)
                    .accessibilityLabel(item.description.isEmpty ? item.name : "\(item.name), \(item.description)")
            }
            if result.hidden > 0 {
                Text("\(result.hidden) more · keep typing")
                    .font(.caption).foregroundStyle(Theme.text3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14).padding(.vertical, 6)
            }
        }
        .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Skill suggestions")
    }

    private func row(_ item: SlashItem) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            HStack(spacing: 8) {
                Text("/\(item.name)").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                    .lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 6)
                if case .skill(let source) = item.kind {
                    Text(source.badge).font(.caption2.weight(.medium)).foregroundStyle(Theme.text2)
                        .lineLimit(1).fixedSize()
                        .padding(.horizontal, 7).padding(.vertical, 2)
                        .background(Theme.surface3, in: Capsule())
                }
            }
            if !item.description.isEmpty {
                Text(item.description).font(.footnote).foregroundStyle(Theme.text2).lineLimit(1)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
    }
}
