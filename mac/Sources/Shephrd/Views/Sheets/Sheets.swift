import SwiftUI

// MARK: - ⌘K

/// "Jump to project": a filterable palette over every Project in every Workspace, then "Standup: <workspace>" for
/// each Workspace (its Standup quick action, `AppStore.openStandup`).
struct CommandPalette: View {
    @Environment(AppStore.self) private var store
    @State private var query = ""
    @State private var highlighted = 0
    @FocusState private var focused: Bool

    private struct Item: Identifiable {
        var id: String
        var title: String
        var workspace: String
        /// nil: a "Standup: <workspace>" row (`id` is `standup:<workspace id>`).
        var orchestrator: Orchestrator?
        var plan: ProjectPlan?
        var workspaceRef: Workspace?
    }

    private var items: [Item] {
        let projects = store.workspaces.flatMap { ws in
            store.projects(in: ws).map { o in
                Item(id: o.id, title: store.plan(for: o)?.title ?? o.displayName, workspace: ws.displayName, orchestrator: o, plan: store.plan(for: o))
            }
        }
        let standups = store.workspaces.map { ws in
            Item(id: "standup:\(ws.id)", title: "Standup: \(ws.displayName)", workspace: "", orchestrator: nil, plan: nil, workspaceRef: ws)
        }
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !q.isEmpty else { return projects + standups }
        // Typing "standup" lists every Workspace's; a Workspace's name lists its standup after its projects.
        return (projects + standups).filter { $0.title.lowercased().contains(q) || $0.workspace.lowercased().contains(q) }
    }

    var body: some View {
        ZStack(alignment: .top) {
            Color.black.opacity(0.45)
                .onTapGesture { store.showPalette = false }
            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass").font(.system(size: 14)).foregroundStyle(Theme.icon)
                    TextField("", text: $query, prompt: Text("Jump to project or standup…").foregroundStyle(Theme.textFaint))
                        .textFieldStyle(.plain).font(Theme.font(16)).foregroundStyle(Theme.textStrong)
                        .focused($focused)
                        .onSubmit(open)
                        .onKeyPress(.upArrow) { move(-1) }
                        .onKeyPress(.downArrow) { move(1) }
                        .onKeyPress(.escape) { store.showPalette = false; return .handled }
                        .onChange(of: query) { highlighted = 0 }
                }
                .padding(.horizontal, 16).padding(.vertical, 14)
                Rectangle().fill(Theme.line).frame(height: 1)
                ScrollView {
                    VStack(spacing: 2) {
                        let list = items
                        ForEach(Array(list.enumerated()), id: \.element.id) { i, item in
                            Button { run(item) } label: {
                                HStack(spacing: 12) {
                                    if let o = item.orchestrator {
                                        ProjectMarkIcon(mark: .of(o, plan: item.plan))
                                    } else if let ws = item.workspaceRef {
                                        WorkspaceLogoView(workspace: ws, size: 16)
                                    }
                                    Text(item.title).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                                    Text(item.workspace).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                                    Spacer()
                                    if item.orchestrator != nil {
                                        Text(ProjectSummary.fraction(item.plan)).font(Theme.font(12.5)).foregroundStyle(Theme.text)
                                    } else {
                                        Image(systemName: "text.badge.checkmark").font(.system(size: 12)).foregroundStyle(Theme.icon)
                                    }
                                }
                                .padding(.horizontal, 12).padding(.vertical, 9)
                                .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(i == highlighted ? Theme.ink3 : .clear))
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                        if list.isEmpty {
                            Text("No project or Workspace matches").font(Theme.font(13)).foregroundStyle(Theme.textFaint).padding(16)
                        }
                    }
                    .padding(6)
                }
                .frame(maxHeight: 360)
            }
            .frame(width: 560)
            .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Theme.raised))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusWindow).strokeBorder(Theme.line))
            .shadow(color: .black.opacity(0.5), radius: 30, y: 14)
            .padding(.top, 110)
        }
        .onAppear { focused = true }
    }

    private func move(_ d: Int) -> KeyPress.Result {
        let n = items.count
        guard n > 0 else { return .ignored }
        highlighted = (highlighted + d + n) % n
        return .handled
    }

    private func open() {
        let list = items
        guard !list.isEmpty else { return }
        run(list[min(highlighted, list.count - 1)])
    }

    /// A project row jumps to its tab; a "Standup: <workspace>" row opens that Workspace's Standup popover.
    private func run(_ item: Item) {
        store.showPalette = false
        if let ws = item.workspaceRef { store.openStandup(ws.id) } else { store.jump(to: item.id) }
    }
}

