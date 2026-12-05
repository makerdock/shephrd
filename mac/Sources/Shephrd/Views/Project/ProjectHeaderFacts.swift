import Foundation

/// What the Session/Project tab header's metadata line says, each fact once: the status (as a pill), the open PR,
/// the branch, and the counts. Pure, so the "status and branch appear once" rule is tested (`ProjectHeaderTests`).
///
/// The header used to say the status twice (the pill, then `ProjectSummary.phaseText`: "Ready for review · #152")
/// and the branch twice (the Session's worktree branch as a chip, then the plan's root branch as text).
struct ProjectHeaderFacts: Equatable {
    var mark: ProjectMark
    /// The PR it is on (`AppStore.reviewPR`), shown as "#152" after the status.
    var pr: Int?
    /// The Session's worktree branch, else the plan's root branch.
    var branch: String?
    /// The cloud box when the Session runs in one (☁︎).
    var cloudBox: String?
    /// The harness its Lead runs on (`Orchestrator.harnessId`), shown as a mark and name beside the ☁︎.
    var harness: String = AgentKind.unknown
    /// Where it and its Workers run (`ExecutionChip`).
    var execution: ExecutionInfo?
    /// The tab label's `[tag]`, unless it only repeats the status ("[idle]").
    var tag: String?
    var wave: String?
    var running: Int
    var startedAt: Double?
    /// "0 of 1 PRs merged"; nil without PRs.
    var merged: String?

    init(orchestrator o: Orchestrator, plan: ProjectPlan?, reviewPR: Int?, running: Int) {
        mark = ProjectMark.of(o, plan: plan)
        pr = reviewPR
        branch = o.session?.branch ?? plan?.branch
        cloudBox = o.session?.cloud?.box
        harness = o.harnessId
        execution = o.execution
        let word = Self.statusWord(mark)
        tag = o.labelTag.flatMap { $0.lowercased() == word ? nil : $0 }
        wave = plan.flatMap { p in p.currentWave.map { "Wave \($0.n) of \(p.waves.count)" } }
        self.running = running
        startedAt = plan?.startedAt
        merged = plan.flatMap { p in
            guard !p.pullRequests.isEmpty else { return nil }
            let n = p.pullRequests.filter { $0.state == .merged || $0.detail?.hasPrefix("Merged") == true }.count
            return "\(n) of \(p.pullRequests.count) PRs merged"
        }
    }

    /// The status pill's word, so a label tag that only repeats it ("[idle]") isn't shown twice. Lowercased.
    static func statusWord(_ mark: ProjectMark) -> String {
        switch mark {
        case .running: return "running"
        case .needsYou: return "needs you"
        case .done: return "done"
        case .draft: return "draft"
        case .idle: return "idle"
        case .handedOff: return "handed off"
        case .review: return "ready for review"
        }
    }
}
