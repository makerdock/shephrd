import AppKit
import SwiftUI

/// `--render-project-header <dir>`: the Session/Project tab header (`ProjectHeader`) off screen, drawn in an
/// `NSHostingView` inside a borderless window that is never shown (so the buttons draw as in the app), on its own
/// fixture: the "Fix: AI idea names…" Session from the bug report (ready for review with PR #152, a long branch, 6 MCPs
/// and 331 skills). Nothing is read from or written to a server or the user's layout prefs.
/// - `project-header.png`: 1180 pt, the tab's width in a normal window.
/// - `project-header-narrow.png`: 720 pt, a narrow window (the actions fold to icons before the title truncates).
/// - `project-header-tight.png`: 480 pt, the last resort: icons, the title truncates after two lines, the metadata wraps.
/// - `project-header-long-title.png`: 1180 pt with a very long title (it wraps to a second line).
/// - `project-header-exec-local.png`, `-exec-instabox.png`, `-exec-nomac.png`: the execution chip (`ExecutionChip`) for a
///   local Session with a local Worker and its fallback reason, an Instabox Session with Workers ☁︎ ×3, and NoMac running.
/// - `execution-marks.png`: the tab strip's compact `ExecutionMark` for each of those, with its hover detail below.
@MainActor
enum ProjectHeaderSnapshot {
    static let title = "Fix: AI idea names avoid cold-start fallback"
    static let branch = "fix/ai-idea-names-avoid-cold-start-fallback-4ec2"

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        store.connection = .demo
        let session = fixture(title: title)
        let long = fixture(title: "Fix: AI idea names avoid the cold-start fallback when Haiku is slow, and keep filler words out of the fallback name too",
                           id: "wR:long")
        for o in [session, long] {
            store.plans[o.id] = o.plan
            store.agentCapabilities[o.leadPaneId] = capabilities(paneId: o.leadPaneId)
        }
        var ok = true
        ok = write(session, width: 1180, store: store, to: url.appendingPathComponent("project-header.png")) && ok
        ok = write(session, width: 720, store: store, to: url.appendingPathComponent("project-header-narrow.png")) && ok
        ok = write(session, width: 480, store: store, to: url.appendingPathComponent("project-header-tight.png")) && ok
        ok = write(long, width: 1180, store: store, to: url.appendingPathComponent("project-header-long-title.png")) && ok
        for (name, e) in executions {
            var o = session
            o.execution = e
            ok = write(o, width: 1180, store: store, to: url.appendingPathComponent("project-header-exec-\(name).png")) && ok
        }
        let marks = VStack(alignment: .leading, spacing: 14) {
            ForEach(executions, id: \.0) { name, e in
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(title).font(Theme.font(12)).foregroundStyle(Theme.textStrong).lineLimit(1)
                        HarnessMark(harness: "claude", size: 12)
                        ExecutionMark(execution: e, size: 10)
                    }
                    Text("\(name): \(e.detail)").font(.system(size: 10)).foregroundStyle(Theme.textFaint)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }.padding(16)
        ok = render(marks, width: 560, to: url.appendingPathComponent("execution-marks.png")) && ok
        // M7: the reason behind the chip (the popover's content, since a popover can't be rendered off screen) and the
        // Workspace's "Run new Sessions" choice.
        var why = session
        why.execution = reasoned
        ok = write(why, width: 1180, store: store, to: url.appendingPathComponent("project-header-exec-reason.png")) && ok
        ok = render(ExecutionReasonView(execution: reasoned).background(Theme.sheet).clipShape(RoundedRectangle(cornerRadius: 10)).padding(20),
                    width: 340, to: url.appendingPathComponent("execution-reason-popover.png")) && ok
        ok = render(RunnerPickerPreview(), width: 300, to: url.appendingPathComponent("runner-default-picker.png")) && ok
        exit(ok ? 0 : 1)
    }

    /// A Session ready for review: idle lead, its own worktree branch (also the plan's branch), one open PR.
    static func fixture(title: String, id: String = "wR:ideas") -> Orchestrator {
        let now = Date().timeIntervalSince1970 * 1000
        let plan = ProjectPlan(orchestratorId: id, workspaceId: "wR", title: title, status: .review, branch: branch,
                               pullRequests: [PullRequest(number: 152, title: title, url: nil, detail: "Open", state: .review)],
                               startedAt: now - 3_600_000)
        return Orchestrator(id: id, workspaceId: "wR", name: title, leadPaneId: "\(id).lead", status: .idle,
                            needsYou: false, level: .project, plan: plan,
                            session: SessionInfo(herdrWorkspaceId: "w-ideas", branch: branch, path: "~/.shephrd/worktrees/shephrd/\(branch)"),
                            phase: .readyForReview)
    }

    /// The three execution states the PR #276 indicator draws: all local (with why), Instabox with Workers, NoMac up.
    static let executions: [(String, ExecutionInfo)] = [
        ("local", ExecutionInfo(runner: "local", box: nil, workers: ExecutionWorkers(cloud: 0, local: 1, boxes: []),
                                localReason: "Instabox is not set up on this server",
                                nomac: NomacInfo(signedIn: false, active: false, machine: nil, inBoxes: false))),
        ("instabox", ExecutionInfo(runner: "cloud", box: "box-7f3a", workers: ExecutionWorkers(cloud: 3, local: 0, boxes: ["box-a1", "box-b2", "box-c3"]),
                                   localReason: nil, nomac: NomacInfo(signedIn: true, active: false, machine: nil, inBoxes: true))),
        ("nomac", ExecutionInfo(runner: "cloud", box: "box-7f3a", workers: ExecutionWorkers(cloud: 2, local: 1, boxes: ["box-a1", "box-b2"]),
                                localReason: "Swift/Xcode work needs NoMac, whose key is only on this machine",
                                nomac: NomacInfo(signedIn: true, active: true, machine: "ses_f86f", inBoxes: true))),
    ]

    /// A Session the Workspace agent kept on this machine, with its one-line reason (M7).
    static let reasoned = ExecutionInfo(runner: "local", box: nil, workers: ExecutionWorkers(cloud: 1, local: 0, boxes: ["box-a1"]),
                                        localReason: nil, nomac: NomacInfo(signedIn: true, active: false, machine: nil, inBoxes: true),
                                        reason: "needs this machine: uses the Simulator", chosenBy: "workspace-agent")

    /// "6 MCPs · 331 skills", as in the screenshot.
    static func capabilities(paneId: String) -> AgentCapabilities {
        AgentCapabilities(paneId: paneId, workspaceId: "wR", harness: .claude,
                          mcps: (1...6).map { AgentMcp(name: "mcp-\($0)", status: .connected, scope: .user) },
                          skills: (1...331).map { AgentSkill(name: "skill-\($0)", scope: .user, enabled: true) },
                          observedAt: Date().timeIntervalSince1970 * 1000, source: .live)
    }

    private static func write(_ o: Orchestrator, width: CGFloat, store: AppStore, to file: URL) -> Bool {
        let column = DetailColumn(width: .constant(0), hidden: .constant(false), narrowOpen: .constant(false))
        let view = ProjectHeader(orchestrator: o, plan: store.plan(for: o), detail: column, total: width)
            .padding(.bottom, 24)
            .environment(store)
        return render(view, width: width, to: file)
    }

    private static func render<V: View>(_ content: V, width: CGFloat, to file: URL) -> Bool {
        let view = content
            .frame(width: width, alignment: .topLeading)
            .background(Theme.page)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, SnapshotScheme.current)
        let host = NSHostingView(rootView: view)
        host.appearance = NSAppearance(named: SnapshotScheme.current == .light ? .aqua : .darkAqua)
        host.frame = NSRect(origin: .zero, size: NSSize(width: width, height: host.fittingSize.height))
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: SnapshotScheme.current == .light ? .aqua : .darkAqua)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        // Let SwiftUI finish its first pass before drawing.
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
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

/// The Workspace sidebar menu's "Run new Sessions" choice as it draws in the menu (a real `Menu` can't render off
/// screen): Auto, This machine (checked), Instabox.
private struct RunnerPickerPreview: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("Run new Sessions").font(.system(size: 11)).foregroundStyle(.secondary).padding(.horizontal, 12).padding(.vertical, 6)
            ForEach(RunnerDefaultPicker.options, id: \.0) { o in
                HStack(spacing: 8) {
                    Image(systemName: "checkmark").opacity(o.id == "local" ? 1 : 0).frame(width: 12)
                    Text(o.label)
                    Spacer()
                }
                .font(.system(size: 13)).padding(.horizontal, 12).padding(.vertical, 4)
            }
        }
        .padding(.vertical, 6)
        .background(Theme.sheet).clipShape(RoundedRectangle(cornerRadius: 10))
        .padding(20)
    }
}
