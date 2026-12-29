import XCTest
@testable import Shephrd

/// The Machines page's store (`MachinesStore`): rows built from each server's `GET /server` + `GET /machines`, an
/// unreachable or refused server becomes its row's reason, and polling runs only between `start` and `stop`.
/// Nothing connects: every server is a stub.
@MainActor
final class MachinesStoreTests: XCTestCase {
    private final class Stub: MachinesSource, @unchecked Sendable {
        var info: Result<ServerInfo, Error>
        var list: Result<MachineList, Error>
        private let lock = NSLock()
        private var _reads = 0
        var reads: Int { lock.lock(); defer { lock.unlock() }; return _reads }
        var revoked: [String] = []

        init(info: Result<ServerInfo, Error>, list: Result<MachineList, Error> = .success(MachineList())) {
            self.info = info
            self.list = list
        }

        func serverInfo() async throws -> ServerInfo {
            lock.lock(); _reads += 1; lock.unlock()
            return try info.get()
        }
        func machines() async throws -> MachineList { try list.get() }
        func revokeDevice(_ id: String) async throws { revoked.append(id) }
        var boxCalls: [String] = []
        var boxError: Error?
        var nomacStopped = 0
        func boxAction(_ boxId: String, _ action: MachineAction, force: Bool) async throws {
            boxCalls.append("\(action.rawValue) \(boxId) force=\(force)")
            if let boxError, !force { throw boxError }
        }
        func stopNomac() async throws { nomacStopped += 1 }
    }

    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private let box = ServerConnection(id: "box-1", name: "shephrd-core", baseURL: URL(string: "https://100.64.1.2:4849/api")!,
                                       fingerprint: "ab", deviceId: "d", expiresAt: 1_800_000_000_000 + 2 * 86_400_000)

    private func info(_ name: String) -> ServerInfo {
        ServerInfo(id: name, name: name, hostname: name, os: "linux", version: "1.0.0", herdrVersion: nil, api: nil)
    }

    private func connections() -> ConnectionStore {
        let name = "shephrd.tests.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        let c = ConnectionStore(defaults: d, vault: MemoryVault(), launchAgentInstalled: { false })
        XCTAssertTrue(c.add(box, token: "t"))
        c.setMode(.local)
        return c
    }

    private func list(json: String) -> MachineList {
        try! JSONDecoder().decode(MachineList.self, from: Data(json.utf8))
    }

    private func store(_ stubs: [String: Stub], interval: Duration = .seconds(60)) -> MachinesStore {
        MachinesStore(connections: connections(), interval: interval, now: { self.now }, source: { stubs[$0.id]! })
    }

    func testRowsComeFromTheFixtures() async {
        let local = Stub(info: .success(info("studio")), list: .success(list(json: """
            {"serverId":"studio","serverName":"studio","machines":[
              {"id":"studio","kind":"server","name":"studio","status":"ok","sessions":["a","b","c"],
               "server":{"herdrConnected":true,"load":{"level":"busy","perCore":1.2,"cores":8,"manualPause":false},"disk":{"freeBytes":1,"totalBytes":2},"memory":null}}]}
            """)))
        let remote = Stub(info: .success(info("shephrd-core")))
        let s = store([ServerConnection.localId: local, "box-1": remote])
        s.activeId = "box-1"
        await s.refresh()
        XCTAssertEqual(s.rows.map(\.id), [ServerConnection.localId, "box-1"])
        XCTAssertEqual(s.rows[0].name, "studio")
        XCTAssertEqual(s.rows[0].load, .busy)
        XCTAssertEqual(s.rows[0].agents, 3)
        XCTAssertTrue(s.rows[0].isReachable)
        XCTAssertTrue(s.rows[1].isReachable, "a stored expiry two days off warns of nothing: the server slides it")
        XCTAssertEqual(s.active?.id, "box-1")
    }

    func testUnreachableServerBecomesAReasonRow() async {
        let local = Stub(info: .success(info("studio")))
        let remote = Stub(info: .failure(URLError(.cannotConnectToHost)))
        let s = store([ServerConnection.localId: local, "box-1": remote])
        await s.refresh()
        let row = s.rows[1]
        XCTAssertFalse(row.isReachable)
        XCTAssertEqual(row.reason, "Can't reach shephrd-core")
        XCTAssertFalse(row.needsRepair, "offline isn't a re-pair")
        XCTAssertTrue(s.rows[0].isReachable, "one server failing leaves the others alone")
    }

    func testRefusedTokenNeedsRepair() async {
        let local = Stub(info: .success(info("studio")))
        let remote = Stub(info: .failure(APIClient.APIError.http(status: 401, body: "")))
        let s = store([ServerConnection.localId: local, "box-1": remote])
        await s.refresh()
        XCTAssertTrue(s.rows[1].needsRepair)
        XCTAssertEqual(s.rows[1].problem, .revoked)
    }

    func testOldServerWithoutMachinesStaysReachable() async {
        let local = Stub(info: .success(info("studio")), list: .failure(APIClient.APIError.http(status: 404, body: "")))
        let remote = Stub(info: .success(info("shephrd-core")))
        let s = store([ServerConnection.localId: local, "box-1": remote])
        await s.refresh()
        XCTAssertTrue(s.rows[0].isReachable)
        XCTAssertNil(s.rows[0].list)
    }

