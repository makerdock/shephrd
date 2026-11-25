import AppKit
import SwiftUI

/// "Todos 11": one collapsible row per wave, then its todos (status, title, detail, tag, assignee, meta).
struct TodosSection: View {
    @Environment(AppStore.self) private var store
    var plan: ProjectPlan
    /// Waves the user toggled; merged waves start collapsed, the rest open.
    @State private var toggled: Set<Int> = []

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Todos").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                Text("\(plan.totalCount)").font(Theme.font(13)).foregroundStyle(Theme.text)
                Spacer()
                if let started = plan.startedAt {
                    Text("Sliced from the PRD \(Fmt.ago(started))").font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(1)
                }
            }
            .padding(.bottom, 14)
            Rectangle().fill(Theme.lineFaint).frame(height: 1)

            ForEach(plan.waves) { wave in
                let open = isOpen(wave)
                WaveRow(wave: wave, open: open) {
                    if toggled.contains(wave.n) { toggled.remove(wave.n) } else { toggled.insert(wave.n) }
                }
                Rectangle().fill(Theme.lineFaint).frame(height: 1)
                if open {
                    ForEach(wave.todos) { todo in
                        TodoRow(todo: todo, highlighted: todo.id == highlighted)
                        Rectangle().fill(Theme.lineFaint).frame(height: 1).padding(.leading, 20)
                    }
                }
            }
        }
    }

    /// The todo this Session was opened from in the todo list (`AppStore.highlightedTodo`).
    private var highlighted: String? { store.highlightedTodo[plan.orchestratorId] }

    private func isOpen(_ wave: Wave) -> Bool {
        let defaultOpen = wave.status != .merged || wave.todos.contains { $0.id == highlighted }
        return toggled.contains(wave.n) ? !defaultOpen : defaultOpen
    }
}

struct WaveRow: View {
    var wave: Wave
    var open: Bool
    var toggle: () -> Void

    var body: some View {
        let done = wave.todos.filter { $0.status == .merged }.count
        let total = wave.todos.count
        Button(action: toggle) {
            HStack(spacing: 10) {
                Image(systemName: open ? "chevron.down" : "chevron.right")
                    .font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textFaint).frame(width: 12)
                Text("Wave \(wave.n)").font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong).fixedSize()
                switch wave.status {
                case .running:
                    Pill(text: "Running", fill: Theme.ink3, size: 11.5) { Spinner(size: 9) }.fixedSize()
                    Spacer(minLength: 8)
                case .merged:
                    // "Merged" leads the summary (it used to be its own column), so the summary truncates, not it.
                    Text("Merged · \(wave.summary)").font(Theme.font(13.5)).foregroundStyle(Theme.text).lineLimit(1)
                        .help(wave.summary)
                    Spacer(minLength: 8)
                default:
                    Text(wave.note ?? wave.summary).font(Theme.font(13.5)).foregroundStyle(Theme.text).lineLimit(1)
                        .help(wave.note ?? wave.summary)
                    Spacer(minLength: 8)
                }
                Text("\(done) of \(total)").font(Theme.font(12.5)).foregroundStyle(Theme.textStrong).fixedSize()
                ThinProgress(value: total == 0 ? 0 : progress, fill: wave.status == .running ? Theme.accent : Theme.text)
                    .overlay(alignment: .leading) {
                        if wave.status == .running && total > 0 {
                            Capsule().fill(Theme.textStrong).frame(width: 64 * Double(done) / Double(total), height: 3)
                        }
                    }
            }
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// Running waves show merged (white) plus in-flight (blue) progress.
    private var progress: Double {
        let total = Double(max(wave.todos.count, 1))
        let done = Double(wave.todos.filter { $0.status == .merged }.count)
        if wave.status == .running {
            let inFlight = Double(wave.todos.filter { $0.status == .running || $0.status == .review }.count)
            return (done + inFlight * 0.5) / total
        }
        return done / total
    }
}

struct TodoRow: View {
    @Environment(AppStore.self) private var store
    var todo: Todo
    /// The todo the Session was opened from (todo list): tinted so it is found at a glance.
    var highlighted = false

