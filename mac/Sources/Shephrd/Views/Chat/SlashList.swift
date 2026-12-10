import SwiftUI

/// The composer's `/` popover: built-in commands (a group of their own), then skills, each row a name, a source badge and
/// one line of description. Rows take the keyboard's highlight (`highlighted` indexes `result.items`); a click picks.
/// Long names and descriptions truncate to one line each, so 200 skills or a 120-character name never grow a row;
/// when the filter leaves more than `SlashSuggest.limit` rows it says how many are hidden and to keep typing.
struct SlashList: View {
    var result: SlashResult
    var highlighted: Int
    /// The side panel's composer: as wide as its box.
    var compact = false
    var onPick: (SlashItem) -> Void = { _ in }

    /// The popover's origin is its bottom-left corner, where the box it came from is.
    static let transition = AnyTransition.opacity.combined(with: .scale(scale: 0.97, anchor: .bottomLeading))

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            group("Commands", result.commands, offset: 0)
            group("Skills", result.skills, offset: result.commands.count)
            if result.hidden > 0 {
                Text("\(result.hidden) more · keep typing")
                    .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                    .padding(.horizontal, 12).padding(.top, 6).padding(.bottom, 4)
            }
        }
        .padding(6)
        .frame(width: compact ? nil : 440)
        .frame(maxWidth: compact ? .infinity : nil)
        .background(RoundedRectangle(cornerRadius: Theme.radiusCard).fill(Theme.sheet))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard).strokeBorder(Theme.line))
        // A floating list keeps a soft shadow, as the mention list does; cards in the page have none.
        .shadow(color: Color(hex: 0x000000, opacity: 0.18), radius: 18, y: 8)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Skill suggestions")
    }

    @ViewBuilder
    private func group(_ title: String, _ items: [SlashItem], offset: Int) -> some View {
        if !items.isEmpty {
            // A single group needs no heading; with both, each says what it is.
            if !result.commands.isEmpty && !result.skills.isEmpty {
                Text(title.uppercased())
                    .font(Theme.font(10.5, .semibold)).tracking(0.6).foregroundStyle(Theme.textFaint)
                    .padding(.horizontal, 12).padding(.top, offset == 0 ? 4 : 8).padding(.bottom, 2)
            }
            ForEach(Array(items.enumerated()), id: \.element.id) { i, item in
                row(item, selected: offset + i == highlighted)
            }
        }
    }

    private func row(_ item: SlashItem, selected: Bool) -> some View {
        Button { onPick(item) } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) {
                    Text("/").font(Theme.mono(12, .medium)).foregroundStyle(Theme.textFaint)
                    Text(item.name).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                        .lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 8)
                    if case .skill(let source) = item.kind { SourceBadge(source: source) }
                }
                if !item.description.isEmpty {
                    Text(item.description).font(Theme.font(12)).foregroundStyle(Theme.text)
                        .lineLimit(1).truncationMode(.tail).padding(.leading, 14)
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(selected ? Theme.raised : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(item.description.isEmpty ? item.name : "\(item.name), \(item.description)")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// `project` / `user` / `plugin` / `taught`: where the skill comes from.
struct SourceBadge: View {
    var source: ComposerSkillSource

    var body: some View {
        Text(source.badge)
            .font(Theme.font(10.5, .medium)).foregroundStyle(Theme.text)
            .lineLimit(1).fixedSize()
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(Capsule().fill(Theme.ink2))
    }
}
