import SwiftUI

/// One reminder's or routine's run log, pushed from its row in the Automations group (`ScheduledSection`): a row per run
/// (status pill, when, how long, one line of result); tap one to read the full result or error. Pull to refresh; it also
/// re-reads when the item's newest run changes (live with every `state` event). Read-only: `GET
/// /api/workspaces/:id/scheduler/:kind/:itemId/runs` is on the phone's allowlist; the paging model is the Mac's
/// (`SchedulerLogModel`).
struct SchedulerLogsView: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String
    let kind: SchedulerKind
    let itemId: String
    let title: String
    /// The muted line under the title ("every 2h").
    let detail: String
    @State private var model: SchedulerLogModel?
    @State private var expanded: Set<Int> = []
    /// "Copy all" reads "Copied" for a moment.
    @State private var copied = false
    /// Fixtures hand in a model: it is shown as is, never reloaded.
    private let fixture: Bool

    /// `preloaded`: fixtures hand in a loaded model (and which rows are open); `nil` reads the server.
    init(workspaceId: String, kind: SchedulerKind, itemId: String, title: String, detail: String, preloaded: SchedulerLogModel? = nil, expanded: Set<Int> = []) {
        self.workspaceId = workspaceId
        self.kind = kind
        self.itemId = itemId
        self.title = title
        self.detail = detail
        self.fixture = preloaded != nil
        _model = State(initialValue: preloaded)
        _expanded = State(initialValue: expanded)
    }

    /// The item's newest run id and next-run words, from the live `scheduled` list.
    private var live: (lastRunId: Int?, next: String?) {
        let items = store.workspace(workspaceId)?.scheduled ?? ScheduledItems()
        switch kind {
        case .reminder:
            let r = items.reminders.first { $0.id == itemId }
            return (r?.lastRun?.id, r.map { $0.enabled ? PhoneScheduleText.next($0.nextAt) : "paused" })
        case .routine:
            let r = items.routines.first { $0.id == itemId }
            return (r?.lastRun?.id, r.map { PhoneScheduleText.next($0.nextAt) })
        case .unknown:
            return (nil, nil)
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).font(.title3.weight(.semibold)).foregroundStyle(Theme.text)
                        .lineLimit(4).fixedSize(horizontal: false, vertical: true)
                    if !detail.isEmpty { Text(detail).font(.subheadline).foregroundStyle(Theme.text3).lineLimit(2) }
                }
                if let model { content(model) }
            }
            .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 24)
        }
        .refreshable { await model?.reload() }
        .background(Theme.bg)
        .navigationTitle("Logs")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let model, !model.runs.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(copied ? "Copied" : "Copy all") {
                        copy(SchedulerRunText.lines(model.runs, expanded: expanded))
                        copied = true
                        Task { try? await Task.sleep(for: .seconds(1.4)); copied = false }
                    }
                    .tint(Theme.accent)
                }
            }
        }
        .task(id: live.lastRunId) {
            guard !fixture else { return }
            if model == nil { model = makeModel() }
            await model?.reload()
        }
    }

    /// The lines as plain text on the system pasteboard.
    private func copy(_ lines: [String]) { UIPasteboard.general.string = lines.joined(separator: "\n") }

    private func makeModel() -> SchedulerLogModel {
        let (ws, k, id) = (workspaceId, kind, itemId)
        let client = store.client
        return SchedulerLogModel { before in
            guard let client else { throw LanClient.Failure.http(0, "Not connected to your Mac.") }
            return try await client.schedulerRuns(workspaceId: ws, kind: k, itemId: id, before: before)
        }
    }

    @ViewBuilder private func content(_ model: SchedulerLogModel) -> some View {
        switch model.phase {
        case .loading:
            ProgressView().frame(maxWidth: .infinity).padding(.top, 40).motionTransition(Motion.pageSwap)
        case .failed(let message) where model.runs.isEmpty:
            stateView(icon: "exclamationmark.triangle", title: "Couldn't load the log", detail: message) {
                Button("Retry") { Task { await model.retry() } }.buttonStyle(OutlineCapsuleButtonStyle())
            }
            .motionTransition(Motion.pageSwap)
        case .loaded, .failed:
            if model.runs.isEmpty {
                stateView(icon: "text.append", title: "No runs yet",
                        detail: live.next.map { "It hasn't fired yet. Next run: \($0)." } ?? "It hasn't fired yet.") { EmptyView() }
                    .motionTransition(Motion.pageSwap)
            } else {
                runs(model)
                    .motionTransition(Motion.pageSwap)
                    // Older runs loaded, a live run arriving: rows ease in.
                    .motion(value: model.runs.map(\.id))
                    .motion(Motion.quick, value: model.loadingMore)
                    .motion(value: model.moreError)
            }
        }
    }

    private func stateView<Action: View>(icon: String, title: String, detail: String, @ViewBuilder action: () -> Action) -> some View {
        VStack(spacing: 8) {
            Image(systemName: icon).font(.system(size: 30, weight: .light)).foregroundStyle(Theme.text3)
            Text(title).font(.headline).foregroundStyle(Theme.text)
            Text(detail).font(.subheadline).foregroundStyle(Theme.text3).multilineTextAlignment(.center)
            action().padding(.top, 4)
        }
        .frame(maxWidth: .infinity).padding(.top, 48).padding(.horizontal, 24)
    }

    private func runs(_ model: SchedulerLogModel) -> some View {
        VStack(spacing: 10) {
            VStack(spacing: 0) {
                ForEach(Array(model.runs.enumerated()), id: \.element.id) { i, run in
                    if i > 0 { Divider().overlay(Theme.line) }
                    SchedulerRunRow(run: run, open: expanded.contains(run.id),
                                    copyLine: { copy([SchedulerRunText.line(run, open: expanded.contains(run.id))]) },
                                    copyAll: { copy(SchedulerRunText.lines(model.runs, expanded: expanded)) }) {
                        withAnimation(Motion.quick) {
                            if expanded.contains(run.id) { expanded.remove(run.id) } else { expanded.insert(run.id) }
                        }
                    }
                }
                if model.nextBefore != nil {
                    Divider().overlay(Theme.line)
                    VStack(spacing: 6) {
                        if let error = model.moreError {
                            Text("Couldn't load older runs: \(error)").font(.caption).foregroundStyle(Theme.destructive).lineLimit(3)
                                .motionTransition(Motion.item)
                        }
                        Button { Task { await model.loadMore() } } label: {
                            HStack(spacing: 8) {
                                if model.loadingMore { ProgressView() }
                                Text(model.moreError == nil ? "Load older runs" : "Try again").font(.subheadline.weight(.medium))
                            }
                            .frame(maxWidth: .infinity, minHeight: 44)
                        }
                        .tint(Theme.accent).disabled(model.loadingMore)
                    }
                    .padding(.horizontal, 14)
                }
            }
            .card(radius: Theme.Radius.card)
            if model.nextBefore == nil {
                Text("The last \(SchedulerRunText.keptRuns) runs are kept.").font(.caption).foregroundStyle(Theme.text3)
            }
        }
    }
}