// MARK: - Book time

/// "Book time with an agent": agent, kind, time, duration, title, prompt, repeat → `POST /meetings`.
struct BookMeetingSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var orchestratorId: String = ""
    @State private var kind: MeetingKind = .alignment
    @State private var startsAt = BookMeetingSheet.nextHalfHour()
    @State private var duration = 15
    @State private var title = ""
    @State private var prompt = ""
    @State private var repeatRule = "never"

    private static let repeats: [(String, String, String?)] = [
        ("never", "Does not repeat", nil),
        ("daily", "Every day", "FREQ=DAILY"),
        ("weekdays", "Every weekday", "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"),
        ("weekly", "Every week", "WEEKLY"),
    ]

    var body: some View {
        let ws = store.selectedWorkspace
        let agents: [(String, String)] = ws.map { w in
            [("", "Workspace agent")] +
                store.projects(in: w).map { ($0.id, store.plan(for: $0)?.title ?? $0.displayName) }
        } ?? []
        VStack(alignment: .leading, spacing: 18) {
            Text("Book time with an agent").font(Theme.font(17, .semibold)).foregroundStyle(Theme.textStrong)
            Form {
                Picker("Agent", selection: $orchestratorId) {
                    ForEach(agents, id: \.0) { Text($0.1).tag($0.0) }
                }
                Picker("Kind", selection: $kind) {
                    Text("Alignment").tag(MeetingKind.alignment)
                    Text("Run").tag(MeetingKind.run)
                    Text("Review").tag(MeetingKind.review)
                }
                .pickerStyle(.segmented)
                TextField("Title", text: $title, prompt: Text(kind == .alignment ? "What to align on" : "Wave 4 sign-off"))
                DatePicker("Time", selection: $startsAt, displayedComponents: [.date, .hourAndMinute])
                Picker("Duration", selection: $duration) {
                    ForEach([10, 15, 20, 30, 45, 60], id: \.self) { Text("\($0) min").tag($0) }
                }
                Picker("Repeat", selection: $repeatRule) {
                    ForEach(Self.repeats, id: \.0) { Text($0.1).tag($0.0) }
                }
                VStack(alignment: .leading, spacing: 6) {
                    Text(promptLabel).font(Theme.font(12)).foregroundStyle(Theme.text)
                    TextEditor(text: $prompt)
                        .font(Theme.font(13))
                        .frame(height: 80)
                        .scrollContentBackground(.hidden)
                        .padding(6)
                        .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink2))
                }
            }
            .formStyle(.grouped)
            .scrollContentBackground(.hidden)
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("Book") { book(ws) }
                    .keyboardShortcut(.defaultAction)
                    .disabled(ws == nil || title.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(22)
        .frame(width: 500)
        .background(Theme.surface)
        .onAppear {
            orchestratorId = store.selectedTabOrchestratorId ?? ""
        }
    }

    private var promptLabel: String {
        switch kind {
        case .alignment: return "What the agent should ask you about"
        case .run: return "Prompt sent to the agent when it's time"
        default: return "What to review (optional)"
        }
    }

    private func book(_ ws: Workspace?) {
        guard let ws else { return }
        let rule = Self.repeats.first { $0.0 == repeatRule }?.2
        let isWorkspaceAgent = orchestratorId.isEmpty
        store.book(NewMeetingRequest(
            workspaceId: ws.id,
            orchestratorId: isWorkspaceAgent ? nil : orchestratorId,
            kind: kind.rawValue,
            title: title.trimmingCharacters(in: .whitespaces),
            startsAt: startsAt.timeIntervalSince1970 * 1000,
            durationMin: duration,
            prompt: prompt.isEmpty ? nil : prompt,
            recurrence: rule == "WEEKLY" ? "FREQ=WEEKLY;BYDAY=\(Self.weekday(startsAt))" : rule
        ))
        dismiss()
    }

    private static func weekday(_ d: Date) -> String {
        ["SU", "MO", "TU", "WE", "TH", "FR", "SA"][Calendar.current.component(.weekday, from: d) - 1]
    }

    private static func nextHalfHour() -> Date {
        let now = Date()
        let cal = Calendar.current
        let m = cal.component(.minute, from: now)
        let add = m < 30 ? 30 - m : 60 - m
        return cal.date(byAdding: .minute, value: add, to: now).flatMap { cal.date(bySetting: .second, value: 0, of: $0) } ?? now
    }
}

