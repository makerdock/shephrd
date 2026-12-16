import Foundation

/// One row of Settings → Automations: a reminder or a routine from any Workspace, flattened to what the page shows.
/// Pure (no UI), so `AutomationsTests` pins it. The wire types keep their internal names; "automation" is only the page's word.
struct AutomationItem: Identifiable, Hashable, Sendable {
    enum State: Int, Sendable { case active, paused, finished }

    var kind: SchedulerKind
    var itemId: String
    var workspaceId: String
    var workspaceName: String
    var title: String
    /// The schedule in words ("every 2h", "weekdays 10:00", "once"), or "checks every 10m" for a routine.
    var schedule: String
    var state: State
    var nextAt: Double?
    var lastRun: SchedulerRun?
    /// The prompt: a reminder's task, or the routine's question / "Fires once <PR> merges".
    var instructions: String
    var orchestratorId: String?
    var isBuiltin: Bool
    var createdBy: String

    var id: String { "\(kind.rawValue):\(itemId)" }

    /// The row's one-line last result: "OK · 3 moving · 1 stuck", "Failed · timed out", nil before the first run.
    var lastLine: String? {
        guard let run = lastRun else { return nil }
        let summary = SchedulerRunText.summary(run)
        return summary.isEmpty ? SchedulerRunText.status(run.status) : "\(SchedulerRunText.status(run.status)) · \(summary)"
    }

    /// Everything in every Workspace: active first (soonest next run first), then paused, then finished (newest first).
    static func all(in workspaces: [Workspace]) -> [AutomationItem] {
        var out: [AutomationItem] = []
        for w in workspaces {
            guard let s = w.scheduled else { continue }
            for r in s.reminders { out.append(AutomationItem(r, in: w)) }
            for r in s.routines { out.append(AutomationItem(r, in: w)) }
            for r in s.finishedReminders { out.append(AutomationItem(r, in: w)) }
            for r in s.finishedRoutines { out.append(AutomationItem(r, in: w)) }
        }
        return out.enumerated().sorted { a, b in
            if a.element.state != b.element.state { return a.element.state.rawValue < b.element.state.rawValue }
            switch (a.element.nextAt, b.element.nextAt) {
            case let (x?, y?) where x != y: return x < y
            case (_?, nil): return true
            case (nil, _?): return false
            default: return a.offset < b.offset
            }
        }.map(\.element)
    }

    init(_ r: Reminder, in w: Workspace) {
        kind = .reminder; itemId = r.id; workspaceId = w.id; workspaceName = w.displayName; title = r.title
        schedule = ScheduleText.words(r) ?? "once"
        state = r.status != .active ? .finished : (r.enabled ? .active : .paused)
        nextAt = state == .active ? r.nextAt : nil
        lastRun = r.lastRun; instructions = r.task; orchestratorId = r.orchestratorId
        isBuiltin = r.isBuiltinCheck; createdBy = r.createdBy
    }

    init(_ r: Routine, in w: Workspace) {
        kind = .routine; itemId = r.id; workspaceId = w.id; workspaceName = w.displayName; title = r.title
        schedule = "checks every \(ScheduleText.interval(r.everyMs))"
        state = r.status == .active ? .active : .finished
        nextAt = state == .active ? r.nextAt : nil
        lastRun = r.lastRun
        switch r.check {
        case .prMerged(let url): instructions = "Fires once \(url) merges."
        case .question(let q): instructions = q
        case .unknown: instructions = ""
        }
        orchestratorId = r.orchestratorId; isBuiltin = false; createdBy = r.createdBy
    }
}

/// The detail's bar strip: the newest `limit` runs, oldest first (so the newest sits at the right), and the success rate.
struct AutomationRunStrip: Equatable, Sendable {
    /// Bars drawn at most.
    static let limit = 40

    var bars: [SchedulerRunStatus]
    var succeeded: Int
    var failed: Int
    var skipped: Int
    var running: Int
    /// Runs the strip does not draw because only the newest `limit` are.
    var older: Int

    /// Percent of finished runs (OK or failed) that succeeded; nil when none finished. Skipped, cancelled and running runs
    /// do not count for or against.
    var successRate: Int? {
        let done = succeeded + failed
        return done == 0 ? nil : Int((Double(succeeded) / Double(done) * 100).rounded())
    }

    /// `runs` newest first, as the server sends them.
    init(runs: [SchedulerRun], limit: Int = AutomationRunStrip.limit) {
        let shown = Array(runs.prefix(limit))
        bars = shown.reversed().map(\.status)
        succeeded = shown.filter { $0.status == .ok }.count
        failed = shown.filter { $0.status == .failed }.count
        skipped = shown.filter { $0.status == .skipped || $0.status == .cancelled }.count
        running = shown.filter { $0.status == .fired }.count
        older = max(0, runs.count - shown.count)
    }

    /// "87% success rate · 23 runs", "No finished runs yet".
    var summary: String {
        let n = bars.count
        guard let rate = successRate else { return n == 0 ? "No runs yet" : "No finished runs yet" }
        return "\(rate)% success rate · last \(n) run\(n == 1 ? "" : "s")"
    }
}
