import SwiftUI

// Settings → General → Agents changed: what that means for agents that are already running
// (docs/plans/live-agent-config.md). Workspace agents switch by themselves at a turn boundary; this file is how the app
// says so (`WorkspaceAgentConfigStrip`) and how it offers the same to Sessions, which never move unasked
// (`OutdatedBanner`, `ApplyToAllSheet`, `AgentConfigSettingsRows`). Aqua stays for Needs you: nothing here uses it.

/// The server's `GET /api/agent-config`, kept fresh while anything on screen watches it, and the actions on it.
@MainActor @Observable
final class AgentConfigModel {
    private(set) var report = AgentConfigReport.empty
    /// The last action's failure, shown where the action was taken.
    var error: String?
    private(set) var applying = false
    /// Dismissed banners by Session id → the move they were dismissed for ("codex>claude"). A different config brings it back.
    private var dismissed: [String: String]
    private var watchers = 0
    private var poller: Task<Void, Never>?
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        dismissed = defaults.dictionary(forKey: "agentConfigDismissed") as? [String: String] ?? [:]
    }

    /// Fixtures and snapshots: show this report and never ask a server.
    private var frozen = false
    func load(_ report: AgentConfigReport) { frozen = true; self.report = report }

    // MARK: Watching

    /// Every view that shows config state calls this on appear and `unwatch` on disappear: one shared poll, fast while
    /// something is moving, slow otherwise.
    func watch(_ api: APIClient) {
        watchers += 1
        guard poller == nil, !frozen else { return }
        poller = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.refresh(api)
                let moving = self.report.sessions.contains { $0.phase == .queued || $0.phase == .switching }
                do { try await Task.sleep(for: .seconds(moving ? 2 : 8)) } catch { return }
            }
        }
    }

    func unwatch() {
        watchers = max(0, watchers - 1)
        if watchers == 0 { poller?.cancel(); poller = nil }
    }

    func refresh(_ api: APIClient) async {
        guard !frozen else { return }
        if let next = try? await api.send(AgentConfigReport.self, "GET", "agent-config"), next != report { report = next }
    }

    // MARK: Banner state

    private func key(_ row: SessionConfigRow) -> String { "\(row.harness)>\(report.target ?? "")" }

    /// The row a Session's banner shows, nil when it is current or the banner was dismissed for this move.
    func banner(for sessionId: String) -> SessionConfigRow? {
        guard let row = report.row(sessionId), dismissed[sessionId] != key(row) || row.phase == .switching || row.phase == .queued else { return nil }
        return row
    }

    func dismiss(_ row: SessionConfigRow) {
        dismissed[row.id] = key(row)
        defaults.set(dismissed, forKey: "agentConfigDismissed")
    }

    // MARK: Actions

    private struct Ids: Encodable { var sessionIds: [String]? }
    private struct One: Encodable { var sessionId: String }
    private struct Auto: Encodable { var autoMoveSessions: Bool }
    private struct Queued: Decodable { var queued: [String] }
    private struct Cancelled: Decodable { var cancelled: Bool }

    /// Move these Sessions (nil: every outdated one). They are queued: each moves when it is idle, never mid-turn.
    func apply(_ api: APIClient, ids: [String]?) async {
        applying = true
        error = nil
        defer { applying = false }
        do {
            _ = try await api.send(Queued.self, "POST", "agent-config/apply", body: Ids(sessionIds: ids))
            await refresh(api)
        } catch { self.error = error.localizedDescription }
    }

    func cancel(_ api: APIClient, id: String) async {
        do { _ = try await api.send(Cancelled.self, "POST", "agent-config/cancel", body: One(sessionId: id)); await refresh(api) }
        catch { self.error = error.localizedDescription }
    }

    func setAutoMove(_ api: APIClient, _ on: Bool) async {
        error = nil
        do { report = try await api.send(AgentConfigReport.self, "PUT", "agent-config/settings", body: Auto(autoMoveSessions: on)) }
        catch { self.error = error.localizedDescription }
    }
}

