import XCTest
@testable import Shephrd

/// The Prod watch UI's model and fixtures (Store/ProdWatchStore.swift).
@MainActor
final class ProdWatchStoreTests: XCTestCase {
    func testFixturesRoundTripThroughTheWireModels() throws {
        for r in [ProdWatchFixtures.detectOnly(), ProdWatchFixtures.empty(), ProdWatchFixtures.withAnomalies()] {
            let back = try JSONDecoder().decode(ProdWatchResponse.self, from: JSONEncoder().encode(r))
            XCTAssertEqual(back, r)
        }
    }

    func testDetectOnlyFixtureShowsEachStatus() {
        let m = ProdWatchModel(ProdWatchFixtures.detectOnly())
        XCTAssertEqual(m.response?.settings.mode, .detectOnly)
        XCTAssertEqual(Set(m.sources(in: "wA").map(\.status)), [.connected, .declined, .error, .detected])
        XCTAssertEqual(m.sources(in: "wC").map(\.kind), [.cloudflare])
        XCTAssertTrue(m.sources(in: "nope").isEmpty)
    }

    func testAnomaliesAreScopedToTheWorkspaceNewestFirst() {
        let m = ProdWatchModel(ProdWatchFixtures.withAnomalies())
        let a = m.anomalies(in: "wA")
        XCTAssertEqual(Set(a.map(\.state)), [.open, .researching, .fixReady, .issueOpened])
        XCTAssertEqual(a.map(\.lastSeen), a.map(\.lastSeen).sorted(by: >))
        XCTAssertTrue(m.anomalies(in: "wC").isEmpty)
    }

    func testSettingsUpdateSendsOnlyWhatIsSet() throws {
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(ProdWatchSettingsUpdate(mode: .on, caps: nil))) as? [String: Any]
        XCTAssertEqual(json?["mode"] as? String, "on")
        XCTAssertNil(json?["caps"])
    }

    func testComposioOnlyForKindsWithAToolkit() {
        for k in [DataSourceKind.vercel, .posthog, .sentry, .supabase] { XCTAssertTrue(ProdWatchModel.hasComposio(k)) }
        for k in [DataSourceKind.datadog, .axiom, .betterstack, .cloudflare, .appstore, .shephrdJournal] { XCTAssertFalse(ProdWatchModel.hasComposio(k)) }
        XCTAssertFalse(ProdWatchModel.connectable(.firebaseCrashlytics))
        XCTAssertTrue(ProdWatchModel.connectable(.datadog))
    }

    func testSourceLookupFindsTheLiveRow() {
        let m = ProdWatchModel(ProdWatchFixtures.detectOnly())
        XCTAssertEqual(m.source("s-wA-supabase")?.status, .detected)
        XCTAssertNil(m.source("nope"))
    }
}