    func testPollingRunsOnlyWhileStarted() async throws {
        let local = Stub(info: .success(info("studio")))
        let remote = Stub(info: .success(info("shephrd-core")))
        let s = store([ServerConnection.localId: local, "box-1": remote], interval: .milliseconds(20))
        XCTAssertFalse(s.polling)
        s.start()
        s.start()
        XCTAssertTrue(s.polling)
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertGreaterThan(local.reads, 1, "it keeps polling")
        s.stop()
        XCTAssertFalse(s.polling)
        try await Task.sleep(for: .milliseconds(60))
        let after = local.reads
        try await Task.sleep(for: .milliseconds(120))
        XCTAssertEqual(local.reads, after, "no reads once the page is gone")
    }

    func testRevokeStripsThePrefixAndRereads() async {
        let local = Stub(info: .success(info("studio")))
        let remote = Stub(info: .success(info("shephrd-core")))
        let s = store([ServerConnection.localId: local, "box-1": remote])
        await s.revoke(machineId: "device:d1", on: "box-1")
        XCTAssertEqual(remote.revoked, ["d1"])
        XCTAssertEqual(s.rows.count, 2)
    }

    private func box(_ id: String) -> Machine {
        var m = Machine(id: "box:\(id)", kind: .box, name: "shephrd-\(id)", status: .ok)
        m.box = MachineBoxInfo(state: "running", ownerSessionId: "wA:t2", orphan: false, worker: false)
        return m
    }

    func testBoxActionStripsThePrefixAndSendsNoForceFirst() async {
        let local = Stub(info: .success(info("studio")))
        let remote = Stub(info: .success(info("shephrd-core")))
        let s = store([ServerConnection.localId: local, "box-1": remote])
        await s.boxAction(box("b1"), .stop, on: "box-1")
        await s.boxAction(box("b1"), .resume, on: "box-1")
        XCTAssertEqual(remote.boxCalls, ["stop b1 force=false", "resume b1 force=false"])
        XCTAssertNil(s.prompt)
        XCTAssertNil(s.actionError)
    }

    func testUnpushedRefusalBecomesAPromptAndForceIsSentOnlyAfterConfirm() async {
        let local = Stub(info: .success(info("studio")))
        let remote = Stub(info: .success(info("shephrd-core")))
        remote.boxError = APIClient.APIError.http(status: 409, body: #"{"error":"\"shephrd-b1\" has 1 unpushed commit, so it was not deleted.","reason":"unpushed","lost":["1 unpushed commit"]}"#)
        let s = store([ServerConnection.localId: local, "box-1": remote])
        await s.boxAction(box("b1"), .delete, on: "box-1")
        XCTAssertEqual(remote.boxCalls, ["delete b1 force=false"])
        XCTAssertEqual(s.prompt?.lost, ["1 unpushed commit"])
        XCTAssertEqual(s.prompt?.session, "wA:t2")
        XCTAssertNil(s.actionError)
        await s.boxAction(box("b1"), .delete, force: true, on: "box-1")
        XCTAssertEqual(remote.boxCalls.last, "delete b1 force=true")
        XCTAssertNil(s.prompt)
    }

    func testOtherFailuresAreErrorsNotPrompts() async {
        let local = Stub(info: .success(info("studio")))
        let remote = Stub(info: .success(info("shephrd-core")))
        remote.boxError = APIClient.APIError.http(status: 404, body: #"{"error":"That is not a box Shephrd made.","reason":"not-shephrd"}"#)
        let s = store([ServerConnection.localId: local, "box-1": remote])
        await s.boxAction(box("x"), .stop, on: "box-1")
        XCTAssertNil(s.prompt)
        XCTAssertEqual(s.actionError, "That is not a box Shephrd made.")
    }

    func testStopNomacCallsTheServer() async {
        let local = Stub(info: .success(info("studio")))
        let remote = Stub(info: .success(info("shephrd-core")))
        let s = store([ServerConnection.localId: local, "box-1": remote])
        await s.stopNomac(on: "box-1")
        XCTAssertEqual(remote.nomacStopped, 1)
    }

    func testCapLevelTone() {
        func level(_ spent: Double, _ cap: Double) -> MachinesView.CapLevel {
            MachinesView.capLevel(list: list(json: #"{"spend":{"instaboxAccountTodayUsd":\#(spent),"capUsd":\#(cap)},"machines":[]}"#))
        }
        XCTAssertEqual(level(3.9, 5), .ok)
        XCTAssertEqual(level(4, 5), .warn)
        XCTAssertEqual(level(5, 5), .over)
        XCTAssertEqual(MachinesView.capLevel(list: nil), .ok)
    }

    func testPageText() {
        let l = list(json: """
            {"spend":{"instaboxAccountTodayUsd":1.2,"capUsd":5},"machines":[]}
            """)
        XCTAssertEqual(MachinesView.instaboxTitle(list: l, boxes: 3), "Instabox · $1.20 of $5.00 today (estimated) · 3 boxes")
        let both = list(json: """
            {"spend":{"instaboxAccountTodayUsd":1.2,"shephrdBoxesTodayUsd":0.8,"capUsd":5},"machines":[]}
            """)
        XCTAssertEqual(MachinesView.instaboxTitle(list: both, boxes: 1),
                       "Instabox · $1.20 of $5.00 today (estimated, Shephrd's boxes $0.80) · 1 box")
        XCTAssertEqual(MachinesView.shortId("box:b1a2c3d4e5"), "b1a2c3d4")
        let row = MachineServerRow(id: "x", name: "x", address: "h:1", isRemote: true, reason: "Can't reach x", needsRepair: false)
        XCTAssertEqual(MachinesView.serverDetail(row), "h:1 · Can't reach x")
    }
}
