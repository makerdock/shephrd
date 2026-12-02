import Foundation
import XCTest
@testable import Shephrd

/// The Move tab's values: rows, groups, search, the two Select all scopes, the disk maths, and decoding.
@MainActor
final class MachineMoveSelectionTests: XCTestCase {
    private typealias F = MachineMoveFixtures

    func testGroupsByRepo() {
        let groups = F.selection().groups
        XCTAssertEqual(groups.first?.rows.map(\.id), ["w1", "w2"])
        XCTAssertEqual(groups.first?.isShared, true)
        XCTAssertEqual(groups.filter { $0.repo == nil }.map { $0.rows.map(\.id) }, [["w4"]], "no repo is a group of its own")
    }

    func testSearchAndFilter() {
        XCTAssertEqual(F.selection(search: "STORE check").shown.map(\.id), ["w2"])
        XCTAssertEqual(F.selection(search: "acme/billing").shown.map(\.id), ["w3"])
        XCTAssertEqual(F.selection(filter: .archived).shown.map(\.id), ["w6", "w7"])
        XCTAssertEqual(F.selection(filter: .active).shown.count, 5)
        XCTAssertEqual(F.selection().shown.count, 7)
    }

    func testBlockedRepolessAndMovedRowsAreNeverSelected() {
        var s = F.selection()
        s.selectAllOnSource()
        XCTAssertEqual(s.selected, ["w1", "w2", "w3", "w6"])
        for id in ["w4", "w5", "w7", "nope"] { s.toggle(id) }
        XCTAssertEqual(s.selected, ["w1", "w2", "w3", "w6"])
        XCTAssertEqual(s.rows.first { $0.id == "w7" }?.reason, "Moved to Core box")
    }

    func testBothSelectAllScopes() {
        var s = F.selection(search: "storefront")
        XCTAssertEqual(s.selectShownLabel, "Select all 2 shown")
        XCTAssertEqual(s.selectSourceLabel("Core box"), "Select all 4 on Core box")
        s.toggle("w3")
        s.selectAllShown()
        XCTAssertEqual(s.selected, ["w1", "w2", "w3"])
        XCTAssertEqual(s.hiddenSelected, 1)
        s.selectAllOnSource()
        XCTAssertEqual(s.selected.count, 4)
    }

    func testAMoveAfterAnOlderMoveIsSelectableOnlyByItsLatestExport() {
        var s = MoveSelection()
        var newer = F.export("w7", "data-pipeline", F.github("acme", "pipeline"))
        newer.createdAt = F.movedExport.createdAt + 1000
        s.update(inventory: F.inventory, exports: [newer, F.movedExport])
        XCTAssertEqual(s.rows.first { $0.id == "w7" }?.selectable, true)
    }

    func testGroupMembersMoveInOrder() {
        var s = MoveSelection()
        var inv = F.inventory
        inv.projects.swapAt(1, 2)
        s.update(inventory: inv, exports: [])
        s.selectAllOnSource()
        XCTAssertEqual(Array(s.ordered.map(\.id).prefix(3)), ["w1", "w2", "w3"])
    }

    func testARowThatCanNoLongerMoveDropsOut() {
        var s = F.selection(select: ["w1"])
        var inv = F.inventory
        inv.projects[0].blockers = ["Gone."]
        s.update(inventory: inv, exports: [])
        XCTAssertEqual(s.selected, [])
    }

    // MARK: Disk

    func testDisk() {
        let shared = [F.export("w1", "a", F.repo, need: 6), F.export("w2", "b", F.repo, need: 4)]
        let d = MoveDisk(storage: F.storage, exports: shared)
        XCTAssertEqual(d.required, 10 * F.gb)
        XCTAssertTrue(d.isUpperBound)
        XCTAssertTrue(d.fits)
        XCTAssertTrue(MoveDisk(storage: F.tightStorage, exports: shared).isShort)
        XCTAssertFalse(MoveDisk(storage: F.storage, exports: [shared[0]]).isUpperBound)
        XCTAssertNil(MoveDisk(storage: F.storage, exports: []).required, "before any scan there is only free space")
        XCTAssertFalse(MoveDisk(storage: nil, exports: shared).fits)
        var huge = shared
        for i in huge.indices { huge[i].estimate!.requiredBytes = .max }
        XCTAssertEqual(MoveDisk(storage: F.storage, exports: huge).required, .max)
    }

    func testSourceUsage() {
        var exports = [F.export("w1", "a", F.repo, need: 6), F.export("w2", "b", F.github("acme", "b"), need: 4)]
        exports[0].estimate!.sourceUsageBytes = 9_400_000_000
        exports[1].estimate!.sourceUsageBytes = 600_000_000
        let d = MoveDisk(storage: F.storage, exports: exports)
        XCTAssertEqual(d.sourceUsage, 10 * F.gb)
        XCTAssertEqual(d.totalUsageWords(on: "This Mac"), "On This Mac they use about 10 GB (estimate, without dependencies and build output).")
        XCTAssertEqual(MoveDisk.usageWords(9_400_000_000, on: "This Mac"), "Uses about 9.4 GB on This Mac (estimate, without dependencies and build output)")
        exports[1].repo = F.repo
        XCTAssertEqual(MoveDisk(storage: F.storage, exports: exports).totalUsageWords(on: "This Mac"),
                       "On This Mac they use about 10 GB (estimate, without dependencies and build output; upper bound: some share one repo).")
        XCTAssertNil(MoveDisk(storage: F.storage, exports: []).totalUsageWords(on: "This Mac"))
        exports[0].estimate!.sourceUsageBytes = .max
        XCTAssertEqual(MoveDisk(storage: nil, exports: exports).sourceUsage, .max)
    }

