import Foundation
import XCTest
@testable import Shephrd

/// Re-pair, expiry and connection problems (`Models/PairHealth.swift`, shared with the iPhone app), and the Mac's
/// re-pair in place (`ConnectionStore.repair`), the remove warning in client mode, and the load footer's wording.
final class PairHealthTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private func ms(days: Double) -> Double { (now.timeIntervalSince1970 + days * 86_400) * 1000 }

    // MARK: Expiry

    func testExpiryInTwoDaysWarns() {
        XCTAssertEqual(PairExpiry.of(ms(days: 2), now: now), .soon(days: 2))
        XCTAssertEqual(PairExpiry.of(ms(days: 2), now: now)?.text, "Pairing expires in 2 days")
    }

    func testExpiryPastIsExpired() {
        XCTAssertEqual(PairExpiry.of(ms(days: -1), now: now), .expired)
        XCTAssertEqual(PairExpiry.of(ms(days: 0), now: now), .expired)
        XCTAssertEqual(PairExpiry.of(ms(days: -1), now: now)?.text, "Pairing expired")
    }

    func testExpiryTenDaysAwayIsNothing() {
        XCTAssertNil(PairExpiry.of(ms(days: 10), now: now))
        XCTAssertNil(PairExpiry.of(ms(days: 3), now: now))
        XCTAssertNil(PairExpiry.of(nil, now: now))
    }

    func testExpiryWordingNearTheEnd() {
        XCTAssertEqual(PairExpiry.of(ms(days: 0.5), now: now)?.text, "Pairing expires today")
        XCTAssertEqual(PairExpiry.of(ms(days: 1.5), now: now)?.text, "Pairing expires in 1 day")
    }

    func testThisMacNeverWarns() {
        var local = ServerConnection.thisMac
        local.expiresAt = ms(days: 1)
        XCTAssertNil(local.expiry(now: now))
    }

    func testSwitcherTitleCarriesTheWarning() {
        let c = ServerConnection(id: "box", name: "box-prod", baseURL: URL(string: "https://10.0.0.2:4849/api")!, expiresAt: ms(days: 2))
        XCTAssertEqual(ServerSwitcher.title(c, active: false, now: now), "box-prod · 10.0.0.2:4849 (pairing expires in 2 days)")
        XCTAssertTrue(ServerSwitcher.offersRepair(c, now: now))
        var fine = c
        fine.expiresAt = ms(days: 10)
        XCTAssertEqual(ServerSwitcher.title(fine, active: true, now: now), "✓ box-prod · 10.0.0.2:4849")
        XCTAssertFalse(ServerSwitcher.offersRepair(fine, now: now))
    }

    // MARK: Re-pair match

    func testSameServerIdRepairs() {
        let match = RepairMatch.check(expectedId: "uuid-1", pairedId: "uuid-1", pairedName: "box-prod")
        XCTAssertEqual(match, .same)
        XCTAssertNil(match.warning(replacing: "box-prod"))
    }

    func testDifferentServerIdWarns() {
        let match = RepairMatch.check(expectedId: "uuid-1", pairedId: "uuid-2", pairedName: "spare")
        XCTAssertEqual(match, .different(name: "spare"))
        let warning = try? XCTUnwrap(match.warning(replacing: "box-prod"))
        XCTAssertTrue(warning?.contains("spare") == true && warning?.contains("box-prod") == true)
    }

    // MARK: Re-pair in place (Mac)

    private func defaults() -> UserDefaults {
        let name = "shephrd.tests.repair.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return d
    }

    @MainActor
    func testRepairKeepsIdAndNameAndSwapsTheRest() {
        let vault = MemoryVault()
        let store = ConnectionStore(defaults: defaults(), vault: vault, launchAgentInstalled: { false })
        var old = ServerConnection(id: "uuid-1", name: "box-prod", baseURL: URL(string: "https://100.64.1.2:4849/api")!,
                                   fingerprint: "aa", deviceId: "d1", expiresAt: ms(days: -1))
        old.needsRepair = true
        XCTAssertTrue(store.add(old, token: "old"))
        store.setNeedsRepair("uuid-1")
        let fresh = ServerConnection(id: "uuid-1", name: "renamed-on-the-box", baseURL: URL(string: "https://box.ts.net:4849/api")!,
                                     fingerprint: "bb", deviceId: "d2", expiresAt: ms(days: 30))
        XCTAssertTrue(store.repair("uuid-1", with: fresh, token: "new"))
        let c = store.connection("uuid-1")
        XCTAssertEqual(store.remotes.count, 1)
        XCTAssertEqual(c?.name, "box-prod")
        XCTAssertEqual(c?.baseURL.absoluteString, "https://box.ts.net:4849/api")
        XCTAssertEqual(c?.fingerprint, "bb")
        XCTAssertEqual(c?.deviceId, "d2")
        XCTAssertEqual(c?.expiresAt, ms(days: 30))
        XCTAssertEqual(c?.needsRepair, false)
        XCTAssertEqual(vault.token(for: "uuid-1"), "new")
        XCTAssertFalse(store.repair("unknown", with: fresh, token: "x"))
    }

    @MainActor
    func testRemovingTheLastServerInClientModeWarns() {
        let store = ConnectionStore(defaults: defaults(), vault: MemoryVault(), launchAgentInstalled: { false })
        store.setMode(.client)
        let a = ServerConnection(id: "a", name: "box-a", baseURL: URL(string: "https://10.0.0.2:4849/api")!)
        let b = ServerConnection(id: "b", name: "box-b", baseURL: URL(string: "https://10.0.0.3:4849/api")!)
        store.add(a, token: "t")
        XCTAssertTrue(store.removingLeavesNoServer("a"))
        XCTAssertTrue(ServerSwitcher.removeMessage(a, store).contains("setup screen"))
        store.add(b, token: "t")
        XCTAssertFalse(store.removingLeavesNoServer("a"))
        store.setMode(.local)
        store.remove("b")
        XCTAssertFalse(store.removingLeavesNoServer("a"))
        XCTAssertFalse(ServerSwitcher.removeMessage(a, store).contains("setup screen"))
    }

    // MARK: Connection problems (phone)

    func testNetworkErrorsReadInPlainWords() {
        XCTAssertEqual(ConnectionProblem.classify(URLError(.timedOut), unauthorized: false, expiresAt: nil, now: now),
                       .unreachable(detail: "It didn't answer in time."))
        // A bare NSError in the URL domain (what the phone's fixture and some stacks hand over) bridges the same way.
        XCTAssertEqual(ConnectionProblem.classify(NSError(domain: NSURLErrorDomain, code: NSURLErrorCannotConnectToHost), unauthorized: false,
                                                  expiresAt: nil, now: now),
                       .unreachable(detail: "Nothing answered at that address."))
    }

    func testUnauthorizedPastExpiryIsExpired() {
        XCTAssertEqual(ConnectionProblem.classify(URLError(.badServerResponse), unauthorized: true, expiresAt: ms(days: -1), now: now), .expired)
        XCTAssertEqual(ConnectionProblem.classify(URLError(.badServerResponse), unauthorized: true, expiresAt: ms(days: 5), now: now), .revoked)
    }

    func testPinFailureIsCertificateChangedNotOffline() {
        XCTAssertEqual(ConnectionProblem.classify(URLError(.cancelled), unauthorized: false, expiresAt: nil, now: now), .certificateChanged)
        XCTAssertEqual(ConnectionProblem.classify(URLError(.serverCertificateUntrusted), unauthorized: false, expiresAt: nil, now: now), .certificateChanged)
        let offline = ConnectionProblem.classify(URLError(.notConnectedToInternet), unauthorized: false, expiresAt: nil, now: now)
        guard case .unreachable = offline else { return XCTFail("offline should be unreachable, got \(offline)") }
        XCTAssertFalse(offline.needsRepair)
        XCTAssertTrue(ConnectionProblem.certificateChanged.needsRepair)
        XCTAssertEqual(ConnectionProblem.expired.title("box-prod"), "The pairing with box-prod expired")
    }

    // MARK: Load footer

    func testLoadFooterNamesTheRemoteServer() {
        XCTAssertEqual(LoadStyle.machine(remote: true, name: "box-prod"), "box-prod")
        XCTAssertEqual(LoadStyle.whose(remote: true, name: "box-prod"), "box-prod's load")
        XCTAssertEqual(LoadStyle.whose(remote: false, name: "This Mac"), "This Mac's load")
        XCTAssertEqual(LoadStyle.machine(remote: false, name: "This Mac"), "Mac")
    }
}
