import Foundation
import XCTest
@testable import Shephrd

/// Settings → Memory: the wire models decode from the server's JSON, the filters become `GET /memory`'s query, and the list
/// pages, deletes and says what an older server can't do.
@MainActor
final class MemoryTests: XCTestCase {
    private let json = """
    {"entries":[
      {"id":42,"kind":"preference","workspaceId":"wA","ref":"agent:wA","text":"Keep replies short.","ts":1764000000000,"stale":false,"folded":2},
      {"id":41,"kind":"from-the-future","workspaceId":"","ref":"x","text":"Line one\\n  line two","ts":1763000000000,"stale":true,"folded":0}],
     "nextBefore":"1763000000000.41","total":4412}
    """

    private func entry(_ id: Int, folded: Int = 0) -> MemoryEntry {
        MemoryEntry(id: id, kind: .note, workspaceId: "wA", ref: "r", text: "memory \(id)", ts: Double(id), stale: false, folded: folded)
    }

    private func page(_ ids: [Int], next: String? = nil, total: Int) -> MemoryPage {
        MemoryPage(entries: ids.map { entry($0) }, nextBefore: next, total: total)
    }

    func testDecodesAPageAndADelete() throws {
        let p = try JSONDecoder().decode(MemoryPage.self, from: Data(json.utf8))
        XCTAssertEqual(p.entries.map(\.id), [42, 41])
        XCTAssertEqual(p.entries.map(\.kind), [.preference, .unknown])
        XCTAssertEqual(p.entries[0].folded, 2)
        XCTAssertTrue(p.entries[1].stale)
        XCTAssertEqual(p.entries[0].date, Date(timeIntervalSince1970: 1_764_000_000))
        XCTAssertEqual(p.entries[1].excerpt(), "Line one line two")
        XCTAssertEqual(p.nextBefore, "1763000000000.41")
        XCTAssertEqual(p.total, 4412)
        let last = try JSONDecoder().decode(MemoryPage.self, from: Data("{\"entries\":[],\"nextBefore\":null,\"total\":0}".utf8))
        XCTAssertNil(last.nextBefore)
        XCTAssertEqual(try JSONDecoder().decode(MemoryDeleteResult.self, from: Data("{\"removed\":[40,42]}".utf8)).removed, [40, 42])
    }

    func testTheFilterBecomesTheQuery() {
        func value(_ f: MemoryFilter, _ name: String, before: String? = nil) -> String? {
            f.queryItems(before: before).first { $0.name == name }?.value
        }
        let all = MemoryFilter()
        XCTAssertFalse(all.narrows)
        XCTAssertNil(value(all, "workspaceId"))
        XCTAssertNil(value(all, "kind"))
        XCTAssertNil(value(all, "q"))
        XCTAssertNil(value(all, "before"))
        XCTAssertEqual(value(all, "stale"), "1")
        XCTAssertEqual(value(MemoryFilter(scope: .global), "workspaceId"), "", "global is an empty id, not a missing one")
        let f = MemoryFilter(scope: .workspace("wA"), kind: .fact, query: "  staging ")
        XCTAssertTrue(f.narrows)
        XCTAssertEqual(value(f, "workspaceId"), "wA")
        XCTAssertEqual(value(f, "kind"), "fact")
        XCTAssertEqual(value(f, "q"), "staging")
        XCTAssertEqual(value(f, "before", before: "5.4"), "5.4")
        XCTAssertFalse(MemoryFilter(query: "   ").narrows)
    }

    func testAPlusInTheSearchReachesTheServer() {
        let req = APIClient().request("GET", "memory", query: MemoryFilter(query: "C++ build").queryItems(before: nil))
        XCTAssertEqual(req.url?.query(percentEncoded: true), "limit=50&stale=1&q=C%2B%2B%20build")
    }

    func testEveryKindButUnknownCanBeFiltered() {
        XCTAssertEqual(MemoryKind.listed.count, 10)
        XCTAssertFalse(MemoryKind.listed.contains(.unknown))
        XCTAssertEqual(Set(MemoryKind.listed.map(\.title)).count, 10)
    }

