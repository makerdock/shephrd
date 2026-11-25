import AppKit
import SwiftUI

/// `--render-load <dir>`: the load guard's UI off screen with `ImageRenderer`, from JSON fixtures shaped like the
/// server's `GET /api/system/load` (decoded the same way the app decodes it), then exits. No window, no server.
/// - `load-indicator.png`: the sidebar footer's load line at ok, busy, overloaded, and with Pause all on.
/// - `load-footer.png`: the whole sidebar footer (`FleetSummary`) while overloaded.
/// - `load-details.png`: the popover while overloaded: why, the stats, the heaviest agents, the queue, the warnings,
///   Pause all / Resume all.
/// - `card-disk.png`, `card-simulators.png`: the report-only system cards as Needs you shows them.
@MainActor
enum LoadSnapshot {
    static let t0 = Date().timeIntervalSince1970 * 1000

    static func fixture(_ level: String, perCore: Double, thermal: String, freeGB: Double, manual: Bool = false, heavy: Bool = false) -> SystemLoad {
        let cores = 12
        let panes = heavy ? """
        [{"paneId":"w1B9:pJ","agent":"claude-7","cpu":212,"rssBytes":980000000,"processes":{"swift-frontend":2,"swift-build":1}},
         {"paneId":"w1CF:p3","agent":"claude-4","cpu":96,"rssBytes":410000000,"processes":{"node --test":1}},
         {"paneId":null,"agent":null,"cpu":38,"rssBytes":2100000000,"processes":{"launchd_sim":2}}]
        """ : "[]"
        let queue = heavy ? #"[{"id":"q_1a2b","kind":"session","label":"Share links staging","workspaceId":"w1","queuedAt":\#(t0)}]"# : "[]"
        let warnings = heavy ? #"["2 iOS simulators are booted (the rule is 1)","disk almost full: \#(freeGB) GB free"]"# : "[]"
        let reasons = level == "overloaded" ? #"["load \#(String(format: "%.1f", perCore))×/core","disk \#(freeGB) GB free"]"# : level == "busy" ? #"["load \#(String(format: "%.1f", perCore))×/core"]"# : "[]"
        let json = """
        {"level":"\(level)","reasons":\(reasons),"at":\(t0),"since":\(t0 - 120_000),
         "cpu":{"load1":\(perCore * Double(cores)),"load5":\(perCore * Double(cores) * 0.8),"cores":\(cores),"perCore":\(perCore)},
         "memory":"\(level == "overloaded" ? "warn" : "normal")",
         "thermal":{"state":"\(thermal)","source":"app","speedLimit":null},
         "disk":{"path":"/Users/me/.shephrd","freeBytes":\(freeGB * 1_073_741_824),"totalBytes":\(460.0 * 1_073_741_824)},
         "panes":\(panes),
         "simulators":{"booted":\(heavy ? 2 : 0),"lockHeld":\(heavy),"lockOwner":null},
         "paused":\(heavy ? #"["w1B9:pJ"]"# : "[]"),"manualPause":\(manual),"queue":\(queue),"warnings":\(warnings),
         "thresholds":{"busyPerCore":0.75}}
        """
        do {
            return try JSONDecoder().decode(SystemLoad.self, from: Data(json.utf8))
        } catch {
            FileHandle.standardError.write(Data("render-load: fixture didn't decode: \(error)\n".utf8))
            exit(1)
        }
    }

    static func cards() -> [AttentionItem] {
        var disk = AttentionItem(id: "system:disk", workspaceId: SystemCards.scope, kind: .system, title: "Disk is almost full: 2.3 GB free",
                                 summary: "Free space on /Users/me/.shephrd is 2.3 GB of 460.0 GB, under 3.0 GB: builds are paused until it goes up. Biggest regenerable folders: 41.2 GB Xcode DerivedData (~/Library/Developer/Xcode/DerivedData); 18.7 GB simulator data (~/Library/Developer/CoreSimulator/Devices); 6.1 GB stale worktree shephrd/feat-idea-landing-4c1e build output (~/.shephrd/worktrees/shephrd/feat-idea-landing-4c1e/mac/.build). Shephrd never deletes anything; clear what you don't need.",
                                 at: t0 - 60_000, orchestratorId: nil, paneId: nil, requestId: nil, pr: nil, options: [], actions: ["dismiss"])
        disk.headline = "Only 2.3 GB disk left. Xcode DerivedData is 41.2 GB."
        var sims = AttentionItem(id: "system:simulators", workspaceId: SystemCards.scope, kind: .system, title: "2 iOS simulators are running",
                                 summary: "2 simulators are booted (the rule is 1), and nobody holds /tmp/shephrd-sim.lock. Each booted simulator costs a few GB of memory and steady CPU. Shut down the ones no agent is using (`xcrun simctl shutdown <udid>`); Shephrd only reports this.",
                                 at: t0 - 30_000, orchestratorId: nil, paneId: nil, requestId: nil, pr: nil, options: [], actions: ["dismiss"])
        sims.headline = "2 simulators are booted (the rule is 1), and nobody holds the lock. Shut down the ones nobody is using."
        return [disk, sims]
    }

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo

        let states: [(String, SystemLoad)] = [
            ("ok", fixture("ok", perCore: 0.3, thermal: "nominal", freeGB: 84.2)),
            ("busy", fixture("busy", perCore: 0.9, thermal: "fair", freeGB: 31.5)),
            ("overloaded", fixture("overloaded", perCore: 4.0, thermal: "nominal", freeGB: 2.3, heavy: true)),
            ("paused", fixture("ok", perCore: 0.6, thermal: "nominal", freeGB: 12.0, manual: true)),
        ]
        var ok = true
        let rows = VStack(alignment: .leading, spacing: 14) {
            ForEach(states, id: \.0) { name, load in
                VStack(alignment: .leading, spacing: 4) {
                    Text(name).font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.textFaint)
                    LoadIndicator().environment(storeWith(load))
                }
            }
        }
        .padding(20)
        .frame(width: Theme.sidebarWidth + 40, alignment: .leading)
        .background(Theme.canvas)
        ok = write(rows, width: Theme.sidebarWidth + 40, store: store, to: out.appendingPathComponent("load-indicator.png")) && ok

        let overloaded = states[2].1
        store.systemLoad = overloaded
        ok = write(FleetSummary().frame(width: Theme.sidebarWidth).background(Theme.canvas), width: Theme.sidebarWidth, store: store, to: out.appendingPathComponent("load-footer.png")) && ok
        ok = write(LoadDetailsView(load: overloaded), width: 340, store: store, to: out.appendingPathComponent("load-details.png")) && ok

        let cards = cards()
        store.setAttention(cards, for: SystemCards.scope)
        for (i, (c, file)) in zip(cards, ["card-disk.png", "card-simulators.png"]).enumerated() {
            let view = NeedsYouCard(item: c, index: i, count: cards.count, paging: false).frame(width: 420).padding(12).background(Theme.canvas)
            ok = write(view, width: 444, store: store, to: out.appendingPathComponent(file)) && ok
        }
        exit(ok ? 0 : 1)
    }

    /// A store of its own per state, so each row reads its own reading.
    private static func storeWith(_ load: SystemLoad) -> AppStore {
        let s = AppStore(demo: true)
        s.connection = .demo
        s.systemLoad = load
        return s
    }

    private static func write<V: View>(_ view: V, width: CGFloat, store: AppStore, to file: URL) -> Bool {
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: width, height: nil)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
