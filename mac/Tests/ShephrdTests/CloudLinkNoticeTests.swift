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
