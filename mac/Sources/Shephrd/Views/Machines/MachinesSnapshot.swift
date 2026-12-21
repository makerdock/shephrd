import AppKit
import SwiftUI

/// `--render-machines <dir>` (`--worst`: the break-ui data, to `machines-worst.png`): the Machines page off screen from fixtures, to `machines.png` (the app's palette is dark),
/// then exits. Two servers (the second needs re-pairing), two paired devices, three Instabox boxes (one an orphan) and
/// NoMac running. A scratch UserDefaults suite and an in-memory token vault: nothing the real app reads, no server called.
@MainActor
enum MachinesSnapshot {
    private static let now = Date(timeIntervalSince1970: 1_800_000_000)
    private static func ms(days: Double) -> Double { (now.timeIntervalSince1970 + days * 86_400) * 1000 }

    private static func owner(_ id: String, _ ws: String, _ title: String, _ branch: String, worker: Bool = false, usd: Double? = nil) -> String {
        let t = title.replacingOccurrences(of: "\"", with: "\\\"")
        return "\"owner\":{\"sessionId\":\"\(id)\",\"workspaceName\":\"\(ws)\",\"sessionTitle\":\"\(t)\",\"branch\":\"\(branch)\",\"role\":\"\(worker ? "worker" : "session")\"\(usd.map { ",\"sessionTodayUsd\":\($0)" } ?? "")}"
    }

    private static func box(_ id: String, _ name: String, state: String = "running", owner: String? = nil, orphan: Bool = false, worker: Bool = false, usd: Double = 0.36, workspace: String? = nil) -> String {
        let actions = state == "running" ? "[\"stop\",\"delete\"]" : "[\"resume\",\"delete\"]"
        let ws = workspace.map { ",\"workspaceName\":\"\($0)\"" } ?? ""
        return "{\"id\":\"box:\(id)\",\"kind\":\"box\",\"name\":\"\(name)\",\"status\":\"\(state == "running" ? "ok" : "paused")\",\"detail\":\"\",\"actions\":\(actions),"
            + "\"cost\":{\"spentUsd\":\(usd),\"perHourUsd\":0.12,\"estimated\":true},\(owner.map { $0 + "," } ?? "")"
            + "\"box\":{\"state\":\"\(state)\",\"ownerSessionId\":\(owner == nil ? "null" : "\"wA:t2\""),\"orphan\":\(orphan),\"worker\":\(worker)\(ws)}}"
    }

    private static func mac(_ id: String, owner: String?, job: Bool = false, cost: Double = 0.45) -> String {
        "{\"id\":\"nomac:\(id)\",\"kind\":\"nomac\",\"name\":\"NoMac \(job ? "job" : "Mac")\",\"status\":\"ok\",\"detail\":\"Mac \(id)\",\(owner.map { $0 + "," } ?? "")"
            + "\"nomac\":{\"running\":true,\"mac\":{\"id\":\"\(id)\",\"state\":\"ready\",\"job\":\(job),\"startedAt\":\(ms(days: -0.02)),\"costUsd\":\(cost),\"stopsAt\":\(ms(days: 0.008)),\"attribution\":\"\(owner == nil ? "unknown" : "recorded")\"}}}"
    }

    private static let header = """
        {"id":"studio","kind":"server","name":"studio","status":"ok","detail":"load 0.4×/core","sessions":["wA:t1","wA:t3","wB:t1"],
         "server":{"herdrConnected":true,"load":{"level":"ok","perCore":0.4,"cores":8,"manualPause":false},"disk":{"freeBytes":1e11,"totalBytes":5e11}}},
        {"id":"device:d1","kind":"device","name":"Maya's iPhone","status":"ok","detail":"","actions":["revoke"],
         "device":{"scope":"phone","lastSeenAt":\(ms(days: -0.1)),"expiresAt":\(ms(days: 90))}},
        {"id":"device:d2","kind":"device","name":"Utkarsh's MacBook","status":"ok","detail":"","actions":["revoke"],
         "device":{"scope":"full","lastSeenAt":\(ms(days: -0.01)),"expiresAt":\(ms(days: 90))}},
        {"id":"device:d3","kind":"device","name":"Old iPad","status":"needs-repair","detail":"","actions":["revoke"],
         "device":{"scope":"phone","lastSeenAt":\(ms(days: -104)),"expiresAt":\(ms(days: -14))}}
        """

    private static let account = """
        {"id":"nomac","kind":"nomac","name":"NoMac","status":"ok","detail":"A Mac is running · $6.40 credit left · ~$2.10 of $3.00/day used (estimated)","actions":["stop"],
         "nomac":{"running":true,"creditUsd":6.4,"capUsd":3,"spentTodayUsd":2.1}}
        """

    private static func decode(_ machines: [String]) -> MachineList {
        let json = """
        {"serverId":"studio","serverName":"studio","generatedAt":\(now.timeIntervalSince1970 * 1000),
         "spend":{"instaboxAccountTodayUsd":4.1,"shephrdBoxesTodayUsd":0.8,"capUsd":5},
         "machines":[\(([header] + machines + [account]).joined(separator: ","))],"notes":[]}
        """
        return (try? JSONDecoder().decode(MachineList.self, from: Data(json.utf8))) ?? MachineList()
    }

    static func fixtureList() -> MachineList {
        decode([
            box("b1a2c3d4e5", "shephrd-share-links", owner: owner("wA:t2", "shephrd", "Chat bubbles show image thumbnails, not paths", "feat/chat-bubble-thumbnails-a1b2", usd: 0.8)),
            box("f6a7b8c9d0", "shephrd-w1", owner: owner("wA:t2", "shephrd", "Chat bubbles show image thumbnails, not paths", "feat/chat-bubble-thumbnails-a1b2", worker: true, usd: 0.8), worker: true, usd: 0.44),
            box("7c6b5a4d3e", "formpilot-s1", owner: owner("wB:t1", "formpilot", "Fix the double-submit on the intake form", "fix/intake-double-submit-9c1d", usd: 0.12), usd: 0.12),
            box("0e1f2a3b4c", "shephrd-old", state: "paused", orphan: true, usd: 0, workspace: "totalis-client"),
            mac("ses_8f3a", owner: owner("wA:t2", "shephrd", "Chat bubbles show image thumbnails, not paths", "feat/chat-bubble-thumbnails-a1b2", usd: 0.8)),
            mac("ses_2b9c", owner: nil, cost: 0.9),
        ])
    }

    /// break-ui: very long titles and names, 20 boxes, orphans, a worker without its Session listed, unknown Macs.
    static func worstList() -> MachineList {
        let long = "Make the whole onboarding checklist survive a reconnect while the user is mid-way through uploading three very large attachments from the iPhone share sheet"
        var boxes = [
            box("aaaaaaaaaaaa", "shephrd-averyveryverylongboxnamethatkeepsgoingandgoing-and-going-0000", owner: owner("wA:t2", "totalis-client-portal-with-a-very-long-workspace-name", long, "feat/" + String(repeating: "very-long-branch-", count: 6) + "x", usd: 12.34), usd: 12.34),
            box("bbbbbbbbbbbb", "w", owner: owner("wA:t3", "x", "Ü日本語のとても長いタイトル 🚀 ", "fix/y", worker: true, usd: 0), worker: true, usd: 0),
            box("cccccccccccc", "orphan-with-a-long-name-" + String(repeating: "z", count: 40), state: "stopped", orphan: true, usd: 0, workspace: "totalis-client-portal-with-a-very-long-workspace-name"),
            box("dddddddddddd", "worker-no-session", worker: true, usd: 0.02),
        ]
        for i in 0..<16 { boxes.append(box(String(format: "e%011d", i), "shephrd-s\(i)", owner: owner("wA:t\(i + 4)", "shephrd", "Session number \(i + 1)", "feat/s\(i + 1)", usd: 0.1 * Double(i)), usd: 0.1 * Double(i))) }
        return decode(worstDevices() + boxes + [mac("ses_unknown1", owner: nil), mac("ses_job2", owner: nil, job: true, cost: 0.31),
                               mac("ses_long3", owner: owner("wA:t2", "totalis-client-portal-with-a-very-long-workspace-name", long, "feat/long"))])
    }

    /// break-ui: paired devices at their worst. Two live ones with long and CJK names, then 12 lapsed: long names, CJK,
    /// emoji, a one-letter name, phones and Macs, never seen (`lastSeenAt` null) and seen long ago, `expiresAt` in the past.
    private static func worstDevices() -> [String] {
        func device(_ i: Int, _ name: String, scope: String, seenDays: Double?, lapsed: Bool) -> String {
            let seen = seenDays.map { String(ms(days: $0)) } ?? "null"
            let expires = lapsed ? ms(days: -Double(3 + i)) : ms(days: 80)
            return "{\"id\":\"device:w\(i)\",\"kind\":\"device\",\"name\":\(jsonString(name)),\"status\":\"\(lapsed ? "needs-repair" : "ok")\",\"detail\":\"\",\"actions\":[\"revoke\"],"
                + "\"device\":{\"scope\":\"\(scope)\",\"lastSeenAt\":\(seen),\"expiresAt\":\(expires),\"lapsed\":\(lapsed)}}"
        }
        let live = [
            device(0, "Alexandria-Konstantinopoulos-Wolfeschlegelstein's very long named iPhone 15 Pro Max", scope: "phone", seenDays: -0.2, lapsed: false),
            device(1, "山田太郎のMacBook Pro 🖥️", scope: "full", seenDays: -0.01, lapsed: false),
        ]
        let names: [(String, String, Double?)] = [
            ("Alexandria-Konstantinopoulos-Wolfeschlegelstein's very long named iPhone 15 Pro Max", "phone", nil),
            ("山田太郎のiPhone", "phone", -120), ("李小龍的 iPad 🐉", "phone", nil), ("Maya's 📱🔥💥 iPhone", "phone", -97),
            ("Ü", "phone", -300), ("Old Mac mini (garage) with a really quite remarkably long device name indeed", "full", -140),
            ("מחשב נייד של דוד", "full", nil), ("Ωmega-Ünïcödé MacBook Air", "full", -200), ("🧪", "full", -91),
            ("iPhone", "phone", -100), ("iPhone", "phone", -110), ("Studio display Mac Studio of the design team, third floor", "full", nil),
        ]
        let lapsed = names.enumerated().map { device($0.offset + 2, $0.element.0, scope: $0.element.1, seenDays: $0.element.2, lapsed: true) }
        return live + lapsed
    }

    private static func jsonString(_ s: String) -> String {
        (try? JSONSerialization.data(withJSONObject: [s], options: [.withoutEscapingSlashes]))
            .flatMap { String(data: $0, encoding: .utf8) }.map { String($0.dropFirst().dropLast()) } ?? "\"?\""
    }

    static func fixtureRows(worst: Bool = false) -> [MachineServerRow] {
        [
            MachineServerRow(id: ServerConnection.localId, name: "studio", address: "127.0.0.1:4848", isRemote: false, version: "0.9.0",
                             load: .ok, agents: 3, needsRepair: false, list: worst ? worstList() : fixtureList()),
            MachineServerRow(id: "box-eu", name: "build-box", address: "10.0.0.7:4871", isRemote: true, version: "0.9.0",
                             problem: .revoked, reason: ConnectionProblem.revoked.title("build-box"), needsRepair: true),
        ]
    }

    static func renderAndExit(to dir: String, worst: Bool = false) -> Never {
        setenv("SHEPHRD_URL", "http://127.0.0.1:1/api", 1)
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let suite = "dev.shephrd.render-machines"
        UserDefaults().removePersistentDomain(forName: suite)
        let defaults = UserDefaults(suiteName: suite)!
        let connections = ConnectionStore(defaults: defaults, vault: MemoryVault())
        let store = AppStore(demo: true)
        let machines = MachinesStore(connections: connections, fixtureRows: fixtureRows(worst: worst), activeId: ServerConnection.localId)
        let view = MachinesView(machines: machines, snapshot: true, now: now)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, RenderAppearance.scheme)
            .frame(width: RenderAppearance.width(1180))
            .background(Theme.page)
        // NSHostingView + cacheDisplay, not ImageRenderer: ImageRenderer draws AppKit-backed controls (Button, Menu) as
        // placeholders.
        let host = NSHostingView(rootView: view)
        host.appearance = RenderAppearance.ns
        let size = host.fittingSize
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = RenderAppearance.ns
        window.contentView = host
        host.frame = NSRect(origin: .zero, size: size)
        host.layoutSubtreeIfNeeded()
        var ok = false
        if let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) {
            host.cacheDisplay(in: host.bounds, to: rep)
            if let png = rep.representation(using: .png, properties: [:]) {
                let file = out.appendingPathComponent(worst ? "machines-worst.png" : "machines.png")
                ok = (try? png.write(to: file)) != nil
                print("\(file.path)  \(Int(size.width))×\(Int(size.height)) pt")
            }
        }
        UserDefaults().removePersistentDomain(forName: suite)
        exit(ok ? 0 : 1)
    }
}
