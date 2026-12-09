import SwiftUI

/// One project's standup on the Overview page: the Workspace's logo and name (click → its Workspace agent tab), how
/// many agents it was built from and when the project was last active, then the rolled-up summary in four sections —
/// Done since last standup, Doing now, Needs you / blocked (amber), Next — and its PRs. Empty sections are left out.
/// "From facts" when the summary model didn't answer (`source == "facts"`).
/// Clicking the card's body (anything but the header and the PR chips, which keep their own clicks) starts a voice call
/// with that Workspace's agent (`onCall` → `CallView`).
///
/// Aqua redesign: a hairline card (radius 18, no fill). First line: the name, and at the trailing edge an aqua
/// "N need you" tag only when something waits. Second line, directly under the name: the meta ("3 agents · 6m ago"),
/// muted and never truncated. Then the groups, their titles quiet 12 pt labels: Done since last standup, Doing now,
/// Needs you, Next. The lines are ink (the amber "blocked" tint is gone: aqua, on the tag, is the one mark).
struct ProjectStandupCard: View {
    @Environment(AppStore.self) private var store
    var standup: Standup
    var workspace: Workspace?
    /// Starts a call with this Workspace's agent; nil leaves the card without one (snapshots).
    var onCall: (() -> Void)? = nil
    @State private var hovering = false

    var body: some View {
        let waiting = store.attentionCount(standup.workspaceId)
        VStack(alignment: .leading, spacing: 16) {
            // The tag and the phone sit on the name's line (top-aligned); the meta is the header's own second line.
            HStack(alignment: .top, spacing: 8) {
                if let workspace {
                    OverviewProjectHeader(workspace: workspace, detail: detail)
                } else {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(standup.workspaceId).font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong).lineLimit(1)
                        Text(detail).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 0)
                }
                if standup.needsYou || waiting > 0 {
                    FolioTag(waiting > 0 ? "\(waiting) need\(waiting == 1 ? "s" : "") you" : "Needs you", kind: .need)
                        .contentTransition(.numericText())
                        .padding(.top, 3)
                        .motionTransition(Motion.item)
                }
                if onCall != nil {
                    Image(systemName: "phone.fill").font(.system(size: 10.5)).foregroundStyle(hovering ? Theme.textStrong : Theme.iconFaint)
                        .padding(.top, 7)
                        .accessibilityHidden(true)
                }
            }
            .motion(Motion.standard, value: waiting)
            if sections.isEmpty {
                Text("Nothing to report since the last standup.").font(Theme.font(14)).foregroundStyle(Theme.text)
            } else {
                VStack(alignment: .leading, spacing: 16) {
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
                        Text("From facts").font(Theme.font(11)).foregroundStyle(Theme.textFaint)
                            .help("The summary model didn't answer; this standup is built from the agents' facts")
                    }
                }
            }
        }
        .padding(.horizontal, 20).padding(.top, 18).padding(.bottom, 20)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        // (Was a filled `canvas` card with an amber border when it needed you; now the hairline card. Hovering one
        // that can be called inks the border and lifts it 2 pt.)
        .folioCard(lifted: hovering && onCall != nil)
        // The header (a Button, opens the agent tab) and the PR chips take their own clicks first; the rest calls.
        .contentShape(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous))
        .onTapGesture { onCall?() }
        .onHover { hovering = $0 }
        .help(onCall == nil ? "" : "Start a voice call with \(workspace?.displayName ?? standup.workspaceId)'s agent")
        .accessibilityAction(named: "Start a voice call") { onCall?() }
    }

    /// "3 agents · 6m".
    /// (Aqua redesign: "3 agents · 6m ago", on its own line under the name.)
    private var detail: String {
        let agents = standup.agents == 1 ? "1 agent" : "\(standup.agents) agents"
        return "\(agents) · \(Fmt.duration(since: standup.lastActiveAt)) ago"
    }

    private var sections: [(title: String, lines: [String], tint: Color)] {
        [
            ("Done since last standup", standup.done, Theme.textStrong),
            ("Doing now", standup.doing, Theme.textStrong),
            ("Needs you", standup.blocked, Theme.textStrong),
            ("Next", standup.next, Theme.textStrong),
        ]
        .filter { !$0.lines.isEmpty }
    }
}

/// One section of a project standup: a small caps title over its lines, bulleted when there are several.
/// Aqua redesign: the title is a quiet 12 pt semibold label in sentence case, the lines 14 pt with no bullets.
struct StandupSection: View {
    var title: String
    var lines: [String]
    var tint: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(Theme.font(12, .semibold)).foregroundStyle(Theme.text)
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                Text(line).font(Theme.font(14)).foregroundStyle(tint).lineSpacing(2).lineLimit(3).fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}
