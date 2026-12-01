import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// The server setup gate (`SetupStore.swift`) and what its screen says (`Models/Setup.swift`).
@MainActor
final class SetupTests: XCTestCase {
    private var defaults: UserDefaults!
    private let suite = "dev.shephrd.tests.setup"

    override func setUp() async throws {
        defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
    }

    override func tearDown() async throws {
        TestWindow.closeAll()
        defaults.removePersistentDomain(forName: suite)
    }

    private func store() -> AppStore {
        AppStore(demo: false, connections: ConnectionStore(defaults: defaults, vault: MemoryVault()), prefs: defaults)
    }

    /// The server's wire shape, with a field this app doesn't know.
    private func status(gh: Bool, claude: Bool, phase: String? = nil) throws -> SetupStatus {
        func tool(_ id: String, _ kind: String, _ ready: Bool) -> String {
            """
            {"id":"\(id)","name":"\(id)","kind":"\(kind)","installed":\(ready),"version":null,"signedIn":\(ready),"account":null,"ready":\(ready),
             "canStart":true,"phase":\(phase.map { "\"\($0)\"" } ?? "null"),"login":null,"error":null,"later":1}
            """
        }
        let json = "{\"ready\":\(gh && claude),\"tools\":[\(tool("gh", "github", gh)),\(tool("codex", "harness", false)),\(tool("claude", "harness", claude)),\(tool("nomac", "extra", false))]}"
        return try JSONDecoder().decode(SetupStatus.self, from: Data(json.utf8))
    }

    func testMissingAndNextStep() throws {
        let none = try status(gh: false, claude: false)
        XCTAssertEqual(none.next, "gh")
        XCTAssertEqual(none.missing, "Set up GitHub and a coding agent to continue.")
        let gh = try status(gh: true, claude: false)
        XCTAssertEqual(gh.next, "codex")
        XCTAssertEqual(gh.missing, "Set up a coding agent to continue.")
        let ready = try status(gh: true, claude: true)
        XCTAssertNil(ready.next)
        XCTAssertNil(ready.missing)
    }

    func testActionTitles() throws {
        var t = try status(gh: false, claude: false).tools[0]
        XCTAssertEqual(t.actionTitle, "Install")
        t.installed = true
        XCTAssertEqual(t.actionTitle, "Sign in")
        t.error = "no network"
        XCTAssertEqual(t.actionTitle, "Try again")
        t.phase = "signing-in"
        XCTAssertNil(t.actionTitle)
        t.phase = nil
        t.signedIn = nil
        t.ready = true
        XCTAssertNil(t.actionTitle, "a sign-in that couldn't be checked doesn't ask for another")
        t.canStart = false
        XCTAssertNil(t.actionTitle)
    }

    func testBlocksUntilReadyAndContinue() throws {
        let s = store()
        s.connection = .online
        XCTAssertEqual(s.setupScreen, .checking)
        s.apply(setup: try status(gh: true, claude: false))
        XCTAssertEqual(s.setupScreen, .blocked)
        s.finishSetup()
        XCTAssertEqual(s.setupScreen, .blocked, "Continue does nothing until it is ready")
        s.apply(setup: try status(gh: true, claude: true))
        XCTAssertEqual(s.setupScreen, .blocked, "ready waits for Continue, so the optional tools stay in reach")
        s.finishSetup()
        XCTAssertEqual(s.setupScreen, .open)
        s.apply(setup: try status(gh: false, claude: true))
        XCTAssertEqual(s.setupScreen, .open, "a token expiring mid-work never hides a running fleet")
    }

    func testReadyServerOpensAtOnceAndIsRemembered() throws {
        let s = store()
        s.connection = .online
        s.apply(setup: try status(gh: true, claude: true))
        XCTAssertEqual(s.setupScreen, .open)
        let again = store()
        XCTAssertEqual(again.setupScreen, .open, "no flash of Checking for a known server")
        again.apply(setup: try status(gh: false, claude: true))
        XCTAssertEqual(again.setupScreen, .blocked)
        XCTAssertEqual(store().setupScreen, .checking)
    }

    func testOfflineShowsTheAppAndDemoIsNeverBlocked() {
        let s = store()
        s.connection = .offline(reason: "refused")
        XCTAssertEqual(s.setupScreen, .open)
        XCTAssertEqual(AppStore(demo: true).setupScreen, .open)
    }

    func testTheFlockFollowsTheServer() throws {
        XCTAssertEqual(FlockLayout.dots(for: nil, entering: false).map(\.place), [.out, .out, .out])
        XCTAssertEqual(FlockLayout.dots(for: try status(gh: true, claude: false), entering: false).map(\.place), [.fold, .out, .out])
        XCTAssertEqual(FlockLayout.dots(for: try status(gh: true, claude: true), entering: true).map(\.place), [.fold, .fold, .fold])
        let busy = FlockLayout.dots(for: try status(gh: false, claude: false, phase: "installing"), entering: false)
        XCTAssertEqual(busy.map(\.place), [.gate, .gate, .out])
        let xs = busy.indices.map { FlockLayout.x($0, in: busy) }
        for (a, b) in zip(xs, xs.dropFirst()) { XCTAssertGreaterThanOrEqual(b - a, FlockLayout.dotRadius * 2, "dots never overlap") }
    }

    /// With all three in, the picture is exactly the logo: the crook is the mark's, and the dots stand where it has them.
    func testTheFinishedFoldIsTheMark() {
        let mark = ShephrdMark().path(in: CGRect(x: 0, y: 0, width: 128, height: 128))
        for i in 0..<3 { XCTAssertTrue(mark.contains(CGPoint(x: FlockLayout.x(i, .fold), y: FlockLayout.dotY))) }
        XCTAssertEqual(FlockLayout.crook(scale: 1).boundingBox.maxX, 120, accuracy: 0.01)
    }

    /// The live (Core Animation) picture: a tool that became ready walks to its place; waiting ones graze.
    func testADotWalksInAndWaitingOnesGraze() throws {
        func view(_ d: [FoldDot]) -> FoldView { FoldView(dots: d, hovered: nil) }
        let host = NSHostingView(rootView: view(FlockLayout.dots(for: try status(gh: false, claude: false), entering: false)))
        host.frame = NSRect(x: 0, y: 0, width: 400, height: 260)
        _ = TestWindow.make(host: host, size: host.frame.size)
        host.layoutSubtreeIfNeeded()
        func flock(_ v: NSView) -> [CALayer]? {
            if let subs = v.layer?.sublayers, subs.count == 4, subs[0] is CAShapeLayer, subs[1].sublayers?.count == 2 { return Array(subs[1...]) }
            for s in v.subviews { if let f = flock(s) { return f } }
            return nil
        }
        let before = try XCTUnwrap(flock(host))
        let reduce = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        XCTAssertEqual(before[0].sublayers?[0].animation(forKey: "graze") != nil, !reduce)
        XCTAssertNil(before[0].animation(forKey: "walk"), "nothing walks on the first draw")
        host.rootView = view(FlockLayout.dots(for: try status(gh: true, claude: false), entering: false))
        host.layoutSubtreeIfNeeded()
        let after = try XCTUnwrap(flock(host))
        XCTAssertEqual(after[0].position.x, FlockLayout.x(0, .fold) * 380 / FlockLayout.width, accuracy: 0.01)
        XCTAssertEqual(after[0].animation(forKey: "walk") != nil, !reduce)
        XCTAssertNil(after[0].sublayers?[0].animation(forKey: "graze"), "in the fold it rests")
        XCTAssertNil(after[1].animation(forKey: "walk"))
    }
}
