import Foundation
import XCTest
@testable import Shephrd

/// The relay (`Store/MachineMoveRelay.swift`) against two fake servers: what reached which server, in which order.
final class MachineMoveRelayTests: XCTestCase {
    private var scratch: URL!

    override func setUp() {
        scratch = FileManager.default.temporaryDirectory.appending(path: "move-test-\(UUID().uuidString)")
    }

    override func tearDown() {
        FakeMove.lock.withLock { FakeMove.current = nil }
        APIClient.readOnly = false
        try? FileManager.default.removeItem(at: scratch)
    }

    private final class Log: @unchecked Sendable { var events: [MoveEvent] = [] }
    private let log = Log()

    private func relay(_ f: FakeMove, unauthorized: (@Sendable () -> Void)? = nil) -> MachineMoveRelay {
        let log = log
        return MachineMoveRelay(source: f.client(FakeMove.source), destination: f.client(FakeMove.destination, unauthorized: unauthorized),
                                identities: MoveIdentities(source: FakeMove.sourceId, destination: FakeMove.destinationId),
                                timing: MoveTiming(poll: .zero, backoff: [.zero, .zero], sleep: { _ in try Task.checkCancellation() }), scratch: scratch,
                                report: { log.events.append($0) })
    }

    private func leftovers() -> [String] { (try? FileManager.default.contentsOfDirectory(atPath: scratch.path)) ?? [] }
    private func code(_ o: MoveOutcome) -> String? { if case .stopped(let p) = o.phase { return p.code } else { return nil } }

    // MARK: Happy path

    func testRequestOrder() async {
        let f = FakeMove(blobs: [Data("one".utf8)])
        let sha = FakeMove.sha(Data("one".utf8))
        let o = await relay(f).run(export: f.export)
        XCTAssertEqual(o, MoveOutcome(phase: .moved))
        XCTAssertEqual(f.lines, [
            "src GET server", "dst GET server", "src GET exports/exp1", "dst GET storage", "dst POST jobs",
            "src GET exports/exp1/manifest@0", "dst PUT jobs/job1/manifest@0",
            "src GET exports/exp1/blobs/\(sha)@0", "dst PUT jobs/job1/blobs/\(sha)@0", "dst GET jobs/job1",
            "dst GET jobs/job1", "src POST exports/exp1/recheck", "dst POST jobs/job1/start",
            "dst GET jobs/job1", "dst GET jobs/job1",
            "src GET server", "dst GET server", "dst GET jobs/job1", "src POST exports/exp1/receipt",
        ])
        XCTAssertEqual(f.storedManifest, f.manifest, "the manifest's bytes as served")
        XCTAssertEqual(f.storedBlobs, f.blobs)
        XCTAssertEqual(leftovers(), [])
    }

    func testTheReceiptIsRelayedAsSent() async throws {
        let f = FakeMove()
        _ = await relay(f).run(export: f.export)
        let posted = try XCTUnwrap(f.posted.first)
        let job = try JSONSerialization.data(withJSONObject: f.job!, options: .sortedKeys)
        XCTAssertEqual(posted, MoveJSON.member("receipt", of: job))
        XCTAssertTrue(String(decoding: posted, as: UTF8.self).contains("fromTheFuture"))
    }

    func testEachServerSeesOnlyItsOwnToken() async {
        let f = FakeMove()
        _ = await relay(f).run(export: f.export)
        for s in f.seen { XCTAssertEqual(s.token, "Bearer token-\(s.host)", s.line) }
        XCTAssertEqual(Set(f.seen.map(\.host)), [FakeMove.source, FakeMove.destination])
    }

    func testABlobOfSeveralChunks() async {
        let big = Data((0..<(9 * 1024 * 1024)).map { UInt8(truncatingIfNeeded: $0 &* 31) })
        let f = FakeMove(blobs: [big, Data()])
        let o = await relay(f).run(export: f.export)
        XCTAssertEqual(o.phase, .moved)
        XCTAssertEqual(f.storedBlobs[FakeMove.sha(big)], big)
        XCTAssertTrue(f.seen.allSatisfy { $0.bytes <= APIClient.migrationChunkBytes })
        XCTAssertFalse(f.lines.contains { $0.contains("src GET") && $0.contains(FakeMove.sha(Data())) }, "an empty blob has nothing to read")
    }

