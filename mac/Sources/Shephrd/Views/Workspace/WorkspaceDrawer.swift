import SwiftUI

// The Workspace page's side drawer: what used to crowd the right column and the header, re-homed. The column keeps
// Needs you and Artifacts; Scheduled, Prod watch, Standup, Requests and the Playbook live here, each in its own
// collapsible framed card. A chip in the top bar ("3 scheduled · Prod watch off") opens it; Esc or a click outside closes.

/// Motion for the drawer: the slide uses an ease-out-quint-ish curve (fast start, long settle) so it feels like it
/// answers the click; section opens are shorter. Reduce Motion drops both to a plain fade.
enum DrawerMotion {
    static let slide = Animation.timingCurve(0.32, 0.72, 0, 1, duration: 0.32)
    static let content = Animation.easeOut(duration: 0.18)
    static let press = Animation.easeOut(duration: 0.12)
}

/// The drawer's sections, in order, and which are open (one comma-separated `@AppStorage` string, so the page and the
/// drawer, and a sidebar "Standup" click, share it).
enum DrawerSection: String, CaseIterable, Identifiable {
    case scheduled, prodwatch, standup, requests, playbook
    var id: String { rawValue }

    static let storageKey = "workspaceDrawer.open"
    /// What is open the first time: the two that are glanceable. Standup, Requests and the Playbook load when opened.
    static let defaultOpen = "scheduled,prodwatch"

    static func parse(_ raw: String) -> Set<String> { Set(raw.split(separator: ",").map(String.init)) }
    static func raw(_ open: Set<String>) -> String { allCases.map(\.rawValue).filter(open.contains).joined(separator: ",") }

    var title: String {
        switch self {
        case .scheduled: return "Scheduled"
        case .prodwatch: return "Prod watch"
        case .standup: return "Standup"
        case .requests: return "Requests"
        case .playbook: return "Playbook"
        }
    }

    var icon: String {
        switch self {
        case .scheduled: return "clock"
        case .prodwatch: return "waveform.path.ecg"
        case .standup: return "text.badge.checkmark"
        case .requests: return "list.bullet.rectangle"
        case .playbook: return "book.closed"
        }
    }

    var tint: Color {
        switch self {
        case .scheduled: return Theme.accent
        case .prodwatch: return Theme.ok
        case .standup: return Theme.warning
        case .requests: return Color(hex: 0xA78BFA)
        case .playbook: return Color(hex: 0xF472B6)
        }
    }
}

/// The chip's words and the sections' summaries. Pure, so `WorkspaceDrawerTests` pins them.
enum WorkspaceDrawerSummary {
    /// "3 scheduled · Prod watch off". Prod watch says nothing until its mode is known (nothing read yet).
    static func chip(scheduled: Int, prodWatch: ProdWatchMode?, anomalies: Int) -> String {
        var parts = [scheduled == 0 ? "Nothing scheduled" : "\(scheduled) scheduled"]
        switch prodWatch {
        case .off?: parts.append("Prod watch off")
        case .detectOnly?: parts.append("Prod watch detect-only")
        case .on?: parts.append(anomalies > 0 ? "Prod watch · \(anomalies) open" : "Prod watch on")
        case .unknown?, nil: break
        }
        return parts.joined(separator: " · ")
    }

    /// Requests still in play: not done, not cancelled.
    static func openRequests(_ list: [RequestRecord]) -> Int {
        list.filter { $0.status != .done && $0.status != .cancelled }.count
    }
}

// MARK: Chip

/// The top bar's chip: a drawer glyph, the one-line summary, a chevron. Press scales it to 0.97 (a pressed button is
/// a small thing pushed in, not dimmed); open, it takes the accent's tint. `compact` keeps the glyph only.
struct WorkspaceDrawerChip: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    @Binding var open: Bool
    var compact: Bool
    var prodWatch: ProdWatchModel?

    var body: some View {
        let summary = WorkspaceDrawerSummary.chip(
            scheduled: { let s = store.scheduled(workspace); return s.reminders.count + s.routines.count }(),
            prodWatch: prodWatch?.response?.settings.mode,
            anomalies: prodWatch?.anomalies(in: workspace.id).count ?? 0)
        Button { withAnimation(DrawerMotion.slide) { open.toggle() } } label: {
            HStack(spacing: 6) {
                Image(systemName: "rectangle.righthalf.inset.filled").font(.system(size: 11.5))
                    .foregroundStyle(open ? Theme.accent : Theme.icon)
                if !compact {
                    Text(summary).font(Theme.font(12.5, .medium)).lineLimit(1)
                    Image(systemName: "chevron.left").font(.system(size: 8.5, weight: .bold)).foregroundStyle(Theme.textFaint)
                        .rotationEffect(.degrees(open ? 180 : 0))
                }
            }
            .foregroundStyle(open ? Theme.textStrong : Theme.text)
            .padding(.horizontal, compact ? 9 : 11).padding(.vertical, 5)
            .background(Capsule().fill(open ? Theme.accent.opacity(0.16) : Theme.ink2))
            .overlay(Capsule().strokeBorder(open ? Theme.accent.opacity(0.45) : Theme.line))
            .contentShape(Capsule())
        }
        .buttonStyle(ChipPressStyle())
        .help("\(summary): Scheduled, Prod watch, Standup, Requests, Playbook")
        .accessibilityLabel("Workspace drawer, \(summary)")
        .accessibilityAddTraits(open ? .isSelected : [])
    }
}