// MARK: - The Session banner

/// A slim strip at the top of an outdated Session's chat. Never a modal, never blocks the composer. Switch now queues the
/// move (it waits for the Session to be idle); the menu holds Apply to all and Dismiss.
struct OutdatedBanner: View {
    var row: SessionConfigRow
    var target: String
    /// Sessions a click on Apply to all would move (this one included).
    var movableCount: Int
    var onSwitch: () -> Void
    var onApplyAll: () -> Void
    var onCancel: () -> Void
    var onDismiss: () -> Void

    private var from: String { TabAgentKind.displayName(row.harness) }
    private var to: String { TabAgentKind.displayName(target) }

    var body: some View {
        // Wide: one line. Narrow: the buttons drop under the text instead of squeezing it.
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .center, spacing: 12) { lead; trailing }
            VStack(alignment: .leading, spacing: 8) { lead; trailing }
        }
        .padding(.horizontal, 12).padding(.vertical, 9)
        .background(Theme.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
        .accessibilityElement(children: .contain)
    }

    private var lead: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            icon
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                if let detail { Text(detail).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(3).fixedSize(horizontal: false, vertical: true) }
            }
        }
        .layoutPriority(1)
    }

    @ViewBuilder private var icon: some View {
        switch row.phase {
        case .switching: Spinner(size: 11)
        case .failed: Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 11)).foregroundStyle(Theme.warning)
        default: Image(systemName: "arrow.triangle.2.circlepath").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.icon)
        }
    }

    private var title: String {
        switch row.phase {
        case .switching: return "Moving to \(to)…"
        case .queued: return "Moving to \(to) when this turn ends"
        case .failed: return "Still on \(from)"
        default: return "On \(from). Settings now say \(to)."
        }
    }

    private var detail: String? {
        switch row.phase {
        case .failed: return row.error ?? "The move didn't finish."
        case .outdated: return row.busy ? "Busy: switching waits for this turn to end. Nothing is interrupted." : nil
        default: return nil
        }
    }

    @ViewBuilder private var trailing: some View {
        HStack(spacing: 6) {
            switch row.phase {
            case .outdated, .failed:
                Button(row.phase == .failed ? "Retry" : "Switch now", action: onSwitch)
                    .buttonStyle(QuietButtonStyle(fill: Theme.ink, foreground: Theme.onInk, size: 12, horizontal: 11, vertical: 5))
                Menu {
                    if movableCount > 1 { Button("Apply to all (\(movableCount))…", action: onApplyAll) }
                    Button("Dismiss", action: onDismiss)
                } label: { Image(systemName: "ellipsis").font(.system(size: 12, weight: .semibold)).frame(width: 24, height: 24) }
                    .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
                    .help("More")
            case .queued:
                Button("Cancel", action: onCancel).buttonStyle(QuietButtonStyle(size: 12, horizontal: 11, vertical: 5))
            default:
                EmptyView()
            }
        }
        .fixedSize()
    }
}

/// `OutdatedBanner` for a live Session: reads and drives the model, opens the sheet.
struct OutdatedBannerHost: View {
    @Environment(AppStore.self) private var store
    let orchestratorId: String
    @State private var sheet = false

    var body: some View {
        let model = store.agentConfig
        Group {
            if let row = model.banner(for: orchestratorId), let target = model.report.target {
                VStack(alignment: .leading, spacing: 6) {
                    OutdatedBanner(
                        row: row, target: target, movableCount: model.report.movable.count,
                        onSwitch: { Task { await model.apply(store.api, ids: [row.id]) } },
                        onApplyAll: { sheet = true },
                        onCancel: { Task { await model.cancel(store.api, id: row.id) } },
                        onDismiss: { model.dismiss(row) }
                    )
                    if let error = model.error { Text(error).font(Theme.font(12)).foregroundStyle(Theme.destructive) }
                }
                .motionTransition(Motion.item)
            }
        }
        .motion(value: model.banner(for: orchestratorId))
        .onAppear { model.watch(store.api) }
        .onDisappear { model.unwatch() }
        .sheet(isPresented: $sheet) { ApplyToAllSheet(model: model) }
    }
}

