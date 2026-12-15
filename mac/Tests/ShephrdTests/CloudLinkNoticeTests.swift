import XCTest
@testable import Shephrd

/// What a disconnected cloud Session's chat says (`CloudLinkNotice`, shared with the iPhone app).
final class CloudLinkNoticeTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private func link(_ state: String, agoSeconds: Double? = 720) -> CloudLink {
        CloudLink(state: state, detail: "", canReconnect: nil, since: agoSeconds.map { now.timeIntervalSince1970 * 1000 - $0 * 1000 })
    }

    func testTitlePerState() {
        XCTAssertEqual(CloudLinkNotice.title(link("detached")), "Disconnected from its cloud box")
        XCTAssertEqual(CloudLinkNotice.title(link("reconnecting")), "Disconnected from its cloud box · reconnecting")
        XCTAssertEqual(CloudLinkNotice.title(link("paused")), "Its cloud box is paused")
        XCTAssertEqual(CloudLinkNotice.title(link("deleted")), "Its cloud box was deleted")
        XCTAssertEqual(CloudLinkNotice.title(link("something-new")), "Disconnected from its cloud box")
    }

    func testAge() {
        func age(_ s: Double) -> String { CloudLinkNotice.age(sinceMs: now.timeIntervalSince1970 * 1000 - s * 1000, now: now) }
        XCTAssertEqual(age(5), "just now")
        XCTAssertEqual(age(-30), "just now")
        XCTAssertEqual(age(720), "12 min ago")
        XCTAssertEqual(age(3 * 3600 + 5), "3 h ago")
        XCTAssertEqual(age(86_400 + 5), "1 day ago")
        XCTAssertEqual(age(3 * 86_400), "3 days ago")
    }

    func testSubtitleSaysWhatIsShownOrMissing() {
        XCTAssertEqual(CloudLinkNotice.subtitle(link("detached"), hasCache: true, now: now), "Showing the last update from 12 min ago. Read-only.")
        XCTAssertEqual(CloudLinkNotice.subtitle(link("detached", agoSeconds: nil), hasCache: true, now: now), "Showing the last update. Read-only.")
        XCTAssertTrue(CloudLinkNotice.subtitle(link("detached"), hasCache: false, now: now).hasPrefix("Nothing was kept"))
    }

    func testKeptIsNilForNothingOrBlanks() {
        XCTAssertNil(CloudLinkNotice.kept(nil))
        XCTAssertNil(CloudLinkNotice.kept(" \n\t\n"))
        XCTAssertEqual(CloudLinkNotice.kept("● done"), "● done")
        XCTAssertTrue(CloudLinkNotice.label(link("paused"), hasCache: true, now: now).hasPrefix("Its cloud box is paused. Showing"))
    }

    func testTailDropsBlankTrailingRowsAndKeepsTheEnd() {
        XCTAssertEqual(CloudLinkNotice.tail("a\nb\nc\n\n  \n", lines: 2), "b\nc")
        XCTAssertEqual(CloudLinkNotice.tail("", lines: 5), "")
        let huge = (0..<10_000).map(String.init).joined(separator: "\n")
        XCTAssertEqual(CloudLinkNotice.tail(huge, lines: 60).components(separatedBy: "\n").count, 60)
    }
}

/// The words for each empty state of a cloud Session's chat (`CloudChatNotice`).
final class CloudChatNoticeTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private var nowMs: Double { now.timeIntervalSince1970 * 1000 }
    private func chat(_ reason: String?, readAgo: Double? = nil, nextIn: Double? = nil, screenAgo: Double? = nil, failures: Int? = nil) -> CloudChatState {
        CloudChatState(source: "none", reason: reason, readAt: readAgo.map { nowMs - $0 * 1000 }, screenAt: screenAgo.map { nowMs - $0 * 1000 }, failures: failures, nextReadAt: nextIn.map { nowMs + $0 * 1000 })
    }
    private func link(attempt: Int?, nextIn: Double?) -> CloudLink {
        CloudLink(state: "reconnecting", detail: "", canReconnect: nil, since: nowMs, attempt: attempt, nextAt: nextIn.map { nowMs + $0 * 1000 })
    }

    func testEachEmptyStateHasItsOwnTitle() {
        let titles = ["mirror-down", "reading-failed", "no-transcript", "box-paused", "box-deleted", "idle-empty"].map { CloudChatNotice.empty(chat($0), link: nil, now: now)?.title }
        XCTAssertEqual(titles, ["Mirror disconnected, reattaching", "The box is not answering", "No transcript yet", "Box paused", "Box deleted", "Idle, no messages"])
        XCTAssertFalse(titles.contains("Waiting for its first message"))
        XCTAssertNil(CloudChatNotice.empty(chat(nil), link: nil, now: now))
        XCTAssertNil(CloudChatNotice.empty(nil, link: nil, now: now))
        XCTAssertNil(CloudChatNotice.empty(chat("something-new"), link: nil, now: now))
    }

    func testMirrorDownSaysAttemptAndNextTry() {
        XCTAssertTrue(CloudChatNotice.empty(chat("mirror-down"), link: link(attempt: 3, nextIn: 30), now: now)!.subtitle.contains("attempt 3, next in 30 s"))
        XCTAssertTrue(CloudChatNotice.empty(chat("mirror-down"), link: link(attempt: 0, nextIn: nil), now: now)!.subtitle.contains("starting"))
        XCTAssertEqual(CloudChatNotice.progress(link(attempt: 7, nextIn: 120), now: now), "attempt 7, next in 2 min")
        XCTAssertEqual(CloudChatNotice.progress(link(attempt: 2, nextIn: -5), now: now), "attempt 2")
    }

    func testStripOnlyWhileMessagesAreShownAndSomethingIsOff() {
        XCTAssertNil(CloudChatNotice.strip(chat(nil), link: nil, now: now))
        XCTAssertNil(CloudChatNotice.strip(chat("no-transcript"), link: nil, now: now))
        XCTAssertTrue(CloudChatNotice.strip(chat("mirror-down"), link: link(attempt: 2, nextIn: 15), now: now)!.contains("still live from the box"))
        let failed = CloudChatNotice.strip(chat("reading-failed", readAgo: 120, nextIn: 8), link: nil, now: now)!
        XCTAssertTrue(failed.contains("2 min ago") && failed.contains("in 8 s"), failed)
    }

    func testScreenAgeForShowTerminal() {
        XCTAssertEqual(CloudChatNotice.screenAge(chat("mirror-down", screenAgo: 720), now: now), "last screen 12 min ago")
        XCTAssertNil(CloudChatNotice.screenAge(chat("mirror-down"), now: now))
    }
}
