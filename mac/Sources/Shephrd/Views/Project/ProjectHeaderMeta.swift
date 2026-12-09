import SwiftUI

/// The header's second line: status pill, PR, branch chip, then the counts, each once. It wraps in a narrow window;
/// the branch chip truncates in the middle only when it is wider than the whole line.
/// Aqua redesign: this is now the quiet line ABOVE the title (the mock's `.crumb`): "Session", the full branch name in
/// mono in a hairline chip, then the harness and runner facts. The status and the counts moved to the status sentence
/// under the title (`ProjectHeaderSentence`), so each fact still shows once.
struct ProjectHeaderMeta: View {
    var facts: ProjectHeaderFacts
    /// The Session's worktree path, for the branch chip's tooltip.
    var sessionPath: String?

    var body: some View {
        FlowRow(spacing: 10, lineSpacing: 6) {
            Text("Session").frame(minHeight: 22)
            if let branch = facts.branch {
                Text(branch).font(Theme.mono(11)).foregroundStyle(Theme.textStrong)
                    .lineLimit(1).truncationMode(.middle)
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Theme.line))
                    .frame(minHeight: 22)
                    .help(facts.cloudBox != nil ? "Session branch (in its cloud box)" : sessionPath.map { "Session worktree: \($0)" } ?? branch)
                    .accessibilityLabel("Branch \(branch)")
            }
            HarnessChip(harness: facts.harness, size: 14, font: Theme.font(13)).frame(minHeight: 22)
            ExecutionChip(execution: facts.execution, font: Theme.font(13)).frame(minHeight: 22)
            if let box = facts.cloudBox {
                Text("☁︎ cloud").fixedSize().frame(minHeight: 22)
                    .help("Runs in cloud box \(box); its work is delivered as a pushed branch and PR")
            }
            if let tag = facts.tag {
                Text(tag).font(Theme.font(11, .semibold))
                    .padding(.horizontal, 8).frame(height: 20)
                    .overlay(Capsule().strokeBorder(Theme.ink5, style: StrokeStyle(lineWidth: 1, dash: [3, 2])))
                    .fixedSize().frame(minHeight: 22)
            }
            if let started = facts.startedAt { Text("Started \(Fmt.ago(started))").frame(minHeight: 22) }
        }
        .font(Theme.font(13)).foregroundStyle(Theme.text)
        .lineLimit(1)
    }
}

/// The status sentence under the title (the mock's `.head p`): "4 of 6 todos done, wave 2 of 3." in semibold, the
/// status as a tag (aqua when it needs you, `ProjectStatusPill`), then the PR and the counts, quietly. Numbers roll
/// when they change (`.contentTransition(.numericText())`).
struct ProjectHeaderSentence: View {
    var facts: ProjectHeaderFacts

    var body: some View {
        FlowRow(spacing: 10, lineSpacing: 6) {
            Text(facts.sentence).font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                .contentTransition(.numericText())
                .frame(minHeight: 22)
            ProjectStatusPill(mark: facts.mark).fixedSize().frame(minHeight: 22)
            if let pr = facts.pr {
                Text(verbatim: "#\(pr)").font(Theme.mono(12.5)).foregroundStyle(Theme.textStrong).frame(minHeight: 22)
                    .help("Pull request #\(pr)")
            }
            ForEach(facts.sentenceTail, id: \.self) { part in
                Text(part).contentTransition(.numericText()).frame(minHeight: 22)
            }
        }
        .font(Theme.font(15)).foregroundStyle(Theme.text)
        .lineLimit(1)
        .motion(Motion.standard, value: facts)
    }
}
