import XCTest
@testable import Shephrd

/// The version-mismatch rule (`VersionMismatch.swift`): which side is behind, what never counts, and what the card offers.
@MainActor
final class VersionMismatchTests: XCTestCase {
    private typealias Facts = VersionMismatch.Facts

    private func target(_ state: String, apply: Bool = false, blocked: String? = nil) -> UpdateTarget {
        UpdateTarget(commit: "3582107a31c0", state: state, changes: [], behind: 2, canApply: apply, blocked: blocked)
    }

    private let noRoute = APIClient.APIError.http(status: 404, body: "<!DOCTYPE html><pre>Cannot GET /api/setup</pre>")

    func testBothSidesAtTheSameLevelIsNoMismatchEvenBehindMain() {
        XCTAssertNil(VersionMismatch.decide(Facts(api: ApiCompat(level: 1, minApp: 1), server: target("available", apply: true),
                                                  app: target("available", apply: true))), "a few commits behind main is not a mismatch")
        XCTAssertNil(VersionMismatch.decide(Facts(server: target("available"))), "a server from before levels with every route works")
    }

    func testServerBehind() {
        XCTAssertEqual(VersionMismatch.decide(Facts(api: ApiCompat(level: 1, minApp: 1), server: target("available", apply: true), minServer: 2)), .server)
        XCTAssertEqual(VersionMismatch.decide(Facts(missing: [.setup], server: target("available", apply: true))), .server)
        XCTAssertEqual(VersionMismatch.decide(Facts(missing: [.setup, .update])), .server, "too old to say anything: still behind")
        XCTAssertEqual(VersionMismatch.decide(Facts(missing: [.setup], server: target("current", apply: true))), .server,
                       "pulled by hand: the restart is the update")
    }

    func testAppBehind() {
        let ahead = ApiCompat(level: 2, minApp: 2)
        XCTAssertEqual(VersionMismatch.decide(Facts(api: ahead, app: target("available", apply: true))), .app)
        XCTAssertEqual(VersionMismatch.decide(Facts(api: ahead, app: nil)), .app, "the server on this Mac can't say: the button tries")
        XCTAssertNil(VersionMismatch.decide(Facts(api: ahead, app: target("available"), appReplaceable: false)), "a swift run or dirty build")
    }

    func testABranchBuildNeverCounts() {
        XCTAssertNil(VersionMismatch.decide(Facts(missing: [.setup], server: target("custom"))), "a server branch build")
        XCTAssertNil(VersionMismatch.decide(Facts(api: ApiCompat(level: 1, minApp: 1), server: target("current"), minServer: 2)),
                     "the server runs main: this app is the one ahead of main, and updating the server can't help")
        XCTAssertNil(VersionMismatch.decide(Facts(api: ApiCompat(level: 2, minApp: 2), app: target("custom"))), "an app branch build")
        XCTAssertNil(VersionMismatch.decide(Facts(api: ApiCompat(level: 2, minApp: 2), app: target("current"))), "the app runs main")
    }

    func testDownOrUndecidedIsNeverAMismatch() {
        XCTAssertNil(VersionMismatch.decide(Facts(answering: false, missing: [.setup, .update])), "down")
        XCTAssertNil(VersionMismatch.decide(Facts(missing: [.setup], server: nil)), "update hasn't answered yet")
    }

