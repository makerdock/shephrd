import XCTest
@testable import Shephrd

/// The scheduler run log (SchedulerLogsPanel.swift, SchedulerLogModel.swift): the wire types decode, the row words are
/// right, and the list model pages and refreshes without losing what is loaded.
@MainActor
final class SchedulerRunsTests: XCTestCase {
    private func run(_ id: Int, status: SchedulerRunStatus = .ok, text: String? = "done") -> SchedulerRun {
        SchedulerRun(id: id, kind: .reminder, itemId: "rm-1", workspaceId: "w1", startedAt: 1_700_000_000_000, finishedAt: 1_700_000_001_500,
                     status: status, trigger: .schedule, durationMs: 1500, text: text, truncated: false)
    }

    func testPageAndLastRunDecode() throws {
        let json = #"{"runs":[{"id":7,"kind":"routine","itemId":"rt-1","workspaceId":"w1","startedAt":1700000000000,"finishedAt":null,"status":"fired","trigger":"schedule","durationMs":null,"text":null,"truncated":false},{"id":6,"kind":"reminder","itemId":"rm-1","workspaceId":"w1","startedAt":1,"finishedAt":2,"status":"brand-new","trigger":"manual","durationMs":1,"text":"x","truncated":true}],"nextBefore":6}"#
        let page = try JSONDecoder().decode(SchedulerRunPage.self, from: Data(json.utf8))
        XCTAssertEqual(page.runs.map(\.id), [7, 6])
        XCTAssertEqual(page.nextBefore, 6)
        XCTAssertEqual(page.runs[0].status, .fired)
        XCTAssertNil(page.runs[0].finishedAt)
        XCTAssertEqual(page.runs[1].status, .unknown, "a status from a newer server reads as unknown, not a decode failure")
        XCTAssertTrue(page.runs[1].truncated)

        let empty = try JSONDecoder().decode(SchedulerRunPage.self, from: Data(#"{"runs":[],"nextBefore":null}"#.utf8))
        XCTAssertTrue(empty.runs.isEmpty)
        XCTAssertNil(empty.nextBefore)
    }

    func testReminderCarriesItsLastRunWhenTheServerSendsOne() throws {
        let items = DemoData.scheduled()
        XCTAssertEqual(items.reminders.first?.lastRun?.status, .ok)
        XCTAssertEqual(items.routines.first?.lastRun?.kind, .routine)
        let data = try JSONEncoder().encode(items)
        XCTAssertEqual(try JSONDecoder().decode(ScheduledItems.self, from: data).reminders.first?.lastRun?.id, items.reminders.first?.lastRun?.id)
        XCTAssertEqual(items.finishedReminders.first?.status, .done, "a fired one-off stays listed for its log")
        let wire = #"{"reminders":[],"routines":[]}"#
        XCTAssertTrue(try JSONDecoder().decode(ScheduledItems.self, from: Data(wire.utf8)).finishedReminders.isEmpty)
        var bare = items.reminders[1]
        bare.lastRun = nil
        let round = try JSONDecoder().decode(Reminder.self, from: JSONEncoder().encode(bare))
        XCTAssertNil(round.lastRun, "no lastRun key is fine")
    }

    func testRowWords() {
        XCTAssertEqual(SchedulerRunText.duration(nil), "—")
        XCTAssertEqual(SchedulerRunText.duration(420), "420 ms")
        XCTAssertEqual(SchedulerRunText.duration(1234), "1.2 s")
        XCTAssertEqual(SchedulerRunText.duration(34_400), "34 s")
        XCTAssertEqual(SchedulerRunText.duration(125_000), "2m 05s")
        XCTAssertEqual(SchedulerRunText.duration(3_780_000), "1h 03m")
        XCTAssertEqual(SchedulerRunText.duration(-5), "0 ms")
        XCTAssertEqual(SchedulerRunText.status(.fired), "Running")
        XCTAssertEqual(SchedulerRunText.summary(run(1, text: "\n\n  first line  \nsecond")), "first line")
        XCTAssertEqual(SchedulerRunText.summary(run(1, status: .failed, text: nil)), "Failed with no error text")
        XCTAssertEqual(SchedulerRunText.summary(run(1, text: "   ")), "Finished with no output")
        XCTAssertNil(SchedulerRunText.last(nil))
        XCTAssertEqual(SchedulerRunText.last(run(1, status: .fired)), "running now")
    }

    func testWhenIsRelativeToNow() {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "UTC")!
        let now = cal.date(from: DateComponents(year: 2026, month: 12, day: 9, hour: 15, minute: 0))!
        func at(_ d: Int, _ h: Int) -> Date { cal.date(from: DateComponents(year: 2026, month: 12, day: d, hour: h, minute: 2))! }
        XCTAssertEqual(SchedulerRunText.when(at(9, 14), now: now, calendar: cal), "14:02")
        XCTAssertEqual(SchedulerRunText.when(at(8, 9), now: now, calendar: cal), "Yesterday 09:02")
        XCTAssertEqual(SchedulerRunText.when(at(6, 9), now: now, calendar: cal), "Sun 09:02")
        XCTAssertEqual(SchedulerRunText.when(at(1, 9), now: now, calendar: cal), "Dec 1 09:02")
    }

    /// "Copy line" / "Copy all" on both apps: the Mac panel and the iPhone's `SchedulerLogsView` call these same functions.
    func testCopiedTextIsTheRowsAsShownInOrder() {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "UTC")!
        let now = Date(timeIntervalSince1970: 1_700_000_100) // 22:15 UTC; the runs started at 22:13
        let ok = run(3, text: "3 moving\n\nBilling fix is waiting")
        var failed = run(2, status: .failed, text: "timed out\n    at classify")
        failed.truncated = true
        var running = run(1, status: .fired, text: nil)
        running.durationMs = nil

        XCTAssertEqual(SchedulerRunText.lines([ok, failed, running], now: now, calendar: cal),
                       ["OK 22:13 1.5 s 3 moving", "Failed 22:13 1.5 s timed out", "Running 22:13 — Running…"])
        XCTAssertEqual(SchedulerRunText.lines([ok, failed], expanded: [2], now: now, calendar: cal),
                       ["OK 22:13 1.5 s 3 moving", "Failed 22:13 1.5 s\ntimed out\n    at classify\nOn schedule · Cut at 4 KB"],
                       "an open row copies its full text and note, as on screen")
        XCTAssertEqual(SchedulerRunText.line(run(4, text: ""), open: true, now: now, calendar: cal), "OK 22:13 1.5 s\nFinished with no output\nOn schedule")
        XCTAssertEqual(SchedulerRunText.line(run(5, status: .unknown, text: nil), now: now, calendar: cal), "Unknown 22:13 1.5 s", "no trailing space")
        XCTAssertTrue(SchedulerRunText.lines([]).isEmpty)
    }

