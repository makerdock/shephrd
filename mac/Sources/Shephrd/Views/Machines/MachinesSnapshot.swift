import AppKit
import SwiftUI

/// `--render-machines <dir>`: the Machines page off screen from fixtures, to `machines.png` (the app's palette is dark),
/// then exits. Two servers (the second needs re-pairing), two paired devices, three Instabox boxes (one an orphan) and
/// NoMac running. A scratch UserDefaults suite and an in-memory token vault: nothing the real app reads, no server called.
@MainActor
enum MachinesSnapshot {
    private static let now = Date(timeIntervalSince1970: 1_800_000_000)
    private static func ms(days: Double) -> Double { (now.timeIntervalSince1970 + days * 86_400) * 1000 }

    static func fixtureList() -> MachineList {
        let json = """
        {"serverId":"studio","serverName":"studio","generatedAt":\(now.timeIntervalSince1970 * 1000),
         "spend":{"instaboxAccountTodayUsd":4.1,"shephrdBoxesTodayUsd":0.8,"capUsd":5},
         "machines":[
          {"id":"studio","kind":"server","name":"studio","status":"ok","detail":"load 0.4×/core","sessions":["wA:t1","wA:t3","wB:t1"],
           "server":{"herdrConnected":true,"load":{"level":"ok","perCore":0.4,"cores":8,"manualPause":false},"disk":{"freeBytes":1e11,"totalBytes":5e11}}},
          {"id":"device:d1","kind":"device","name":"Maya's iPhone","status":"ok","detail":"","actions":["revoke"],
           "device":{"scope":"phone","lastSeenAt":\(ms(days: -0.1)),"expiresAt":\(ms(days: 12))}},
          {"id":"device:d2","kind":"device","name":"Laptop","status":"ok","detail":"","actions":["revoke"],
           "device":{"scope":"full","lastSeenAt":\(ms(days: -2)),"expiresAt":\(ms(days: 25))}},
          {"id":"box:b1a2c3d4e5","kind":"box","name":"shephrd-share-links","status":"ok","detail":"","sessions":["wA:t2"],"actions":["stop","delete"],
           "cost":{"spentUsd":0.36,"perHourUsd":0.12,"estimated":true},"box":{"state":"running","ownerSessionId":"wA:t2","orphan":false,"worker":false}},
          {"id":"box:f6a7b8c9d0","kind":"box","name":"shephrd-w1","status":"ok","detail":"","sessions":["wB:t1"],"actions":["stop","delete"],
           "cost":{"spentUsd":0.44,"perHourUsd":0.12,"estimated":true},"box":{"state":"running","ownerSessionId":"wB:t1","orphan":false,"worker":true}},
          {"id":"box:0e1f2a3b4c","kind":"box","name":"shephrd-old","status":"paused","detail":"","sessions":[],"actions":["resume","delete"],
           "cost":{"spentUsd":0,"estimated":true},"box":{"state":"paused","orphan":true,"worker":false}},
          {"id":"nomac","kind":"nomac","name":"NoMac","status":"ok","detail":"A Mac is running · $6.40 credit left · ~$2.10 of $3.00/day used (estimated)","actions":["stop"],
           "nomac":{"running":true,"creditUsd":6.4,"capUsd":3,"spentTodayUsd":2.1}}
         ],"notes":[]}
        """
        return (try? JSONDecoder().decode(MachineList.self, from: Data(json.utf8))) ?? MachineList()
    }

    static func fixtureRows() -> [MachineServerRow] {
        [
            MachineServerRow(id: ServerConnection.localId, name: "studio", address: "127.0.0.1:4848", isRemote: false, version: "0.9.0",
                             load: .ok, agents: 3, needsRepair: false, list: fixtureList()),
            MachineServerRow(id: "box-eu", name: "build-box", address: "10.0.0.7:4871", isRemote: true, version: "0.9.0",
                             pairedUntil: ms(days: -1), expiry: .expired, problem: .expired,
                             reason: ConnectionProblem.expired.title("build-box"), needsRepair: true),
        ]
    }

    static func renderAndExit(to dir: String) -> Never {
        setenv("SHEPHRD_URL", "http://127.0.0.1:1/api", 1)
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let suite = "dev.shephrd.render-machines"
        UserDefaults().removePersistentDomain(forName: suite)
        let defaults = UserDefaults(suiteName: suite)!
        let connections = ConnectionStore(defaults: defaults, vault: MemoryVault())
        let store = AppStore(demo: true)
        let machines = MachinesStore(connections: connections, fixtureRows: fixtureRows(), activeId: ServerConnection.localId)
        let view = MachinesView(machines: machines, snapshot: true, now: now)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark)
            .frame(width: 820)
            .background(Color(nsColor: .windowBackgroundColor))
        // NSHostingView + cacheDisplay, not ImageRenderer: ImageRenderer draws AppKit-backed controls (Button, Menu) as
        // placeholders.
        let host = NSHostingView(rootView: view)
        host.appearance = NSAppearance(named: .darkAqua)
        let size = host.fittingSize
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        host.frame = NSRect(origin: .zero, size: size)
        host.layoutSubtreeIfNeeded()
        var ok = false
        if let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) {
            host.cacheDisplay(in: host.bounds, to: rep)
            if let png = rep.representation(using: .png, properties: [:]) {
                let file = out.appendingPathComponent("machines.png")
                ok = (try? png.write(to: file)) != nil
                print("\(file.path)  \(Int(size.width))×\(Int(size.height)) pt")
            }
        }
        UserDefaults().removePersistentDomain(forName: suite)
        exit(ok ? 0 : 1)
    }
}
