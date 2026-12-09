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
                // Aqua (the user's correction to the card header): the first line is the name with the "Needs you" tag
                // trailing; the meta ("3 agents · 53m") has its own second line under the name, muted and never truncated.
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .center, spacing: 8) {
                        ProjectIcon(name: name, imageURL: workspace?.logoURL, ground: workspace?.logo?.ground, size: 24)
                        Text(name).font(Theme.text(.title3, .bold)).tracking(-0.2).foregroundStyle(Theme.text).lineLimit(1)
                        Spacer(minLength: 6)
                        if standup.needsYou {
                            // The aqua badge: the fill with `onNeeds` text, not a tint.
                            Pill(text: "Needs you", color: Theme.needs)
                                .motionTransition(Motion.overlay)
                        }
                    }
                    (Text(standup.agents == 1 ? "1 agent" : "\(standup.agents) agents")
                     + Text(" · ")
                     + Text(Date(timeIntervalSince1970: standup.lastActiveAt / 1000), format: .relative(presentation: .numeric, unitsStyle: .abbreviated)))
                        .font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if sections.isEmpty {
                    Text("Nothing to report since the last standup.").font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                        .motionTransition(Motion.item)
                } else {
                    ForEach(sections, id: \.title) { s in
                        StandupSectionView(title: s.title, lines: s.lines, tint: s.tint)
                            .motionTransition(Motion.item)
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
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            // Aqua: a hairline card. The waiting ones are marked by the aqua tag alone, not a coloured edge.
            .card(radius: Theme.Radius.card)
            .contentShape(Rectangle())
            // A regenerated standup (SSE `standups`) changes its sections in place.
            .motion(value: sections.map(\.title))
            .motion(Motion.quick, value: standup.needsYou)
        }
        .buttonStyle(PressFadeButtonStyle())
        .accessibilityElement(children: .combine)
        .accessibilityHint("\(tapHint) \(name)")
    }

    private var name: String { workspace?.displayName ?? standup.workspaceId }

    private var sections: [(title: String, lines: [String], tint: Color)] {
        [
            ("Done since last standup", standup.done, Theme.text),
            ("Doing now", standup.doing, Theme.text),
            ("Needs you / blocked", standup.blocked, Theme.text),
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
/// Aqua: the title is a sentence-case semibold label in muted ink, as on the Mac's card ("Done since last standup").
struct StandupSectionView: View {
    let title: String
    let lines: [String]
    let tint: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(Theme.text(.footnote, .semibold)).foregroundStyle(Theme.text2)
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if lines.count > 1 { Text("•").foregroundStyle(Theme.text3).accessibilityHidden(true) }
                    Text(line).font(Theme.text(.subheadline)).foregroundStyle(tint).lineLimit(3).fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }
}
