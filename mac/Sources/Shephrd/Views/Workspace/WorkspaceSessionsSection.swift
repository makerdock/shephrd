import AppKit
import SwiftUI

/// What a tracker row looks like and does, as pure rules (tested in `SessionTrackerTests`).
enum SessionTracker {
    /// The check mark: running spins, needs you and blocked are the aqua "waits", queued is empty, done and closed are checked.
    static func check(_ s: AgentSessionState) -> TodoState {
        switch s {
        case .running: return .working
        case .blocked, .needsYou: return .waiting
        case .queued, .unknown: return .open
        case .done, .closed: return .done
        }
    }

    /// Done and closed rows are struck out and muted; nothing about them hides.
    static func isStruck(_ s: AgentSessionState) -> Bool { s == .done || s == .closed }

    static func label(_ s: AgentSessionState) -> String {
        switch s {
        case .queued: return "Queued"
        case .running: return "Running"
        case .blocked: return "Blocked"
        case .needsYou: return "Needs you"
        case .done: return "Done"
        case .closed: return "Closed"
        case .unknown: return "Unknown"
        }
    }

    /// "started 5 min ago" while active, "done 2 hr ago" / "closed …" once ended.
    static func when(_ r: AgentSessionRow, now: Date = Date()) -> String {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .abbreviated
        let ms = r.state.isActive ? r.startedAt : (r.endedAt ?? r.startedAt)
        let ago = f.localizedString(for: Date(timeIntervalSince1970: ms / 1000), relativeTo: now)
        return "\(r.state.isActive ? "started" : label(r.state).lowercased()) \(ago)"
    }

    /// A PR chip's dot: merged purple, closed red, failing checks red, draft faint, pending checks ink, else green; a chip no
    /// read has seen yet is faint.
    static func chipTone(_ pr: AgentSessionRow.PR) -> ChipTone {
        switch (pr.state, pr.checks) {
        case ("merged"?, _): return .merged
        case ("closed"?, _): return .closed
        case (_, "failing"?): return .failing
        case ("draft"?, _): return .draft
        case (_, "pending"?): return .pending
        case ("open"?, _): return .open
        default: return .unknown
        }
    }
    enum ChipTone: Equatable { case open, draft, merged, closed, failing, pending, unknown }

    /// "Open · checks passing", "Merged", "State not read yet": the chip's tooltip.
    static func chipText(_ pr: AgentSessionRow.PR) -> String {
        let state: String = pr.state.map { String($0.prefix(1)).uppercased() + String($0.dropFirst()) } ?? "State not read yet"
        let checks = pr.checks.map { " · checks \($0)" } ?? ""
        return "\(pr.number.map { "#\($0) " } ?? "")\(state)\(checks)\(pr.title.map { "\n\($0)" } ?? "")"
    }

    /// Where a click goes: its live tab, its closed transcript, or nowhere (queued, no tab yet).
    enum Action: Equatable { case tab(String), closed(String), none }
    /// `closedReadable`: the app has the closed Session, or a server to read it from (`AppStore.loadClosed`).
    static func action(_ r: AgentSessionRow, liveTab: Bool, closedReadable: Bool) -> Action {
        if liveTab { return .tab(r.id) }
        if let c = r.closedId, closedReadable { return .closed(c) }
        return .none
    }

    /// The rows in two groups, as the server ordered them (active first); the split is stable.
    static func groups(_ rows: [AgentSessionRow]) -> (active: [AgentSessionRow], ended: [AgentSessionRow]) {
        (rows.filter { $0.state.isActive }, rows.filter { !$0.state.isActive })
    }
}

