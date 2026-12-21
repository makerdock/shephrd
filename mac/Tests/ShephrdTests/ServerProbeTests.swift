import Foundation
import XCTest
@testable import Shephrd

/// The iPhone Machines page's probe states (`Models/ServerProbe.swift`, shared with the phone): ok, 401 expired, 401
/// revoked, certificate changed, unreachable, an older server without `/api/machines`.
final class ServerProbeTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private func ms(days: Double) -> Double { (now.timeIntervalSince1970 + days * 86_400) * 1000 }

    private func row(_ outcome: ServerProbeOutcome?) -> ServerProbeRow {
        ServerProbe.row(id: "box", name: "box-prod", address: "10.0.0.2:4849", outcome: outcome)
    }

    private func list() throws -> MachineList {
        try JSONDecoder().decode(MachineList.self, from: Data(MachinesDecodingTests.json.utf8))
    }

    func testOkTakesLoadAndAgentsFromTheServerMachine() throws {
        let info = ServerInfo(id: "srv-1", name: "studio", hostname: "studio", os: "darwin", version: "1", herdrVersion: nil)
        let r = row(.answered(info, try list()))
        XCTAssertTrue(r.isReachable)
        XCTAssertNil(r.problem)
        XCTAssertEqual(r.name, "studio")
        XCTAssertEqual(r.load, .busy)
        XCTAssertEqual(r.agents, 2)
        XCTAssertFalse(r.needsRepair)
    }

    func testOlderServerWithoutMachinesStillCountsAsReachable() {
        let r = row(.answered(nil, nil))
        XCTAssertTrue(r.isReachable)
        XCTAssertEqual(r.name, "box-prod")
        XCTAssertNil(r.list)
        XCTAssertNil(r.load)
    }

    func testUnauthorizedIsRevokedOrLapsed() {
        let r = row(.failed(URLError(.userAuthenticationRequired), unauthorized: true))
        XCTAssertEqual(r.problem, .revoked)
        XCTAssertTrue(r.needsRepair)
    }

    func testCertificateChanged() {
        XCTAssertEqual(row(.failed(URLError(.cancelled), unauthorized: false)).problem, .certificateChanged)
        XCTAssertEqual(row(.failed(URLError(.serverCertificateUntrusted), unauthorized: false)).problem, .certificateChanged)
        XCTAssertTrue(row(.failed(URLError(.cancelled), unauthorized: false)).needsRepair)
    }

    func testUnreachableOffersAnAddressFixNotARepair() {
        let r = row(.failed(URLError(.timedOut), unauthorized: false))
        guard case .unreachable? = r.problem else { return XCTFail("expected unreachable, got \(String(describing: r.problem))") }
        XCTAssertFalse(r.needsRepair)
        XCTAssertFalse(r.isReachable)
    }

    func testNotReadYetHasNoProblem() {
        let r = row(nil)
        XCTAssertTrue(r.isReachable)
        XCTAssertNil(r.list)
    }

    func testAddress() {
        XCTAssertEqual(ServerProbe.address(of: URL(string: "https://10.0.0.2:4849")!), "10.0.0.2:4849")
        XCTAssertEqual(ServerProbe.address(of: URL(string: "https://box.example.com")!), "box.example.com")
    }
}
