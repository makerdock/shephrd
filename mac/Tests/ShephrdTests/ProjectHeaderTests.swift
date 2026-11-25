import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// The Session/Project tab header (ProjectHeader.swift). Regression: everything sat on one row with the status pill
/// and the full branch chip at fixed size, so the title was the only thing that could shrink ("Fix: AI idea na…",
/// gone entirely in a narrow window), and the second row repeated the status ("Ready for review · #152") and the branch.
@MainActor
final class ProjectHeaderTests: XCTestCase {
    private let fixture = ProjectHeaderSnapshot.fixture(title: ProjectHeaderSnapshot.title)

    // MARK: Each fact once

    func testStatusAndBranchAppearOnce() {
        let facts = ProjectHeaderFacts(orchestrator: fixture, plan: fixture.plan, reviewPR: 152, running: 0)
        XCTAssertEqual(facts.mark, .review, "the status is the pill, nothing else repeats it")
        XCTAssertEqual(facts.pr, 152)
        XCTAssertEqual(facts.branch, ProjectHeaderSnapshot.branch)
        XCTAssertEqual(facts.merged, "0 of 1 PRs merged")
        XCTAssertNil(facts.tag)
    }

    func testTheSessionBranchWinsOverThePlanBranch() {
        var o = fixture
        o.plan?.branch = "fleet/root"
        XCTAssertEqual(ProjectHeaderFacts(orchestrator: o, plan: o.plan, reviewPR: nil, running: 0).branch, ProjectHeaderSnapshot.branch)
        o.session = nil
        XCTAssertEqual(ProjectHeaderFacts(orchestrator: o, plan: o.plan, reviewPR: nil, running: 0).branch, "fleet/root")
    }

    func testALabelTagThatRepeatsTheStatusIsDropped() {
        var o = fixture
        o.name = "[ready for review] \(ProjectHeaderSnapshot.title)"
        XCTAssertNil(ProjectHeaderFacts(orchestrator: o, plan: o.plan, reviewPR: nil, running: 0).tag)
        o.name = "[blocked] \(ProjectHeaderSnapshot.title)"
        XCTAssertEqual(ProjectHeaderFacts(orchestrator: o, plan: o.plan, reviewPR: nil, running: 0).tag, "blocked")
    }

    // MARK: Layout

    private func idealWidth<V: View>(_ view: V, store: AppStore) -> CGFloat {
        NSHostingView(rootView: view.environment(store)).fittingSize.width
    }

    private func line(compact: Bool, store: AppStore) -> some View {
        ProjectHeaderTitleLine(title: ProjectHeaderSnapshot.title, help: "", titleMinWidth: compact ? 0 : ProjectHeader.titleMinWidth) {
            ProjectHeaderActions(orchestrator: fixture, detail: nil, total: 0, compact: compact)
        }
    }

    /// The header's content width in a tab `total` wide (32 pt each side).
    private func content(_ total: CGFloat) -> CGFloat { total - 64 }

    func testFullLabelsAtANormalWidthAndTheTitleFitsBesideThem() {
        let store = AppStore(demo: true)
        store.agentCapabilities[fixture.leadPaneId] = ProjectHeaderSnapshot.capabilities(paneId: fixture.leadPaneId)
        let full = idealWidth(line(compact: false, store: store), store: store)
        XCTAssertLessThanOrEqual(full, content(1180), "a normal window keeps the labelled buttons")

        let actions = idealWidth(ProjectHeaderActions(orchestrator: fixture, detail: nil, total: 0, compact: false), store: store)
        let title = idealWidth(Text(ProjectHeaderSnapshot.title).font(Theme.font(23, .semibold)), store: store)
        XCTAssertLessThanOrEqual(title, content(1180) - actions - 16, "the title shows in full on one line, not \"Fix: AI idea na…\"")
    }

    func testActionsFoldToIconsBeforeTheTitleIsSqueezed() {
        let store = AppStore(demo: true)
        store.agentCapabilities[fixture.leadPaneId] = ProjectHeaderSnapshot.capabilities(paneId: fixture.leadPaneId)
        let full = idealWidth(line(compact: false, store: store), store: store)
        let compactActions = idealWidth(ProjectHeaderActions(orchestrator: fixture, detail: nil, total: 0, compact: true), store: store)
        XCTAssertGreaterThan(full, content(720), "a narrow window can't keep the labels and a 360 pt title")
        XCTAssertGreaterThanOrEqual(content(720) - compactActions - 16, ProjectHeader.titleMinWidth,
                                    "with icons, the title keeps at least its minimum width")
    }

    func testFlowRowLineSpacingIsSeparateFromItemSpacing() {
        let row = FlowRow(spacing: 16, lineSpacing: 6) {
            Color.clear.frame(width: 60, height: 20)
            Color.clear.frame(width: 60, height: 20)
        }
        let size = NSHostingView(rootView: row.frame(width: 100)).fittingSize
        XCTAssertEqual(size.height, 46, accuracy: 0.5, "two lines of 20 pt with a 6 pt gap")
    }
}