    func testPagesThenDeletesWithWhatWentAlong() async {
        let model = MemoryListModel()
        let first = page([9, 8], next: "8.8", total: 3), second = page([8, 7], total: 3)
        model.connect(serverId: "s", fetch: { _, before in before == nil ? first : second }, remove: { MemoryDeleteResult(removed: [$0, 7, 3]) })
        await model.load(MemoryFilter())
        XCTAssertEqual(model.phase, .loaded)
        XCTAssertEqual(model.entries.map(\.id), [9, 8])
        await model.loadMore()
        XCTAssertEqual(model.entries.map(\.id), [9, 8, 7], "a row both pages carry is listed once")
        XCTAssertNil(model.nextBefore)
        await model.delete(entry(9))
        XCTAssertEqual(model.entries.map(\.id), [8], "a listed row that went along is gone too")
        XCTAssertEqual(model.total, 1)
        XCTAssertTrue(model.deleting.isEmpty)
    }

    func testAnOlderServerAndAFailure() async {
        let old = MemoryListModel()
        old.connect(serverId: "s", fetch: { _, _ in throw APIClient.APIError.http(status: 404, body: "Cannot GET /api/memory") },
                    remove: { _ in MemoryDeleteResult(removed: []) })
        await old.load(MemoryFilter())
        XCTAssertEqual(old.phase, .unsupported)

        let busy = MemoryListModel()
        busy.connect(serverId: "s", fetch: { _, _ in throw APIClient.APIError.http(status: 500, body: "") },
                     remove: { _ in MemoryDeleteResult(removed: []) })
        await busy.load(MemoryFilter())
        XCTAssertEqual(busy.phase, .failed("The server ran into a problem. Try again in a moment."))
    }

    func testAFailedDeleteKeepsTheRowAndAStaleListReloads() async {
        let model = MemoryListModel()
        let listed = page([9, 8], total: 2), fresh = page([8], total: 1)
        model.connect(serverId: "s", fetch: { _, _ in listed }, remove: { _ in throw APIClient.APIError.http(status: 500, body: "{\"error\":\"disk full\"}") })
        await model.load(MemoryFilter())
        await model.delete(entry(9))
        XCTAssertEqual(model.entries.map(\.id), [9, 8])
        XCTAssertEqual(model.actionError, "Disk full")

        // Deleted from another Mac already: the list is read again, with no error to show.
        model.connect(serverId: "s", fetch: { _, _ in fresh }, remove: { _ in throw APIClient.APIError.http(status: 404, body: "{\"error\":\"no memory with this id\"}") })
        await model.delete(entry(9))
        XCTAssertEqual(model.entries.map(\.id), [8])
        XCTAssertNil(model.actionError)
    }

    func testAnotherServerDropsTheRows() async {
        let model = MemoryListModel()
        let listed = page([9], total: 1)
        model.connect(serverId: "a", fetch: { _, _ in listed }, remove: { MemoryDeleteResult(removed: [$0]) })
        await model.load(MemoryFilter())
        model.connect(serverId: "b", fetch: { _, _ in listed }, remove: { MemoryDeleteResult(removed: [$0]) })
        XCTAssertTrue(model.entries.isEmpty)
        XCTAssertEqual(model.phase, .loading)
    }

    func testTheConfirmNamesWhatGoes() {
        let text = MemorySettingsView.confirmText(MemoryFixtures.entries[0], workspace: "lumen-app")
        XCTAssertTrue(text.contains("Keep replies short"))
        XCTAssertTrue(text.contains("Preference, lumen-app"))
        XCTAssertTrue(text.contains("2 older memories merged into it go too"))
        XCTAssertTrue(text.contains("The chat or card it came from stays"))
        XCTAssertFalse(MemorySettingsView.confirmText(entry(1), workspace: "x").contains("merged"))
    }

    func testTheDemoFilters() {
        XCTAssertEqual(MemoryFixtures.page(MemoryFilter(scope: .global)).entries.map(\.id), [6])
        XCTAssertEqual(MemoryFixtures.page(MemoryFilter(kind: .fact, query: "railway STAGING")).entries.map(\.id), [7])
    }
}
