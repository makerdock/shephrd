import SwiftUI

/// One project's standup on the Overview page (the Mac's `ProjectStandupCard` at phone width): the project's icon and
/// name, how many agents it was built from and when it was last active, a "Needs you" capsule when something waits on
/// you, then the rolled-up summary in four sections — Done since last standup, Doing now, Needs you / blocked (amber),
/// Next — and its PR pills. Empty sections are left out. Tap opens the project (`MobileStore.open(_:)`).
/// On the Overview the tap starts a voice call with the project's Workspace agent instead (`CallScreen`, whose Chat
/// opens the project): `tapHint` says so to VoiceOver.
struct ProjectStandupCard: View {
    let standup: Standup
    let workspace: Workspace?
    /// What VoiceOver says the tap does (the project's name is appended).
    var tapHint = "Opens"
    var onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .center, spacing: 12) {
                    ProjectIcon(name: name, imageURL: workspace?.logoURL, ground: workspace?.logo?.ground, size: 30)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(name).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(1)
                        HStack(spacing: 4) {
                            Text(standup.agents == 1 ? "1 agent" : "\(standup.agents) agents")
                            Text("·")
                            Text(Date(timeIntervalSince1970: standup.lastActiveAt / 1000), format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
                        }
                        .font(.caption).foregroundStyle(Theme.text3).lineLimit(1)
                    }
                    Spacer(minLength: 6)
                    if standup.needsYou {
                        Label("Needs you", systemImage: "exclamationmark.circle.fill")
                            .font(.caption.weight(.semibold)).foregroundStyle(Theme.needs)
                            .padding(.horizontal, 9).padding(.vertical, 5)
                            .background(Theme.needs.opacity(0.14), in: Capsule())
                    }
                }
                if sections.isEmpty {
                    Text("Nothing to report since the last standup.").font(.footnote).foregroundStyle(Theme.text2)
                } else {
                    ForEach(sections, id: \.title) { s in
                        StandupSectionView(title: s.title, lines: s.lines, tint: s.tint)
                    }
                }
                if !standup.prs.isEmpty {
                    HStack(spacing: 6) {
                        ForEach(standup.prs.prefix(3), id: \.url) { pr in
                            if let n = pr.number { PRPill(number: n, state: Self.prState(pr.state)) }
                        }
                        Spacer(minLength: 0)
                    }
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card(radius: Theme.Radius.group)
            .overlay {
                if standup.needsYou {
                    RoundedRectangle(cornerRadius: Theme.Radius.group, style: .continuous)
                        .strokeBorder(Theme.needs.opacity(0.45), lineWidth: 1)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint("\(tapHint) \(name)")
    }

    private var name: String { workspace?.displayName ?? standup.workspaceId }

    private var sections: [(title: String, lines: [String], tint: Color)] {
        [
            ("Done since last standup", standup.done, Theme.text),
            ("Doing now", standup.doing, Theme.text),
            ("Needs you / blocked", standup.blocked, Theme.needs),
            ("Next", standup.next, Theme.text2),
        ]
        .filter { !$0.lines.isEmpty }
    }

    /// A GitHub PR state (`open`, `draft`, `merged`, `closed`) as the plan's `PRState` the pill reads (open → review).
    static func prState(_ s: String?) -> PRState {
        switch s {
        case "merged": return .merged
        case "closed": return .closed
        case "draft": return .draft
        default: return .review
        }
    }
}

/// One section of a project standup: a small caps title over its lines, bulleted when there are several.
struct StandupSectionView: View {
    let title: String
    let lines: [String]
    let tint: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title.uppercased()).font(.caption2.weight(.semibold)).foregroundStyle(Theme.text3).tracking(0.5)
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if lines.count > 1 { Text("•").foregroundStyle(Theme.text3).accessibilityHidden(true) }
                    Text(line).font(.footnote).foregroundStyle(tint).lineLimit(3).fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }
}
