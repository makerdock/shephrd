import Foundation
import XCTest
@testable import Shephrd

/// The Overview's Slack card: the wire shape (`SlackSummary` in packages/shared) and the window's label.
final class SlackSummaryTests: XCTestCase {
    func testDecodesTheServerShapeAndTheSseEvent() throws {
        let json = """
        {"type":"slack-summary","summary":{"state":"ready","windowStart":1764000000000,"generatedAt":1764040000000,"refreshing":false,
         "source":"model","error":null,"team":"Demo Co","groups":[{"id":"D1","channel":"Maya","kind":"dm","reasons":["dm","mention"],
         "lastActivityAt":1764039000000,"messages":3,"items":[{"id":"D1:1.2","who":"Maya","gist":"Asks for a review","at":1764039000000,
         "permalink":"https://demo.slack.com/archives/D1/p12","mention":true}]}]}}
        """
        let ev = try JSONDecoder().decode(ServerEvent.self, from: Data(json.utf8))
        guard case .slackSummary(let s) = ev else { return XCTFail("expected slack-summary, got \(ev)") }
        XCTAssertTrue(s.isReady)
        XCTAssertEqual(s.groups.first?.symbol, "person")
        XCTAssertTrue(s.groups.first?.mentionsYou == true)
        XCTAssertEqual(s.groups.first?.items.first?.url?.host, "demo.slack.com")
    }

    func testDecodesTheNotConnectedState() throws {
        let json = #"{"state":"not-connected","windowStart":1,"generatedAt":null,"refreshing":false,"source":"model","groups":[],"error":null,"team":null}"#
        let s = try JSONDecoder().decode(SlackSummary.self, from: Data(json.utf8))
        XCTAssertTrue(s.needsSlack)
        XCTAssertTrue(s.groups.isEmpty)
    }

    func testWindowLabel() {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "Asia/Kolkata")!  // not this Mac's zone: the label must use the calendar's
        cal.locale = Locale(identifier: "en_US")
        let now = cal.date(from: DateComponents(year: 2026, month: 11, day: 24, hour: 9))!
        let ninePMYesterday = cal.date(from: DateComponents(year: 2026, month: 11, day: 23, hour: 21))!
        let midnight = cal.startOfDay(for: now)
        let label = SlackSummary.windowLabel(start: ninePMYesterday, now: now, calendar: cal)
        XCTAssertTrue(label.hasPrefix("Since 9:00"), label)
        XCTAssertTrue(label.hasSuffix("PM yesterday"), label)
        XCTAssertEqual(SlackSummary.windowLabel(start: midnight, now: now, calendar: cal), "Since midnight")
    }
}
