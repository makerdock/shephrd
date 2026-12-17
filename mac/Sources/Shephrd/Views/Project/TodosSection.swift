import AppKit
import SwiftUI

/// "Todos 11": one collapsible row per wave, then its todos (status, title, detail, tag, assignee, meta).
/// Aqua redesign (the mock's `.det`, `.todo`): a bold head with an ink rule and "4 of 6" at the right, a quiet
/// sub-head per wave ("Wave 1 · merged   2 ›"), and hairline rows with round checks (`RoundCheck`). Opening a wave,
/// a todo changing state and a row arriving all move with `Motion.standard`.
struct TodosSection: View {
    @Environment(AppStore.self) private var store
    var plan: ProjectPlan
    /// The Project's live Workers; nil reads them from the store (`--render-plan-todos` passes its own).
    var workers: [SpawnedAgent]? = nil
    /// Waves the user toggled; merged waves start collapsed, the rest open.
    @State private var toggled: Set<Int> = []

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            DetailHead(title: "Todos", note: "\(plan.doneCount) of \(plan.totalCount)")
                .help(plan.startedAt.map { "Sliced from the PRD \(Fmt.ago($0))" } ?? "")

            ForEach(plan.waves) { wave in
                let open = isOpen(wave)
                WaveRow(wave: wave, open: open) {
                    withAnimation(Motion.standard) {
                        if toggled.contains(wave.n) { toggled.remove(wave.n) } else { toggled.insert(wave.n) }
                    }
                }
                if open {
                    ForEach(wave.todos) { todo in
                        TodoRow(todo: todo, highlighted: todo.id == highlighted, waveRunning: wave.status == .running,
                                worker: todo.paneId.flatMap { pane in liveWorkers.first { $0.paneId == pane } })
                            .motionTransition(Motion.item)
                    }
                }
            }
        }
        .padding(.top, DetailColumnMetrics.sectionGap)
        .motion(Motion.standard, value: plan.waves)
    }

    /// This Project's live Workers: a todo's owner is looked up here by its `paneId` (the server binds them, plan-live.ts).
    private var liveWorkers: [SpawnedAgent] { workers ?? store.orchestrator(plan.orchestratorId)?.spawned ?? [] }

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
            HStack(spacing: 8) {
                Text("Wave \(wave.n)").fixedSize()
                switch wave.status {
                case .running:
                    Spinner(size: 9, color: Theme.text)
                    Text("Running").fixedSize()
                    Spacer(minLength: 8)
                case .merged:
                    // "Merged" leads the summary (it used to be its own column), so the summary truncates, not it.
                    Text("· merged · \(wave.summary)").fontWeight(.regular).lineLimit(1)
                        .help(wave.summary)
                    Spacer(minLength: 8)
                default:
                    Text("· \(wave.note ?? wave.summary)").fontWeight(.regular).lineLimit(1)
                        .help(wave.note ?? wave.summary)
                    Spacer(minLength: 8)
                }
                if wave.status != .merged && total > 0 {
                    InkProgress(value: progress, height: 3).frame(width: 40)
                }
                Text("\(done) of \(total)").monospacedDigit().fixedSize().contentTransition(.numericText())
                Image(systemName: "chevron.right")
                    .font(.system(size: 8, weight: .semibold))
                    .rotationEffect(.degrees(open ? 90 : 0))
            }
            .font(Theme.font(12, .semibold)).foregroundStyle(Theme.text)
            .padding(.top, 12).padding(.bottom, 6)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Wave \(wave.n), \(done) of \(total) merged")
        .accessibilityHint(open ? "Hides its todos" : "Shows its todos")
    }

    /// Running waves show merged (white) plus in-flight (blue) progress.
    /// (Aqua redesign: one ink fill; in-flight todos still count for half.)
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
    /// Its wave is running: a todo still queued in it is "Up next".
    var waveRunning = false
    /// The live Worker on it (the server's overlay sets `paneId` to it), for the owner's name.
    var worker: SpawnedAgent?
    @State private var hovering = false

    var body: some View {
        // Sized for a ~360–420 pt column: title and a secondary line ("Working · detail · owner", `TodoRowLine`) on
        // the left, the Worker tag, the meta/PR number and (with a Worker) a chevron trailing. Long labels truncate.
        HStack(alignment: .top, spacing: 10) {
            TodoStatusIcon(status: todo.status).padding(.top, 1)
            VStack(alignment: .leading, spacing: 2) {
                Text(todo.title).font(Theme.font(13, .medium))
                    .foregroundStyle(todo.status == .merged ? Theme.text : Theme.textStrong)
                    .strikethrough(todo.status == .merged, color: Theme.text)
                    .lineLimit(1).truncationMode(.tail)
                    .help(todo.title)
                if line.plain != nil {
                    // The state word never truncates; the detail and owner after it do.
                    HStack(spacing: 0) {
                        if let state = line.state {
                            Text(state).foregroundStyle(line.stateIsWarning ? Theme.warning : Theme.textStrong).fixedSize()
                            if line.rest != nil { Text("  ·  ").foregroundStyle(Theme.textFaint).fixedSize() }
                        }
                        if let rest = line.rest { Text(rest).foregroundStyle(Theme.text).truncationMode(.tail) }
                    }
                    .font(Theme.font(12)).lineLimit(1)
                    .contentTransition(.opacity)
                    .help(line.plain ?? "")
                }
            }
            // Room for the title and the state word ahead of the tag, which gives way below this.
            .frame(minWidth: 120, maxWidth: .infinity, alignment: .leading)
            .layoutPriority(1)

            if let tag = todo.tag {
                // The whole tag (up to 110 pt, its words truncating) when the row has room for it, else the icon alone:
                // a capsule squeezed under its own padding clips its text instead of truncating it.
                ViewThatFits(in: .horizontal) {
                    tagCapsule(tag).frame(minWidth: 64, maxWidth: 110, alignment: .trailing)
                    tagCapsule(nil)
                }
                .help(tag)
                .layoutPriority(2)
            }

            Group {
                if let pr = todo.pr, todo.status == .merged {
                    // The mock's `.chip`: the PR number in mono in a hairline box.
                    Text(verbatim: "#\(pr)").font(Theme.mono(11)).foregroundStyle(Theme.textStrong)
                        .padding(.horizontal, 6).padding(.vertical, 1)
                        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Theme.line))
                } else if let meta = todo.meta {
                    Text(meta).font(Theme.font(12)).foregroundStyle(Theme.text)
                }
            }
            .lineLimit(1)
            .fixedSize()

            if todo.paneId != nil {
                // It opens the Worker's transcript.
                Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(hovering ? Theme.text : Theme.iconFaint)
                    .padding(.top, 3)
                    .accessibilityHidden(true)
            }
        }
        .padding(.vertical, 8)
        .padding(.horizontal, highlighted ? 8 : 0)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(highlighted ? Theme.raised : .clear))
        .offset(x: hovering && todo.paneId != nil ? 3 : 0)
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        .onTapGesture {
            // A todo with a Worker links to that Worker's transcript.
            if let pane = todo.paneId { store.open(Links.agent(pane)) }
        }
        .contextMenu { if let pane = todo.paneId { OpenInSideChatMenuItem(paneId: pane) } }
        .help(todo.paneId == nil ? todo.id : "Open its Worker's transcript")
        .motion(Motion.quick, value: hovering)
        .motion(Motion.standard, value: todo.status)
        .motion(Motion.standard, value: highlighted)
    }

    private var line: TodoRowLine { TodoRowLine(todo: todo, waveRunning: waveRunning, worker: worker) }

    private func tagCapsule(_ tag: String?) -> some View {
        HStack(spacing: 4) {
            Image(systemName: isCloud ? "cloud" : "chevron.right").font(.system(size: 8, weight: .semibold)).foregroundStyle(Theme.text)
            if let tag { Text(tag).font(Theme.font(11, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1) }
        }
        .padding(.horizontal, 8).frame(height: 20)
        .background(Capsule().fill(Theme.raised))
    }

    private var isCloud: Bool {
        (todo.assignee ?? "").lowercased().contains("cloud") || (todo.tag ?? "").lowercased().contains("review")
    }
}

