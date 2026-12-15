import XCTest
@testable import Shephrd

/// Settings → Automations (AutomationItem.swift): every Workspace's reminders and routines flatten into one ordered list,
/// and the run strip counts the last runs and the success rate.
@MainActor
final class AutomationsTests: XCTestCase {
    private func run(_ id: Int, _ status: SchedulerRunStatus) -> SchedulerRun {
        SchedulerRun(id: id, kind: .reminder, itemId: "rm-1", workspaceId: "w1", startedAt: 1_700_000_000_000 + Double(id), finishedAt: nil,
                     status: status, trigger: .schedule, durationMs: nil, text: nil, truncated: false)
    }

    func testItemsFromEveryWorkspaceAreListedActiveFirst() {
        var a = Workspace(id: "wA", name: "alpha", root: nil, orchestrators: [], workspaceAgentId: nil, profile: nil)
        a.scheduled = DemoData.scheduled()
        var b = Workspace(id: "wB", name: "beta", root: nil, orchestrators: [], workspaceAgentId: nil, profile: nil)
        b.scheduled = DemoData.scheduled()
        let items = AutomationItem.all(in: [a, b])
        XCTAssertEqual(items.count, 8, "3 active + 1 finished from each Workspace")
        XCTAssertEqual(Set(items.map(\.workspaceName)), ["alpha", "beta"])
        let states = items.map(\.state.rawValue)
        XCTAssertEqual(states, states.sorted(), "active, then paused, then finished")
        XCTAssertEqual(items.last?.state, .finished)
        XCTAssertEqual(items.filter { $0.kind == .routine }.first?.instructions.hasPrefix("Fires once"), true)
    }

    func testStripCountsTheNewestRunsOldestFirst() {
        let runs = (0..<60).map { run(60 - $0, $0 == 0 ? .fired : $0 % 4 == 0 ? .failed : .ok) }
        let strip = AutomationRunStrip(runs: runs)
        XCTAssertEqual(strip.bars.count, AutomationRunStrip.limit)
        XCTAssertEqual(strip.older, 20)
        XCTAssertEqual(strip.bars.last, .fired, "the newest run is the last bar")
        XCTAssertEqual(strip.running, 1)
        XCTAssertEqual(strip.successRate, Int((Double(strip.succeeded) / Double(strip.succeeded + strip.failed) * 100).rounded()))
    }

    func testRateIgnoresSkippedAndNeedsAFinishedRun() {
        XCTAssertNil(AutomationRunStrip(runs: []).successRate)
        XCTAssertEqual(AutomationRunStrip(runs: []).summary, "No runs yet")
        XCTAssertEqual(AutomationRunStrip(runs: [run(2, .skipped), run(1, .cancelled)]).summary, "No finished runs yet")
        let mixed = AutomationRunStrip(runs: [run(3, .skipped), run(2, .failed), run(1, .ok)])
        XCTAssertEqual(mixed.successRate, 50)
        XCTAssertEqual(mixed.skipped, 1)
    }
}