// MARK: - Apply to all

/// One list of every Session that would move, with the busy ones marked, then one button. Moves queue; the sheet closes
/// at once and progress stays on each Session's banner and in Settings.
struct ApplyToAllSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var model: AgentConfigModel
    @State private var query = ""

    private var rows: [SessionConfigRow] {
        let all = model.report.movable
        let q = query.trimmingCharacters(in: .whitespaces)
        return q.isEmpty ? all : all.filter { $0.name.localizedCaseInsensitiveContains(q) }
    }

    var body: some View {
        let movable = model.report.movable
        let busy = movable.filter(\.busy).count
        let target = TabAgentKind.displayName(model.report.target ?? "")
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Move \(movable.count) Session\(movable.count == 1 ? "" : "s") to \(target)").font(Theme.font(17, .semibold)).foregroundStyle(Theme.textStrong)
                Text(busy == 0 ? "Each keeps its plan, worktree and recent conversation."
                     : "\(busy) busy: \(busy == 1 ? "it moves" : "they move") when the current turn ends. Nothing is interrupted. Each keeps its plan, worktree and recent conversation.")
                    .font(Theme.font(13)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
            if movable.count > 8 {
                TextField("Search Sessions", text: $query).textFieldStyle(.settingsTextField)
            }
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(rows) { row in ApplyRow(row: row, target: target) }
                    if rows.isEmpty { Text("No Session matches.").font(Theme.font(13)).foregroundStyle(Theme.textFaint).padding(.vertical, 20) }
                }
            }
            .frame(minHeight: 60, maxHeight: 280)
            .background(Theme.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
            if let error = model.error { Text(error).font(Theme.font(12)).foregroundStyle(Theme.destructive) }
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.buttonStyle(SettingsButtonStyle())
                Button("Move \(movable.count)") {
                    Task { await model.apply(store.api, ids: nil); if model.error == nil { dismiss() } }
                }
                .buttonStyle(SettingsButtonStyle(kind: .primary))
                .disabled(movable.isEmpty || model.applying)
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(22)
        .frame(width: 460)
        .background(Theme.sheet)
    }

    private struct ApplyRow: View {
        var row: SessionConfigRow
        var target: String
        var body: some View {
            HStack(spacing: 10) {
                // A long name truncates in the middle (the end of a branch-like name is the part that differs) and keeps the tags.
                Text(row.name.isEmpty ? "Untitled Session" : row.name)
                    .font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                    .lineLimit(1).truncationMode(.middle).help(row.name)
                Spacer(minLength: 8)
                if row.phase == .failed { Tag(text: "Failed", tone: Theme.warning) }
                else if row.busy { Tag(text: "Busy", tone: Theme.text) }
                Text("\(TabAgentKind.displayName(row.harness)) → \(target)").font(Theme.font(12)).foregroundStyle(Theme.textFaint).lineLimit(1).fixedSize()
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
        }
    }

    private struct Tag: View {
        var text: String
        var tone: Color
        var body: some View {
            Text(text).font(Theme.font(11, .medium)).foregroundStyle(tone)
                .padding(.horizontal, 7).padding(.vertical, 2)
                .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))
                .fixedSize()
        }
    }
}

// MARK: - Settings

/// Settings → General → Agents: the count of Sessions still on the old setting with Apply to all, and the opt-in to move
/// them without a click (off by default).
struct AgentConfigSettingsRows: View {
    @Environment(AppStore.self) private var store
    var model: AgentConfigModel
    @State private var sheet = false