private struct ChipPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(DrawerMotion.press, value: configuration.isPressed)
    }
}

// MARK: Drawer

/// The drawer's overlay on the page: a scrim (a click on it closes), and the panel sliding in from the trailing edge.
/// `.animation` here, on the value, so the chip, Esc, the scrim and a sidebar Standup click all animate the same way.
struct WorkspaceDrawerHost: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Binding var open: Bool
    var workspace: Workspace
    var prodWatch: ProdWatchModel

    func body(content: Content) -> some View {
        content.overlay {
            ZStack(alignment: .trailing) {
                if open {
                    Color.black.opacity(0.32)
                        .contentShape(Rectangle())
                        .onTapGesture { withAnimation(DrawerMotion.slide) { open = false } }
                        .transition(.opacity)
                        .accessibilityHidden(true)
                    WorkspaceDrawer(workspace: workspace, prodWatch: prodWatch) { withAnimation(DrawerMotion.slide) { open = false } }
                        .frame(width: WorkspaceDrawer.width)
                        .frame(maxHeight: .infinity)
                        .floatingPanel(overPage: true)
                        .padding(.vertical, Theme.panelInset)
                        .padding(.trailing, Theme.panelInset)
                        .transition(reduceMotion ? .opacity : .move(edge: .trailing).combined(with: .opacity))
                }
            }
            .animation(reduceMotion ? .easeOut(duration: 0.12) : DrawerMotion.slide, value: open)
        }
    }
}

struct WorkspaceDrawer: View {
    static let width: CGFloat = 400

    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    @AppStorage(DrawerSection.storageKey) private var openRaw = DrawerSection.defaultOpen
    var workspace: Workspace
    var prodWatch: ProdWatchModel
    var close: () -> Void
    /// Off-screen renders pin which sections are open.
    var openOverride: Set<String>? = nil
    /// The run log shown in place of the sections (a Scheduled row's Logs); Esc or Back returns to them.
    @State private var logs: SchedulerLogTarget?
    /// Off-screen renders open straight on a log.
    var logsOverride: (target: SchedulerLogTarget, model: SchedulerLogModel, expanded: Set<Int>)? = nil

    private func isOpen(_ s: DrawerSection) -> Bool { (openOverride ?? DrawerSection.parse(openRaw)).contains(s.rawValue) }

