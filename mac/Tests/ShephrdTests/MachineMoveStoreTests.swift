import Foundation
import XCTest
@testable import Shephrd

/// The move store (`Store/MachineMoveStore.swift`): the flow, the record, resume, and what each project offers.
@MainActor
final class MachineMoveStoreTests: XCTestCase {
    private var suite = ""
    private var scratch: URL!

    override func setUp() async throws {
        suite = "shephrd.tests.\(UUID().uuidString)"
        scratch = FileManager.default.temporaryDirectory.appending(path: "move-test-\(UUID().uuidString)")
    }

    override func tearDown() async throws {
        FakeMove.lock.withLock { FakeMove.current = nil }
        APIClient.readOnly = false
        UserDefaults().removePersistentDomain(forName: suite)
        try? FileManager.default.removeItem(at: scratch)
    }

    private var defaults: UserDefaults { UserDefaults(suiteName: suite)! }

    private lazy var connections: ConnectionStore = {
        let c = ConnectionStore(defaults: UserDefaults(suiteName: suite + ".c")!, vault: MemoryVault())
        for (id, host) in [("a", FakeMove.source), ("b", FakeMove.destination)] {
            c.add(ServerConnection(id: id, name: id, baseURL: URL(string: "https://\(host)/api")!, expiresAt: Date().timeIntervalSince1970 * 1000 + 86_400_000), token: "secret-\(id)")
        }
        return c
    }()

    private func store(_ f: FakeMove) -> MachineMoveStore {
        let s = MachineMoveStore(defaults: defaults, client: { f.client($0.id == "a" ? FakeMove.source : FakeMove.destination, token: "secret-\($0.id)") },
                                 timing: MoveTiming(poll: .milliseconds(5), backoff: [.zero], sleep: { _ in try await Task.sleep(for: .milliseconds(1)) }), scratch: scratch)
        s.attach(connections, demo: false)
        if s.sourceId == nil { s.sourceId = "a"; s.destinationId = "b" }
        return s
    }

