import XCTest
@testable import Shephrd

/// Snooze (Models/Snooze.swift, shared with the iPhone): the quick picks land where their labels say, and the
/// `attention` event's `snoozed` list decodes (nil from a server without snooze).
final class SnoozeTests: XCTestCase {
    private var cal: Calendar = {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "Asia/Kolkata")!
        return c
    }()

    private func date(_ y: Int, _ m: Int, _ d: Int, _ h: Int, _ min: Int = 0) -> Date {
        cal.date(from: DateComponents(year: y, month: m, day: d, hour: h, minute: min))!
    }

    func testPresets() {
        // Tuesday 24 Nov 2026, 13:30.
        let now = date(2026, 11, 24, 13, 30)
        XCTAssertEqual(SnoozePreset.hour.date(from: now, calendar: cal), date(2026, 11, 24, 14, 30))
        XCTAssertEqual(SnoozePreset.threeHours.date(from: now, calendar: cal), date(2026, 11, 24, 16, 30))
        XCTAssertEqual(SnoozePreset.tomorrow.date(from: now, calendar: cal), date(2026, 11, 25, 9))
        XCTAssertEqual(SnoozePreset.nextWeek.date(from: now, calendar: cal), date(2026, 11, 30, 9))
        // On a Monday, next week is the Monday after.
        XCTAssertEqual(SnoozePreset.nextWeek.date(from: date(2026, 11, 30, 8), calendar: cal), date(2026, 12, 7, 9))
    }

    func testAttentionEventSnoozed() throws {
        let item = #"{"id":"pr:x","workspaceId":"w1","kind":"pr","title":"T","summary":"","at":1,"orchestratorId":null,"paneId":null,"requestId":null,"pr":null,"options":[],"actions":[]}"#
        let snoozedItem = item.replacingOccurrences(of: #""actions":[]"#, with: #""actions":[],"snooze":{"until":5000,"at":1000}"#)
        let with = #"{"type":"attention","workspaceId":"w1","items":[],"snoozed":[\#(snoozedItem)],"quiet":["pr:x"]}"#
        guard case .attention(_, let items, let snoozed, _, _) = try JSONDecoder().decode(ServerEvent.self, from: Data(with.utf8)) else { return XCTFail() }
        XCTAssertEqual(items.count, 0)
        XCTAssertEqual(snoozed?.first?.snooze?.until, 5000)
        let without = #"{"type":"attention","workspaceId":"w1","items":[\#(item)]}"#
        guard case .attention(_, _, let none, _, _) = try JSONDecoder().decode(ServerEvent.self, from: Data(without.utf8)) else { return XCTFail() }
        XCTAssertNil(none, "an older server sends no snoozed list: keep what we have")
    }

    func testWokeFlagDecodes() throws {
        let base = #"{"id":"pr:x","workspaceId":"w1","kind":"pr","title":"T","summary":"","at":1,"orchestratorId":null,"paneId":null,"requestId":null,"pr":null,"options":[],"actions":[]"#
        let plain = try JSONDecoder().decode(AttentionItem.self, from: Data((base + "}").utf8))
        XCTAssertNil(plain.woke)
        let woke = try JSONDecoder().decode(AttentionItem.self, from: Data((base + #","woke":true}"#).utf8))
        XCTAssertEqual(woke.woke, true)
    }
}