// MARK: - Subagents

/// The Project's Workers with their transcripts (`GET /orchestrators/:id/workers`).
struct SubagentsSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var orchestratorId: String
    @State private var selected: String?

    var body: some View {
        let workers = store.workers[orchestratorId] ?? []
        let o = store.orchestrator(orchestratorId)
        VStack(spacing: 0) {
            HStack {
                Text("Subagents").font(Theme.font(16, .semibold)).foregroundStyle(Theme.textStrong)
                Text(o?.name ?? "").font(Theme.font(13)).foregroundStyle(Theme.text)
                Spacer()
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
            }
            .padding(16)
            Rectangle().fill(Theme.line).frame(height: 1)
            HStack(spacing: 0) {
                ScrollView {
                    VStack(spacing: 2) {
                        ForEach(workers) { w in
                            Button { selected = w.paneId } label: {
                                HStack(spacing: 10) {
                                    workerMark(w.status)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(topic(w)).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                                        Text("\(w.kind) · \(w.status.rawValue)").font(Theme.font(11.5)).foregroundStyle(Theme.text)
                                    }
                                    Spacer()
                                }
                                .padding(8)
                            }
                            .buttonStyle(RowButtonStyle(selected: selected == w.paneId))
                        }
                        if workers.isEmpty {
                            Text(store.demo ? "No Workers" : "Loading Workers…").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).padding(12)
                        }
                    }
                    .padding(8)
                }
                .frame(width: 240)
                .background(Theme.canvas)
                Rectangle().fill(Theme.line).frame(width: 1)
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        if let w = workers.first(where: { $0.paneId == selected }) ?? workers.first {
                            HStack {
                                Text(topic(w)).font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                                Spacer()
                                Button("Open in herdr") { store.focus(paneId: w.paneId) }.buttonStyle(QuietButtonStyle())
                            }
                            if w.status == .blocked { PromptCard(paneId: w.paneId, agentName: topic(w)) }
                            if let messages = w.messages, !messages.isEmpty {
                                TranscriptView(messages: messages, orchestrator: o, working: w.status == .working, spacing: 16)
                            } else if let t = w.terminal {
                                TerminalBlock(text: t)
                            } else {
                                Text("No transcript yet.").font(Theme.font(13)).foregroundStyle(Theme.textFaint)
                            }
                        }
                    }
                    .padding(18)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .frame(width: 860, height: 580)
        .background(Theme.surface)
        .task {
            // Opened from a todo or a `shephrd://agent/<pane>` link: start on that Worker.
            if let s = store.subagentSelection { selected = s; store.subagentSelection = nil }
            await store.loadWorkers(orchestratorId: orchestratorId)
        }
    }

    private func topic(_ w: WorkerContent) -> String {
        store.orchestrator(orchestratorId)?.spawned.first { $0.paneId == w.paneId }?.topic
            ?? store.orchestrator(orchestratorId).flatMap { store.plan(for: $0) }?.allTodos.first { $0.paneId == w.paneId }?.title
            ?? w.paneId
    }

    @ViewBuilder private func workerMark(_ s: AgentStatus) -> some View {
        switch s {
        case .working: Spinner(size: 11)
        case .blocked: Circle().fill(Theme.warning).frame(width: 7, height: 7).frame(width: 11)
        default: Circle().fill(Theme.textFaint).frame(width: 7, height: 7).frame(width: 11)
        }
    }
}

