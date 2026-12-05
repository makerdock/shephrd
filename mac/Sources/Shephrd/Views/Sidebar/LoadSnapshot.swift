import AppKit
import SwiftUI

/// `--render-load <dir>`: the load guard's UI off screen (a never-shown window), from JSON fixtures shaped like the
/// server's `GET /api/system/load` (decoded the same way the app decodes it), then exits. Nothing on screen, no server.
/// - `load-indicator.png`: the sidebar footer's load line at ok, busy, overloaded, and with Pause all on.
/// - `load-footer.png`: the whole sidebar footer (`FleetSummary`) while overloaded.
/// - `load-details.png`: the popover while overloaded: why, the stats, the heaviest agents, the queue, the warnings,
///   Pause all / Resume all.
/// - `load-slots.png`: the popover's "Local agents" section with the limit full (3 of 3, custom) and two launches queued.
/// - `card-disk.png`, `card-simulators.png`: the report-only system cards as Needs you shows them.
/// - `orphan-before.png`: the 22 h orphaned `node --test` as the guard showed it before orphans were flagged (480 % CPU
///   under a pane that is gone, nothing to act on); `orphan-after.png`: its `system:orphan:<pgid>` card with Stop, and
///   `orphan-after-details.png` the popover's warning line.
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

    /// The incident: load 67 on 12 cores, a full `node --test` run orphaned in a closed Session's scratch copy for 22 h.
    /// The hard local-agent limit full (3 of 3, a custom limit) with two launches waiting: one can move to the cloud.
    static func slotsFixture() -> LocalSlots {
        let t0 = Date().timeIntervalSince1970 * 1000
        let json = #"""
        {"limit":3,"defaultLimit":4,"custom":true,"used":3,
         "agents":[{"paneId":"w1:p1","name":"Share links","workspaceId":"w1","source":"shephrd"},{"paneId":"w1:p2","name":"Fix login","workspaceId":"w1","source":"shephrd"},{"paneId":"w2:p1","name":"vim","workspaceId":"w2","source":"seen"}],
         "queue":[{"id":"q_1","kind":"session","label":"Onboarding copy pass","queuedAt":\#(t0),"position":1,"reason":"3 of 3 local agents are running","canMoveToCloud":true},
                  {"id":"q_2","kind":"worker","label":"T4 · Swift settings row","queuedAt":\#(t0),"position":2,"reason":"3 of 3 local agents are running; Swift work stays local","canMoveToCloud":false,"explicitLocal":true}]}
        """#
        return (try? JSONDecoder().decode(LocalSlots.self, from: Data(json.utf8))) ?? LocalSlots()
    }

    static func orphanFixture(flagged: Bool) -> SystemLoad {
        var l = fixture("overloaded", perCore: 5.6, thermal: "fair", freeGB: 25.6)
        l.cpu.load1 = 67.2
        l.panes = [PaneLoad(paneId: "w7:gone", agent: nil, cpu: 480, rssBytes: 1_200_000_000, processes: ["node --test": 4])]
        l.reasons = ["load 5.6×/core"]
        if flagged {
            l.orphans = [orphan]
            l.warnings = ["orphaned heavy work (no live agent pane; only the user can stop it, from its card): node --test src/**/*.test.ts · running 22 h · ~/…/fix-pr-card-images-show-no-longer-available-18eb/…/scratchpad/headcopy/server · 480 % CPU"]
        }
        return l
    }

    static let orphan = OrphanProcess(pgid: 81234, pid: 81240, label: "node --test", command: "node --test src/**/*.test.ts",
                                      cwd: "~/…/fix-pr-card-images-show-no-longer-available-18eb/…/scratchpad/headcopy/server",
                                      elapsedSec: 22 * 3600 + 340, cpu: 480, processes: 4, paneId: "w7:gone", why: "pane-gone")

    static func orphanCard() -> AttentionItem {
        var c = AttentionItem(id: "system:orphan:81234", workspaceId: SystemCards.scope, kind: .system, title: "Orphaned heavy work: node --test · running 22 h",
                              summary: "Orphaned heavy work: node --test src/**/*.test.ts · running 22 h · ~/…/fix-pr-card-images-show-no-longer-available-18eb/…/scratchpad/headcopy/server. It was started from agent pane w7:gone, which is gone, so no agent can be asked to pause it (pid 81240, process group 81234; its live CPU is in the load details). Stop sends SIGTERM to that process group; Shephrd never stops anything on its own.",
                              at: t0 - 90_000, orchestratorId: nil, paneId: nil, requestId: nil, pr: nil, options: [], actions: ["stop", "dismiss"])
        c.headline = "A node --test run has gone 22 h at 480 % CPU with no agent to pause it. Stop it if nobody needs it."
        c.orphan = orphan
        return c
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
        var full = states[0].1
        full.slots = slotsFixture()
        ok = write(LoadDetailsView(load: full).frame(width: 340).background(Theme.canvas), width: 340, store: store, to: out.appendingPathComponent("load-slots.png")) && ok

        let cards = cards()
        store.setAttention(cards, for: SystemCards.scope)
        for (i, (c, file)) in zip(cards, ["card-disk.png", "card-simulators.png"]).enumerated() {
            let view = NeedsYouCard(item: c, index: i, count: cards.count, paging: false).frame(width: 420).padding(12).background(Theme.canvas)
            ok = write(view, width: 444, store: store, to: out.appendingPathComponent(file)) && ok
        }

        // Orphaned heavy work: before (no card; the load sits under a pane nobody can message) and after (the card).
        let before = orphanFixture(flagged: false)
        let beforeStore = storeWith(before)
        beforeStore.setAttention([], for: SystemCards.scope)
        let beforeView = VStack(alignment: .leading, spacing: 10) {
            LoadDetailsView(load: before)
            Text("Needs you: nothing. No card, no Stop: the pane is gone, so the pause message has nowhere to go.")
                .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).padding(.horizontal, 14).padding(.bottom, 12)
        }.frame(width: 340).background(Theme.canvas)
        ok = write(beforeView, width: 340, store: beforeStore, to: out.appendingPathComponent("orphan-before.png")) && ok
        let after = orphanFixture(flagged: true)
        let afterStore = storeWith(after)
        let oc = orphanCard()
        afterStore.setAttention([oc], for: SystemCards.scope)
        ok = write(NeedsYouCard(item: oc, index: 0, count: 1, paging: false).frame(width: 420).padding(12).background(Theme.canvas), width: 444, store: afterStore, to: out.appendingPathComponent("orphan-after.png")) && ok
        ok = write(LoadDetailsView(load: after).frame(width: 340).background(Theme.canvas), width: 340, store: afterStore, to: out.appendingPathComponent("orphan-after-details.png")) && ok
        exit(ok ? 0 : 1)
    }

    /// A store of its own per state, so each row reads its own reading.
    private static func storeWith(_ load: SystemLoad) -> AppStore {
        let s = AppStore(demo: true)
        s.connection = .demo
        s.systemLoad = load
        return s
    }

    /// Drawn in a never-shown borderless window with `cacheDisplay` (as `ProjectHeaderSnapshot`): `ImageRenderer` can't
    /// draw AppKit controls, so the Stepper and buttons came out as yellow placeholders.
    private static func write<V: View>(_ view: V, width: CGFloat, store: AppStore, to file: URL) -> Bool {
        let root = view
            .frame(width: width, alignment: .topLeading)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: root)
        host.appearance = NSAppearance(named: .darkAqua)
        host.frame = NSRect(origin: .zero, size: NSSize(width: width, height: max(host.fittingSize.height, 1)))
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        host.frame.size.height = host.fittingSize.height
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return false }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(host.bounds.width))×\(Int(host.bounds.height)) pt")
        return true
    }
}
