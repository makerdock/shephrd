import SwiftUI

/// Settings → Automations: every reminder and routine of every Workspace in one list (state, schedule, next run, last
/// result); a click opens its detail: the instructions, the Session it is about, a bar strip of its last runs and the run
/// list. Actions are only what the server has: the health check pauses/resumes, anything else is deleted (cancelled).
/// There is no "Run now": the server has no way to fire one by hand. Reads `Workspace.scheduled` (live with every `state`
/// event) and the existing run log route; nothing new on the server.
struct AutomationsSettingsView: View {
    @Environment(AppStore.self) private var store
    @State private var openId: String?
    /// Off-screen renders open a detail with a loaded run model.
    var previewRuns: SchedulerLogModel?
    var previewWorkspaces: [Workspace]?

    init(openId: String? = nil, previewRuns: SchedulerLogModel? = nil, previewWorkspaces: [Workspace]? = nil) {
        _openId = State(initialValue: openId)
        self.previewRuns = previewRuns
        self.previewWorkspaces = previewWorkspaces
    }

    var body: some View {
        let items = AutomationItem.all(in: previewWorkspaces ?? store.workspaces)
        if let open = items.first(where: { $0.id == openId }) {
            AutomationDetail(item: open, preloaded: previewRuns) { withAnimation(Motion.standard) { openId = nil } }
        } else {
            list(items)
        }
    }

    private func list(_ items: [AutomationItem]) -> some View {
        let active = items.filter { $0.state == .active }, paused = items.filter { $0.state == .paused }, finished = items.filter { $0.state == .finished }
        let failing = items.filter { $0.state != .finished && $0.lastRun?.status == .failed }.count
        return SettingsPage(status: SettingsStatusText.make(items.isEmpty ? "" : "\(active.count) active", items.isEmpty ? "Nothing scheduled in any Workspace." : "of \(items.count) across \(Set(items.map(\.workspaceId)).count) Workspaces.",
                                                           needs: failing > 0 ? "\(failing) failed last run" : nil)) {
            if items.isEmpty {
                SettingsSection(title: "Automations") {
                    SettingsRow(title: "No automations yet", subtitle: "Ask a Workspace agent to remind you of something or to watch a PR, and it shows up here.")
                }
            }
            group("Active", active)
            group("Paused", paused)
            group("Finished", finished, footer: "A finished one keeps its run log.")
        }
    }

    @ViewBuilder private func group(_ title: String, _ items: [AutomationItem], footer: String? = nil) -> some View {
        if !items.isEmpty {
            SettingsSection(title: title, detail: "\(items.count)", footer: footer) {
                ForEach(items) { item in
                    Button { withAnimation(Motion.standard) { openId = item.id } } label: { AutomationRow(item: item) }
                        .buttonStyle(.plain)
                }
            }
        }
    }
}

/// Name, "Workspace · schedule", the last result on one line; the next run (or the state) and a chevron at the right.
private struct AutomationRow: View {
    var item: AutomationItem

