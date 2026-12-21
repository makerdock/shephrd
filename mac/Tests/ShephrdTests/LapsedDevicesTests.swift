import Foundation
import XCTest
@testable import Shephrd

/// Paired devices on the Machines page: no "expires in" for an active device, and a device the server let lapse (unused
/// for 90 days) is folded into "Lapsed" and never counts as something that needs you.
final class LapsedDevicesTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private func ms(days: Double) -> Double { (now.timeIntervalSince1970 + days * 86_400) * 1000 }

    private func device(_ name: String, scope: String = "phone", seenDays: Double?, expiresDays: Double, status: MachineStatus = .ok) -> Machine {
        var m = Machine(id: "device:\(name)", kind: .device, name: name, status: status)
        m.device = MachineDeviceInfo(scope: scope, lastSeenAt: seenDays.map { ms(days: $0) }, expiresAt: ms(days: expiresDays))
        return m
    }

    func testAnActiveDeviceSaysWhenItWasLastSeenAndNothingAboutExpiry() {
        let d = device("iPhone", seenDays: -0.1, expiresDays: 89.9)
        XCTAssertFalse(MachinesView.isLapsed(d, now: now))
        let text = MachinesView.deviceDetail(d, now: now)
        XCTAssertTrue(text.hasPrefix("phone · last seen "))
        XCTAssertFalse(text.contains("expire"))
        XCTAssertFalse(text.contains("lapsed"))
    }

    func testALapsedDeviceSaysSo() {
        let d = device("Old iPad", seenDays: -104, expiresDays: -14, status: .needsRepair)
        XCTAssertTrue(MachinesView.isLapsed(d, now: now))
        XCTAssertTrue(MachinesView.deviceDetail(d, now: now).hasSuffix("lapsed"))
    }

    func testALapsedDeviceNeverNeedsYou() {
        var list = MachineList()
        list.machines = [
            device("Mac", scope: "full", seenDays: -1, expiresDays: 89),
            device("Old iPad", seenDays: -104, expiresDays: -14, status: .needsRepair),
        ]
        XCTAssertEqual(MachinesView.needsYou(rows: [], list: list, now: now), 0)
        // A phone whose address changed (not lapsed) still does.
        list.machines.append(device("Moved", seenDays: -1, expiresDays: 80, status: .needsRepair))
        XCTAssertEqual(MachinesView.needsYou(rows: [], list: list, now: now), 1)
    }

    func testTheServerRowCarriesNoPairedUntil() {
        let row = MachineServerRow(id: "b", name: "box", address: "10.0.0.7:4871", isRemote: true, needsRepair: false)
        XCTAssertEqual(MachinesView.serverDetail(row, now: now), "10.0.0.7:4871")
    }
}
