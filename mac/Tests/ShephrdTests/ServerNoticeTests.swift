import XCTest
@testable import Shephrd

/// The "updating / restarting" banner's rule (`ServerNotice.of`), the `server-lifecycle` event, and the log's plain text.
final class ServerNoticeTests: XCTestCase {
    func testDecodesTheLifecycleEvent() throws {
        let json = #"{"type":"server-lifecycle","phase":"updating","step":"Installing dependencies"}"#
        guard case .serverLifecycle(let l) = try JSONDecoder().decode(ServerEvent.self, from: Data(json.utf8)) else { return XCTFail() }
        XCTAssertEqual(l, ServerLifecycle(phase: "updating", step: "Installing dependencies"))
        let bare = #"{"type":"server-lifecycle","phase":"restarting","step":null}"#
        guard case .serverLifecycle(let r) = try JSONDecoder().decode(ServerEvent.self, from: Data(bare.utf8)) else { return XCTFail() }
        XCTAssertEqual(r, ServerLifecycle(phase: "restarting", step: nil))
    }

    func testAnAnnouncedAbsenceIsRestartingAndASilentOneIsNot() {
        let restarting = ServerLifecycle(phase: "restarting", step: nil)
        // Offline with no word from the server: the offline banner's business.
        XCTAssertNil(ServerNotice.of(offline: true, online: false, lifecycle: nil, requested: false, running: nil))
        XCTAssertEqual(ServerNotice.of(offline: true, online: false, lifecycle: restarting, requested: false, running: nil), .restarting)
        // It died in the middle of an update, or this window asked for the update: still a restart.
        XCTAssertEqual(ServerNotice.of(offline: true, online: false, lifecycle: ServerLifecycle(phase: "updating", step: "Downloading"), requested: false, running: nil), .restarting)
        XCTAssertEqual(ServerNotice.of(offline: true, online: false, lifecycle: nil, requested: true, running: nil), .restarting)
    }

    func testOnlineShowsTheUpdateStepFromTheEventOrTheStatus() {
        XCTAssertNil(ServerNotice.of(offline: false, online: true, lifecycle: nil, requested: false, running: nil))
        XCTAssertEqual(ServerNotice.of(offline: false, online: true, lifecycle: ServerLifecycle(phase: "updating", step: "Downloading"), requested: false, running: "Checking"), .updating(step: "Downloading"))
        // A window that connected mid-update has only `UpdateStatus.running`.
        XCTAssertEqual(ServerNotice.of(offline: false, online: true, lifecycle: nil, requested: false, running: "Installing dependencies"), .updating(step: "Installing dependencies"))
        // Said it is leaving, stream still open for a moment.
        XCTAssertEqual(ServerNotice.of(offline: false, online: true, lifecycle: ServerLifecycle(phase: "restarting", step: nil), requested: false, running: nil), .restarting)
        // Still connecting for the first time: nothing to say.
        XCTAssertNil(ServerNotice.of(offline: false, online: false, lifecycle: nil, requested: true, running: nil))
    }

    /// A window that read `UpdateStatus.running` mid-update, then hears the update failed: the read is stale, and nothing
    /// fetches it again until the hourly load.
    @MainActor func testReadyTakesTheNoticeDownEvenAfterReadingARunningUpdate() throws {
        let json = #"{"server":{"commit":null,"state":"available","changes":[],"behind":1,"canApply":true,"blocked":null},"latest":null,"checkedAt":null,"running":{"target":"server","step":"Installing dependencies"},"error":null}"#
        let store = AppStore(demo: true)
        store.connection = .online
        store.serverUpdate = try JSONDecoder().decode(UpdateStatus.self, from: Data(json.utf8))
        XCTAssertEqual(store.serverNotice, .updating(step: "Installing dependencies"))
        store.applyLifecycle(ServerLifecycle(phase: "ready", step: nil))
        XCTAssertNil(store.serverNotice)
    }

    // MARK: The iPhone's rule (`ServerAbsence`, compiled into the phone with Updates.swift)

    private let t0 = Date(timeIntervalSince1970: 1_000_000)
    private let gone = ConnectionProblem.unreachable(detail: "Nothing answered at that address.")

    func testPhoneSilentAbsenceHasNoNotice() {
        var a = ServerAbsence()
        XCTAssertNil(a.notice(live: true, problem: nil, now: t0))
        a.streamDropped(now: t0)
        XCTAssertNil(a.expiresAt)
        XCTAssertNil(a.notice(live: false, problem: gone, now: t0))
    }