    private func binding(_ s: DrawerSection) -> Binding<Bool> {
        Binding(get: { isOpen(s) }, set: { on in
            var set = DrawerSection.parse(openRaw)
            if on { set.insert(s.rawValue) } else { set.remove(s.rawValue) }
            openRaw = DrawerSection.raw(set)
        })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let target = logsOverride?.target ?? logs {
                SchedulerLogsPanel(target: target, lastRunId: lastRunId(target), nextText: nextText(target),
                                   preloaded: logsOverride?.model, expanded: logsOverride?.expanded ?? [],
                                   back: showSections, close: close)
                    .id(target)
                    .transition(.opacity)
            } else {
                header
                if snapshot { sections } else { ScrollView { sections }.scrollIndicators(.never) }
            }
        }
        .background(Theme.surface)
        // Esc closes it (⌘. too): a hidden default-cancel button, so it works wherever focus is inside the page. Inside a
        // run log it goes back to the sections first.
        .background(Button("Close drawer") { if logs != nil { showSections() } else { close() } }
            .keyboardShortcut(.cancelAction).opacity(0).accessibilityHidden(true))
    }

    private func showSections() { withAnimation(DrawerMotion.content) { logs = nil } }
    private func showLogs(_ t: SchedulerLogTarget) { withAnimation(DrawerMotion.content) { logs = t } }

    /// The open log's item in the live `scheduled` list (it leaves the list when a one-off has fired or it is cancelled).
    private func lastRunId(_ t: SchedulerLogTarget) -> Int? {
        let items = store.scheduled(workspace)
        switch t.kind {
        case .reminder: return (items.reminders + items.finishedReminders).first { $0.id == t.itemId }?.lastRun?.id
        case .routine: return (items.routines + items.finishedRoutines).first { $0.id == t.itemId }?.lastRun?.id
        case .unknown: return nil
        }
    }

    private func nextText(_ t: SchedulerLogTarget) -> String? {
        let items = store.scheduled(workspace)
        switch t.kind {
        case .reminder: return items.reminders.first { $0.id == t.itemId }.map { $0.enabled ? ScheduleText.next($0.nextAt) : "paused" }
        case .routine: return items.routines.first { $0.id == t.itemId }.map { ScheduleText.next($0.nextAt) }
        case .unknown: return nil
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Text("Workspace").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
            Text(workspace.displayName).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).lineLimit(1)
            Spacer(minLength: 4)
            Button(action: close) { Image(systemName: "xmark").font(.system(size: 11, weight: .semibold)) }
                .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.text, horizontal: 8, vertical: 5))
                .help("Close (Esc)")
                .accessibilityLabel("Close drawer")
        }
        .frame(height: 22)
        .padding(.horizontal, 16).padding(.top, 16).padding(.bottom, 12)
    }

    private var sections: some View {
        let scheduledItems = store.scheduled(workspace)
        let scheduledCount = scheduledItems.reminders.count + scheduledItems.routines.count
        let anomalies = prodWatch.anomalies(in: workspace.id).count
        let requests = store.requests[workspace.id]
        let playbook = store.playbook(for: workspace.id)
        return VStack(alignment: .leading, spacing: 10) {
            DrawerCard(section: .scheduled, count: scheduledCount, trailing: "Wakes the Workspace agent", open: binding(.scheduled)) {
                ScheduledList(workspace: workspace, embedded: true, openLogs: showLogs)
            }
            DrawerCard(section: .prodwatch, count: anomalies > 0 ? anomalies : nil,
                       trailing: prodWatch.response?.settings.mode.title, open: binding(.prodwatch)) {
                WorkspaceProdWatchSection(workspace: workspace, model: prodWatch, embedded: true)
            }
            DrawerCard(section: .standup, count: nil, trailing: standupAge, open: binding(.standup)) {
                DrawerStandup(workspace: workspace)
            }
            DrawerCard(section: .requests, count: requests.map { WorkspaceDrawerSummary.openRequests($0) },
                       trailing: requestsTrailing(requests), open: binding(.requests)) {
                DrawerRequests(workspace: workspace)
            }
            DrawerCard(section: .playbook, count: nil,
                       trailing: playbook.map { $0.workspace != nil ? "This workspace" : "Global" }, open: binding(.playbook)) {
                DrawerPlaybook(workspace: workspace)
            }
        }
        .padding(.horizontal, 12).padding(.top, 2).padding(.bottom, 16)
    }

    private func requestsTrailing(_ list: [RequestRecord]?) -> String? {
        guard let list, !list.isEmpty else { return nil }
        return "\(list.count) in all"
    }

    private var standupAge: String? {
        store.standups[workspace.id].map { "Updated \(Fmt.duration(since: $0.generatedAt)) ago" }
    }
}

/// One section's framed card: an icon tile, the title, its count (amber when it is what wants you) and a one-line
/// aside, a chevron; the body opens under a hairline. Header and chevron are one 44 pt target.
struct DrawerCard<Content: View>: View {
    var section: DrawerSection
    var count: Int?
    var trailing: String?
    @Binding var open: Bool
    @ViewBuilder var content: Content
    @State private var hovering = false

    var body: some View {
        let expanded = open
        VStack(alignment: .leading, spacing: 0) {
            Button { withAnimation(DrawerMotion.content) { open.toggle() } } label: {
                HStack(spacing: 10) {
                    Image(systemName: section.icon).font(.system(size: 11.5, weight: .semibold)).foregroundStyle(section.tint)
                        .frame(width: 24, height: 24)
                        .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(section.tint.opacity(0.14)))
                    Text(section.title).font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                    if let count { Text("\(count)").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.text).monospacedDigit() }
                    Spacer(minLength: 6)
                    if let trailing, !trailing.isEmpty {
                        Text(trailing).font(Theme.font(12)).foregroundStyle(Theme.textFaint).lineLimit(1).truncationMode(.tail)
                    }
                    Image(systemName: "chevron.right").font(.system(size: 9.5, weight: .semibold)).foregroundStyle(Theme.textFaint)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .padding(.horizontal, 12).frame(minHeight: 44)
                .background(Color.white.opacity(hovering ? 0.03 : 0))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { hovering = $0 }
            .accessibilityLabel("\(section.title)\(count.map { ", \($0)" } ?? "")")
            .accessibilityValue(expanded ? "expanded" : "collapsed")
            if expanded {
                Rectangle().fill(Theme.lineFaint).frame(height: 1)
                content
                    .padding(.horizontal, 12).padding(.vertical, 4)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .transition(.opacity)
            }
        }
        .background(RoundedRectangle(cornerRadius: Theme.radiusWindow, style: .continuous).fill(Theme.ink1))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusWindow, style: .continuous).strokeBorder(Theme.line))
        .clipShape(RoundedRectangle(cornerRadius: Theme.radiusWindow, style: .continuous))
    }
}

