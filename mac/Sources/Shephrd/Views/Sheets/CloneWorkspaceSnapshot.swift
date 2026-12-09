import AppKit
import SwiftUI

/// Opt-in live QA: creates a real checkout and Workspace through the sheet's flow. Never shows a window.
/// --render-clone-workspace <dir> <repoUrl> <parentDir>, with SHEPHRD_URL pointing at the server under test.
@MainActor
enum CloneWorkspaceSnapshot {
    static func renderAndExit(to dir: String, repoUrl: String, parentDir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let suite = "dev.shephrd.render-clone-workspace"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        let store = AppStore(demo: false, connections: ConnectionStore(defaults: defaults, vault: MemoryVault()), prefs: defaults)
        let flow = WorkspaceOpenFlow()
        flow.input = repoUrl
        flow.parentDir = parentDir
        var done = false
        var ok = false
        Task { @MainActor in
            do {
                let known = try await store.api.knownWorkspaces()
                // Show the new-repo portion without the user's unrelated recent repositories.
                let list = KnownWorkspaces(known: [], home: known.home)
                try capture(AddWorkspaceSheet(initial: list, flow: flow), size: NSSize(width: 568, height: 390), store: store,
                            to: out.appendingPathComponent("01-url.png"))
                let result = await flow.open(repoUrl, store: store) {
                    let name = flow.phase == "Cloning…" ? "02-cloning.png" : "03-opening.png"
                    do {
                        try capture(AddWorkspaceSheet(initial: list, flow: flow), size: NSSize(width: 568, height: 420), store: store,
                                    to: out.appendingPathComponent(name))
                    } catch { print("capture failed: \(error)") }
                }
                guard let result else { throw NSError(domain: flow.error ?? "Open failed", code: 1) }
                // The workspace.created hook is asynchronous. Observe it; never start another agent from QA.
                let deadline = Date().addingTimeInterval(90)
                var agent = try await store.api.workspaceAgent(result.workspaceId)
                while (agent.agent.sessionId == nil || agent.agent.status == .starting) && Date() < deadline {
                    try await Task.sleep(nanoseconds: 1_000_000_000)
                    agent = try await store.api.workspaceAgent(result.workspaceId)
                }
                guard agent.agent.sessionId != nil, agent.agent.status != .error, agent.agent.status != .off else {
                    throw NSError(domain: "Workspace agent did not start: \(agent.agent.status.rawValue)", code: 2)
                }
                await store.loadState()
                store.workspaceAgents[result.workspaceId] = agent.agent
                if case .transcript(_, let messages)? = agent.content { store.merge(messages, into: AppStore.agentPane(result.workspaceId)) }
                guard let ws = store.workspaces.first(where: { $0.id == result.workspaceId }),
                      store.selectedWorkspaceId == result.workspaceId else { throw NSError(domain: "Workspace not selected", code: 3) }
                let view = VStack(spacing: 0) {
                    TabStripView()
                    WorkspaceTabSnapshot(workspace: ws)
                }
                try capture(view, size: NSSize(width: 1208, height: 800), store: store, to: out.appendingPathComponent("04-workspace.png"))
                let evidence = "repo=\(repoUrl)\nroot=\(result.root)\nworkspace=\(result.workspaceId)\nagent=\(agent.agent.status.rawValue)\nsession=\(agent.agent.sessionId ?? "")\n"
                try evidence.write(to: out.appendingPathComponent("verification.txt"), atomically: true, encoding: .utf8)
                print(evidence)
                ok = true
            } catch { print("render-clone-workspace: \(error)") }
            done = true
        }
        while !done { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
        defaults.removePersistentDomain(forName: suite)
        exit(ok ? 0 : 1)
    }

    private static func capture<V: View>(_ view: V, size: NSSize, store: AppStore, to file: URL) throws {
        let host = NSHostingView(rootView: view.environment(store).environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, SnapshotLook.scheme).frame(width: size.width, height: size.height).background(Theme.canvas))
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = SnapshotLook.appearance
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.15))
        host.layoutSubtreeIfNeeded()
        guard let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { throw NSError(domain: "Capture failed", code: 4) }
        host.cacheDisplay(in: host.bounds, to: bitmap)
        guard let png = bitmap.representation(using: .png, properties: [:]) else { throw NSError(domain: "PNG failed", code: 5) }
        try png.write(to: file)
        window.close()
        print(file.path)
    }
}