// MARK: - Coverage

/// What herdr has that the app doesn't show: the server audit's `missing` and `notes`, the app's self-check
/// mismatches, and every payload that failed to decode.
struct CoverageSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Coverage").font(Theme.font(16, .semibold)).foregroundStyle(Theme.textStrong)
                Spacer()
                Button("Re-check") { Task { await store.loadAudit() } }.buttonStyle(QuietButtonStyle())
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
            }
            .padding(16)
            Rectangle().fill(Theme.line).frame(height: 1)
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    section("Server audit") {
                        if let a = store.audit {
                            countsRow("herdr", a.herdr.map { "\($0.workspaces ?? 0) workspaces · \($0.tabs ?? 0) tabs · \($0.agents ?? 0) agents" } ?? "–")
                            countsRow("shown", a.shown.map { "\($0.workspaces ?? 0) workspaces · \($0.orchestrators ?? 0) tabs · \($0.agents ?? 0) agents · \($0.workers ?? 0) workers" } ?? "–")
                            countsRow("checked", Fmt.ago(a.checkedAt))
                            if a.missing.isEmpty {
                                Text("No herdr agent is missing.").font(Theme.font(13)).foregroundStyle(Theme.ok)
                            }
                            ForEach(a.missing) { m in
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("\(m.paneId) · \(m.kind ?? "agent")").font(Theme.mono(12, .medium)).foregroundStyle(Theme.textStrong)
                                    Text([m.workspaceId, m.tabId].compactMap { $0 }.joined(separator: " / ") + (m.reason.map { " — \($0)" } ?? ""))
                                        .font(Theme.font(12.5)).foregroundStyle(Theme.warning)
                                }
                            }
                            ForEach(a.notes, id: \.self) { n in Text("• \(n)").font(Theme.font(12.5)).foregroundStyle(Theme.text) }
                        } else {
                            Text(store.auditProblem ?? "Not read yet").font(Theme.font(13)).foregroundStyle(Theme.textFaint)
                        }
                    }
                    section("This app (self-check after every state)") {
                        if let c = store.selfCheck {
                            countsRow("JSON", fmt(c.raw))
                            countsRow("decoded", fmt(c.decoded))
                            countsRow("shown", fmt(c.shown))
                            if c.mismatches.isEmpty {
                                Text("Everything decoded is shown.").font(Theme.font(13)).foregroundStyle(Theme.ok)
                            }
                            ForEach(c.mismatches, id: \.self) { m in Text("• \(m)").font(Theme.font(12.5)).foregroundStyle(Theme.warning) }
                        } else {
                            Text("No state yet").font(Theme.font(13)).foregroundStyle(Theme.textFaint)
                        }
                    }
                    section("Decode failures (\(store.decodeFailureCount))") {
                        if store.decodeFailures.isEmpty {
                            Text("None since launch.").font(Theme.font(13)).foregroundStyle(Theme.ok)
                        }
                        ForEach(Array(store.decodeFailures.enumerated().reversed()), id: \.offset) { _, f in
                            Text(f).font(Theme.mono(11)).foregroundStyle(Theme.warning).textSelection(.enabled)
                        }
                    }
                }
                .padding(18)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(width: 640, height: 520)
        .background(Theme.surface)
    }

    private func fmt(_ c: Counts) -> String {
        "\(c.workspaces) workspaces · \(c.orchestrators) tabs · \(c.agents) agents · \(c.workers) workers"
    }

    private func countsRow(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(label).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).frame(width: 64, alignment: .leading)
            Text(value).font(Theme.font(13)).foregroundStyle(Theme.textStrong)
        }
    }

    private func section<C: View>(_ title: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(Theme.font(13.5, .semibold)).foregroundStyle(Theme.textStrong)
            content()
        }
    }
}
