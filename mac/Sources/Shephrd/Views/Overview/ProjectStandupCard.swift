import SwiftUI

/// One project's standup on the Overview page: the Workspace's logo and name (click → its Workspace agent tab), how
/// many agents it was built from and when the project was last active, then the rolled-up summary in four sections —
/// Done since last standup, Doing now, Needs you / blocked (amber), Next — and its PRs. Empty sections are left out.
/// "From facts" when the summary model didn't answer (`source == "facts"`).
/// Clicking the card's body (anything but the header and the PR chips, which keep their own clicks) starts a voice call
/// with that Workspace's agent (`onCall` → `CallView`).
struct ProjectStandupCard: View {
    var standup: Standup
    var workspace: Workspace?
    /// Starts a call with this Workspace's agent; nil leaves the card without one (snapshots).
    var onCall: (() -> Void)? = nil
    @State private var hovering = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                if let workspace {
                    OverviewProjectHeader(workspace: workspace, detail: detail)
                } else {
                    Text(standup.workspaceId).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                    Spacer(minLength: 0)
                }
                if standup.needsYou {
                    Pill(text: "Needs you", fill: Theme.warning.opacity(0.16), color: Theme.warning, size: 11) {
                        Image(systemName: "exclamationmark.circle.fill").font(.system(size: 9)).foregroundStyle(Theme.warning)
                    }
                    .fixedSize()
                }
                if onCall != nil {
                    Image(systemName: "phone.fill").font(.system(size: 10.5)).foregroundStyle(hovering ? Theme.textStrong : Theme.iconFaint)
                        .accessibilityHidden(true)
                }
            }
            if sections.isEmpty {
                Text("Nothing to report since the last standup.").font(Theme.font(12.5)).foregroundStyle(Theme.text)
            } else {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(sections, id: \.title) { s in
                        StandupSection(title: s.title, lines: s.lines, tint: s.tint)
                    }
                }
            }
            if !standup.prs.isEmpty || standup.source == "facts" {
                HStack(spacing: 6) {
                    ForEach(standup.prs.prefix(5), id: \.url) { pr in StandupPRChip(pr: pr) }
                    Spacer(minLength: 0)
                    if standup.source == "facts" {
                        Text("From facts").font(Theme.font(10.5)).foregroundStyle(Theme.textFaint)
                            .help("The summary model didn't answer; this standup is built from the agents' facts")
                    }
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.canvas))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(standup.needsYou ? Theme.warning.opacity(0.45) : Theme.line))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.ink5.opacity(hovering && onCall != nil ? 1 : 0)))
        // The header (a Button, opens the agent tab) and the PR chips take their own clicks first; the rest calls.
        .contentShape(RoundedRectangle(cornerRadius: Theme.radiusLg))
        .onTapGesture { onCall?() }
        .onHover { hovering = $0 }
        .help(onCall == nil ? "" : "Start a voice call with \(workspace?.displayName ?? standup.workspaceId)'s agent")
        .accessibilityAction(named: "Start a voice call") { onCall?() }
    }

    /// "3 agents · 6m".
    private var detail: String {
        let agents = standup.agents == 1 ? "1 agent" : "\(standup.agents) agents"
        return "\(agents) · \(Fmt.duration(since: standup.lastActiveAt))"
    }

    private var sections: [(title: String, lines: [String], tint: Color)] {
        [
            ("Done since last standup", standup.done, Theme.textStrong),
            ("Doing now", standup.doing, Theme.textStrong),
            ("Needs you / blocked", standup.blocked, Theme.warning),
            ("Next", standup.next, Theme.text),
        ]
        .filter { !$0.lines.isEmpty }
    }
}

/// One section of a project standup: a small caps title over its lines, bulleted when there are several.
struct StandupSection: View {
    var title: String
    var lines: [String]
    var tint: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title.uppercased()).font(Theme.font(10, .semibold)).foregroundStyle(Theme.textFaint).tracking(0.4)
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if lines.count > 1 { Text("•").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).accessibilityHidden(true) }
                    Text(line).font(Theme.font(12.5)).foregroundStyle(tint).lineLimit(3).fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}