    func testWhatToDoWithTwoLiveCopies() {
        func p(_ hold: MoveHold) -> MoveProject {
            MoveProject(workspaceId: "w", name: "a", export: F.export("w", "a", F.repo), job: F.job("w", "a", F.repo, state: "done", step: "receipt"), phase: .unarchived("x", hold))
        }
        func does(_ hold: MoveHold) -> [String] { MoveAction.available(for: p(hold)).map { $0.label(for: p(hold)) } }
        func says(_ hold: MoveHold) -> String? { MoveProgressText.guidance(p(hold), source: "S", destination: "D") }
        XCTAssertEqual(does(.notAsked), ["Finish"])
        XCTAssertEqual(does(.unreachable), ["Try again"])
        XCTAssertEqual(does(.pairAgain), ["Try again"])
        XCTAssertEqual(does(.agentWorking), ["Try again"])
        XCTAssertEqual(says(.agentWorking), "Try again once the agent on S is done.")
        XCTAssertEqual(does(.changed), [], "it would be refused again, and the destination takes a project once")
        XCTAssertEqual(says(.changed), "Bring the later work from S to D with git, keep using one copy, and archive the one on S by hand.")
        XCTAssertEqual(MoveProgressText.detail(p(.changed), source: "S", destination: "D"), "This project is now live on both machines, S and D. x")
        let named = MoveProject(workspaceId: "w", name: "a", export: F.export("w", "a", F.repo), job: F.job("w", "a", F.repo, state: "done", step: "receipt"),
                                phase: .unarchived("S can’t finish the move: y. Nothing was archived on S.", .changed))
        XCTAssertEqual(MoveProgressText.detail(named, source: "S", destination: "D"),
                       "This project is now live on both machines. S can’t finish the move: y. Nothing was archived on S.", "the server's sentence names S once")
        XCTAssertEqual(MoveProgressText.commandLead("GitHub isn’t signed in on D. Sign in, then go on.", destination: "D"), "Run this there:")
        XCTAssertEqual(MoveProgressText.commandLead("GitHub isn’t signed in on this machine.", destination: "D"), "Run this on D:")
    }

    // MARK: Decoding

    func testUnknownStatesAndCodesDecodeAndShow() throws {
        let json = #"""
        {"id":"j","exportId":"e","name":"app","repo":{"key":"github.com/a/b","owner":"a","repo":"b"},"state":"melting","step":"defrost","done":["preflight","thaw"],
         "progress":null,"problem":{"code":"weather","message":"It is too warm.","command":null},
         "assist":{"state":"pondering","step":"defrost","paneId":null,"attempts":1,"maxAttempts":3,"note":null},
         "estimate":{"sourceUsageBytes":1,"blobBytes":1,"stagingBytes":1,"cloneBytes":1,"worktreeBytes":1,"headroomBytes":1,"requiredBytes":6},"storage":null,
         "blobsStored":[],"workspaceId":null,"root":null,"renamedBranches":[{"from":"x","to":"migrated/x"}],"receipt":null,"createdAt":1,"updatedAt":2}
        """#
        let job = try JSONDecoder().decode(MigrationJob.self, from: Data(json.utf8))
        let out = MachineMoveRelay.settled(job)
        XCTAssertEqual(out.phase, .stopped(MigrationProblem(code: "weather", message: "It is too warm.", command: nil)))
        let p = MoveProject(workspaceId: "w", name: "app", job: job, phase: out.phase)
        XCTAssertEqual(MoveProgressText.title(p), "Failed: defrost")
        XCTAssertEqual(MoveProgressText.detail(p, source: "a", destination: "b"), "It is too warm.")
        XCTAssertEqual(MoveAction.available(for: p), [.retry, .cancel])
        XCTAssertEqual(MoveProgressText.assist(job.assist!), "Agent: pondering, attempt 1 of 3.")
    }

    func testExportAndReceiptDecode() throws {
        let json = #"""
        {"exportId":"e","workspaceId":"w1","name":"app","repo":null,"state":"blocked","blockers":[{"kind":"gravity","message":"Too heavy.","paths":["a/b"]}],"error":null,
         "manifestSha256":null,"manifestBytes":0,"blobCount":0,"estimate":null,"receipt":{"exportId":"e","manifestSha256":"s","destination":{"serverId":"d","name":"dst"},
         "workspaceId":"w9","counts":{"requests":2},"blobs":1,"heads":{"main":"abc"},"verifiedAt":5},"createdAt":1,"updatedAt":2}
        """#
        let e = try JSONDecoder().decode(MigrationExport.self, from: Data(json.utf8))
        XCTAssertEqual(e.blockers.first?.kind, "gravity")
        XCTAssertEqual(e.receipt?.destination.name, "dst")
        XCTAssertFalse(MoveProject(workspaceId: "w1", name: "app", export: e).isReady)
    }

    // MARK: The manifest's file

    func testTheManifestFileIsPrivateAndLeftoversGo() throws {
        let dir = FileManager.default.temporaryDirectory.appending(path: "move-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = try MoveScratch.create(in: dir)
        let mode = { (u: URL) in (try FileManager.default.attributesOfItem(atPath: u.path)[.posixPermissions] as? Int) }
        XCTAssertEqual(try mode(file), 0o600)
        XCTAssertEqual(try mode(dir), 0o700)
        MoveScratch.removeLeftovers(in: dir)
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    }

    /// `--render-machine-move` covers these states.
    func testTheRenderHasEveryState() {
        XCTAssertGreaterThanOrEqual(MachineMoveSnapshot.states().count, 10)
    }
}