/// A plan todo's status as a round check (`RoundCheck`): merged is the ink check, running the spinning arc (a live
/// Worker is on it), in review the dashed ring, blocked (it waits on you) the aqua fill with an ink border, failed a destructive ✕, queued an empty ring.
struct TodoStatusIcon: View {
    var status: TodoStatus
    var body: some View {
        RoundCheck(mark: Self.mark(status))
    }

    static func mark(_ status: TodoStatus) -> RoundCheck.Mark {
        switch status {
        case .merged: return .done
        case .running: return .working
        case .review: return .running
        case .blocked: return .needsYou
        case .failed: return .failed
        default: return .open
        }
    }
}

/// A todo row's second line: what is happening to it, its detail, and who owns it. "Working · Running tests · Claude
/// Code", "In review · #412", "Waiting on you", "Up next" (queued in a running wave). A queued todo nobody owns says
/// nothing more than its detail: there is no "Unassigned". Pure, so it is tested (`TodoRowLineTests`).
struct TodoRowLine: Equatable {
    /// The state word, coloured: nil for a queued todo outside a running wave and for a merged one.
    var state: String?
    var stateIsWarning = false
    /// The rest, " · "-joined: detail, owner.
    var rest: String?

    init(todo: Todo, waveRunning: Bool, worker: SpawnedAgent?) {
        switch todo.status {
        case .running: state = "Working"
        case .review: state = todo.pr.map { "In review · #\($0)" } ?? "In review"
        case .blocked: state = "Waiting on you"; stateIsWarning = true
        case .failed: state = "Failed"; stateIsWarning = true
        case .queued, .unknown: state = waveRunning ? "Up next" : nil
        case .merged: state = nil
        }
        let parts = [todo.detail, Self.owner(todo: todo, worker: worker)].compactMap { $0?.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        rest = parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// Who does it: the assignee ("Claude Code", "Claude Code · Instabox"), else the live Worker's harness. The Worker's
    /// tab title is left out: it mostly repeats the todo's own ("T2 Mac rows" on todo T2), and the row opens it.
    static func owner(todo: Todo, worker: SpawnedAgent?) -> String? {
        if let a = todo.assignee, !a.isEmpty { return a }
        guard let w = worker else { return nil }
        let name = Harness(id: w.harnessId)?.displayName ?? "Worker"
        return w.runner == "cloud" ? "\(name) · Instabox" : name
    }

    var plain: String? {
        let s = [state, rest].compactMap { $0 }.joined(separator: " · ")
        return s.isEmpty ? nil : s
    }
}

// MARK: - Pull requests

/// A plan's PRs split for its list: the open ones (drafts, in review, approved: anything that is not merged or closed) and the
/// settled ones (merged or closed) that sit in the collapsed row. Positive on purpose: a state the app does not know yet stays open.
enum PullRequestsSplit {
    static func split(_ prs: [PullRequest]) -> (open: [PullRequest], settled: [PullRequest]) {
        let settled: (PullRequest) -> Bool = { $0.state == .merged || $0.state == .closed }
        return (prs.filter { !settled($0) }, prs.filter(settled))
    }
}

struct PullRequestsSection: View {
    var plan: ProjectPlan
    @State private var showMerged = false

    var body: some View {
        let split = PullRequestsSplit.split(plan.pullRequests)
        let open = split.open
        let merged = split.settled
        let mergedTotal = plan.pullRequests.filter { $0.state == .merged || $0.detail?.hasPrefix("Merged") == true }.count
        VStack(alignment: .leading, spacing: 0) {
            DetailHead(title: "Pull requests", note: open.isEmpty ? "\(plan.pullRequests.count)" : "\(open.count) open")
                .help(plan.branch.map { "\(mergedTotal) merged into \($0)" } ?? "")
                .padding(.top, DetailColumnMetrics.sectionGap)

            ForEach(open) { pr in
                PRRow(pr: pr).motionTransition(Motion.item)
            }
            if !merged.isEmpty {
                Button { withAnimation(Motion.standard) { showMerged.toggle() } } label: {
                    HStack(alignment: .top, spacing: 10) {
                        RoundCheck(mark: .done).padding(.top, 1)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(merged.count) \(merged.contains { $0.state == .closed } ? "merged or closed" : "merged")\(wavesText(merged))").font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                                .lineLimit(1).contentTransition(.numericText())
                            Text(merged.map { "#\($0.number)" }.joined(separator: ", ")).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
                        }
                        Spacer(minLength: 8)
                        DiffText(additions: merged.compactMap(\.additions).reduce(0, +), deletions: merged.compactMap(\.deletions).reduce(0, +))
                            .lineLimit(1).fixedSize()
                        Image(systemName: "chevron.right")
                            .font(.system(size: 8, weight: .semibold)).foregroundStyle(Theme.text)
                            .rotationEffect(.degrees(showMerged ? 90 : 0))
                            .padding(.top, 4)
                    }
                    .padding(.vertical, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(DetailRowButtonStyle())
                .accessibilityHint(showMerged ? "Hides the merged pull requests" : "Shows the merged pull requests")
                .motionTransition(Motion.item)
                if showMerged {
                    ForEach(merged) { pr in
                        PRRow(pr: pr).motionTransition(Motion.item)
                    }
                }
            }
            FinalPRFooter(plan: plan)
        }
        // A PR opening, being approved or merging moves between the groups rather than jumping.
        .motion(Motion.standard, value: plan.pullRequests)
    }

    /// " in waves 1 and 2", from the todos that carry these PR numbers.
    private func wavesText(_ prs: [PullRequest]) -> String {
        let numbers = Set(prs.map(\.number))
        let waves = plan.waves.filter { w in w.todos.contains { $0.pr.map(numbers.contains) ?? false } }.map { "\($0.n)" }
        guard !waves.isEmpty else { return "" }
        return " in wave\(waves.count == 1 ? "" : "s") \(Fmt.list(waves))"
    }
}

/// One pull request in the detail column. The row opens it in the in-app PR viewer (`AppStore.showPR`); its context menu
/// still has "Open on GitHub".
/// Aqua redesign: a round check for its state (approved waits on you: the aqua mark), "#403 Title", a quiet line
/// with its detail and diff, then a small state word in its status colour. An approved PR also carries the aqua
/// "Merge" capsule; it is part of the row, so it opens the PR viewer, where the merge happens (this section has
/// no merge action of its own).
struct PRRow: View {
    var pr: PullRequest
    @Environment(AppStore.self) private var store

    var body: some View {
        Button { if let u = pr.url { store.showPR(url: u, workspaceId: nil, orchestratorId: nil) } } label: {
            HStack(alignment: .top, spacing: 10) {
                RoundCheck(mark: mark).padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    Text("#\(pr.number) \(pr.title)").font(Theme.font(13, .medium))
                        .foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.tail).help(pr.title)
                    HStack(spacing: 6) {
                        if !stateText.isEmpty {
                            Text(stateText).font(Theme.font(12, .medium)).foregroundStyle(stateColor)
                                .contentTransition(.opacity)
                        }
                        if let detail = pr.detail, !detail.isEmpty {
                            Text(detail).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .layoutPriority(1)
                // State over the diff stat, trailing: two narrow lines instead of two 90 pt columns.
                // (Aqua redesign: the state word moved under the title; the diff stat stays trailing, with Merge.)
                DiffText(additions: pr.additions, deletions: pr.deletions)
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.top, 1)
                if pr.state == .approved {
                    HStack(spacing: 4) {
                        Text("Merge")
                        Image(systemName: "arrow.up.forward").font(.system(size: 8, weight: .bold))
                    }
                    .font(Theme.font(13, .semibold)).foregroundStyle(Theme.onField)
                    .padding(.horizontal, 13).frame(height: 30)
                    .background(Capsule().fill(Theme.field))
                    .fixedSize()
                    .motionTransition(Motion.item)
                    .accessibilityLabel("Review and merge")
                }
            }
            .padding(.vertical, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(DetailRowButtonStyle())
        .contextMenu {
            if let u = pr.url.flatMap(URL.init(string:)) {
                Button { NSWorkspace.shared.open(u) } label: { Label("Open on GitHub", systemImage: "arrow.up.right.square") }
            }
        }
        .help(pr.state == .approved ? "Approved: open it to review and merge" : "Open the pull request")
        .motion(Motion.standard, value: pr.state)
    }

    private var mark: RoundCheck.Mark {
        switch pr.state {
        case .merged: return .done
        case .approved: return .needsYou
        case .review: return .running
        case .closed: return .declined
        case .draft, .unknown: return .open
        }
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

    /// The state word's colour: status colours stay, used small.
    private var stateColor: Color {
        switch pr.state {
        case .approved: return Theme.ok
        case .merged: return Theme.merged
        case .closed: return Theme.destructive
        default: return Theme.text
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
        .font(Theme.mono(11.5)).foregroundStyle(Theme.text)
        .contentTransition(.numericText())
    }
}

/// "fleet/share-links → main · Final pull request opens when wave 4 merges · Not opened".
/// Aqua redesign: its own section, "Root branch" with "→ main" at the right of the head (the mock's last `.det`
/// section), then one row: the branch in mono, the note under it, and the final PR's state as a quiet word.
struct FinalPRFooter: View {
    var plan: ProjectPlan
    @Environment(AppStore.self) private var store

    var body: some View {
        // Two lines, so it fits a narrow column: "branch → main      state", then the note.
        VStack(alignment: .leading, spacing: 0) {
            DetailHead(title: "Root branch", note: "→ main")
                .padding(.top, DetailColumnMetrics.sectionGap)
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(plan.branch ?? "root branch").font(Theme.mono(12.5, .medium)).foregroundStyle(Theme.textStrong)
                        .lineLimit(1).truncationMode(.middle)
                    Text(note).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(2)
                        .contentTransition(.opacity)
                }
                Spacer(minLength: 8)
                Text(stateText).font(Theme.font(12, .medium)).foregroundStyle(stateColor).fixedSize()
                    .contentTransition(.opacity)
            }
            .padding(.vertical, 8)
            .contentShape(Rectangle())
            .onTapGesture { if let u = plan.finalPr?.url { store.showPR(url: u, workspaceId: nil, orchestratorId: nil) } }
            .contextMenu {
                if let u = plan.finalPr?.url.flatMap(URL.init(string:)) {
                    Button { NSWorkspace.shared.open(u) } label: { Label("Open on GitHub", systemImage: "arrow.up.right.square") }
                }
            }
        }
        .accessibilityElement(children: .combine)
        .motion(Motion.standard, value: plan.finalPr)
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

    private var stateColor: Color {
        switch plan.finalPr?.state {
        case .merged?: return Theme.merged
        case .approved?: return Theme.ok
        case .closed?: return Theme.destructive
        default: return Theme.text
        }
    }
}