    // MARK: Resume

    func testResumesFromTheStoredLength() async {
        let big = Data(repeating: 7, count: 9 * 1024 * 1024)
        let f = FakeMove(blobs: [big])
        let sha = FakeMove.sha(big), half = 5 * 1024 * 1024
        f.storedBlobs[sha] = big.prefix(half)
        let o = await relay(f).run(export: f.export)
        XCTAssertEqual(o.phase, .moved)
        XCTAssertEqual(f.lines.filter { $0.contains("dst PUT jobs/job1/blobs") }, ["dst PUT jobs/job1/blobs/\(sha)@0", "dst PUT jobs/job1/blobs/\(sha)@\(half)"],
                       "one probe chunk, then from where it stopped")
    }

    func testARestartSendsNoStoredBlob() async {
        let f = FakeMove()
        let one = FakeMove.sha(Data("one".utf8))
        f.storedBlobs[one] = Data("one".utf8)
        f.storedManifest = f.manifest
        f.job = f.makeJob()
        f.job!["blobsStored"] = [one]
        let o = await relay(f).run(export: f.export)
        XCTAssertEqual(o.phase, .moved)
        XCTAssertFalse(f.lines.contains { $0.contains(one) })
        XCTAssertEqual(f.lines.filter { $0.contains("PUT jobs/job1/manifest") }, ["dst PUT jobs/job1/manifest@0"], "one probe, answered 409 complete")
    }

    func testALostUploadAnswerGoesOnFromTheWrongOffsetAnswer() async {
        let f = FakeMove(blobs: [Data("one".utf8)])
        var lost = false
        f.intercept = { [unowned f] s, body in
            guard s.method == "PUT", s.path.contains("/blobs/"), !lost else { return nil }
            lost = true
            f.storedBlobs[FakeMove.sha(Data("one".utf8))] = body
            f.job!["blobsStored"] = [FakeMove.sha(Data("one".utf8))]
            return FakeMove.Answer(error: URLError(.networkConnectionLost))
        }
        let o = await relay(f).run(export: f.export)
        XCTAssertEqual(o.phase, .moved)
        XCTAssertEqual(f.storedBlobs, f.blobs)
    }

    func testADeadConnectionPausesAfterABoundedNumberOfTries() async {
        let f = FakeMove()
        f.intercept = { s, _ in s.method == "PUT" ? FakeMove.Answer(error: URLError(.networkConnectionLost)) : nil }
        let o = await relay(f).run(export: f.export)
        guard case .paused = o.phase else { return XCTFail("\(o)") }
        XCTAssertFalse(o.stopsAll)
        XCTAssertEqual(f.lines.filter { $0.contains("PUT") }.count, 3)
        XCTAssertEqual(leftovers(), [])
    }

    func testABusyAuditLogIsRetried() async {
        let f = FakeMove()
        var n = 0
        f.intercept = { s, _ in
            guard s.method == "PUT", n == 0 else { return nil }
            n += 1
            return FakeMove.Answer(status: 503)
        }
        let o = await relay(f).run(export: f.export)
        XCTAssertEqual(o.phase, .moved)
    }

    // MARK: The manifest

    func testAManifestThatDoesNotMatchUploadsNothing() async {
        let f = FakeMove()
        f.manifest[f.manifest.count / 2] ^= 1
        let o = await relay(f).run(export: f.export)
        XCTAssertEqual(code(o), "checksum")
        XCTAssertFalse(f.lines.contains { $0.contains("PUT") })
        XCTAssertEqual(leftovers(), [])
    }