    private func until(_ what: String, _ ok: () -> Bool) async {
        for _ in 0..<600 where !ok() { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(ok(), what)
    }

    private func review(_ s: MachineMoveStore) async {
        await s.openSource()
        s.selection.selectAllOnSource()
        await s.reviewSelection()
    }

    // MARK: Flow

    func testMachinesToMoved() async {
        let f = FakeMove()
        let s = store(f)
        await review(s)
        XCTAssertEqual(s.stage, .review)
        XCTAssertEqual(f.writes, ["src POST exports"], "only the export request so far")
        XCTAssertTrue(s.canStart)
        s.start()
        await until("moved") { s.projects.first?.phase == .moved }
        XCTAssertEqual(s.projects.first?.exclusions.first?.what, "transcripts", "from the manifest")
        XCTAssertFalse(f.lines.contains { $0.contains("DELETE") })
        XCTAssertEqual((try? FileManager.default.contentsOfDirectory(atPath: scratch.path)) ?? [], [])
        s.finishMove()
        XCTAssertNil(defaults.data(forKey: MoveRecord.key))
    }

    func testTheSameMachineTwiceIsRefused() async {
        let f = FakeMove()
        f.destinationServerId = FakeMove.sourceId
        let s = store(f)
        await s.openSource()
        XCTAssertEqual(s.stage, .machines)
        XCTAssertNotNil(s.error)
        XCTAssertEqual(f.lines, ["src GET server", "dst GET server"])
        XCTAssertFalse(s.canContinue, "off until a side changes")
        s.pick(source: ServerConnection.localId)
        XCTAssertTrue(s.canContinue)
        XCTAssertNil(s.error)
        s.pick(source: "a")
        XCTAssertFalse(s.canContinue)
    }

    func testAnUnpairedServerCannotBePicked() {
        let f = FakeMove()
        let s = store(f)
        XCTAssertTrue(s.canContinue)
        connections.setNeedsRepair("b")
        XCTAssertFalse(s.canContinue)
        var c = connections.connection("a")!
        XCTAssertNil(MachineMoveStore.unavailable(c))
        c.expiresAt = 1
        XCTAssertNil(MachineMoveStore.unavailable(c), "a stale stored expiry is not a reason: the server slides it")
        c.needsRepair = true
        XCTAssertNotNil(MachineMoveStore.unavailable(c))
    }

    func testARefusedTokenMarksTheConnection() async {
        let f = FakeMove()
        let s = store(f)
        await review(s)
        f.intercept = { q, _ in q.method == "PUT" ? FakeMove.Answer(status: 401) : nil }
        s.start()
        await until("paused") { if case .paused = s.projects.first?.phase { return true } else { return false } }
        await until("marked") { self.connections.connection("b")!.needsRepair }
        let before = f.lines.count
        await s.reconcile()
        XCTAssertEqual(f.lines.count, before, "nothing more is sent to it")
    }

    func testDemoSendsNothing() async {
        let f = FakeMove()
        let s = MachineMoveStore(defaults: defaults, client: { _ in f.client(FakeMove.source) })
        MachineMoveFixtures.showDemo(in: s)
        await s.openSource()
        XCTAssertEqual(s.stage, .select)
        s.selection.toggle("w1")
        await s.reviewSelection()
        XCTAssertEqual(s.stage, .review)
        s.start()
        XCTAssertEqual(s.stage, .progress)
        for p in s.projects { for a in MoveAction.available(for: p) { await s.perform(a, on: p.id) } }
        await s.reconcile()
        await s.watch()
        XCTAssertEqual(f.lines, [])
        XCTAssertNil(defaults.data(forKey: MoveRecord.key))
    }

    func testReadOnlySendsOnlyReads() async {
        let f = FakeMove()
        APIClient.readOnly = true
        let s = store(f)
        await review(s)
        XCTAssertEqual(s.error, MoveError.readOnly.localizedDescription)
        XCTAssertEqual(f.writes, [])
    }

    func testStartIsOffWhenItDoesNotFit() async {
        let f = FakeMove()
        f.free = 10
        let s = store(f)
        await review(s)
        XCTAssertTrue(s.disk.isShort)
        XCTAssertFalse(s.canStart)
        s.start()
        XCTAssertEqual(f.writes, ["src POST exports"])
    }

    // MARK: Record and resume

    func testTheRecordExistsBeforeTheFirstWriteAndHoldsOnlyIds() async throws {
        let f = FakeMove()
        let key = suite
        var recorded = false
        f.intercept = { q, _ in
            if q.method != "GET", !recorded { recorded = UserDefaults(suiteName: key)!.data(forKey: MoveRecord.key) != nil; XCTAssertTrue(recorded, q.line) }
            return nil
        }
        let s = store(f)
        await review(s)
        s.start()
        await until("moved") { s.projects.first?.phase == .moved }
        let data = try XCTUnwrap(defaults.data(forKey: MoveRecord.key))
        let text = String(decoding: data, as: UTF8.self)
        for secret in ["secret", "token", "http", "test/", "/"] { XCTAssertFalse(text.contains(secret), secret) }
        let record = try JSONDecoder().decode(MoveRecord.self, from: data)
        XCTAssertEqual(record, MoveRecord(source: "a", destination: "b", servers: MoveIdentities(source: FakeMove.sourceId, destination: FakeMove.destinationId),
                                          projects: [.init(workspaceId: "w1", exportId: "exp1")]))
    }

    private func interrupted(_ f: FakeMove) async {
        let s = store(f)
        await review(s)
        f.intercept = { q, _ in q.method == "PUT" && q.path.contains("blobs") ? FakeMove.Answer(error: URLError(.networkConnectionLost)) : nil }
        s.start()
        await until("paused") { if case .paused = s.projects.first?.phase { return true } else { return false } }
        f.intercept = nil
        f.seen = []
    }

    func testARelaunchWritesNothingUntilResumed() async {
        let f = FakeMove()
        await interrupted(f)
        let s = store(f)
        XCTAssertEqual(s.stage, .progress)
        XCTAssertTrue(s.restored)
        XCTAssertEqual(f.lines, [])
        await s.reconcile()
        XCTAssertEqual(s.projects.first?.name, "app")
        XCTAssertEqual(f.writes, [])
        await s.perform(.resume, on: "w1")
        await until("moved") { s.projects.first?.phase == .moved }
        XCTAssertEqual(f.lines.filter { $0.contains("PUT jobs/job1/manifest") }.count, 1, "one probe")
    }

    func testAServerThatChangedSinceTheRecordStopsTheResume() async {
        let f = FakeMove()
        await interrupted(f)
        f.destinationServerId = "someone-else"
        let s = store(f)
        await s.perform(.resume, on: "w1")
        XCTAssertNotNil(s.error)
        XCTAssertEqual(f.writes, [])
        guard case .paused = s.projects.first?.phase else { return XCTFail("\(s.projects)") }
    }

    private func refuse(_ f: FakeMove, _ why: String) {
        f.intercept = { q, _ in
            q.line.hasSuffix("/receipt") ? FakeMove.Answer(status: 409, body: try! JSONSerialization.data(withJSONObject: ["error": "Source can’t finish the move: \(why). Nothing was archived on Source."])) : nil
        }
    }

    private func held(_ s: MachineMoveStore) -> MoveHold? { if case .unarchived(_, let h) = s.projects.first?.phase { return h } else { return nil } }

    func testTryAgainOnceTheAgentIsDonePostsTheSameBytes() async {
        let f = FakeMove()
        var bodies: [Data] = []
        refuse(f, "this project changed since it was scanned (an agent is working (fix-login))")
        let no = f.intercept!
        f.intercept = { q, b in if q.line.hasSuffix("/receipt") { bodies.append(b) }; return no(q, b) }
        let s = store(f)
        await review(s)
        s.start()
        await until("held") { self.held(s) == .agentWorking }
        f.intercept = nil
        await s.perform(.finish, on: "w1")
        await until("moved") { s.projects.first?.phase == .moved }
        XCTAssertEqual(f.posted, bodies)
    }

    func testAChangedSourceOffersNoButtonAndSendsNothing() async {
        let f = FakeMove()
        refuse(f, "this project changed since it was scanned (the branch main has new commits)")
        let s = store(f)
        await review(s)
        s.start()
        await until("held") { self.held(s) == .changed }
        f.seen = []
        await s.perform(.finish, on: "w1")
        await s.perform(.scanAgain, on: "w1")
        XCTAssertEqual(f.writes, [])
        XCTAssertEqual(held(s), .changed)
    }

    func testAnUnreachableSourceKeepsSayingBothAreLive() async {
        let f = FakeMove()
        f.intercept = { q, _ in q.line.hasSuffix("/receipt") ? FakeMove.Answer(error: URLError(.cannotConnectToHost)) : nil }
        let s = store(f)
        await review(s)
        s.start()
        await until("held") { self.held(s) == .unreachable }
        f.intercept = { q, _ in q.host == FakeMove.source ? FakeMove.Answer(error: URLError(.cannotConnectToHost)) : nil }
        await s.perform(.finish, on: "w1")
        await until("tried") { s.projects.first?.phase.isActive == false && self.held(s) == .unreachable }
        f.intercept = nil
        await s.perform(.finish, on: "w1")
        await until("moved") { s.projects.first?.phase == .moved }
    }

    func testADoneJobComesBackAsNotArchivedWithFinish() async {
        let f = FakeMove()
        f.receiptState = "refused"
        let first = store(f)
        await review(first)
        first.start()
        await until("unarchived") { if case .unarchived = first.projects.first?.phase { return true } else { return false } }
        f.receiptState = "moved"
        let s = store(f)
        await s.reconcile()
        guard let p = s.projects.first, case .unarchived = p.phase else { return XCTFail("\(s.projects)") }
        XCTAssertEqual(MoveAction.available(for: p), [.finish])
        await s.perform(.finish, on: "w1")
        await until("moved") { s.projects.first?.phase == .moved }
        XCTAssertEqual(f.posted.count, 2)
    }

    func testWithNoRecordTheSameMachinesRebuildTheView() async {
        let f = FakeMove()
        await interrupted(f)
        defaults.removeObject(forKey: MoveRecord.key)
        let s = store(f)
        XCTAssertEqual(s.stage, .machines)
        await s.openSource()
        XCTAssertEqual(s.stage, .progress)
        XCTAssertEqual(s.projects.map(\.id), ["w1"])
        XCTAssertEqual(f.writes, [])
        await s.perform(.resume, on: "w1")
        await until("moved") { s.projects.first?.phase == .moved }
    }

    // MARK: Actions

    func testPauseAndResume() async {
        let f = FakeMove()
        f.script = [["state": "running", "step": "clone"]]
        let s = store(f)
        await review(s)
        s.start()
        await until("working") { s.projects.first?.phase == .working }
        await s.perform(.pause, on: "w1")
        await until("paused") { s.projects.first?.phase == .paused("Paused.") }
        XCTAssertEqual(f.lines.filter { $0.hasSuffix("/pause") }.count, 1)
        f.script = [["state": "running"], ["state": "done"]]
        await s.perform(.resume, on: "w1")
        await until("moved") { s.projects.first?.phase == .moved }
        XCTAssertEqual(f.lines.filter { $0.hasSuffix("/retry") }.count, 1)
    }

    func testCancelWhileItRuns() async {
        let f = FakeMove()
        f.script = [["state": "running", "step": "clone"]]
        let s = store(f)
        await review(s)
        s.start()
        await until("working") { s.projects.first?.phase == .working }
        await s.perform(.cancel, on: "w1")
        XCTAssertEqual(s.projects.first?.phase, .cancelled)
        XCTAssertEqual(Array(f.writes.suffix(2)), ["dst POST jobs/job1/cancel", "src DELETE exports/exp1"])
        XCTAssertEqual(f.posted, [])
        XCTAssertEqual((try? FileManager.default.contentsOfDirectory(atPath: scratch.path)) ?? [], [])
    }

    func testAChangedSourceOffersScanAgain() async {
        let f = FakeMove()
        f.recheckState = "failed"
        let s = store(f)
        await review(s)
        s.start()
        await until("changed") { if case .changed = s.projects.first?.phase { return true } else { return false } }
        XCTAssertEqual(MoveAction.available(for: s.projects[0]), [.scanAgain, .cancel])
        f.exports[0]["state"] = "ready"
        await s.perform(.scanAgain, on: "w1")
        XCTAssertEqual(s.stage, .review)
        XCTAssertEqual(f.writes.last, "src POST exports")
    }

    func testScanAgainOnAReadyScanChecksItFirst() async {
        let f = FakeMove()
        let s = store(f)
        await review(s)
        await s.scanAgain("w1")
        XCTAssertEqual(f.writes, ["src POST exports", "src POST exports/exp1/recheck"])
        XCTAssertNotNil(s.projects.first?.checkedAt)
        f.recheckState = "failed"
        await s.scanAgain("w1")
        XCTAssertEqual(f.writes.last, "src POST exports")
    }

    func testAnAgentsFixGoesOnByItself() async {
        let f = FakeMove()
        f.script = [["state": "failed", "step": "restore", "problem": ["code": "conflict", "message": "No."]]]
        let s = store(f)
        await review(s)
        s.start()
        await until("stopped") { if case .stopped = s.projects.first?.phase { return true } else { return false } }
        XCTAssertEqual(MoveAction.available(for: s.projects[0]), [.retry, .assist, .cancel])
        f.intercept = { [unowned f] q, _ in
            guard q.line.hasSuffix("/assist") else { return nil }
            f.job!["assist"] = ["state": "working", "step": "restore", "attempts": 1, "maxAttempts": 2]
            return FakeMove.Answer(body: try! JSONSerialization.data(withJSONObject: f.job!))
        }
        await s.perform(.assist, on: "w1")
        XCTAssertEqual(MoveAction.available(for: s.projects[0]), [.cancel], "an agent is on it")
        f.job!["state"] = "running"
        f.script = [["state": "done"]]
        await s.reconcile()
        await until("moved") { s.projects.first?.phase == .moved }
    }

    func testARefusedAssistRefreshesTheJob() async {
        let f = FakeMove()
        f.script = [["state": "failed", "step": "restore", "problem": ["code": "internal", "message": "No."]]]
        let s = store(f)
        await review(s)
        s.start()
        await until("stopped") { if case .stopped = s.projects.first?.phase { return true } else { return false } }
        f.intercept = { q, _ in q.line.hasSuffix("/assist") ? FakeMove.Answer(status: 409) : nil }
        f.seen = []
        await s.perform(.assist, on: "w1")
        XCTAssertEqual(f.lines.last, "dst GET jobs/job1")
        XCTAssertNotNil(s.projects[0].notice)
    }

    func testActionsPerProblem() {
        func p(_ code: String, job state: String) -> MoveProject {
            var j = MachineMoveFixtures.job("w1", "x", MachineMoveFixtures.repo, state: state, step: "restore")
            j.problem = MigrationProblem(code: code, message: "m", command: nil)
            return MoveProject(workspaceId: "w1", name: "x", job: j, phase: .stopped(j.problem!))
        }
        XCTAssertEqual(MoveAction.available(for: p("auth", job: "blocked")), [.retry, .cancel])
        XCTAssertEqual(MoveAction.available(for: p("disk", job: "paused")), [.resume, .cancel])
        XCTAssertEqual(MoveAction.available(for: p("network", job: "failed")), [.retry, .cancel])
        XCTAssertEqual(MoveAction.available(for: p("conflict", job: "failed")), [.retry, .assist, .cancel])
        XCTAssertEqual(MoveAction.available(for: p("verify", job: "running")), [.retry, .cancel], "only a failed job takes an agent")
        var early = p("internal", job: "failed")
        early.job!.step = "clone"
        XCTAssertEqual(MoveAction.available(for: early), [.retry, .cancel], "the server takes an agent only for restore and verify")
        XCTAssertEqual(MoveAction.available(for: p("something-new", job: "failed")), [.retry, .cancel])
        XCTAssertEqual(MoveAction.available(for: p("verify", job: "done")), [.finish], "nothing but Finish once it is done")
        let short = p("disk", job: "paused")
        XCTAssertFalse(MoveAction.isEnabled(.resume, for: short, storage: MigrationStorage(path: "", freeBytes: 1, totalBytes: 2)))
        XCTAssertTrue(MoveAction.isEnabled(.resume, for: short, storage: MachineMoveFixtures.storage))
    }
}
