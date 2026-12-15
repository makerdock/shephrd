import AppKit
import SwiftUI

/// What a Logs click opens: one reminder's or routine's run log. `detail` is the muted line under the title ("every 2h").
struct SchedulerLogTarget: Hashable {
    var kind: SchedulerKind
    var itemId: String
    var workspaceId: String
    var title: String
    var detail: String
}

/// The run-log sidebar: the Workspace drawer's content swaps to it when a Automations row's Logs is clicked (Esc or the back
/// chevron returns to the list). Each run is a row (time, duration, status pill, one line of result); a click expands
/// the full result or error. It re-reads when the item's newest run changes (`lastRunId`, live with the `state` event).
struct SchedulerLogsPanel: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var target: SchedulerLogTarget
    /// The item's newest run id from `Workspace.scheduled`; a change reloads the list.
    var lastRunId: Int?
    /// "in 45m" / "Paused"; shown in the empty state.
    var nextText: String?
    var back: () -> Void
    var close: () -> Void
    @State private var model: SchedulerLogModel?
    @State private var expanded: Set<Int> = []

    /// Off-screen renders hand in a loaded model (and which rows are open).
    init(target: SchedulerLogTarget, lastRunId: Int?, nextText: String?, preloaded: SchedulerLogModel? = nil, expanded: Set<Int> = [],
         back: @escaping () -> Void, close: @escaping () -> Void) {
        self.target = target
        self.lastRunId = lastRunId
        self.nextText = nextText
        self.back = back
        self.close = close
        _model = State(initialValue: preloaded)
        _expanded = State(initialValue: expanded)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            if let model { content(model) } else { Spacer(minLength: 0) }
        }
        .task(id: lastRunId) {
            guard !snapshot else { return }
            if model == nil { model = makeModel() }
            await model?.reload()
        }
    }

    private func makeModel() -> SchedulerLogModel {
        let t = target
        if store.demo { return SchedulerLogModel(runs: SchedulerLogFixtures.demoRuns(for: t)) }
        let api = store.api
        return SchedulerLogModel { before in
            try await api.schedulerRuns(workspaceId: t.workspaceId, kind: t.kind, itemId: t.itemId, before: before)
        }
    }

    // MARK: Header

    private var header: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Button(action: back) {
                    HStack(spacing: 5) {
                        Image(systemName: "chevron.left").font(.system(size: 10, weight: .semibold))
                        Text("Automations").font(Theme.font(12.5, .medium))
                    }
                }
                .buttonStyle(OutlineCapsuleButtonStyle(horizontal: 11))
                .help("Back to Automations (Esc)")
                .accessibilityLabel("Back to Automations")
                Spacer(minLength: 4)
                if let model, !model.runs.isEmpty {
                    CopyAllButton(count: model.runs.count) { SchedulerRunText.lines(model.runs, expanded: expanded) }
                }
                Button(action: close) { Image(systemName: "xmark").font(.system(size: 11, weight: .semibold)).frame(width: 26, height: 26) }
                    .buttonStyle(CardIconButtonStyle())
                    .help("Close")
                    .accessibilityLabel("Close drawer")
            }
            VStack(alignment: .leading, spacing: 3) {
                Text("Logs").font(Theme.font(12, .medium)).foregroundStyle(Theme.text)
                Text(target.title).font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                    .lineLimit(3).fixedSize(horizontal: false, vertical: true)
                if !target.detail.isEmpty {
                    Text(target.detail).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).lineLimit(2)
                }
            }
        }
        .padding(.horizontal, 20).padding(.top, 20).padding(.bottom, 12)
    }

    // MARK: Body

    @ViewBuilder private func content(_ model: SchedulerLogModel) -> some View {
        switch model.phase {
        case .loading:
            ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(.top, 40)
            Spacer(minLength: 0)
        case .failed(let message) where model.runs.isEmpty:
            stateMessage(icon: "exclamationmark.triangle", title: "Couldn't load the log", detail: message) {
                Button("Retry") { Task { await model.retry() } }
                    .buttonStyle(OutlineCapsuleButtonStyle())
            }
        case .loaded, .failed:
            if model.runs.isEmpty {
                stateMessage(icon: "text.append", title: "No runs yet",
                             detail: nextText.map { "It hasn't fired yet. Next run: \($0)." } ?? "It hasn't fired yet.") { EmptyView() }
            } else {
                list(model)
            }
        }
    }

    private func stateMessage<Action: View>(icon: String, title: String, detail: String, @ViewBuilder action: () -> Action) -> some View {
        VStack(spacing: 8) {
            Image(systemName: icon).font(.system(size: 20, weight: .light)).foregroundStyle(Theme.iconFaint)
            Text(title).font(Theme.font(13.5, .semibold)).foregroundStyle(Theme.textStrong)
            Text(detail).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).multilineTextAlignment(.center)
                .lineLimit(6).fixedSize(horizontal: false, vertical: true)
            action().padding(.top, 4)
        }
        .frame(maxWidth: .infinity).padding(.horizontal, 28).padding(.top, 48)
        .frame(maxHeight: .infinity, alignment: .top)
    }

    private func list(_ model: SchedulerLogModel) -> some View {
        let rows = VStack(alignment: .leading, spacing: 0) {
            Rectangle().fill(Theme.line).frame(height: 1)
            ForEach(model.runs) { run in
                SchedulerRunRow(run: run, open: expanded.contains(run.id)) {
                    withAnimation(DrawerMotion.content) {
                        if expanded.contains(run.id) { expanded.remove(run.id) } else { expanded.insert(run.id) }
                    }
                }
                .modifier(CopyLineMenu(line: { SchedulerRunText.line(run, open: expanded.contains(run.id)) },
                                       all: { SchedulerRunText.lines(model.runs, expanded: expanded) }))
                Rectangle().fill(Theme.line).frame(height: 1)
            }
            footer(model)
        }
        .padding(.horizontal, 12).padding(.bottom, 16)
        .motion(Motion.standard, value: model.runs.map(\.id))
        return Group {
            if snapshot { rows } else { ScrollView { rows }.scrollIndicators(.never) }
        }
    }

    @ViewBuilder private func footer(_ model: SchedulerLogModel) -> some View {
        if model.nextBefore != nil {
            VStack(alignment: .leading, spacing: 6) {
                if let error = model.moreError {
                    Text("Couldn't load older runs: \(error)").font(Theme.font(12)).foregroundStyle(Theme.destructive).lineLimit(3)
                }
                Button { Task { await model.loadMore() } } label: {
                    HStack(spacing: 6) {
                        if model.loadingMore { ProgressView().controlSize(.mini) }
                        Text(model.moreError == nil ? "Load older runs" : "Try again").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.accent)
                    }
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain).disabled(model.loadingMore)
            }
            .padding(.horizontal, 10).padding(.top, 6)
        } else {
            Text("The last \(SchedulerRunText.keptRuns) runs are kept.").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                .padding(.horizontal, 10).padding(.top, 10)
        }
    }
}