    func testModelPagesAndKeepsOlderRowsOnRefresh() async {
        var served: [Int?] = []
        var newest = [run(10), run(9)]
        let model = SchedulerLogModel { before in
            served.append(before)
            if before == nil { return SchedulerRunPage(runs: newest, nextBefore: 9) }
            return SchedulerRunPage(runs: [self.run(8), self.run(7)], nextBefore: nil)
        }
        XCTAssertEqual(model.phase, .loading)
        await model.reload()
        XCTAssertEqual(model.runs.map(\.id), [10, 9])
        XCTAssertEqual(model.nextBefore, 9)
        await model.loadMore()
        XCTAssertEqual(model.runs.map(\.id), [10, 9, 8, 7])
        XCTAssertNil(model.nextBefore)
        await model.loadMore()
        XCTAssertEqual(served, [nil, 9], "nothing more to load: no request")

        newest = [run(11), run(10), run(9, status: .failed)]
        await model.reload()
        XCTAssertEqual(model.runs.map(\.id), [11, 10, 9, 8, 7], "the new run is added; the loaded older pages stay")
        XCTAssertEqual(model.runs[2].status, .failed, "an updated run replaces its old row")
    }

    func testModelKeepsRowsWhenARefreshFailsAndShowsAnErrorOnAFirstLoad() async {
        struct Boom: Error {}
        var fail = false
        let model = SchedulerLogModel { _ in
            if fail { throw Boom() }
            return SchedulerRunPage(runs: [self.run(1)], nextBefore: nil)
        }
        fail = true
        await model.reload()
        guard case .failed = model.phase else { return XCTFail("a first load that fails shows the error") }
        fail = false
        await model.retry()
        XCTAssertEqual(model.phase, .loaded)
        fail = true
        await model.reload()
        XCTAssertEqual(model.phase, .loaded, "a failed refresh leaves the list alone")
        XCTAssertEqual(model.runs.map(\.id), [1])
    }
}
