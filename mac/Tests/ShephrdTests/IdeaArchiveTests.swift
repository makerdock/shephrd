import XCTest
@testable import Shephrd

/// Archived ideas: the wire fields decode (and an older server's idea, without them, still does), archived ideas leave
/// the Ideas list for its "N archived" footer, and ⌘K lists them too, tagged, after the ideas still in the list.
@MainActor
final class IdeaArchiveTests: XCTestCase {
    private func idea(_ id: String, archived: IdeaArchiveReason? = nil, updatedAt: String = "2026-11-24T08:00:00Z") -> Idea {
        var i = IdeaFixtures.ideas[0]
        i.id = id
        i.name = id
        i.graduatedTo = nil
        i.updatedAt = updatedAt
        i.archived = archived.map { IdeaArchive(at: "2026-11-25T10:00:00Z", reason: $0) }
        return i
    }

    func testDecodesArchiveFieldsAndOlderServers() throws {
        let json = """
        {"id":"a","name":"A","pitch":"","root":null,"items":[],"done":0,"createdAt":"2026-11-01T00:00:00Z",
         "updatedAt":"2026-11-02T00:00:00Z","lastActivityAt":"2026-11-02T00:00:00Z",
         "archived":{"at":"2026-11-08T00:00:00Z","reason":"stale"},"unarchivedAt":null}
        """
        let a = try JSONDecoder().decode(Idea.self, from: Data(json.utf8))
        XCTAssertTrue(a.isArchived)
        XCTAssertEqual(a.archived?.reason, .stale)
        XCTAssertEqual(a.archiveLabel, "No activity for 5 days")
        XCTAssertEqual(a.archiveDetail, "Archived · No activity for 5 days")
        XCTAssertEqual(a.lastActivityAt, "2026-11-02T00:00:00Z")

        let old = try JSONDecoder().decode(Idea.self, from: Data(IdeaDecodingTests.sample.utf8))
        XCTAssertFalse(old.isArchived)
        XCTAssertNil(old.archiveLabel)

        let future = try JSONDecoder().decode(Idea.self, from: Data(json.replacingOccurrences(of: "\"stale\"", with: "\"someday\"").utf8))
        XCTAssertEqual(future.archived?.reason, .unknown)
        XCTAssertEqual(future.archiveDetail, "Archived")
    }

    func testArchivedIdeasLeaveTheListForTheFooter() {
        let list = [idea("live"), idea("old", archived: .stale), idea("grad", archived: .graduated), idea("mine", archived: .manual)]
        XCTAssertEqual(IdeaProgressSummary.visible(list).map(\.id), ["live"])
        XCTAssertEqual(Set(IdeaProgressSummary.archived(list).map(\.id)), ["old", "grad", "mine"])
    }

    func testPaletteListsArchivedIdeasAfterLiveOnes() {
        let c = [
            PaletteSearch.IdeaCandidate(id: "old", name: "plant pal", updatedAt: "2026-11-24T09:00:00Z", archived: true),
            PaletteSearch.IdeaCandidate(id: "live", name: "tiny ledger", updatedAt: "2026-11-20T09:00:00Z", archived: false),
            PaletteSearch.IdeaCandidate(id: "new", name: "reaction", updatedAt: "2026-11-24T10:00:00Z", archived: false),
        ]
        XCTAssertEqual(PaletteSearch.ideas(c, query: ""), ["new", "live", "old"])
        XCTAssertEqual(PaletteSearch.ideas(c, query: "plant"), ["old"], "an archived idea is found by name")
        XCTAssertEqual(PaletteSearch.ideas(c, query: "zzz"), [])
    }

    func testPickingAnArchivedIdeaInThePaletteUnarchivesAndOpensIt() async {
        let store = AppStore(demo: true)
        store.ideas = [idea("old", archived: .stale)]
        store.openIdeaFromPalette(store.ideas[0])
        XCTAssertEqual(store.selectedIdeaId, "old")
        for _ in 0..<50 where store.ideas[0].isArchived { await Task.yield() }
        XCTAssertFalse(store.ideas[0].isArchived)
        XCTAssertNotNil(store.ideas[0].unarchivedAt)
        XCTAssertEqual(store.sidebarIdeas.map(\.id), ["old"])
    }
}