    var body: some View {
        // Sized for a ~360–420 pt column: title and a secondary line ("detail · assignee", or "Unassigned") on the
        // left, the Worker tag and the meta/PR number trailing. Long labels truncate.
        HStack(spacing: 10) {
            TodoStatusIcon(status: todo.status).frame(width: 14).padding(.leading, 20)
            VStack(alignment: .leading, spacing: 3) {
                Text(todo.title).font(Theme.font(13.5, todo.status == .merged ? .regular : .medium))
                    .foregroundStyle(todo.status == .merged ? Theme.text : Theme.textStrong).lineLimit(1).truncationMode(.tail)
                    .help(todo.title)
                if let secondary {
                    Text(secondary).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .layoutPriority(1)

            if let tag = todo.tag {
                Pill(text: tag, fill: Theme.ink2, color: Theme.textStrong, size: 12) {
                    Image(systemName: isCloud ? "cloud" : "chevron.right").font(.system(size: 8.5, weight: .semibold)).foregroundStyle(Theme.text)
                }
                // Ahead of the title for space (up to 110 pt), so the tag keeps its words and the title truncates.
                .frame(maxWidth: 110, alignment: .trailing)
                .layoutPriority(2)
            }

            Group {
                if let pr = todo.pr, todo.status == .merged {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.triangle.pull").font(.system(size: 10)).foregroundStyle(Theme.icon)
                        Text("#\(pr)")
                    }
                } else if let meta = todo.meta {
                    Text(meta)
                }
            }
            .font(Theme.font(12.5)).foregroundStyle(Theme.textStrong).lineLimit(1)
            .fixedSize()
        }
        .padding(.vertical, 10)
        .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(highlighted ? Theme.ink2 : .clear))
        .contentShape(Rectangle())
        .onTapGesture {
            // A todo with a Worker links to that Worker's transcript.
            if let pane = todo.paneId { store.open(Links.agent(pane)) }
        }
        .contextMenu { if let pane = todo.paneId { OpenInSideChatMenuItem(paneId: pane) } }
        .help(todo.paneId == nil ? todo.id : "Open its Worker's transcript")
    }

    /// "Running tests · Claude Code"; an unassigned todo says so here instead of in its own column.
    private var secondary: String? {
        let who: String? = todo.assignee == nil || (todo.status == .queued && todo.tag == nil) ? (todo.assignee.map { "Unassigned · \($0)" } ?? "Unassigned") : todo.assignee
        let parts = [todo.detail, who].compactMap { $0 }.filter { !$0.isEmpty }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private var isCloud: Bool {
        (todo.assignee ?? "").lowercased().contains("cloud") || (todo.tag ?? "").lowercased().contains("review")
    }
}

struct TodoStatusIcon: View {
    var status: TodoStatus
    var body: some View {
        switch status {
        case .merged:
            ZStack {
                Circle().fill(Theme.ink5)
                Image(systemName: "checkmark").font(.system(size: 7, weight: .heavy)).foregroundStyle(Theme.textStrong)
            }
            .frame(width: 14, height: 14)
        case .running, .review: Spinner(size: 12)
        case .blocked: Circle().fill(Theme.warning).frame(width: 8, height: 8)
        case .failed: Image(systemName: "xmark.circle").font(.system(size: 13)).foregroundStyle(Theme.destructive)
        default: Circle().strokeBorder(Theme.text, lineWidth: 1.3).frame(width: 14, height: 14)
        }
    }
}

// MARK: - Pull requests

struct PullRequestsSection: View {
    var plan: ProjectPlan
    @State private var showMerged = false

    var body: some View {
        let isMerged: (PullRequest) -> Bool = { $0.state == .merged }
        let open = plan.pullRequests.filter { !isMerged($0) }
        let merged = plan.pullRequests.filter(isMerged)
        let mergedTotal = plan.pullRequests.filter { isMerged($0) || $0.detail?.hasPrefix("Merged") == true }.count
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Pull requests").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                Text("\(plan.pullRequests.count)").font(Theme.font(13)).foregroundStyle(Theme.text)
                Spacer()
                if let branch = plan.branch {
                    Text("\(mergedTotal) merged into \(branch)").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                        .lineLimit(1).truncationMode(.middle)
                }
            }
            .padding(.top, 52)
            .padding(.bottom, 14)
            Rectangle().fill(Theme.lineFaint).frame(height: 1)

