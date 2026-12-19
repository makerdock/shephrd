import XCTest
@testable import Shephrd

/// The load guard on the wire (`SystemLoad` in packages/shared/src/system.ts): the SSE `load` event, a `system` card, and
/// leniency (an older server's missing fields, a newer server's unknown level) never failing the event.
final class SystemLoadDecodingTests: XCTestCase {
    func testLoadEventDecodes() throws {
        let json = """
        {"type": "load", "load": {"level": "overloaded", "reasons": ["load 4.0×/core", "disk 2.3 GB free"], "at": 1, "since": 0,
          "cpu": {"load1": 48, "load5": 30, "cores": 12, "perCore": 4},
          "memory": "warn", "thermal": {"state": "serious", "source": "app", "speedLimit": null},
          "disk": {"path": "/", "freeBytes": 2469606195, "totalBytes": 493921239040},
          "panes": [{"paneId": "w1:p1", "agent": "claude-7", "cpu": 212, "rssBytes": 1000, "processes": {"swift-frontend": 2, "swift-build": 1}}],
          "simulators": {"booted": 2, "lockHeld": false, "lockOwner": null},
          "paused": ["w1:p1"], "manualPause": false,
          "queue": [{"id": "q_1", "kind": "session", "label": "Share links", "workspaceId": "w1", "queuedAt": 1}],
          "warnings": ["2 iOS simulators are booted (the rule is 1)"], "thresholds": {"busyPerCore": 0.75}}}
        """
        guard case .load(let l) = try JSONDecoder().decode(ServerEvent.self, from: Data(json.utf8)) else { return XCTFail("not a load event") }
        XCTAssertEqual(l.level, .overloaded)
        XCTAssertEqual(l.cpuLabel, "4.0×")
        XCTAssertEqual(l.diskLabel, "2.3 GB")
        XCTAssertEqual(l.thermalLabel, "Serious")
        XCTAssertEqual(l.panes.first?.processSummary, "swift-frontend ×2, swift-build")
        XCTAssertEqual(l.queue.map(\.label), ["Share links"])
        XCTAssertEqual(l.paused, ["w1:p1"])
        XCTAssertEqual(LoadStyle.short(l), "Mac overloaded")
    }

    func testLenient() throws {
        let l = try JSONDecoder().decode(SystemLoad.self, from: Data(#"{"level": "melting"}"#.utf8))
        XCTAssertEqual(l.level, .unknown)
        XCTAssertEqual(l.panes, [])
        XCTAssertEqual(l.thermalLabel, "—")
        XCTAssertFalse(l.manualPause)
    }

    func testSystemCardDecodes() throws {
        let json = """
        {"id": "system:disk", "workspaceId": "system", "kind": "system", "title": "Disk is almost full: 6.0 GB free",
         "summary": "Shephrd never deletes anything.", "at": 1, "orchestratorId": null, "paneId": null, "requestId": null,
         "pr": null, "options": [], "actions": ["dismiss"], "headline": "Only 6.0 GB disk left."}
        """
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(json.utf8))
        XCTAssertEqual(item.kind, .system)
        XCTAssertTrue(item.isSystemCard)
        XCTAssertFalse(item.isIdeaCard)
    }

    /// Orphaned heavy work: the `system:orphan:<pgid>` card carries its process group and offers Stop; the reading lists it.
    func testOrphanCardDecodes() throws {
        let o = #"{"pgid": 81234, "pid": 81240, "ppid": 1, "label": "node --test", "command": "node --test src/**/*.test.ts", "cwd": "/u/x/headcopy/server", "elapsedSec": 79540, "startedAt": "Tue Nov 24 18:58:37 2026", "cpu": 480, "rssBytes": 1200000000, "processes": 4, "paneId": "w7:gone", "why": "pane-gone"}"#
        let json = """
        {"id": "system:orphan:81234", "workspaceId": "system", "kind": "system", "title": "Orphaned heavy work: node --test · running 22 h",
         "summary": "Orphaned heavy work: …", "at": 1, "orchestratorId": null, "paneId": null, "requestId": null,
         "pr": null, "options": [], "actions": ["stop", "dismiss"], "orphan": \(o)}
        """
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(json.utf8))
        XCTAssertTrue(item.canStopOrphan)
        XCTAssertEqual(item.orphan?.pgid, 81234)
        XCTAssertEqual(item.orphan?.why, "pane-gone")
        let disk = try JSONDecoder().decode(AttentionItem.self, from: Data(#"{"id": "system:disk", "workspaceId": "system", "kind": "system", "title": "t", "summary": "s", "at": 1, "actions": ["dismiss"]}"#.utf8))
        XCTAssertFalse(disk.canStopOrphan, "only an orphan card has Stop")

        let l = try JSONDecoder().decode(SystemLoad.self, from: Data(#"{"level": "overloaded", "orphans": [\#(o), {"bad": true}]}"#.utf8))
        XCTAssertEqual(l.orphans.map(\.pgid), [81234], "a malformed entry is dropped, never the reading")
        XCTAssertEqual(try JSONDecoder().decode(SystemLoad.self, from: Data(#"{"level": "ok"}"#.utf8)).orphans, [], "an older server has none")
    }

    func testMoveToCloudAcceptedAndMovingDecode() throws {
        let r = try JSONDecoder().decode(SlotActionResult.self, from: Data(#"{"ok": true, "error": null, "accepted": true, "id": "sq_1", "slots": {"limit": 3, "queue": [{"id": "sq_1", "kind": "session", "label": "x", "workspaceId": null, "queuedAt": 1, "position": 1, "reason": "full", "canMoveToCloud": false, "explicitLocal": false, "moving": true}]}}"#.utf8))
        XCTAssertTrue(r.ok)
        XCTAssertEqual(r.accepted, true)
        XCTAssertEqual(r.id, "sq_1")
        XCTAssertEqual(r.slots.queue.first?.moving, true)
        let pinned = try JSONDecoder().decode(SlotActionResult.self, from: Data(#"{"ok": true, "error": null, "slots": {"limit": 3, "agents": [{"paneId": "wG:p7", "name": "codex", "workspaceId": "wG", "source": "shephrd", "status": "blocked", "counted": false, "released": "released (blocked > 30 min)", "ideas": true}], "queue": [{"id": "sq_2", "kind": "session", "label": "y", "workspaceId": null, "queuedAt": 1, "position": 1, "reason": "full", "canMoveToCloud": false, "explicitLocal": true, "canOverrideToCloud": true, "localOnly": {"code": "local-only-secret", "reason": "needs the Vercel token"}}]}}"#.utf8))
        XCTAssertEqual(pinned.slots.queue.first?.localOnly?.code, "local-only-secret")
        XCTAssertEqual(pinned.slots.queue.first?.canOverrideToCloud, true)
        XCTAssertEqual(pinned.slots.agents.first?.counted, false)
        let old = try JSONDecoder().decode(SlotActionResult.self, from: Data(#"{"ok": false, "error": "no", "slots": {}}"#.utf8))
        XCTAssertNil(old.accepted, "an older server sends neither field")
    }

    func testThermalStateMapping() {
        XCTAssertEqual(ThermalLevel(.serious).rawValue, "serious")
        XCTAssertEqual(ThermalLevel(.nominal), .nominal)
    }
}
