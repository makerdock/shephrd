import SwiftUI

/// One Workspace: its Workspace agent (opens the chat) and its Sessions as a todo list, grouped by whose turn it is.
/// Read-only: closing, merging and spawning stay on the Mac.
struct WorkspaceView: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String

    var body: some View {
        if let ws = store.workspace(workspaceId) {
            let groups = Self.groups(ws)
            List {
                Section {
                    NavigationLink {
                        ChatView(workspaceId: ws.id)
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "sparkles").font(.title3).foregroundStyle(Palette.accent)
                                .frame(width: 34, height: 34).background(Palette.accent.opacity(0.15), in: RoundedRectangle(cornerRadius: 8))
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Workspace agent").font(.headline)
                                AgentStatusLabel(status: (store.agents[ws.id] ?? ws.workspaceAgent)?.status ?? .off).font(.caption).labelStyle(.titleOnly)
                            }
                        }
                    }
                }
                ForEach(groups, id: \.title) { g in
                    Section(g.title) {
                        ForEach(g.items) { o in
                            NavigationLink { SessionView(orchestrator: o) } label: { SessionRow(orchestrator: o) }
                        }
                    }
                }
                let done = ws.closedSessions.filter { $0.archivedAt == nil }
                if !done.isEmpty {
                    Section("Closed") {
                        ForEach(done.prefix(15)) { c in
                            HStack {
                                Image(systemName: "checkmark.circle.fill").foregroundStyle(Palette.ok)
                                VStack(alignment: .leading) {
                                    Text(c.name).strikethrough().foregroundStyle(.secondary)
                                    if let b = c.branch { Text(b).font(.caption2.monospaced()).foregroundStyle(.tertiary) }
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle(ws.displayName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { LiveBadge(live: store.live) } }
            .refreshable { await store.refresh() }
        } else {
            ContentUnavailableView("Workspace gone", systemImage: "questionmark.folder")
        }
    }

    struct Group { var title: String; var items: [Orchestrator] }

    static func groups(_ ws: Workspace) -> [Group] {
        let sessions = ws.orchestrators.filter { !$0.isWorkspaceAgent && $0.archivedAt == nil }
        let needs = sessions.filter { $0.completedAt == nil && ($0.needsYou || $0.phase == .needsYou) }
        let working = sessions.filter { $0.completedAt == nil && !needs.contains($0) && $0.status == .working }
        let review = sessions.filter { $0.completedAt == nil && !needs.contains($0) && !working.contains($0) && $0.phase == .readyForReview }
        let rest = sessions.filter { $0.completedAt == nil && !needs.contains($0) && !working.contains($0) && !review.contains($0) }
        let done = sessions.filter { $0.completedAt != nil }
        return [
            Group(title: "Needs you", items: needs),
            Group(title: "Working", items: working),
            Group(title: "Ready for review", items: review),
            Group(title: "Idle", items: rest),
            Group(title: "Done", items: done),
        ].filter { !$0.items.isEmpty }
    }
}

struct SessionRow: View {
    let orchestrator: Orchestrator

    var body: some View {
        let o = orchestrator
        HStack(alignment: .top, spacing: 10) {
            StatusDot(orchestrator: o).padding(.top, 5)
            VStack(alignment: .leading, spacing: 3) {
                Text(o.displayName).font(.subheadline.weight(.medium)).lineLimit(2)
                    .strikethrough(o.completedAt != nil).foregroundStyle(o.completedAt != nil ? .secondary : .primary)
                HStack(spacing: 8) {
                    if let branch = o.session?.branch ?? o.plan?.branch {
                        Text(branch).font(.caption2.monospaced()).lineLimit(1).foregroundStyle(.tertiary)
                    }
                    if let p = o.progress, p.total > 0 {
                        Text("\(p.done)/\(p.total)").font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                    }
                    if let tag = o.labelTag { Pill(text: tag, color: .secondary) }
                }
            }
        }
    }
}

struct StatusDot: View {
    let orchestrator: Orchestrator
    var body: some View {
        let o = orchestrator
        let color: Color = o.completedAt != nil ? Palette.ok
            : (o.needsYou || o.phase == .needsYou) ? Palette.warning
            : o.status == .working ? Palette.accent
            : o.phase == .readyForReview ? Palette.merged
            : .gray
        Circle().fill(color).frame(width: 8, height: 8)
    }
}

/// A Session's plan as reported through `report_plan`: waves of todos and its PRs.
struct SessionView: View {
    let orchestrator: Orchestrator

    var body: some View {
        let o = orchestrator
        List {
            Section {
                LabeledContent("Status", value: o.phase?.rawValue ?? o.status.rawValue)
                if let b = o.session?.branch { LabeledContent("Branch") { Text(b).font(.caption.monospaced()) } }
                if let p = o.progress, p.total > 0 { LabeledContent("Progress", value: "\(p.done) of \(p.total)") }
            }
            if let plan = o.plan {
                ForEach(plan.waves) { wave in
                    Section("Wave \(wave.n) · \(wave.status.rawValue)") {
                        if !wave.summary.isEmpty { Text(wave.summary).font(.caption).foregroundStyle(.secondary) }
                        ForEach(wave.todos) { t in
                            HStack(alignment: .top) {
                                Image(systemName: icon(t.status)).foregroundStyle(color(t.status))
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(t.title).font(.subheadline)
                                    if let d = t.detail { Text(d).font(.caption).foregroundStyle(.secondary) }
                                }
                            }
                        }
                    }
                }
                if !plan.pullRequests.isEmpty {
                    Section("Pull requests") {
                        ForEach(plan.pullRequests) { pr in
                            if let s = pr.url, let url = URL(string: s) {
                                Link("#\(pr.number) \(pr.title)", destination: url)
                            } else {
                                Text("#\(pr.number) \(pr.title)")
                            }
                        }
                    }
                }
            } else {
                Section { Text("No plan reported yet.").foregroundStyle(.secondary) }
            }
        }
        .navigationTitle(o.displayName)
        .navigationBarTitleDisplayMode(.inline)
    }

    private func icon(_ s: TodoStatus) -> String {
        switch s {
        case .merged: return "checkmark.circle.fill"
        case .running: return "circle.dotted.circle"
        case .review: return "eye.circle"
        case .blocked, .failed: return "exclamationmark.circle"
        default: return "circle"
        }
    }

    private func color(_ s: TodoStatus) -> Color {
        switch s {
        case .merged: return Palette.ok
        case .running: return Palette.accent
        case .review: return Palette.merged
        case .blocked, .failed: return Palette.destructive
        default: return .secondary
        }
    }
}