            ForEach(open) { pr in
                PRRow(pr: pr)
                Rectangle().fill(Theme.lineFaint).frame(height: 1)
            }
            if !merged.isEmpty {
                Button { showMerged.toggle() } label: {
                    HStack(spacing: 12) {
                        Image(systemName: showMerged ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textFaint).frame(width: 14)
                        Text("\(merged.count) merged\(wavesText(merged))").font(Theme.font(13.5)).foregroundStyle(Theme.textStrong)
                        Text(merged.map { "#\($0.number)" }.joined(separator: ", ")).font(Theme.font(13.5)).foregroundStyle(Theme.text).lineLimit(1)
                        Spacer(minLength: 8)
                        DiffText(additions: merged.compactMap(\.additions).reduce(0, +), deletions: merged.compactMap(\.deletions).reduce(0, +))
                            .lineLimit(1).fixedSize()
                    }
                    .padding(.vertical, 13)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if showMerged {
                    ForEach(merged) { pr in PRRow(pr: pr) }
                }
            }
            FinalPRFooter(plan: plan).padding(.top, 14)
        }
    }

    /// " in waves 1 and 2", from the todos that carry these PR numbers.
    private func wavesText(_ prs: [PullRequest]) -> String {
        let numbers = Set(prs.map(\.number))
        let waves = plan.waves.filter { w in w.todos.contains { $0.pr.map(numbers.contains) ?? false } }.map { "\($0.n)" }
        guard !waves.isEmpty else { return "" }
        return " in wave\(waves.count == 1 ? "" : "s") \(Fmt.list(waves))"
    }
}

struct PRRow: View {
    var pr: PullRequest

    var body: some View {
        Button { if let u = pr.url.flatMap(URL.init(string:)) { NSWorkspace.shared.open(u) } } label: {
            HStack(spacing: 12) {
                Image(systemName: pr.state == .merged || pr.state == .approved ? "arrow.triangle.merge" : "arrow.triangle.pull")
                    .font(.system(size: 12))
                    .foregroundStyle(pr.state == .review || pr.state == .draft ? Theme.accent : Theme.icon)
                    .frame(width: 14)
                VStack(alignment: .leading, spacing: 3) {
                    Text(pr.title).font(Theme.font(13.5, pr.state == .review || pr.state == .draft ? .medium : .regular))
                        .foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.tail).help(pr.title)
                    Text(["#\(pr.number)", pr.detail].compactMap { $0 }.joined(separator: " · ")).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .layoutPriority(1)
                // State over the diff stat, trailing: two narrow lines instead of two 90 pt columns.
                VStack(alignment: .trailing, spacing: 3) {
                    Text(stateText).font(Theme.font(12.5)).foregroundStyle(Theme.textStrong)
                    DiffText(additions: pr.additions, deletions: pr.deletions)
                }
                .lineLimit(1)
                .fixedSize()
            }
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var stateText: String {
        switch pr.state {
        case .draft: return "Draft"
        case .review: return "In review"
        case .approved: return "Approved"
        case .merged: return "Merged"
        case .closed: return "Closed"
        case .unknown: return ""
        }
    }
}

struct DiffText: View {
    var additions: Int?
    var deletions: Int?
    var body: some View {
        HStack(spacing: 5) {
            if let a = additions { Text("+\(a.formatted())") }
            if let d = deletions { Text("−\(d.formatted())") }
        }
        .font(Theme.font(12.5)).foregroundStyle(Theme.text)
    }
}

/// "fleet/share-links → main · Final pull request opens when wave 4 merges · Not opened".
struct FinalPRFooter: View {
    var plan: ProjectPlan

    var body: some View {
        // Two lines, so it fits a narrow column: "branch → main      state", then the note.
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                Image(systemName: "arrow.triangle.branch").font(.system(size: 12)).foregroundStyle(Theme.icon)
                Text(plan.branch ?? "root branch").font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong)
                    .lineLimit(1).truncationMode(.middle)
                Image(systemName: "arrow.right").font(.system(size: 10)).foregroundStyle(Theme.text)
                Text("main").font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong).fixedSize()
                Spacer(minLength: 8)
                Text(stateText).font(Theme.font(12.5)).foregroundStyle(Theme.text).fixedSize()
            }
            Text(note).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(2).padding(.leading, 20)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink1))
        .onTapGesture { if let u = plan.finalPr?.url.flatMap(URL.init(string:)) { NSWorkspace.shared.open(u) } }
    }

    private var note: String {
        if let pr = plan.finalPr { return "#\(pr.number) \(pr.title)" }
        if let last = plan.waves.last, last.status != .merged { return "Final pull request opens when wave \(last.n) merges" }
        return "Final pull request opens when every wave merges"
    }

    private var stateText: String {
        guard let pr = plan.finalPr else { return "Not opened" }
        switch pr.state {
        case .merged: return "Merged"
        case .approved: return "Approved"
        case .closed: return "Closed"
        default: return "In review"
        }
    }
}