    func testAManifestOfAnotherExportServerOrRepoUploadsNothing() async {
        let edits: [(inout [String: Any]) -> Void] = [
            { $0["exportId"] = "other" }, { $0["source"] = ["serverId": "elsewhere", "name": "x"] }, { $0["repo"] = ["key": "github.com/acme/else", "owner": "acme", "repo": "else"] },
        ]
        for edit in edits {
            let f = FakeMove(head: edit)
            let o = await relay(f).run(export: f.export)
            XCTAssertEqual(code(o), "checksum")
            XCTAssertFalse(f.lines.contains { $0.contains("PUT") })
        }
    }

    func testANewerManifestVersionUploadsNothing() async {
        let f = FakeMove(head: { $0["version"] = 2 })
        let o = await relay(f).run(export: f.export)
        XCTAssertEqual(code(o), "incompatible")
        XCTAssertFalse(f.lines.contains { $0.contains("PUT") })
    }

    func testAnExportWithoutItsPartsNeverProceeds() async {
        for key in ["repo", "estimate", "manifestSha256"] {
            let f = FakeMove()
            f.exports[0][key] = nil
            let o = await relay(f).run(export: f.export)
            XCTAssertEqual(code(o), "incompatible", key)
            XCTAssertEqual(f.writes, [], key)
        }
        for state in ["blocked", "failed", "scanning"] {
            let f = FakeMove()
            f.exports[0]["state"] = state
            _ = await relay(f).run(export: f.export)
            XCTAssertEqual(f.writes, [], state)
        }
    }

    func testAScanTheUserDidNotSeeNeverProceeds() async {
        let f = FakeMove()
        var agreed = f.export
        agreed.manifestSha256 = String(repeating: "b", count: 64)
        let o = await relay(f).run(export: agreed)
        guard case .changed = o.phase else { return XCTFail("\(o)") }
        XCTAssertEqual(f.writes, [])
    }

    // MARK: Chunks

    func testAChunkOverTheLimitIsRefused() async {
        let f = FakeMove(blobs: [Data(repeating: 1, count: 20)])
        f.intercept = { s, _ in s.path.contains("/blobs/") && s.method == "GET" ? FakeMove.Answer(body: Data(repeating: 1, count: 21)) : nil }
        let o = await relay(f).run(export: f.export)
        XCTAssertNotNil(code(o))
        XCTAssertFalse(f.lines.contains { $0.contains("PUT jobs/job1/blobs") })

        let big = FakeMove(blobs: [Data(repeating: 1, count: 9 * 1024 * 1024)])
        big.intercept = { s, _ in s.path.contains("/blobs/") && s.method == "GET" ? FakeMove.Answer(body: Data(repeating: 1, count: 4 * 1024 * 1024 + 1)) : nil }
        let second = await relay(big).run(export: big.export)
        XCTAssertNotNil(code(second))
        XCTAssertFalse(big.lines.contains { $0.contains("PUT jobs/job1/blobs") })
    }

    func testAnEmptyChunkIsAnError() async {
        let f = FakeMove()
        f.intercept = { s, _ in s.path.contains("/blobs/") && s.method == "GET" ? FakeMove.Answer() : nil }
        let o = await relay(f).run(export: f.export)
        XCTAssertNotNil(code(o))
    }