    var body: some View {
        SettingsRow(dot: item.state == .active ? .ok : .off, title: item.title, subtitle: subtitle) {
            HStack(spacing: 10) {
                if item.lastRun?.status == .failed { SettingsTag(text: "Failed", tone: Theme.destructive) }
                Text(item.state == .active ? ScheduleText.next(item.nextAt) : item.state == .paused ? "Paused" : "Finished")
                    .font(Theme.font(12.5)).foregroundStyle(item.state == .active ? Theme.text : Theme.textFaint).monospacedDigit()
                Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textFaint)
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var subtitle: String {
        var parts = ["\(item.workspaceName) · \(item.schedule)"]
        if let last = item.lastLine { parts.append(last) }
        return parts.joined(separator: "\n")
    }
}

// MARK: - Detail

private struct AutomationDetail: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var item: AutomationItem
    var back: () -> Void
    @State private var model: SchedulerLogModel?
    @State private var showAllText = false
    @State private var confirmDelete = false

    init(item: AutomationItem, preloaded: SchedulerLogModel?, back: @escaping () -> Void) {
        self.item = item
        self.back = back
        _model = State(initialValue: preloaded)
    }

    /// Instructions past this many characters fold behind "Show more".
    private static let foldAt = 320

    var body: some View {
        SettingsPage(status: status, controls: { actions }) {
            VStack(alignment: .leading, spacing: 6) {
                Button(action: back) {
                    HStack(spacing: 5) {
                        Image(systemName: "chevron.left").font(.system(size: 10, weight: .semibold))
                        Text("Automations").font(Theme.font(12.5, .medium))
                    }
                }
                .buttonStyle(.settingsGhost)
                .help("Back to Automations")
                Text(item.title).font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                    .lineLimit(4).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
            SettingsSection(title: "Details") {
                SettingsRow(title: "Workspace") { SettingsValue(text: item.workspaceName) }
                SettingsRow(title: "Schedule") { SettingsValue(text: item.schedule) }
                SettingsRow(title: "Next run") { SettingsValue(text: item.state == .active ? ScheduleText.next(item.nextAt) : item.state == .paused ? "Paused" : "None") }
                SettingsRow(title: "Last run") { SettingsValue(text: item.lastRun.map { SchedulerRunText.when($0.startedDate) } ?? "Never") }
                if let session = item.orchestratorId {
                    SettingsRow(title: "Session") { SettingsValue(text: store.orchestrator(session)?.name ?? session) }
                }
                SettingsRow(title: "Created by") { SettingsValue(text: item.createdBy) }
                instructions
            }
            runs
        }
        .task(id: item.lastRun?.id) {
            guard !snapshot else { return }
            if model == nil { model = makeModel() }
            await model?.reload()
        }
        .confirmationDialog("Delete \(item.title)?", isPresented: $confirmDelete) {
            Button("Delete", role: .destructive) { delete() }
        } message: { Text("It stops running. Its run log is kept for a while.") }
    }

    private var status: Text {
        let word = item.state == .active ? "Active" : item.state == .paused ? "Paused" : "Finished"
        return SettingsStatusText.make(word, "· \(item.schedule)")
    }

    private func makeModel() -> SchedulerLogModel {
        let i = item
        if store.demo { return SchedulerLogModel(runs: SchedulerLogFixtures.demoRuns(for: SchedulerLogTarget(kind: i.kind, itemId: i.itemId, workspaceId: i.workspaceId, title: i.title, detail: i.schedule))) }
        let api = store.api
        return SchedulerLogModel { before in
            try await api.schedulerRuns(workspaceId: i.workspaceId, kind: i.kind, itemId: i.itemId, before: before, limit: 50)
        }
    }

    // MARK: Actions (only what the server supports)

    @ViewBuilder private var actions: some View {
        if item.state != .finished {
            if item.isBuiltin {
                Button(item.state == .active ? "Pause" : "Resume") {
                    store.scheduledAction("\(item.state == .active ? "Pause" : "Resume") \(item.title)") { [id = item.itemId, on = item.state != .active] in try await $0.updateReminder(id: id, enabled: on) }
                }
            } else {
                Button("Delete…") { confirmDelete = true }.buttonStyle(.settingsGhost)
            }
        }
    }

    private func delete() {
        let id = item.itemId, kind = item.kind
        store.scheduledAction("Delete \(item.title)") { api in
            if kind == .routine { try await api.cancelRoutine(id: id) } else { try await api.cancelReminder(id: id) }
        }
        back()
    }

    // MARK: Instructions

    @ViewBuilder private var instructions: some View {
        let text = item.instructions
        let long = text.count > Self.foldAt
        SettingsRowFrame {
            VStack(alignment: .leading, spacing: 6) {
                Text("Instructions").font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong)
                if text.isEmpty {
                    Text("None recorded").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                } else {
                    Text(long && !showAllText ? String(text.prefix(Self.foldAt)) + "…" : text)
                        .font(Theme.font(12.5)).foregroundStyle(Theme.text).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                    if long {
                        Button(showAllText ? "Show less" : "Show more") { withAnimation(Motion.standard) { showAllText.toggle() } }
                            .buttonStyle(.plain).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.accent)
                    }
                }
            }
        }
    }