/// One run: status pill, when, duration, one line of result; open, the full text (selectable, scrolls past ~12 lines).
private struct SchedulerRunRow: View {
    let run: SchedulerRun
    let open: Bool
    let copyLine: () -> Void
    let copyAll: () -> Void
    let toggle: () -> Void

    private var text: String? { run.text.flatMap { $0.isEmpty ? nil : $0 } }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button(action: toggle) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        SchedulerStatusPill(status: run.status)
                        Text(SchedulerRunText.when(run.startedDate)).font(.subheadline.weight(.medium)).foregroundStyle(Theme.text).lineLimit(1)
                        Spacer(minLength: 6)
                        Text(SchedulerRunText.duration(run.durationMs)).font(.caption.monospacedDigit()).foregroundStyle(Theme.text3).lineLimit(1)
                        Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(Theme.text3)
                            .rotationEffect(.degrees(open ? 90 : 0))
                    }
                    if !open {
                        Text(SchedulerRunText.summary(run)).font(.subheadline).foregroundStyle(Theme.text2).lineLimit(1).truncationMode(.tail)
                    }
                }
                .padding(.horizontal, 14).padding(.vertical, 11)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityValue(open ? "expanded" : "collapsed")
            // On the row's header only: a long-press on the open text below selects it.
            .contextMenu {
                Button("Copy line", systemImage: "doc.on.doc", action: copyLine)
                Button("Copy all lines", systemImage: "doc.on.doc.fill", action: copyAll)
            }
            if open { detail.motionTransition(Motion.item) }
        }
    }

    @ViewBuilder private var detail: some View {
        let shown = text ?? SchedulerRunText.summary(run)
        let long = shown.count > 800 || shown.split(separator: "\n", omittingEmptySubsequences: false).count > 12
        let block = Text(shown)
            .font(.system(.footnote, design: .monospaced))
            .foregroundStyle(text == nil ? Theme.text3 : (run.status == .failed ? Theme.destructive : Theme.text))
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
        VStack(alignment: .leading, spacing: 8) {
            Group {
                if long { ScrollView { block }.frame(height: 240) } else { block }
            }
            .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            HStack {
                Text(SchedulerRunText.note(run)).font(.caption).foregroundStyle(Theme.text3).lineLimit(1)
                Spacer()
                if let text { ShareLink(item: text) { Label("Share", systemImage: "square.and.arrow.up").font(.caption.weight(.medium)) } }
            }
        }
        .padding(.horizontal, 14).padding(.bottom, 12)
    }
}

