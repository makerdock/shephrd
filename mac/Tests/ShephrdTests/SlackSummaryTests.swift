import Foundation
import XCTest
@testable import Shephrd

/// The Overview's Slack card: the wire shape (`SlackSummary` in packages/shared: the triage list), when the card hides,
/// and the window's label.
final class SlackSummaryTests: XCTestCase {
    func testDecodesTheServerShapeAndTheSseEvent() throws {
        let json = """
        {"type":"slack-summary","summary":{"state":"ready","windowStart":1764000000000,"generatedAt":1764040000000,"refreshing":false,
         "source":"model","error":null,"team":"Demo Co","items":[
          {"id":"D1:1.2","kind":"ask","summary":"Review the PR","who":"Maya","channel":"Maya","channelKind":"dm","at":1764039000000,
           "permalink":"https://demo.slack.com/archives/D1/p12","messages":1,"addressed":["dm"],"work":null},
          {"id":"C1:3.4","kind":"bug","summary":"Login 500s","who":"Bo","channel":"#eng","channelKind":"channel","at":1764038000000,
           "permalink":null,"messages":2,"addressed":[],"work":{"workspaceId":"w1","requestId":"req_1","at":1764039500000,
           "status":"in-progress","orchestratorId":"w1:t2","paneId":"p1","sessionLabel":"Fix login"}}]}}
        """
        let ev = try JSONDecoder().decode(ServerEvent.self, from: Data(json.utf8))
        guard case .slackSummary(let s) = ev else { return XCTFail("expected slack-summary, got \(ev)") }
        XCTAssertTrue(s.isReady)
        XCTAssertTrue(s.showsCard)
        let ask = try XCTUnwrap(s.items.first)
        XCTAssertEqual(ask.kindLabel, "Ask")
        XCTAssertEqual(ask.whoAndWhere, "Maya")  // a DM: the channel is the person
        XCTAssertEqual(ask.url?.host, "demo.slack.com")
        let bug = s.items[1]
        XCTAssertEqual(bug.kindLabel, "Bug")
        XCTAssertEqual(bug.whoAndWhere, "Bo in #eng")
        XCTAssertEqual(bug.work?.statusLabel, "In progress")
        XCTAssertEqual(bug.work?.orchestratorId, "w1:t2")
        XCTAssertTrue(bug.accessibilityText.contains("In progress"))
    }

    func testTheCardHidesWhenThereIsNothingToTriage() throws {
        let empty = try JSONDecoder().decode(SlackSummary.self, from: Data(
            #"{"state":"ready","windowStart":1,"generatedAt":2,"refreshing":false,"source":"model","items":[],"error":null,"team":null}"#.utf8))
        XCTAssertFalse(empty.showsCard)
        // Still shown when Slack has to be set up.
        let off = try JSONDecoder().decode(SlackSummary.self, from: Data(
            #"{"state":"not-connected","windowStart":1,"generatedAt":null,"refreshing":false,"source":"model","items":[],"error":null,"team":null}"#.utf8))
        XCTAssertTrue(off.needsSlack)
        XCTAssertTrue(off.showsCard)
        // An older server's `groups` shape decodes to no items, so the card hides rather than failing.
        let old = try JSONDecoder().decode(SlackSummary.self, from: Data(
            #"{"state":"ready","windowStart":1,"generatedAt":2,"refreshing":false,"source":"model","groups":[],"error":null,"team":null}"#.utf8))
        XCTAssertFalse(old.showsCard)
    }

    func testReplacingAnItem() {
        let demo = SlackSummary.demo()
        let first = demo.items[0]
        XCTAssertEqual(demo.replacing(first.id, with: nil).items.count, demo.items.count - 1)
        var sent = first
        sent.work = SlackTriageWork(workspaceId: "w", requestId: "", at: 0, status: "open", orchestratorId: nil, paneId: nil, sessionLabel: nil)
        XCTAssertEqual(demo.replacing(first.id, with: sent).items[0].work?.statusLabel, "Sent")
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