// MARK: Sections that were popovers or a sheet

/// Standup: this Workspace's project standup (the Overview's own `ProjectStandupCard`) with Refresh. It loads when the
/// section opens (the body only exists then).
struct DrawerStandup: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var workspace: Workspace

    var body: some View {
        let standup = store.standups[workspace.id]
        let loading = store.loadingStandupFor.contains(workspace.id)
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                if loading { Spinner(size: 11); Text("Asking the agents…").font(Theme.font(12)).foregroundStyle(Theme.textFaint) }
                Spacer()
                Button { Task { await store.loadStandup(workspaceId: workspace.id) } } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.text, size: 12, horizontal: 9, vertical: 4))
                .disabled(loading)
                .help("Ask the agents for a fresh standup")
            }
            .padding(.top, 8)
            if let standup {
                ProjectStandupCard(standup: standup, workspace: workspace)
            } else if !loading {
                Text("Nothing to report: no live agents or recent work in \(workspace.displayName).")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.bottom, 10)
        .task(id: workspace.id) { if !snapshot { await store.loadStandup(workspaceId: workspace.id) } }
    }
}

/// Requests: newest first, `RequestRow`s as before; the first `shown` until "Show all N" so 40 of them don't bury the
/// other sections.
struct DrawerRequests: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var workspace: Workspace
    static let shown = 5
    @State private var showAll = false

    var body: some View {
        let list = store.requests[workspace.id] ?? []
        let capped = !showAll && list.count > Self.shown
        VStack(alignment: .leading, spacing: 0) {
            if list.isEmpty {
                Text(store.requests[workspace.id] == nil ? "Loading…" : "No requests yet. Ask the Workspace agent for something.")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).padding(.vertical, 14)
            }
            ForEach(capped ? Array(list.prefix(Self.shown)) : list) { r in
                RequestRow(request: r).padding(.horizontal, -12)
                if r.id != (capped ? list[Self.shown - 1].id : list.last?.id) { Rectangle().fill(Theme.lineFaint).frame(height: 1) }
            }
            if list.count > Self.shown {
                Rectangle().fill(Theme.lineFaint).frame(height: 1)
                Button { withAnimation(DrawerMotion.content) { showAll.toggle() } } label: {
                    Text(capped ? "Show all \(list.count)" : "Show fewer").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.accent)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 10).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .task(id: workspace.id) { if !snapshot { await store.loadRequests(workspaceId: workspace.id) } }
    }
}

/// Playbook: a short read of what the agent is told (the effective text, eight lines at most), which scope it comes
/// from, the last change, and the button that opens the full editor sheet (⇧⌘P does too). The editor and its data
/// logic stay in `PlaybookSheet`.
struct DrawerPlaybook: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var workspace: Workspace

    var body: some View {
        let view = store.playbook(for: workspace.id)
        VStack(alignment: .leading, spacing: 10) {
            if let view {
                HStack(spacing: 6) {
                    ProdWatchChip(text: view.workspace != nil ? "Workspace override" : "Global playbook", color: view.workspace != nil ? Theme.accent : Theme.text)
                    if let last = view.history.map(\.at).max() {
                        Text("Last change \(Fmt.ago(last))").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).lineLimit(1)
                    }
                }
                Text(view.effective.isEmpty ? "The playbook is empty." : view.effective)
                    .font(Theme.font(12.5)).foregroundStyle(Theme.text).lineSpacing(3)
                    .lineLimit(8).truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                Text("Loading…").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
            }
            Button { store.showPlaybook = true } label: { Label("Open playbook", systemImage: "square.and.pencil") }
                .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.textStrong, size: 12, horizontal: 10, vertical: 5))
                .help("Edit how this Workspace agent works (⇧⌘P)")
        }
        .padding(.vertical, 10)
        .task(id: workspace.id) { if !snapshot { _ = await store.loadPlaybook(workspaceId: workspace.id) } }
    }
}
