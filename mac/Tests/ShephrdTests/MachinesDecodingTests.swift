import XCTest
@testable import Shephrd

/// `GET /api/machines` on the wire (`MachineList` in packages/shared/src/machines.ts): a full list as the server sends it,
/// a round trip, and leniency (a newer server's unknown kind, status or action never fails the list).
final class MachinesDecodingTests: XCTestCase {
    static let json = """
    {"serverId": "srv-1", "serverName": "studio", "generatedAt": 1800000000000,
     "machines": [
      {"id": "srv-1", "kind": "server", "name": "studio", "status": "busy", "detail": "load 0.8×/core · 120 GB free",
       "sessions": ["wA:t1", "wA:t3"], "actions": [],
       "server": {"herdrConnected": true, "load": {"level": "busy", "perCore": 0.8, "cores": 10, "manualPause": false},
                  "disk": {"freeBytes": 128849018880, "totalBytes": 536870912000}, "memory": "normal"}},
      {"id": "device:aa", "kind": "device", "name": "Phone aa", "status": "ok", "detail": "phone · seen 2 min ago · expires in 12 days",
       "sessions": [], "actions": ["revoke"], "device": {"scope": "phone", "lastSeenAt": 1799999880000, "expiresAt": 1801036800000}},
      {"id": "device:cc", "kind": "device", "name": "Laptop", "status": "needs-repair", "detail": "Mac · pairing expired 2 days ago: pair it again",
       "sessions": [], "actions": [], "device": {"scope": "full", "lastSeenAt": null, "expiresAt": 1799827200000}},
      {"id": "box:b2", "kind": "box", "name": "shephrd-old", "status": "paused", "detail": "paused · orphan: no Session owns it",
       "sessions": [], "actions": [], "box": {"state": "paused", "ownerSessionId": null, "orphan": true, "worker": false}},
      {"id": "nomac", "kind": "nomac", "name": "NoMac", "status": "ok", "detail": "No Mac running · $8.23 credit left",
       "sessions": [], "actions": [], "nomac": {"running": false, "creditUsd": 8.23}}
     ],
     "spend": {"capUsd": 5, "instaboxAccountTodayUsd": 1.25}, "notes": []}
    """

    func testListDecodes() throws {
        let list = try JSONDecoder().decode(MachineList.self, from: Data(Self.json.utf8))
        XCTAssertEqual(list.serverId, "srv-1")
        XCTAssertEqual(list.machines.map(\.kind), [.server, .device, .device, .box, .nomac])
        XCTAssertEqual(list.machines.map(\.status), [.busy, .ok, .needsRepair, .paused, .ok])
        let server = list.machines[0]
        XCTAssertEqual(server.sessions, ["wA:t1", "wA:t3"])
        XCTAssertEqual(server.server?.load.level, .busy)
        XCTAssertEqual(server.server?.herdrConnected, true)
        XCTAssertEqual(server.server?.memory, "normal")
        XCTAssertEqual(list.machines[1].actions, [.revoke])
        XCTAssertEqual(list.machines[2].device?.scope, "full")
        XCTAssertNil(list.machines[2].device?.lastSeenAt)
        XCTAssertEqual(list.machines[3].box?.orphan, true)
        XCTAssertNil(list.machines[3].box?.ownerSessionId)
        XCTAssertEqual(list.machines[4].nomac?.creditUsd, 8.23)
        XCTAssertEqual(list.spend?.capUsd, 5)
        XCTAssertEqual(list.spend?.instaboxAccountTodayUsd, 1.25)
        XCTAssertNil(list.spend?.shephrdBoxesTodayUsd)
    }

    func testRoundTrip() throws {
        let list = try JSONDecoder().decode(MachineList.self, from: Data(Self.json.utf8))
        let again = try JSONDecoder().decode(MachineList.self, from: JSONEncoder().encode(list))
        XCTAssertEqual(again, list)
        XCTAssertEqual(again.machines[2].status.rawValue, "needs-repair", "the wire spelling survives the round trip")
    }

    func testLenient() throws {
        let json = """
        {"serverId": "s", "machines": [
          {"id": "ssh:1", "kind": "teleporter", "name": "x", "status": "on-fire", "actions": ["explode", "revoke"]},
          {"kind": "box"},
          {"id": "box:1", "kind": "box", "name": "b", "status": "ok", "box": {"state": 3}}
        ]}
        """
        let list = try JSONDecoder().decode(MachineList.self, from: Data(json.utf8))
        XCTAssertEqual(list.machines.map(\.id), ["ssh:1", "box:1"], "a machine without an id is skipped, not the list")
        XCTAssertEqual(list.machines[0].kind, .unknown)
        XCTAssertEqual(list.machines[0].status, .unknown)
        XCTAssertEqual(list.machines[0].actions, [.unknown, .revoke])
        XCTAssertEqual(list.machines[0].sessions, [])
        XCTAssertNil(list.machines[1].box, "a malformed kind block reads as absent")
        XCTAssertEqual(list.notes, [])
        XCTAssertNil(list.spend)
    }

    func testOwnerLabelsAndMacRows() throws {
        let json = """
        {"serverId": "s", "machines": [
          {"id": "box:b1", "kind": "box", "name": "b", "status": "ok",
           "owner": {"sessionId": "w1:t4J", "workspaceName": "shephrd", "sessionTitle": "Chat bubbles show image thumbnails, not paths", "branch": "feat/x", "role": "worker", "sessionTodayUsd": 0.8},
           "box": {"state": "running", "orphan": false, "worker": true}},
          {"id": "box:b2", "kind": "box", "name": "o", "status": "paused", "box": {"state": "paused", "orphan": true, "worker": false, "workspaceName": "formpilot"}},
          {"id": "nomac:ses_1", "kind": "nomac", "name": "NoMac Mac", "status": "ok",
           "nomac": {"running": true, "mac": {"id": "ses_1", "state": "ready", "job": false, "startedAt": 1800000000000, "costUsd": 0.45, "stopsAt": 1800000900000, "attribution": "unknown"}}}
        ]}
        """
        let list = try JSONDecoder().decode(MachineList.self, from: Data(json.utf8))
        let owner = try XCTUnwrap(list.machines[0].owner)
        XCTAssertEqual(owner.role, .worker)
        XCTAssertEqual(owner.headline, "shephrd · Chat bubbles show image thumbnails, not paths")
        XCTAssertEqual(owner.caption(), "Worker box, under this Session · feat/x · Session $0.80 today")
        XCTAssertNil(list.machines[1].owner)
        XCTAssertEqual(list.machines[1].box?.workspaceName, "formpilot")
        let mac = try XCTUnwrap(list.machines[2].nomac?.mac)
        XCTAssertEqual(mac.attribution, "unknown")
        XCTAssertNil(list.machines[2].owner)
        XCTAssertTrue(mac.detail(now: Date()).contains("$0.45 so far"))
        XCTAssertEqual(MachineOwner(sessionId: "w1:t4J").headline, "w1:t4J", "no title: fall back to the id, never empty")
    }
}
