import Foundation
import XCTest
@testable import Shephrd

/// "Revoke and forget…": `DELETE /api/lan/me` with the connection's own token, then forget; unreachable keeps the
/// connection until the user picks "Forget anyway".
@MainActor
final class RevokeAndForgetTests: XCTestCase {
    private func defaults() -> UserDefaults {
        let name = "dev.shephrd.tests.revoke.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        addTeardownBlock { d.removePersistentDomain(forName: name) }
        return d
    }

    private let box = ServerConnection(id: "box", name: "box-prod", baseURL: URL(string: "https://box.ts.net:4849/api")!,
                                       expiresAt: 1_800_000_000_000)

    private func setUpStore() -> (AppStore, ConnectionStore, MemoryVault) {
        let vault = MemoryVault()
        let connections = ConnectionStore(defaults: defaults(), vault: vault, launchAgentInstalled: { false })
        // The window is on This Mac when the box is paired, so forgetting the box never switches servers (nothing connects).
        let store = AppStore(demo: false, connections: connections, prefs: defaults(), serverId: ServerConnection.localId)
        connections.add(box, token: "dev.secret")
        return (store, connections, vault)
    }

    private func session(status: Int?) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RevokeStub.self]
        RevokeStub.status = status
        RevokeStub.seen = []
        return URLSession(configuration: config)
    }

    func testRevokeThenForget() async {
        let (store, connections, vault) = setUpStore()
        let outcome = await store.revokeAndForgetServer("box", session: session(status: 204))
        XCTAssertEqual(outcome, .revoked)
        XCTAssertEqual(RevokeStub.seen.count, 1)
        XCTAssertEqual(RevokeStub.seen.first?.method, "DELETE")
        XCTAssertEqual(RevokeStub.seen.first?.url, "https://box.ts.net:4849/api/lan/me")
        XCTAssertEqual(RevokeStub.seen.first?.auth, "Bearer dev.secret")
        XCTAssertNil(connections.connection("box"))
        XCTAssertNil(vault.token(for: "box"))
    }

    func testAnAlreadyDeadTokenIsForgotten() async {
        let (store, connections, _) = setUpStore()
        let outcome = await store.revokeAndForgetServer("box", session: session(status: 401))
        XCTAssertEqual(outcome, .alreadyGone)
        XCTAssertNil(connections.connection("box"))
    }

    func testUnreachableKeepsTheServerUntilForgetAnyway() async {
        let (store, connections, vault) = setUpStore()
        let outcome = await store.revokeAndForgetServer("box", session: session(status: nil))
        guard case .failed(let reason) = outcome else { return XCTFail("expected failed, got \(outcome)") }
        XCTAssertTrue(reason.contains("box.ts.net"))
        XCTAssertNotNil(connections.connection("box"), "nothing is forgotten when the server couldn't be asked")
        XCTAssertEqual(vault.token(for: "box"), "dev.secret")
        store.removeServer("box")
        XCTAssertNil(connections.connection("box"))
        XCTAssertNil(vault.token(for: "box"))
    }

    func testAServerErrorIsNotRevoked() async {
        let (store, connections, _) = setUpStore()
        let outcome = await store.revokeAndForgetServer("box", session: session(status: 500))
        XCTAssertEqual(outcome, .failed(reason: "The server answered HTTP 500"))
        XCTAssertNotNil(connections.connection("box"))
    }

    /// The phone's Unpair uses the same shared steps (`ServerRevoke.send`, `UnpairProblem`) over its own client.
    func testPhoneUnpairStepsAreTheSame() async {
        let url = URL(string: "https://192.168.1.5:4849/api/lan/me")!
        let ok = await ServerRevoke.send(to: url, token: "dev.secret", host: "192.168.1.5", session: session(status: 204))
        XCTAssertEqual(ok, .revoked)
        XCTAssertEqual(RevokeStub.seen.first?.method, "DELETE")
        XCTAssertEqual(RevokeStub.seen.first?.auth, "Bearer dev.secret")
        let down = await ServerRevoke.send(to: url, token: "dev.secret", host: "192.168.1.5", session: session(status: nil))
        XCTAssertEqual(down, .failed(reason: "Couldn't reach 192.168.1.5"))
        XCTAssertFalse(down.tokenIsDead)
        let pin = await ServerRevoke.send(to: url, token: "t", host: "192.168.1.5", session: {
            RevokeStub.error = URLError(.serverCertificateUntrusted)
            return session(status: nil)
        }())
        XCTAssertEqual(pin, .failed(reason: "192.168.1.5's certificate changed"))
        RevokeStub.error = nil
        let noToken = await ServerRevoke.send(to: url, token: nil, host: "h", session: session(status: 204))
        XCTAssertEqual(noToken, .alreadyGone)
        XCTAssertTrue(RevokeStub.seen.isEmpty, "no token, nothing sent")
        let problem = UnpairProblem(id: "x", name: "Mac mini", expiresAt: 1_800_000_000_000, reason: "Couldn't reach 192.168.1.5")
        XCTAssertEqual(problem.title, "Couldn't reach Mac mini")
        XCTAssertTrue(problem.message.contains("The token stays valid on the server until "))
    }

    func testForgetAnywayNoteNamesTheExpiry() {
        let note = ServerRevoke.staysValidNote(expiresAt: box.expiresAt)
        XCTAssertTrue(note.hasPrefix("The token stays valid on the server until "))
        XCTAssertTrue(ServerSwitcher.unreachableMessage(box, reason: "Couldn't reach box.ts.net:4849").contains(note))
    }
}

private final class RevokeStub: URLProtocol {
    nonisolated(unsafe) static var status: Int?
    nonisolated(unsafe) static var error: URLError?
    nonisolated(unsafe) static var seen: [(method: String, url: String, auth: String?)] = []

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        Self.seen.append((request.httpMethod ?? "", request.url?.absoluteString ?? "", request.value(forHTTPHeaderField: "Authorization")))
        guard let status = Self.status else { client?.urlProtocol(self, didFailWithError: Self.error ?? URLError(.notConnectedToInternet)); return }
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocolDidFinishLoading(self)
    }
}
