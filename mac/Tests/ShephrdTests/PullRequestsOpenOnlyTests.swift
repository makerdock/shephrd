import XCTest
@testable import Shephrd

/// The PRs sections list open PRs only; merged and closed ones go to the collapsed group (docs/overview/STRUCTURE_MAC.md).
final class PullRequestsOpenOnlyTests: XCTestCase {
    private let now = 1_800_000_000_000.0
    private let day = 86_400_000.0

    private func pr(_ n: Int, _ state: String, mergedAgo: Double? = nil, updatedAgo: Double? = nil) -> SessionPr {
        SessionPr(url: "https://github.com/a/b/pull/\(n)", number: n, repo: "a/b", title: "PR \(n)", state: state, checks: nil, ready: state == "open",
                  blocker: nil, additions: nil, deletions: nil, session: .init(orchestratorId: "t1", name: "S", requestId: nil), worker: nil,
                  mergedAt: mergedAgo.map { now - $0 * day }, updatedAt: updatedAgo.map { now - $0 * day })
    }

    func testOpenAndDraftStayInTheMainListMergedAndClosedLeaveIt() {
        let s = SessionPrSplit.split([pr(1, "open"), pr(2, "draft"), pr(3, "merged", mergedAgo: 1), pr(4, "closed", updatedAgo: 2), pr(5, "something-new")], now: now)
        XCTAssertEqual(s.open.map(\.number), [1, 2, 5], "an unknown state stays open: the filter is positive")
        XCTAssertEqual(s.settled.map(\.number), [3, 4])
    }

    func testSettledSessionPrsFollowTheFourteenDayWindow() {
        let s = SessionPrSplit.split([pr(1, "merged", mergedAgo: 13), pr(2, "merged", mergedAgo: 15), pr(3, "closed", updatedAgo: 14.5),
                                      pr(4, "closed", updatedAgo: 3), pr(5, "closed")], now: now)
        XCTAssertEqual(s.settled.map(\.number), [1, 4, 5], "older than 14 days is dropped; one with no time at all is kept")
        XCTAssertTrue(s.open.isEmpty)
    }

    func testNothingOpenGivesAnEmptyMainList() {
        let s = SessionPrSplit.split([pr(1, "merged", mergedAgo: 1)], now: now)
        XCTAssertTrue(s.open.isEmpty)
        XCTAssertEqual(WorkspacePullRequestsSection.noOpenText, "No open PRs")
    }

    func testPlanSectionKeepsReviewApprovedDraftOpenAndClosedWithTheMerged() {
        func plan(_ n: Int, _ state: PRState) -> PullRequest { PullRequest(number: n, title: "t", url: nil, detail: nil, state: state) }
        let s = PullRequestsSplit.split([plan(1, .draft), plan(2, .review), plan(3, .approved), plan(4, .merged), plan(5, .closed), plan(6, .unknown)])
        XCTAssertEqual(s.open.map(\.number), [1, 2, 3, 6])
        XCTAssertEqual(s.settled.map(\.number), [4, 5])
    }
}
