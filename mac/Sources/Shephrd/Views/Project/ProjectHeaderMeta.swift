import SwiftUI

/// The header's second line: status pill, PR, branch chip, then the counts, each once. It wraps in a narrow window;
/// the branch chip truncates in the middle only when it is wider than the whole line.
struct ProjectHeaderMeta: View {
    var facts: ProjectHeaderFacts
    /// The Session's worktree path, for the branch chip's tooltip.
    var sessionPath: String?

    var body: some View {
        FlowRow(spacing: 16, lineSpacing: 6) {
            ProjectStatusPill(mark: facts.mark).fixedSize().frame(minHeight: 22)
            if let pr = facts.pr {
                Text(verbatim: "#\(pr)").foregroundStyle(Theme.textStrong).monospacedDigit().frame(minHeight: 22)
                    .help("Pull request #\(pr)")
            }
            HarnessChip(harness: facts.harness, size: 14, font: Theme.font(13.5)).frame(minHeight: 22)
            ExecutionChip(execution: facts.execution, font: Theme.font(13.5)).frame(minHeight: 22)
            if let box = facts.cloudBox {
                Pill(text: "☁︎ cloud", fill: .clear, color: Theme.text, size: 11.5).fixedSize().frame(minHeight: 22)
                    .help("Runs in cloud box \(box); its work is delivered as a pushed branch and PR")
            }
            if let branch = facts.branch {
                BranchBadge(branch: branch, size: 12).frame(minHeight: 22)
                    .help(facts.cloudBox != nil ? "Session branch (in its cloud box)" : sessionPath.map { "Session worktree: \($0)" } ?? branch)
            }
            if let tag = facts.tag {
                Pill(text: tag, fill: .clear, color: Theme.text, size: 11.5, dashed: true).fixedSize().frame(minHeight: 22)
            }
            if let wave = facts.wave { Text(wave).frame(minHeight: 22) }
            Text("\(Fmt.plural(facts.running, "agent")) running").frame(minHeight: 22)
            if let started = facts.startedAt { Text("Started \(Fmt.ago(started))").frame(minHeight: 22) }
            if let merged = facts.merged { Text(merged).frame(minHeight: 22) }
        }
        .font(Theme.font(13.5)).foregroundStyle(Theme.text)
        .lineLimit(1)
    }
}