/// "Sessions" in the Workspace agent's right column: the Workspace's Session history. Every Session the Workspace agent
/// started, and every Project opened by hand, as a todo list. Active ones show their state (queued, running, blocked, needs
/// you); done and closed ones stay, struck out with a check, and still open. Each row carries its PRs as chips with their
/// live state (a click goes through `store.showPR`). Nothing hides, archived ones included. Live: `Workspace.agentSessions`
/// arrives with every `state` event (the first 100); "Show all" reads the rest.
struct WorkspaceSessionsSection: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var rendering
    var workspace: Workspace
    var showsHead = true
    /// Renders only: rows beyond the state's, as the full read would give them.
    var fullRows: [AgentSessionRow]? = nil
    @State private var full: [AgentSessionRow]?
    @State private var loading = false

    static let stateCap = 100

    private var rows: [AgentSessionRow] { fullRows ?? full ?? workspace.agentSessions }
    private var more: Bool { full == nil && fullRows == nil && workspace.agentSessions.count >= Self.stateCap }

    var body: some View {
        let g = SessionTracker.groups(rows)
        VStack(alignment: .leading, spacing: 0) {
            if rows.isEmpty {
                Text("No Sessions yet. Every Session started here shows up and stays, with its PRs.")
                    .font(Theme.font(13)).foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true)
                    .padding(.vertical, 6)
            } else {
                group("Active", g.active)
                group("Done", g.ended)
                if more {
                    Button { Task { await loadAll() } } label: {
                        Text(loading ? "Loading…" : "Show all")
                            .font(Theme.font(13, .medium)).foregroundStyle(Theme.accent).padding(.vertical, 10)
                    }
                    .buttonStyle(.plain).disabled(loading)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        // The state event moved a row: keep a loaded full list in step.
        .onChange(of: workspace.agentSessions) { if full != nil { Task { await loadAll() } } }
    }

    @ViewBuilder
    private func group(_ title: String, _ list: [AgentSessionRow]) -> some View {
        if !list.isEmpty {
            HStack(spacing: 6) {
                Text(title.uppercased()).font(Theme.font(11, .semibold)).tracking(0.6).foregroundStyle(Theme.textFaint)
                Text("\(list.count)").font(Theme.font(11)).foregroundStyle(Theme.textFaint).monospacedDigit()
            }
            .padding(.top, 10).padding(.bottom, 4)
            ForEach(list) { SessionTrackerRow(row: $0, workspaceId: workspace.id) }
        }
    }

    private func loadAll() async {
        guard !rendering, !store.demo else { return }
        loading = true
        defer { loading = false }
        if let r = try? await store.api.send(AgentSessionsResponse.self, "GET", "workspaces/\(workspace.id)/agent-sessions") { full = r.sessions }
    }
}

struct SessionTrackerRow: View {
    @Environment(AppStore.self) private var store
    var row: AgentSessionRow
    var workspaceId: String
    var now = Date()
    @State private var hovering = false

    private var action: SessionTracker.Action {
        SessionTracker.action(row, liveTab: store.orchestrator(row.id) != nil, closedReadable: !store.demo || row.closedId.flatMap(store.closedSession) != nil)
    }

    var body: some View {
        let struck = SessionTracker.isStruck(row.state)
        let act = action
        Button(action: open) {
            HStack(alignment: .top, spacing: 10) {
                TodoCheck(state: SessionTracker.check(row.state)).padding(.top, 2)
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .top, spacing: 6) {
                        Text(row.title)
                            .font(Theme.font(14, .medium)).strikethrough(struck, color: Theme.textFaint)
                            .foregroundStyle(struck ? Theme.textFaint : Theme.textStrong)
                            .lineLimit(2).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                        if row.harness != nil || row.cloud {
                            HStack(spacing: 4) {
                                if row.cloud { Image(systemName: "cloud").font(.system(size: 10)).foregroundStyle(Theme.textFaint).help("Runs in a cloud box") }
                                if row.harness != nil { HarnessMark(harness: row.harness, size: 12) }
                            }
                            .padding(.top, 3)
                        }
                    }
                    HStack(spacing: 6) {
                        StatePill(state: row.state)
                        Text(SessionTracker.when(row, now: now)).font(Theme.font(12)).foregroundStyle(Theme.textFaint).lineLimit(1)
                        Spacer(minLength: 0)
                    }
                    RunnerLine(runner: row.runnerReason == nil && row.runnerCode == nil ? nil : (row.cloud ? "cloud" : "local"), code: row.runnerCode, reason: row.runnerReason)
                    if !row.prs.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(Array(row.prs.prefix(3)), id: \.url) { pr in
                                HistoryPRChip(pr: pr) { store.showPR(url: pr.url, workspaceId: workspaceId, orchestratorId: row.closedId == nil ? row.id : nil) }
                            }
                            if row.prs.count > 3 {
                                Menu {
                                    ForEach(Array(row.prs.dropFirst(3)), id: \.url) { pr in
                                        Button(SessionTracker.chipText(pr).components(separatedBy: "\n").first ?? pr.url) {
                                            store.showPR(url: pr.url, workspaceId: workspaceId, orchestratorId: row.closedId == nil ? row.id : nil)
                                        }
                                    }
                                } label: {
                                    Text("+\(row.prs.count - 3)").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                                }
                                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                            }
                            Spacer(minLength: 0)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 7).padding(.horizontal, 6)
            .background(RoundedRectangle(cornerRadius: 8).fill(hovering && act != .none ? Theme.ink2 : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // Not `.disabled` when the row has nowhere to go: that would also disable its PR chips.
        .onHover { hovering = $0 }
        .padding(.horizontal, -6)
        .help(row.title)
        .accessibilityLabel("\(row.title), \(SessionTracker.label(row.state))\(row.prs.isEmpty ? "" : ", \(row.prs.count) pull request\(row.prs.count == 1 ? "" : "s")")")
    }

    private func open() {
        switch action {
        case .tab(let id): store.jump(to: id)
        case .closed(let id): store.openClosedCard(id, workspaceId: workspaceId)
        case .none: break
        }
    }
}

/// A PR on a Session history row: a state dot and `#n`, its live state (merged, closed, failing, draft, pending, open) in the
/// dot's colour. A click calls `action` (the row's `store.showPR`); its own button, so it never opens the row's Session.
struct HistoryPRChip: View {
    var pr: AgentSessionRow.PR
    var action: () -> Void

    var body: some View {
        let color: Color = {
            switch SessionTracker.chipTone(pr) {
            case .merged: return Theme.merged
            case .closed, .failing: return Theme.destructive
            case .draft, .unknown: return Theme.textFaint
            case .pending: return Theme.text
            case .open: return Theme.ok
            }
        }()
        let label: String = pr.number.map { "#\($0)" } ?? "PR"
        Button(action: action) {
            HoverWrap { hovering in
                HStack(spacing: 5) {
                    if pr.state == "merged" {
                        Image(systemName: "arrow.triangle.merge").font(.system(size: 9, weight: .semibold)).foregroundStyle(color)
                    } else {
                        Circle().fill(color).frame(width: 6, height: 6)
                    }
                    Text(label).font(Theme.mono(11)).foregroundStyle(Theme.textStrong)
                }
                .padding(.horizontal, 7).frame(height: 20)
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusSm).strokeBorder(hovering ? Theme.ink : Theme.line))
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .fixedSize()
        .help(SessionTracker.chipText(pr))
        .accessibilityLabel("Pull request \(label), \(pr.state ?? "state unknown")\(pr.checks.map { ", checks \($0)" } ?? "")")
    }
}

private struct StatePill: View {
    var state: AgentSessionState

    var body: some View {
        let tint: Color = {
            switch state {
            case .needsYou: return Theme.accent
            case .blocked: return Theme.warning
            case .running: return Theme.textStrong
            case .done: return Theme.ok
            default: return Theme.textFaint
            }
        }()
        Text(SessionTracker.label(state))
            .font(Theme.font(11, .medium)).foregroundStyle(tint)
            .padding(.horizontal, 7).frame(height: 18)
            .background(Capsule().fill(tint.opacity(0.12)))
            .fixedSize()
    }
}

/// `--render-workspace-sessions <dir>`: the section off screen from fixtures (mixed, empty, worst case, narrow), then exits.
@MainActor
enum WorkspaceSessionsSnapshot {
    static let width: CGFloat = 340
    private static let now = Date()

    static func row(_ n: Int, _ title: String, _ state: AgentSessionState, minutes: Double, prs: [AgentSessionRow.PR] = [], archived: Bool = false, reason: String? = nil, code: String? = nil) -> AgentSessionRow {
        let start = now.timeIntervalSince1970 * 1000 - minutes * 60_000 - 600_000
        return AgentSessionRow(id: "wA:t\(n)", requestId: "req_\(n)", title: title, branch: "feat/s\(n)", state: state, outcome: "pr", prs: prs,
                               startedAt: start, endedAt: state.isActive ? nil : start + 500_000, closedId: state == .closed || state == .done ? "cs_\(n)" : nil,
                               archived: archived, cloud: code == nil ? n % 2 == 0 : !(["local-only-secret", "instabox-unavailable", "instabox-at-capacity", "user-asked", "pinned", "box-blocked"].contains(code!)), runnerReason: reason, runnerCode: code)
    }

    static func pr(_ n: Int, _ state: String?, checks: String? = nil) -> AgentSessionRow.PR {
        .init(url: "https://github.com/o/r/pull/\(n)", number: n, state: state, checks: checks, title: state == nil ? nil : "PR \(n)")
    }

    static func mixed() -> [AgentSessionRow] {
        [
            row(1, "Session tracker in the Workspace agent", .running, minutes: 4, reason: "Instabox first", code: "default"),
            row(2, "Fix the cloud tab reattach", .needsYou, minutes: 18, prs: [pr(488, "open", checks: "failing")], reason: "Instabox first", code: "default"),
            row(7, "Retry the flaky upload", .blocked, minutes: 25, reason: "Instabox at capacity", code: "instabox-at-capacity"),
            row(8, "Rebuild the search index", .running, minutes: 40, reason: "Instabox unavailable (turned off in Settings)", code: "instabox-unavailable"),
            row(3, "Image carousel in chat", .queued, minutes: 1, reason: "the local-agent limit was full, so a box instead of waiting", code: "default"),
            row(4, "Reply quotes, no rules in the right column", .done, minutes: 120, prs: [pr(485, "merged")], reason: "runner: 'local' needs a localReason, so this was sent to Instabox", code: "rerouted"),
            row(5, "Bump version to 0.4.0", .done, minutes: 60 * 26, prs: [pr(484, "merged")]),  // no runner: an older Session draws nothing
            row(6, "Try a dark variant of the Overview", .closed, minutes: 60 * 50),
        ]
    }

    static func worst() -> [AgentSessionRow] {
        let long = "Make request intake deterministic: a triage step routes cosmetic and direct changes straight to execution, everything else through a planner first, with plans tracked and fleet skill approvals streamlined"
        var list = [
            row(1, long, .running, minutes: 3, prs: [pr(1, "open", checks: "pending"), pr(22, "draft"), pr(333, "merged"), pr(4444, "closed"), pr(55555, nil)], reason: long, code: "local-only-secret"),
            row(2, "日本語のタイトル：週次の振り返りと次の計画 🚀", .blocked, minutes: 9, reason: "ローカル専用のシークレットが必要 🔐 " + String(repeating: "あ", count: 80), code: "local-only-secret"),
            row(3, "x", .queued, minutes: 0.2, reason: "   ", code: "unheard-of-code"),  // blank reason, a code from a newer server
            row(4, "Averyveryveryveryverylongunbrokenwordwithoutanyspacesatallthatwouldnotwrapnormally-and-more", .done, minutes: 200, prs: [pr(5, "merged")], reason: "Averyveryveryveryverylongunbrokenreasonwithoutanyspacesatallthatwouldnotwrapnormally-and-more-and-more", code: nil),
            row(5, long, .closed, minutes: 60 * 24 * 40, archived: true),
        ]
        for n in 6..<86 { list.append(row(n, "Session \(n): \(n % 3 == 0 ? long : "tidy up the settings page")", n % 4 == 0 ? .closed : .done, minutes: Double(n) * 90 + 300, prs: n % 5 == 0 ? [pr(n, "merged")] : [], archived: n % 7 == 0)) }
        return list
    }

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        guard var ws = store.workspaces.first(where: { $0.id == "wA" }) else { exit(1) }
        func draw(_ name: String, _ rows: [AgentSessionRow], width: CGFloat = width) {
            ws.agentSessions = rows
            shoot(name, WorkspaceSessionsSection(workspace: ws, fullRows: rows).padding(14), store, out, width: width)
        }
        draw("1-mixed", mixed())
        draw("2-empty", [])
        draw("3-worst-case", worst())
        draw("4-narrow", mixed(), width: 260)
        draw("5-single", [row(1, "One Session", .running, minutes: 2)])
        exit(0)
    }

    private static func shoot<V: View>(_ name: String, _ content: V, _ store: AppStore, _ out: URL, width: CGFloat) {
        let view = content
            .frame(width: width, alignment: .topLeading)
            .environment(store).environment(\.renderingSnapshot, true)
            .background(Theme.surface).environment(\.colorScheme, RenderAppearance.scheme)
        let host = NSHostingView(rootView: view)
        host.appearance = RenderAppearance.ns
        host.frame = NSRect(origin: .zero, size: host.fittingSize)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        try? rep.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent("\(name).png"))
        print(name)
    }
}