    func testABadChecksumStartsOverOnce() async {
        let f = FakeMove(blobs: [Data("one".utf8)])
        var bad = 1
        f.intercept = { s, _ in
            guard s.method == "PUT", s.path.contains("/blobs/"), bad > 0 else { return nil }
            bad -= 1
            return FakeMove.Answer(status: 422, body: Data(#"{"error":"bad","problem":{"code":"checksum","message":"Doesn't match."}}"#.utf8))
        }
        let ok = await relay(f).run(export: f.export)
        XCTAssertEqual(ok.phase, .moved)

        let g = FakeMove(blobs: [Data("one".utf8)])
        g.intercept = { s, _ in s.method == "PUT" && s.path.contains("/blobs/")
            ? FakeMove.Answer(status: 422, body: Data(#"{"problem":{"code":"checksum","message":"Doesn't match."}}"#.utf8)) : nil }
        let o = await relay(g).run(export: g.export)
        XCTAssertEqual(o.phase, .stopped(MigrationProblem(code: "checksum", message: "Doesn't match.", command: nil)))
        XCTAssertFalse(g.lines.contains { $0.contains("start") })
    }

    func testAnIdThatIsNotPathSafeIsNeverSent() async {
        XCTAssertFalse(MoveIds.isPathSafe("../jobs"))
        XCTAssertFalse(MoveIds.isPathSafe(".."))
        XCTAssertFalse(MoveIds.isPathSafe("a/b"))
        XCTAssertFalse(MoveIds.isPathSafe("a%2Fb"))
        XCTAssertFalse(MoveIds.isPathSafe(""))
        XCTAssertTrue(MoveIds.isPathSafe("0123abcdef"))
        let f = FakeMove(blobs: [])
        f.intercept = { [unowned f] s, _ in
            guard s.line == "dst POST jobs" else { return nil }
            var j = f.makeJob()
            j["id"] = "../../agents/w1:p1"
            f.job = j
            return FakeMove.Answer(status: 202, body: try! JSONSerialization.data(withJSONObject: j))
        }
        let o = await relay(f).run(export: f.export)
        XCTAssertNotNil(code(o))
        XCTAssertFalse(f.lines.contains { $0.contains("agents") })
    }

    // MARK: Recheck and start

    func testAChangedSourceCancelsTheJobAndNeverStartsIt() async {
        let f = FakeMove()
        f.recheckState = "failed"
        let o = await relay(f).run(export: f.export)
        XCTAssertEqual(o.phase, .changed("The project changed since it was scanned. Scan it again."))
        XCTAssertEqual(Array(f.writes.suffix(2)), ["src POST exports/exp1/recheck", "dst POST jobs/job1/cancel"])
        XCTAssertFalse(f.lines.contains { $0.contains("start") || $0.contains("DELETE") })
    }

    func testARunningOrDoneJobIsFollowedNotStarted() async {
        for state in ["running", "done"] {
            let f = FakeMove()
            f.job = f.makeJob()
            f.job!["state"] = state
            if state == "done" { f.job!["receipt"] = doneReceipt(f); f.script = [] } else { f.script = [["state": "done"]] }
            let o = await relay(f).run(export: f.export)
            XCTAssertEqual(o.phase, .moved)
            XCTAssertFalse(f.lines.contains { $0.contains("start") || $0.contains("PUT") || $0.contains("recheck") })
        }
    }

    func testAStartWhoseAnswerWasLostIsNotSentTwice() async {
        let f = FakeMove()
        f.intercept = { [unowned f] s, _ in
            guard s.line.hasSuffix("/start") else { return nil }
            f.job!["state"] = "running"
            return FakeMove.Answer(error: URLError(.networkConnectionLost))
        }
        let o = await relay(f).run(export: f.export)
        XCTAssertEqual(o.phase, .moved)
        XCTAssertEqual(f.lines.filter { $0.hasSuffix("/start") }.count, 1)
    }

    func testABlockedJobShowsItsCommandAndRetrySends() async {
        let f = FakeMove()
        f.script = [["state": "blocked", "step": "clone", "problem": ["code": "auth", "message": "Sign in.", "command": "gh auth login"]]]
        let o = await relay(f).run(export: f.export)
        XCTAssertEqual(o.phase, .stopped(MigrationProblem(code: "auth", message: "Sign in.", command: "gh auth login")))
        f.script = [["state": "running"], ["state": "done"]]
        let again = await relay(f).run(export: f.export, retry: true)
        XCTAssertEqual(again.phase, .moved)
        XCTAssertEqual(f.lines.filter { $0.hasSuffix("/retry") }.count, 1)
    }

    // MARK: Receipt

    private func doneReceipt(_ f: FakeMove) -> [String: Any] {
        ["exportId": "exp1", "manifestSha256": FakeMove.sha(f.manifest), "destination": ["serverId": FakeMove.destinationId, "name": "dst"], "workspaceId": "w9",
         "counts": [:] as [String: Int], "blobs": 0, "heads": [:] as [String: String], "verifiedAt": 1]
    }

    func testAReceiptThatDoesNotMatchIsNeverPosted() async {
        let edits: [(inout [String: Any]) -> Void] = [
            { $0["exportId"] = "other" }, { $0["manifestSha256"] = "other" }, { $0["destination"] = ["serverId": "elsewhere", "name": "x"] },
            { $0["destination"] = ["serverId": FakeMove.sourceId, "name": "x"] },
        ]
        for edit in edits {
            let f = FakeMove()
            f.receiptEdit = edit
            let o = await relay(f).run(export: f.export)
            XCTAssertEqual(code(o), "verify")
            XCTAssertEqual(f.posted, [])
        }
    }

    func testADoneJobWithoutAReceiptPostsNothing() async {
        let f = FakeMove()
        f.job = f.makeJob()
        f.job!["state"] = "done"
        f.script = []
        let o = await relay(f).run(export: f.export)
        XCTAssertEqual(code(o), "verify")
        XCTAssertEqual(f.posted, [])
    }

    func testARefusedReceiptLeavesTheSourceAndFinishPostsAgain() async {
        let f = FakeMove()
        f.receiptState = "refused"
        let o = await relay(f).run(export: f.export)
        XCTAssertEqual(o.phase, .unarchived("Records changed here", .changed))
        f.receiptState = "moved"
        let again = await relay(f).run(export: f.export)
        XCTAssertEqual(again.phase, .moved)
        XCTAssertEqual(f.posted.count, 2)
        XCTAssertEqual(f.lines.filter { $0.hasSuffix("/start") }.count, 1)
        XCTAssertFalse(f.lines.contains { $0.contains("DELETE") })
    }

    func testAnUnreachableSourceIsNotARefusal() async {
        let f = FakeMove()
        f.intercept = { s, _ in s.line.hasSuffix("/receipt") ? FakeMove.Answer(error: URLError(.cannotConnectToHost)) : nil }
        let o = await relay(f).run(export: f.export)
        guard case .unarchived(_, .unreachable) = o.phase else { return XCTFail("\(o)") }
    }

    /// The landed server's own texts (`Exports.receive`, `changes`).
    func testARefusalIsReadFromTheServersText() {
        func no(_ why: String) -> MoveHold { .refusal("Source can’t finish the move: \(why). Nothing was archived on Source.") }
        XCTAssertEqual(no("this project changed since it was scanned (an agent is working (fix-login, docs))"), .agentWorking)
        XCTAssertEqual(no("this project changed since it was scanned (an agent is working)"), .agentWorking)
        XCTAssertEqual(no("this project changed since it was scanned (an artifact or upload file changed; an agent is working)"), .changed)
        XCTAssertEqual(no("this project changed since it was scanned (its folder is gone)"), .changed)
        XCTAssertEqual(no("The project changed since it was scanned. Scan it again."), .changed)
        XCTAssertEqual(no("the records there are not what was sent"), .changed)
    }

    func testAServerThatChangedBeforeTheReceiptStopsIt() async {
        let f = FakeMove()
        f.intercept = { [unowned f] s, _ in
            if s.line.hasSuffix("/start") { f.destinationServerId = "someone-else" }
            return nil
        }
        let o = await relay(f).run(export: f.export)
        XCTAssertTrue(o.stopsAll)
        XCTAssertEqual(f.posted, [])
    }

    // MARK: Isolation

    func testARedirectIsAnErrorAndIsNotFollowed() async {
        for (n, path) in ["/api/migration/exports/exp1", "/api/migration/jobs", "/manifest", "/blobs/", "/server"].enumerated() {
            let f = FakeMove()
            f.intercept = { s, _ in s.path.contains(path) ? FakeMove.Answer(redirect: URL(string: "https://evil.test/api/take")!) : nil }
            let o = await relay(f).run(export: f.export)
            XCTAssertNotEqual(o.phase, .moved)
            XCTAssertFalse(f.seen.contains { $0.host == "evil.test" }, "\(n) \(path)")
        }
    }

    func testARefusedTokenPausesEverythingAndMarksTheConnection() async {
        let f = FakeMove()
        let marked = expectation(description: "marked")
        marked.assertForOverFulfill = false
        f.intercept = { s, _ in s.method == "PUT" ? FakeMove.Answer(status: 401) : nil }
        let o = await relay(f, unauthorized: { marked.fulfill() }).run(export: f.export)
        guard case .paused = o.phase else { return XCTFail("\(o)") }
        XCTAssertTrue(o.stopsAll)
        await fulfillment(of: [marked], timeout: 2)
        XCTAssertEqual(f.lines.filter { $0.contains("PUT") }.count, 1)
    }

    func testReadOnlySendsOnlyReads() async {
        let f = FakeMove()
        APIClient.readOnly = true
        let o = await relay(f).run(export: f.export)
        guard case .paused = o.phase else { return XCTFail("\(o)") }
        XCTAssertEqual(f.writes, [])
        _ = await relay(f).cancel(exportId: "exp1")
        XCTAssertEqual(f.writes, [])
        let api = f.client(FakeMove.destination)
        do { _ = try await api.migrationChunk(put: Data([1]), .manifest, job: "job1", offset: 0); XCTFail("sent") } catch { XCTAssertEqual(error as? MoveError, .readOnly) }
        XCTAssertEqual(f.writes, [])
    }

    func testADifferentServerStopsBeforeAnyWrite() async {
        let f = FakeMove()
        f.sourceServerId = "someone-else"
        let o = await relay(f).run(export: f.export)
        XCTAssertTrue(o.stopsAll)
        XCTAssertEqual(f.writes, [])
    }

    // MARK: Cancel

    func testCancelDropsTheSourceOnlyAfterTheJobIsCancelled() async {
        let f = FakeMove()
        f.job = f.makeJob()
        let o = await relay(f).cancel(exportId: "exp1")
        XCTAssertEqual(o.phase, .cancelled)
        XCTAssertEqual(f.writes, ["dst POST jobs/job1/cancel", "src DELETE exports/exp1"])
    }

    func testCancelOfAnImportingOrDoneJobDropsNothing() async {
        let f = FakeMove()
        f.job = f.makeJob()
        f.job!["state"] = "running"
        f.script = []
        f.intercept = { s, _ in s.line.hasSuffix("/cancel") ? FakeMove.Answer(status: 409, body: Data(#"{"error":"too late"}"#.utf8)) : nil }
        _ = await relay(f).cancel(exportId: "exp1")
        XCTAssertFalse(f.lines.contains { $0.contains("DELETE") })

        let g = FakeMove()
        g.job = g.makeJob()
        g.job!["state"] = "done"
        let o = await relay(g).cancel(exportId: "exp1")
        guard case .unarchived = o.phase else { return XCTFail("\(o)") }
        XCTAssertEqual(g.writes, [])
    }

    func testCancelTreatsAnAlreadyMovedExportAsDone() async {
        let f = FakeMove()
        f.intercept = { s, _ in s.method == "DELETE" ? FakeMove.Answer(status: 409) : nil }
        let o = await relay(f).cancel(exportId: "exp1")
        XCTAssertEqual(o.phase, .cancelled)
    }

    // MARK: JSON

    func testMemberTakesTheBytesUntouched() {
        let json = Data(#"{ "a" : {"receipt": 1}, "receipt" : { "x":1.50 , "s":"} \" ,{", "l":[1,{"y":2}] } , "z":null}"#.utf8)
        XCTAssertEqual(MoveJSON.member("receipt", of: json).map { String(decoding: $0, as: UTF8.self) }, #"{ "x":1.50 , "s":"} \" ,{", "l":[1,{"y":2}] }"#)
        XCTAssertNil(MoveJSON.member("other", of: json))
        XCTAssertNil(MoveJSON.member("receipt", of: Data(#"{"receipt":{}"#.utf8)))
        XCTAssertNil(MoveJSON.member("receipt", of: Data(#"{"receipt":{},"receipt":{"b":1}}"#.utf8)), "which one counts is anyone's guess")
    }
}
