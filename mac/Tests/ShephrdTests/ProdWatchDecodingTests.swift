import XCTest
@testable import Shephrd

/// Prod watch's wire shapes (`packages/shared/src/prodwatch.ts`). The JSON is the fixture
/// `server/src/prodwatch/wire.test.ts` types against `ProdWatchResponse`.
final class ProdWatchDecodingTests: XCTestCase {
    private func decode<T: Decodable>(_ t: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(t, from: Data(json.utf8))
    }

    private let response = #"""
    {"state": {"budget": {"day": "2030-01-05", "researchSessions": 1, "sourceCalls": 4, "cards": 2},
               "sources": [{"id": "s1", "workspaceId": "w1", "kind": "firebase-crashlytics", "status": "connected",
                            "evidence": ["package.json: @sentry/nextjs"], "connection": {"via": "composio", "ref": "sentry"},
                            "cadenceMs": 600000, "lastScanAt": 99, "cursor": "c", "baseline": {"mean": 2}, "error": null, "createdAt": 1000}],
               "anomalies": [{"id": "a1", "workspaceId": "w1", "sourceId": "s1", "fingerprint": "fp1", "kind": "error-spike", "severity": "high",
                              "firstSeen": 10, "lastSeen": 20, "count": 3, "state": "fix-ready", "cooldownUntil": null, "requestId": null,
                              "prUrl": "https://github.com/o/r/pull/1", "issueUrl": null, "cardId": null, "summary": "TypeError in checkout",
                              "evidenceRedacted": ["at pay (checkout.ts:1)"]}],
               "lastTickAt": null},
     "settings": {"mode": "detect-only", "caps": {"researchPerDay": 3, "cardsPerWorkspacePerDay": 3, "sourceCallsPerDay": 500}}}
    """#

    func testResponseDecodes() throws {
        let r = try decode(ProdWatchResponse.self, response)
        XCTAssertEqual(r.settings, ProdWatchSettings.defaults)
        XCTAssertEqual(r.state.budget.cards, 2)
        XCTAssertNil(r.state.lastTickAt)
        let s = try XCTUnwrap(r.state.sources.first)
        XCTAssertEqual(s.kind, .firebaseCrashlytics)
        XCTAssertEqual(s.status, .connected)
        XCTAssertEqual(s.connection, DataSourceConnection(via: "composio", ref: "sentry"))
        XCTAssertNil(s.error)
        let a = try XCTUnwrap(r.state.anomalies.first)
        XCTAssertEqual(a.kind, .errorSpike)
        XCTAssertEqual(a.state, .fixReady)
        XCTAssertEqual(a.severity, .high)
        XCTAssertNil(a.cooldownUntil)
        XCTAssertEqual(a.evidenceRedacted, ["at pay (checkout.ts:1)"])
    }

    func testUnknownKindsDoNotThrow() throws {
        let s = try decode(ProdWatchSettings.self, #"{"mode": "paused", "caps": {"researchPerDay": 1, "cardsPerWorkspacePerDay": 1, "sourceCallsPerDay": 1}}"#)
        XCTAssertEqual(s.mode, .unknown)
        XCTAssertEqual(try decode(DataSourceKind.self, #""from-the-future""#), .unknown)
        XCTAssertEqual(try decode(AnomalyState.self, #""from-the-future""#), .unknown)
        XCTAssertEqual(try decode(AnomalyKind.self, #""from-the-future""#), .unknown)
    }

    func testAnomalyStatesTheOpenListShows() throws {
        let json = #"[{"id": "a2", "workspaceId": "w1", "sourceId": "s1", "fingerprint": "fp2", "kind": "new-error-group", "severity": "medium", "firstSeen": 1, "lastSeen": 2, "count": 1, "state": "issue-opened", "cooldownUntil": null, "requestId": "r1", "prUrl": null, "issueUrl": "https://github.com/o/r/issues/9", "cardId": "ask:r1", "summary": "New error group", "evidenceRedacted": []}]"#
        let a = try XCTUnwrap(try decode([Anomaly].self, json).first)
        XCTAssertEqual(a.state, .issueOpened)
        XCTAssertEqual(a.issueUrl, "https://github.com/o/r/issues/9")
        XCTAssertNil(a.prUrl)
        let active: [AnomalyState] = [.open, .researching, .triaged, .fixReady, .issueOpened, .unknown]
        XCTAssertTrue(active.allSatisfy(\.isActive))
        XCTAssertFalse([AnomalyState.dismissed, .resolved, .muted].contains(where: \.isActive))
    }

    func testModeRawValues() throws {
        XCTAssertEqual(try decode(ProdWatchMode.self, #""detect-only""#), .detectOnly)
        XCTAssertEqual(ProdWatchMode.detectOnly.rawValue, "detect-only")
    }

    func testEventDecodes() throws {
        let json = #"{"type": "prodwatch", "state": {"budget": {"day": "d", "researchSessions": 0, "sourceCalls": 0, "cards": 0}, "sources": [], "anomalies": [], "lastTickAt": 5}}"#
        let e = try decode(ProdWatchEvent.self, json)
        XCTAssertEqual(e.type, "prodwatch")
        XCTAssertEqual(e.state.lastTickAt, 5)
    }

    func testServerEventDecodesProdWatch() throws {
        let json = #"{"type": "prodwatch", "state": {"budget": {"day": "d", "researchSessions": 0, "sourceCalls": 0, "cards": 1}, "sources": [], "anomalies": [], "lastTickAt": 5}}"#
        guard case .prodwatch(let state) = try decode(ServerEvent.self, json) else { return XCTFail("prodwatch event, not .unknown") }
        XCTAssertEqual(state.budget.cards, 1)
        XCTAssertEqual(state.lastTickAt, 5)
    }

    private let src = #"{"id": "s1", "workspaceId": "w1", "kind": "datadog", "status": "detected", "evidence": ["package.json: dd-trace"], "connection": null, "cadenceMs": 600000, "lastScanAt": null, "error": null, "createdAt": 1}"#

    /// `POST /datasources/:id/connect`: the Composio sign-in link (no key anywhere in it).
    func testConnectResultWithLink() throws {
        let r = try decode(ConnectResult.self, #"{"source": \#(src), "connected": false, "link": "https://connect.composio.dev/x"}"#)
        XCTAssertFalse(r.connected)
        XCTAssertEqual(r.link, "https://connect.composio.dev/x")
        XCTAssertNil(r.secretRequests)
    }

    /// The API-key path: request ids and variable names only.
    func testConnectResultWithSecretRequests() throws {
        let r = try decode(ConnectResult.self, #"{"source": \#(src), "connected": false, "secretRequests": [{"id": "req_1", "name": "DD_API_KEY"}, {"id": "req_2", "name": "DD_APP_KEY"}]}"#)
        XCTAssertEqual(r.secretRequests?.map(\.name), ["DD_API_KEY", "DD_APP_KEY"])
        XCTAssertNil(r.link)
    }

    func testConnectResultAlreadyConnected() throws {
        let r = try decode(ConnectResult.self, #"{"source": \#(src), "connected": true}"#)
        XCTAssertTrue(r.connected)
    }
}
