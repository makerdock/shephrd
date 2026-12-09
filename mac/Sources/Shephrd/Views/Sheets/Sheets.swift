import SwiftUI

// The ⌘K palette is in `CommandPalette.swift`.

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
        // Aqua redesign: the kit's hairline rows and controls instead of a grouped `Form`.
        VStack(alignment: .leading, spacing: 18) {
            SheetHeading(title: "Book time with an agent")
            VStack(spacing: 0) {
                Rectangle().fill(Theme.ink).frame(height: 1.5)
                SettingsRow(title: "Agent") {
                    SettingsMenuPicker("Agent", selection: $orchestratorId, options: agents.map { ($0.0, $0.1) })
                }
                SettingsRow(title: "Kind") {
                    SettingsSegmented("Kind", selection: $kind, options: [(MeetingKind.alignment, "Alignment"), (.run, "Run"), (.review, "Review")])
                }
                SettingsRow(title: "Title") {
                    TextField("Title", text: $title, prompt: Text(kind == .alignment ? "What to align on" : "Wave 4 sign-off")).frame(width: 280)
                }
                SettingsRow(title: "Time") {
                    DatePicker("Time", selection: $startsAt, displayedComponents: [.date, .hourAndMinute]).labelsHidden()
                }
                SettingsRow(title: "Duration", subtitle: "Minutes") {
                    SettingsSegmented("Duration in minutes", selection: $duration, options: [10, 15, 20, 30, 45, 60].map { ($0, "\($0)") })
                }
                SettingsRow(title: "Repeat") {
                    SettingsMenuPicker("Repeat", selection: $repeatRule, options: Self.repeats.map { ($0.0, $0.1) })
                }
            }
            VStack(alignment: .leading, spacing: 6) {
                Text(promptLabel).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong).contentTransition(.opacity)
                TextEditor(text: $prompt)
                    .font(Theme.font(13))
                    .foregroundStyle(Theme.textStrong)
                    .frame(height: 80)
                    .scrollContentBackground(.hidden)
                    .padding(6)
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
            }
            HStack(spacing: 6) {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("Book") { book(ws) }
                    .buttonStyle(.settingsPrimary)
                    .keyboardShortcut(.defaultAction)
                    .disabled(ws == nil || title.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(24)
        .frame(width: 520)
        .motion(Motion.quick, value: kind)
        .settingsSheet()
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
    @Namespace private var pill

    var body: some View {
        let workers = store.workers[orchestratorId] ?? []
        let o = store.orchestrator(orchestratorId)
        VStack(spacing: 0) {
            HStack {
                Text("Subagents").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                Text(o?.name ?? "").font(Theme.font(13)).foregroundStyle(Theme.text)
                Spacer()
                Button("Done") { dismiss() }.buttonStyle(.settingsPrimary).keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 20).padding(.vertical, 16)
            Rectangle().fill(Theme.line).frame(height: 1)
            HStack(spacing: 0) {
                ScrollView {
                    VStack(spacing: 2) {
                        ForEach(workers) { w in
                            // The shown Worker (the selected one, else the first) is the ink row.
                            let on = (selected ?? workers.first?.paneId) == w.paneId
                            Button { selected = w.paneId } label: {
                                HStack(spacing: 10) {
                                    workerMark(w.status, on: on)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(topic(w)).font(Theme.font(13, .medium)).foregroundStyle(on ? Theme.onInk : Theme.textStrong).lineLimit(1)
                                        Text("\(w.kind) · \(w.status.rawValue)").font(Theme.font(11.5)).foregroundStyle(on ? Theme.onInk.opacity(0.7) : Theme.text)
                                    }
                                    Spacer()
                                }
                                .padding(8)
                                .background {
                                    if on {
                                        RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).fill(Theme.ink)
                                            .matchedGeometryEffect(id: "selected", in: pill)
                                    }
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(on ? .isSelected : [])
                            .contextMenu { OpenInSideChatMenuItem(paneId: w.paneId) { dismiss() } }
                            .motionTransition(Motion.item)
                        }
                        if workers.isEmpty {
                            Text(store.demo ? "No Workers" : "Loading Workers…").font(Theme.font(12.5)).foregroundStyle(Theme.text).padding(12)
                        }
                    }
                    .padding(8)
                    .motion(Motion.quick, value: selected)
                    .motion(value: workers.map(\.paneId))
                }
                .frame(width: 240)
                .background(Theme.canvas)
                Rectangle().fill(Theme.line).frame(width: 1)
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        if let w = workers.first(where: { $0.paneId == selected }) ?? workers.first {
                            HStack(spacing: 6) {
                                Text(topic(w)).font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                                Spacer()
                                Button("Open in side chat") { dismiss(); store.openInSideChat(paneId: w.paneId) }
                                    .help("Chat with this Worker in the side panel, beside the page")
                                Button("Open in herdr") { store.focus(paneId: w.paneId) }
                            }
                            if w.status == .blocked { PromptCard(paneId: w.paneId, agentName: topic(w)) }
                            if let messages = w.messages, !messages.isEmpty {
                                TranscriptView(messages: messages, orchestrator: o, working: w.status == .working, spacing: 16)
                            } else if let t = w.terminal {
                                TerminalBlock(text: t)
                            } else {
                                Text("No transcript yet.").font(Theme.font(13)).foregroundStyle(Theme.text)
                            }
                        }
                    }
                    .padding(20)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    // The Worker's page swaps when another row is picked (the transcript itself is not animated).
                    .id(selected ?? workers.first?.paneId)
                    .motionTransition(Motion.pageSwap)
                }
                .motion(Motion.page, value: selected ?? workers.first?.paneId)
            }
        }
        .frame(width: 860, height: 580)
        .settingsSheet()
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

    /// A blocked Worker waits on you: the aqua dot. `on`: the row is the ink (selected) one.
    @ViewBuilder private func workerMark(_ s: AgentStatus, on: Bool = false) -> some View {
        switch s {
        case .working: Spinner(size: 11, color: on ? Theme.onInk : Theme.textStrong)
        case .blocked: Circle().fill(Theme.field).frame(width: 8, height: 8).frame(width: 11)
        default: Circle().fill(on ? Theme.onInk.opacity(0.5) : Theme.iconFaint).frame(width: 7, height: 7).frame(width: 11)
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
                Text("Coverage").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                Spacer()
                Button("Re-check") { Task { await store.loadAudit() } }
                Button("Done") { dismiss() }.buttonStyle(.settingsPrimary).keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 20).padding(.vertical, 16)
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
                .padding(20)
                .frame(maxWidth: .infinity, alignment: .leading)
                .motion(value: store.audit?.checkedAt)
                .motion(value: store.decodeFailureCount)
            }
        }
        .frame(width: 640, height: 520)
        .settingsSheet()
    }

    private func fmt(_ c: Counts) -> String {
        "\(c.workspaces) workspaces · \(c.orchestrators) tabs · \(c.agents) agents · \(c.workers) workers"
    }

    private func countsRow(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(label).font(Theme.font(12.5)).foregroundStyle(Theme.text).frame(width: 64, alignment: .leading)
            Text(value).font(Theme.mono(12)).foregroundStyle(Theme.textStrong)
        }
    }

    private func section<C: View>(_ title: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong).accessibilityAddTraits(.isHeader)
            Rectangle().fill(Theme.line).frame(height: 1)
            content()
        }
    }
}