/// "OK", "Failed", …: a tinted capsule with a dot (the word is always there; colour is never the only signal).
struct SchedulerStatusPill: View {
    let status: SchedulerRunStatus

    private var tint: Color {
        switch status {
        case .ok: return Theme.done
        case .failed: return Theme.destructive
        case .cancelled: return HomeTone.warning
        case .fired: return Theme.working
        case .skipped, .unknown: return Theme.idle
        }
    }

    var body: some View {
        HStack(spacing: 5) {
            Circle().fill(tint).frame(width: 6, height: 6)
            Text(SchedulerRunText.status(status)).font(.caption.weight(.semibold)).foregroundStyle(tint).lineLimit(1)
        }
        .padding(.horizontal, 8).padding(.vertical, 3)
        .background(tint.opacity(0.15), in: Capsule())
        .fixedSize()
    }
}

#if DEBUG
/// `-schedulerLogsFixture [list|empty|worst]`: a run log on made-up runs, no server (for screenshots).
struct SchedulerLogsFixtureScreen: View {
    var body: some View {
        let args = ProcessInfo.processInfo.arguments
        let mode = args.firstIndex(of: "-schedulerLogsFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "list"
        NavigationStack {
            switch mode {
            case "empty":
                SchedulerLogsView(workspaceId: "wA", kind: .reminder, itemId: "rm-1", title: "Session health check", detail: "every 2h",
                                  preloaded: SchedulerLogModel(runs: []))
            case "worst":
                SchedulerLogsView(workspaceId: "wA", kind: .reminder, itemId: "rm-2",
                                  title: "Check whether the quarterly reconciliation of the Coinbase backfill finished, then summarise every account that still disagrees with the ledger",
                                  detail: "Mondays 09:00", preloaded: SchedulerLogModel(runs: Self.worst, nextBefore: 41), expanded: [60, 59])
            default:
                SchedulerLogsView(workspaceId: "wA", kind: .reminder, itemId: "rm-1", title: "Session health check", detail: "every 2h",
                                  preloaded: SchedulerLogModel(runs: Self.normal), expanded: [10])
            }
        }
    }

    private static let now = Date().timeIntervalSince1970 * 1000
    private static func run(_ id: Int, _ status: SchedulerRunStatus, _ minutesAgo: Double, _ durationMs: Double?, _ text: String?, truncated: Bool = false,
                            trigger: SchedulerTrigger = .schedule) -> SchedulerRun {
        let start = now - minutesAgo * 60_000
        return SchedulerRun(id: id, kind: .reminder, itemId: "rm-1", workspaceId: "wA", startedAt: start, finishedAt: durationMs.map { start + $0 },
                            status: status, trigger: trigger, durationMs: durationMs, text: text, truncated: truncated)
    }

    static let normal: [SchedulerRun] = [
        run(12, .fired, 0.2, nil, nil),
        run(11, .ok, 75, 1_400, "3 moving · 1 stuck · 1 waiting on you\n\nBilling fix is waiting on you: it asked which currency to round in."),
        run(10, .failed, 195, 30_200, "health check timed out after 30 s waiting for herdr\n    at classify (server/src/workspace-agent/health.ts:88:11)\n    at async ReminderScheduler.run (server/src/workspace-agent/reminders.ts:312:15)"),
        run(9, .ok, 315, 900, "no changes"),
        run(8, .skipped, 60 * 11, 40, "no handler is registered for the health check"),
        run(7, .cancelled, 60 * 27, 12_800, nil),
        run(6, .ok, 60 * 30, 130_000, "2 moving · 2 waiting on you", trigger: .manual),
        run(5, .ok, 60 * 24 * 9, 1_100, "no changes"),
    ]

    static let worst: [SchedulerRun] = {
        let bigError = String(("TypeError: " + String(repeating: "Cannot_read_properties_of_undefined_", count: 110)).prefix(4096))
        let wide = "False: " + String(repeating: "PR #412 is still open and its checks are pending, ", count: 6)
        var runs: [SchedulerRun] = [run(60, .failed, 3, 241_000, bigError, truncated: true), run(59, .ok, 13, 90_000_000, wide), run(58, .failed, 23, 0, "")]
        runs += (0..<17).map { (i: Int) -> SchedulerRun in
            run(57 - i, [.ok, .skipped, .failed, .ok, .cancelled][i % 5], 33 + Double(i) * 10, Double(i * 777 % 9000), i % 4 == 0 ? nil : "Run \(i + 1): " + wide)
        }
        return runs
    }()
}
#endif