/// One run: a chevron, the status pill, when it started, how long it took, and its result on one line; open, the full
/// result or error in a selectable, scrollable block (a 4 KB stack trace must not push the list off screen).
private struct SchedulerRunRow: View {
    var run: SchedulerRun
    var open: Bool
    var toggle: () -> Void
    @State private var hovering = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button(action: toggle) {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textFaint)
                        .rotationEffect(.degrees(open ? 90 : 0)).frame(width: 10).padding(.top, 5)
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 8) {
                            SchedulerStatusPill(status: run.status)
                            Text(SchedulerRunText.when(run.startedDate)).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                            Spacer(minLength: 6)
                            Text(SchedulerRunText.duration(run.durationMs)).font(Theme.mono(11.5)).foregroundStyle(Theme.textFaint)
                                .lineLimit(1).monospacedDigit()
                        }
                        if !open {
                            Text(SchedulerRunText.summary(run)).font(Theme.font(12.5)).foregroundStyle(Theme.text)
                                .lineLimit(1).truncationMode(.tail)
                        }
                    }
                }
                .padding(.vertical, 9).padding(.horizontal, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(hovering ? Theme.ink1 : .clear))
                .contentShape(Rectangle())
                .motion(Motion.quick, value: hovering)
            }
            .buttonStyle(.plain)
            .onHover { hovering = $0 }
            .accessibilityElement(children: .combine)
            .accessibilityValue(open ? "expanded" : "collapsed")
            if open { detail.motionTransition(Motion.item) }
        }
    }

    /// The full text in a mono block; past ~12 lines it scrolls in a fixed-height frame instead of pushing the list away.
    /// The result, nil when the server sent none or an empty one.
    private var text: String? { run.text.flatMap { $0.isEmpty ? nil : $0 } }

    @ViewBuilder private var resultBlock: some View {
        let text = self.text ?? SchedulerRunText.summary(run)
        let long = text.count > 800 || text.split(separator: "\n", omittingEmptySubsequences: false).count > 12
        let block = Text(text)
            .font(Theme.mono(11.5))
            .foregroundStyle(self.text == nil ? Theme.textFaint : (run.status == .failed ? Theme.destructive : Theme.text))
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
        Group {
            if long { ScrollView { block }.frame(height: 220) } else { block }
        }
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink1))
    }

    private var detail: some View {
        VStack(alignment: .leading, spacing: 8) {
            resultBlock
            HStack(spacing: 6) {
                Text(SchedulerRunText.note(run))
                    .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).lineLimit(1)
                Spacer(minLength: 4)
                if let text = self.text {
                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(text, forType: .string)
                    } label: { Label("Copy", systemImage: "doc.on.doc").labelStyle(.titleAndIcon).font(Theme.font(11.5, .medium)) }
                        .buttonStyle(.plain).foregroundStyle(Theme.accent)
                }
            }
        }
        .padding(.leading, 26).padding(.trailing, 8).padding(.bottom, 10)
    }
}

/// "OK", "Failed", …: a tinted capsule with a dot (colour is never the only signal: the word is always there).
struct SchedulerStatusPill: View {
    var status: SchedulerRunStatus

    private var tint: Color {
        switch status {
        case .ok: return Theme.ok
        case .failed: return Theme.destructive
        case .cancelled: return Theme.warning
        // Aqua: "fired" is not "needs you": plain ink, not the accent.
        case .fired: return Theme.textStrong
        case .skipped, .unknown: return Theme.textFaint
        }
    }

    var body: some View {
        HStack(spacing: 5) {
            Circle().fill(tint).frame(width: 5, height: 5)
            Text(SchedulerRunText.status(status)).font(Theme.font(11, .semibold)).foregroundStyle(tint == Theme.textFaint ? Theme.text : tint).lineLimit(1)
        }
        .padding(.horizontal, 7).padding(.vertical, 2.5)
        // Aqua: a status colour stays small (the dot and the word); the badge itself is a hairline capsule.
        .background(Capsule().strokeBorder(Theme.line))
        .fixedSize()
    }
}
