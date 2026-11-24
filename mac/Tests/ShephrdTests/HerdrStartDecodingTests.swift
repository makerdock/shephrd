import XCTest
@testable import Shephrd

/// `FleetState.herdrStart`: the server starting herdr itself (server/src/herdr/autostart.ts) drives the "Starting herdr…"
/// banner. Older servers don't send it, and it is null once herdr answers.
final class HerdrStartDecodingTests: XCTestCase {
    private func decode(_ json: String) throws -> FleetState {
        try JSONDecoder().decode(FleetState.self, from: Data(json.utf8))
    }

    func testStartingDecodes() throws {
        let s = try decode(#"{"herdrConnected": false, "herdrVersion": null, "herdrStart": {"state": "starting", "message": null, "at": 1}, "workspaces": []}"#)
        XCTAssertEqual(s.herdrStart?.state, "starting")
        XCTAssertNil(s.herdrStart?.message)
    }

    func testFailedCarriesItsMessage() throws {
        let s = try decode(#"{"herdrConnected": false, "herdrStart": {"state": "failed", "message": "herdr isn't installed or isn't on PATH", "at": 2}, "workspaces": []}"#)
        XCTAssertEqual(s.herdrStart?.message, "herdr isn't installed or isn't on PATH")
    }

    func testNullOrAbsentIsNil() throws {
        XCTAssertNil(try decode(#"{"herdrConnected": true, "herdrStart": null, "workspaces": []}"#).herdrStart)
        XCTAssertNil(try decode(#"{"herdrConnected": true, "workspaces": []}"#).herdrStart)
    }
}
