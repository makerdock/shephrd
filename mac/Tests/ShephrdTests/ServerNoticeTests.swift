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