    func testOnlyANoSuchRoute404Counts() {
        XCTAssertTrue(VersionMismatch.isMissingRoute(noRoute))
        XCTAssertTrue(VersionMismatch.isMissingRoute(APIClient.APIError.http(status: 404, body: "<pre>Cannot POST /api/update/check</pre>")))
        XCTAssertFalse(VersionMismatch.isMissingRoute(APIClient.APIError.http(status: 404, body: #"{"error":"not available over Wi-Fi"}"#)))
        XCTAssertFalse(VersionMismatch.isMissingRoute(APIClient.APIError.http(status: 401, body: #"{"error":"pair this device first"}"#)), "auth")
        XCTAssertFalse(VersionMismatch.isMissingRoute(APIClient.APIError.http(status: 502, body: "Bad Gateway")))
        XCTAssertFalse(VersionMismatch.isMissingRoute(URLError(.cannotConnectToHost)), "down")
    }

    private func store() -> AppStore {
        let name = "shephrd.tests.mismatch.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        let s = AppStore(demo: false, connections: ConnectionStore(defaults: d, vault: MemoryVault()), prefs: d)
        s.connection = .online
        s.state = FleetState(herdrConnected: true)
        return s
    }

    func testStoreNotesRoutesOnlyFromNoSuchRoute() {
        let s = store()
        s.note(route: .setup, URLError(.timedOut))
        s.note(route: .setup, APIClient.APIError.http(status: 401, body: ""))
        XCTAssertTrue(s.missingRoutes.isEmpty)
        s.note(route: .setup, noRoute)
        s.note(route: .update, noRoute)
        XCTAssertEqual(s.mismatch, .server)
        XCTAssertTrue(s.mismatchCovers)
        s.connection = .offline(reason: "refused")
        XCTAssertNil(s.mismatch, "a server that went away is the offline banner's, not this")
        s.connection = .online
        s.mismatchDismissed = true
        XCTAssertFalse(s.mismatchCovers, "Not now")
        s.note(route: .setup, nil)
        s.note(route: .update, nil)
        XCTAssertNil(s.mismatch)
    }

    func testTheCardsPhases() {
        let s = store()
        s.missingRoutes = [.setup, .update]
        guard case .command(let command) = s.phase(of: .server) else { return XCTFail("no update route: the command") }
        XCTAssertTrue(command.contains("git pull --ff-only origin main"))
        XCTAssertTrue(s.updateCommandRunsHere, "the server on this Mac: Terminal here")
        s.missingRoutes = [.setup]
        s.serverUpdate = UpdateStatus(server: target("available", apply: true), app: nil, latest: nil, checkedAt: nil, running: nil, build: nil, error: nil)
        XCTAssertEqual(s.phase(of: .server), .ready)
        s.serverUpdating = true
        s.serverUpdate?.running = .init(target: "server", step: "Downloading")
        XCTAssertEqual(s.phase(of: .server), .updating("Downloading"))
        s.serverUpdating = false
        s.serverUpdateProblem = "Its checkout has uncommitted changes."
        XCTAssertEqual(s.phase(of: .server), .failed("Its checkout has uncommitted changes."))
        s.serverUpdateProblem = nil
        s.serverUpdate?.server.blocked = "Its checkout is on fix/x, not main."
        XCTAssertEqual(s.phase(of: .server), .failed("Its checkout is on fix/x, not main."), "blocked shows the reason and Retry")
    }

    func testTheCommandIsFixedTextWithOnlyAHostInIt() {
        let local = UpdateCommand.text(host: nil, os: nil)
        XCTAssertTrue(local.hasPrefix("cd \"$(plutil -extract WorkingDirectory raw ~/Library/LaunchAgents/dev.shephrd.server.plist)/..\""))
        XCTAssertTrue(local.hasSuffix("launchctl kickstart -k gui/$(id -u)/dev.shephrd.server"))
        let box = UpdateCommand.text(host: "box.tail1234.ts.net", os: "linux")
        XCTAssertTrue(box.hasPrefix("ssh root@box.tail1234.ts.net 'u=root; [ -e ~shephrd/.config/systemd/user/default.target.wants/shephrd.service ] && u=shephrd; runuser -l $u -c \""))
        XCTAssertTrue(box.contains("\\$(systemctl --user show shephrd -p WorkingDirectory --value)/.."))
        XCTAssertTrue(box.hasSuffix("systemctl --user restart shephrd\"'"))
        for evil in ["-oProxyCommand=sh", "box;rm -rf ~", "box'$(x)", "a b", ""] {
            XCTAssertFalse(UpdateCommand.text(host: evil, os: "linux").contains(evil.isEmpty ? "ssh " : evil), evil)
        }
    }
}