    // MARK: Runs

    @ViewBuilder private var runs: some View {
        SettingsSection(title: "Runs", detail: model.flatMap { $0.runs.isEmpty ? nil : "\($0.runs.count)\($0.nextBefore != nil ? "+" : "")" }) {
            if let model {
                switch model.phase {
                case .failed(let message) where model.runs.isEmpty:
                    SettingsRow(title: "Couldn't load the runs", subtitle: message) { Button("Retry") { Task { await model.retry() } } }
                case .loading where model.runs.isEmpty:
                    SettingsSkeleton(rows: 2)
                default:
                    if model.runs.isEmpty {
                        SettingsRow(title: "No runs yet", subtitle: item.state == .active ? "Next run: \(ScheduleText.next(item.nextAt))." : "It never ran.")
                    } else {
                        RunStripView(strip: AutomationRunStrip(runs: model.runs))
                        ForEach(model.runs.prefix(30)) { run in AutomationRunRow(run: run) }
                        if model.runs.count > 30 || model.nextBefore != nil {
                            SettingsRow(title: "Older runs", subtitle: "The newest 30 are listed; the bars above cover the last \(AutomationRunStrip.limit).")
                        }
                    }
                }
            } else {
                SettingsSkeleton(rows: 2)
            }
        }
    }
}

/// One row per run: status, when, how long, and the result on one line; a failed run shows its error (up to 4 lines).
private struct AutomationRunRow: View {
    var run: SchedulerRun

    var body: some View {
        SettingsRowFrame(minHeight: 44) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    SchedulerStatusPill(status: run.status)
                    Text(SchedulerRunText.when(run.startedDate)).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                    Spacer(minLength: 6)
                    Text(SchedulerRunText.duration(run.durationMs)).font(Theme.mono(11.5)).foregroundStyle(Theme.textFaint).monospacedDigit()
                }
                Text(SchedulerRunText.summary(run)).font(Theme.font(12.5)).foregroundStyle(run.status == .failed ? Theme.destructive : Theme.text)
                    .lineLimit(run.status == .failed ? 4 : 1).truncationMode(.tail).textSelection(.enabled)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// The last runs as one row of bars, oldest left, newest right, with the success rate and a legend. Plain rectangles: no
/// axis, no chart library.
struct RunStripView: View {
    var strip: AutomationRunStrip

    static func tint(_ s: SchedulerRunStatus) -> Color {
        switch s {
        case .ok: Theme.ok
        case .failed: Theme.destructive
        case .fired: Theme.accent
        case .cancelled, .skipped, .unknown: Theme.line
        }
    }

    var body: some View {
        SettingsRowFrame(minHeight: 88) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline) {
                    Text(strip.summary).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                    Spacer(minLength: 8)
                    if strip.older > 0 { Text("+\(strip.older) older").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint) }
                }
                HStack(spacing: 3) {
                    ForEach(Array(strip.bars.enumerated()), id: \.offset) { _, s in
                        RoundedRectangle(cornerRadius: 2).fill(Self.tint(s)).frame(maxWidth: 14).frame(height: 26)
                    }
                    Spacer(minLength: 0)
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(strip.succeeded) succeeded, \(strip.failed) failed, \(strip.skipped) skipped, \(strip.running) running")
                HStack(spacing: 14) {
                    legend(.ok, "Succeeded", strip.succeeded)
                    legend(.failed, "Failed", strip.failed)
                    legend(.skipped, "Skipped", strip.skipped)
                    legend(.fired, "Running", strip.running)
                }
            }
        }
    }

    private func legend(_ s: SchedulerRunStatus, _ word: String, _ n: Int) -> some View {
        HStack(spacing: 5) {
            RoundedRectangle(cornerRadius: 1.5).fill(Self.tint(s)).frame(width: 8, height: 8)
            Text("\(word) \(n)").font(Theme.font(11.5)).foregroundStyle(Theme.text).monospacedDigit()
        }
    }
}