    var body: some View {
        let report = model.report
        Group {
            if report.total > 0 {
                let moving = report.sessions.filter { $0.phase == .queued || $0.phase == .switching }.count
                let failed = report.sessions.filter { $0.phase == .failed }.count
                SettingsRow(icon: "arrow.triangle.2.circlepath",
                            title: "\(report.total) Session\(report.total == 1 ? "" : "s") still on the old setting",
                            subtitle: subtitle(moving: moving, failed: failed)) {
                    Button("Apply to all…") { sheet = true }
                        .buttonStyle(SettingsButtonStyle())
                        .disabled(report.movable.isEmpty || model.applying)
                }
            }
            SettingsRow(icon: "clock.arrow.2.circlepath", title: "Move Sessions automatically when idle",
                        subtitle: "Off: a banner on each Session asks first. Nothing moves mid-turn either way.") {
                Toggle("Move Sessions automatically when idle", isOn: Binding(
                    get: { report.autoMoveSessions },
                    set: { on in Task { await model.setAutoMove(store.api, on) } }
                )).labelsHidden().toggleStyle(.settingsSwitch)
            }
        }
        .onAppear { model.watch(store.api) }
        .onDisappear { model.unwatch() }
        .sheet(isPresented: $sheet) { ApplyToAllSheet(model: model) }
    }

    private func subtitle(moving: Int, failed: Int) -> String {
        var parts = ["Nothing moves until you choose."]
        if moving > 0 { parts = ["\(moving) moving or waiting for an idle moment."] }
        if failed > 0 { parts.append("\(failed) failed and stayed where \(failed == 1 ? "it was" : "they were").") }
        return parts.joined(separator: " ")
    }
}

// MARK: - Workspace agent

/// Above the Workspace chat: the agent is moving onto the changed config (it waits for the running turn and any open
/// approval, never cutting a tool call), or it didn't start on the new one, or it errored and an earlier config can be
/// brought back with one click.
struct WorkspaceAgentConfigStrip: View {
    var state: WorkspaceAgentState
    var reverting = false
    var onRevert: () -> Void

    private enum Kind { case switching(String), failed(String), revert }

    private var kind: Kind? {
        guard let c = state.config else { return nil }
        switch c.phase {
        case .switching:
            if c.stalled == true { return .switching("Still waiting after 10 minutes. The switch never cuts a turn off; answer or finish it.") }
            return .switching(c.waitingOn == "approval" ? "Waiting for your answer on an open approval, then switching to the new config." : "Switching to the new config when this turn ends. Queued messages are kept.")
        case .failed: return .failed(c.error ?? "The new config didn't start. Back on the previous one.")
        default: return state.status == .error && c.revertable == true ? .revert : nil
        }
    }

    var body: some View {
        if let kind {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                switch kind {
                case .switching(let text):
                    Spinner(size: 11)
                    Text(text).font(Theme.font(13)).foregroundStyle(Theme.textStrong).fixedSize(horizontal: false, vertical: true)
                case .failed(let text):
                    Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 11)).foregroundStyle(Theme.warning)
                    Text(text).font(Theme.font(13)).foregroundStyle(Theme.textStrong).fixedSize(horizontal: false, vertical: true)
                    if state.config?.revertable == true { Spacer(minLength: 8); revertButton }
                case .revert:
                    Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 11)).foregroundStyle(Theme.warning)
                    Text("The Workspace agent hit an error on the config you switched to. Your earlier config worked.").font(Theme.font(13)).foregroundStyle(Theme.textStrong).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)
                    revertButton
                }
                if case .switching = kind { Spacer(minLength: 0) }
            }
            .padding(.horizontal, 12).padding(.vertical, 9)
            .background(Theme.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
            .motionTransition(Motion.item)
        }
    }

    private var revertButton: some View {
        Button(reverting ? "Reverting…" : "Revert to previous", action: onRevert)
            .buttonStyle(QuietButtonStyle(fill: Theme.ink, foreground: Theme.onInk, size: 12, horizontal: 11, vertical: 5))
            .disabled(reverting)
            .fixedSize()
    }
}