    func testPhoneShowsTheStepsThenRestartingUntilTheStreamIsOpen() {
        var a = ServerAbsence()
        a.heard(ServerLifecycle(phase: "updating", step: "Downloading"), now: t0)
        XCTAssertEqual(a.notice(live: true, problem: nil, now: t0), .updating(step: "Downloading"))
        // The steps have no time limit while the stream is up.
        XCTAssertEqual(a.notice(live: true, problem: nil, now: t0 + 3600), .updating(step: "Downloading"))
        a.heard(ServerLifecycle(phase: "restarting", step: nil), now: t0 + 3600)
        XCTAssertEqual(a.notice(live: true, problem: nil, now: t0 + 3600), .restarting)
        a.streamDropped(now: t0 + 3601)
        XCTAssertEqual(a.notice(live: false, problem: gone, now: t0 + 3610), .restarting)
        a.streamOpened()
        XCTAssertNil(a.notice(live: true, problem: nil, now: t0 + 3611))
        // A later silent drop is unreachable again.
        a.streamDropped(now: t0 + 4000)
        XCTAssertNil(a.notice(live: false, problem: gone, now: t0 + 4000))
    }

    func testPhoneNoticeClearsOnReady() {
        var a = ServerAbsence()
        a.heard(ServerLifecycle(phase: "updating", step: "Downloading"), now: t0)
        a.heard(ServerLifecycle(phase: "ready", step: nil), now: t0 + 5)
        XCTAssertEqual(a, ServerAbsence())
        XCTAssertNil(a.notice(live: true, problem: nil, now: t0 + 5))
    }

    func testPhoneRestartThatNeverComesBackFallsToUnreachableAfterTheGrace() {
        var a = ServerAbsence()
        a.heard(ServerLifecycle(phase: "restarting", step: nil), now: t0)
        // Failed retries don't push the deadline out.
        for s in [1.0, 60, 170] { a.streamDropped(now: t0 + s) }
        XCTAssertEqual(a.expiresAt, t0 + 180)
        XCTAssertEqual(a.notice(live: false, problem: gone, now: t0 + 179), .restarting)
        XCTAssertNil(a.notice(live: false, problem: gone, now: t0 + 180))
    }

    /// Died in the middle of an update, never said `restarting`: the grace runs from the drop.
    func testPhoneServerThatDiesMidUpdateAlsoExpires() {
        var a = ServerAbsence()
        a.heard(ServerLifecycle(phase: "updating", step: "Installing dependencies"), now: t0)
        XCTAssertNil(a.expiresAt)
        a.streamDropped(now: t0 + 100)
        a.streamDropped(now: t0 + 200)
        XCTAssertEqual(a.notice(live: false, problem: gone, now: t0 + 279), .restarting)
        XCTAssertNil(a.notice(live: false, problem: gone, now: t0 + 280))
    }

    func testPhoneNeverHidesAProblemThatNeedsARepair() {
        var a = ServerAbsence()
        a.heard(ServerLifecycle(phase: "restarting", step: nil), now: t0)
        a.streamDropped(now: t0 + 1)
        for p in [ConnectionProblem.expired, .revoked, .certificateChanged] {
            XCTAssertNil(a.notice(live: false, problem: p, now: t0 + 2))
        }
    }

    func testLogLinesCopyAsTheScreenShowsThem() {
        let at = Date(timeIntervalSince1970: 0)
        let time = DevText.time.string(from: at)
        XCTAssertEqual(DevText.line(at: at, level: .error, text: "GET /update → no answer"), "\(time) \(DevLogLevel.error.tag) GET /update → no answer")
        XCTAssertEqual(DevText.line(at: at, level: .info, text: "x", requestId: "mac-1"), "\(time) \(DevLogLevel.info.tag) x (request mac-1)")
        let failed = DevTrace.Request(id: "mac-2", at: at, method: "GET", path: "/audit", status: nil, ms: 115.4, error: "Could not connect to the server.")
        XCTAssertEqual(DevText.line(failed), "\(time) GET /audit no answer 115 ms mac-2 — Could not connect to the server.")
        let ok = DevTrace.Request(id: "mac-3", at: at, method: "GET", path: "/events", status: 200, ms: 0, error: nil, isStream: true)
        XCTAssertEqual(DevText.line(ok), "\(time) GET /events 200 stream mac-3")
    }
}
