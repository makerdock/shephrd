import Foundation
import XCTest
@testable import Shephrd

/// "Re-pair phones" (a moved server or a changed address): the device flag the server sets and the Machines row's words.
final class RepairPhonesTests: XCTestCase {
    func testDeviceDecodesNeedsRepair() throws {
        let json = #"{"id":"aa","name":"iPhone","createdAt":1,"lastSeenAt":null,"expiresAt":9999999999999,"revokedAt":null,"scope":"phone","needsRepairAt":5}"#
        let d = try JSONDecoder().decode(LanDevice.self, from: Data(json.utf8))
        XCTAssertTrue(d.needsRepair)
        let old = try JSONDecoder().decode(LanDevice.self, from: Data(#"{"id":"bb","name":"x","createdAt":1,"expiresAt":2}"#.utf8))
        XCTAssertFalse(old.needsRepair)
    }

    func testMachinesRowSaysAddressChanged() throws {
        let json = #"{"id":"device:aa","kind":"device","name":"iPhone","status":"needs-repair","detail":"phone · address changed: re-pair","sessions":[],"actions":["revoke"],"device":{"scope":"phone","lastSeenAt":null,"expiresAt":9999999999999}}"#
        let m = try JSONDecoder().decode(Machine.self, from: Data(json.utf8))
        XCTAssertEqual(MachinesView.deviceDetail(m), "phone · address changed: re-pair")
    }

    func testPairLinkCarriesServerId() throws {
        let link = "shephrd-mobile://pair?url=https%3A%2F%2F10.0.0.2%3A4849&code=ABCDE12345&fp=aa&name=Core%20box&sid=srv-1"
        let items = URLComponents(string: link)?.queryItems
        XCTAssertEqual(items?.first { $0.name == "sid" }?.value, "srv-1")
        XCTAssertEqual(items?.first { $0.name == "name" }?.value, "Core box")
    }
}
