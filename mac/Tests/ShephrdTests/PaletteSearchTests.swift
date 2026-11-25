import XCTest
@testable import Shephrd

/// The ⌘K palette: fuzzy matching (`PaletteSearch.score`), the Workspace order (`PaletteSearch.workspaces`), and the
/// store wiring that records visits and selects a Workspace (`PaletteStore.swift`).
final class PaletteSearchTests: XCTestCase {
    // MARK: PaletteSearch.score

    func testMatchesInOrderIgnoringCase() {
        XCTAssertNotNil(PaletteSearch.score("lvs", in: "levanto-sage"))
        XCTAssertNotNil(PaletteSearch.score("LEV", in: "levanto-sage"))
        XCTAssertNotNil(PaletteSearch.score("Cap App", in: "capacitr-app"))
        XCTAssertNil(PaletteSearch.score("svl", in: "levanto-sage"), "characters must appear in order")
        XCTAssertNil(PaletteSearch.score("levantoz", in: "levanto-sage"))
    }

    func testEmptyQueryMatchesEverything() {
        XCTAssertEqual(PaletteSearch.score("", in: "anything"), 0)
        XCTAssertEqual(PaletteSearch.score("  ", in: "anything"), 0)
    }

    func testPrefixAndRunsBeatScatteredMatches() {
        let prefix = PaletteSearch.score("lev", in: "levanto-sage")!
        let inside = PaletteSearch.score("lev", in: "build-level")!
        let scattered = PaletteSearch.score("lev", in: "billing-service")! // biLling-sErVice
        XCTAssertGreaterThan(prefix, inside)
        XCTAssertGreaterThan(inside, scattered)
        XCTAssertGreaterThan(PaletteSearch.score("con", in: "capacitr-contracts")!, PaletteSearch.score("con", in: "coinbase-oracle")!)
    }

    // MARK: PaletteSearch.workspaces

    private let candidates = [
        PaletteSearch.Candidate(id: "a", name: "capacitr-app", visitedAt: 300, archived: false),
        PaletteSearch.Candidate(id: "b", name: "capacitr-contracts", visitedAt: nil, archived: false),
        PaletteSearch.Candidate(id: "c", name: "levanto-sage", visitedAt: 200, archived: true),
        PaletteSearch.Candidate(id: "d", name: "simfleet", visitedAt: 100, archived: false),
        PaletteSearch.Candidate(id: "e", name: "docs-site", visitedAt: nil, archived: true),
        PaletteSearch.Candidate(id: "f", name: "billing", visitedAt: nil, archived: false),
    ]

    func testEmptyQueryIsMostRecentFirstAndCurrentLast() {
        XCTAssertEqual(PaletteSearch.workspaces(candidates, current: "a", query: ""), ["c", "d", "b", "f", "e", "a"])
    }

    func testNeverVisitedKeepServerOrderActiveBeforeArchived() {
        let fresh = candidates.map { PaletteSearch.Candidate(id: $0.id, name: $0.name, visitedAt: nil, archived: $0.archived) }
        XCTAssertEqual(PaletteSearch.workspaces(fresh, current: nil, query: ""), ["a", "b", "d", "f", "c", "e"])
    }

    func testQueryFiltersAndRanksByMatch() {
        XCTAssertEqual(PaletteSearch.workspaces(candidates, current: "d", query: "lvs"), ["c"])
        // Both start with "cap"; the shorter name is the closer match, current or not.
        XCTAssertEqual(PaletteSearch.workspaces(candidates, current: "a", query: "cap"), ["a", "b"])
        // An equal match: the current one goes after.
        let twins = [PaletteSearch.Candidate(id: "x", name: "web-one", visitedAt: 1, archived: false),
                     PaletteSearch.Candidate(id: "y", name: "web-two", visitedAt: nil, archived: false)]
        XCTAssertEqual(PaletteSearch.workspaces(twins, current: "x", query: "web"), ["y", "x"])
        XCTAssertEqual(PaletteSearch.workspaces(candidates, current: nil, query: "zzz"), [])
    }

    func testCurrentStillListedWhenItMatches() {
        XCTAssertEqual(PaletteSearch.workspaces(candidates, current: "d", query: "sim"), ["d"])
    }

    // MARK: Store

    @MainActor private func demoStore() -> AppStore {
        let suite = "dev.shephrd.test.palette"
        let prefs = UserDefaults(suiteName: suite)!
        prefs.removePersistentDomain(forName: suite)
        let store = AppStore(demo: true, prefs: prefs)
        DemoData.load(into: store)
        return store
    }

    @MainActor func testSelectingRecordsAVisitAndReordersThePalette() {
        let store = demoStore()
        store.select(workspace: "wD")
        store.select(workspace: "wC")
        store.select(workspace: "wB")
        let ids = store.paletteWorkspaces(query: "").map(\.id)
        XCTAssertEqual(ids.last, "wB", "the current Workspace is listed last")
        XCTAssertEqual(Array(ids.prefix(3)), ["wC", "wD", "wA"], "then most recently opened first")
        XCTAssertNotNil(store.prefs.dictionary(forKey: "workspaceVisitedAt"), "visits are kept across launches")
    }

    @MainActor func testPickingAWorkspaceSelectsItLikeTheSidebar() {
        let store = demoStore()
        store.showOverview = true
        store.select(workspace: "wC")
        XCTAssertEqual(store.selectedWorkspace?.id, "wC")
        XCTAssertFalse(store.showOverview)
    }
}
