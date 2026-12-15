import Foundation

/// Fixture data for `--demo` / `SHEPHRD_DEMO=1`: the sample content of the Wonder design ("Herdr Dashboard",
/// artboard "Agent Chat Section"), so the UI can be built and screenshotted without the server.
/// Nothing here is used when the app talks to a real server.
@MainActor
enum DemoData {
    static let repo = "https://github.com/lumen/lumen-app"

    private static var now: Double { Date().timeIntervalSince1970 * 1000 }
    private static func ago(minutes: Double) -> Double { now - minutes * 60_000 }
    private static func today(_ h: Int, _ m: Int) -> Double {
        let d = Calendar.current.date(bySettingHour: h, minute: m, second: 0, of: Date())!
        return d.timeIntervalSince1970 * 1000
    }

    static func load(into store: AppStore) {
        store.state = FleetState(herdrConnected: true, herdrVersion: "demo", workspaces: workspaces(), updatedAt: now)
        store.selectedWorkspaceId = "wA"
        store.transcripts = transcripts()
        store.transcripts[Supervisor.paneId] = supervisorTranscript()
        store.workspaceAgents[Supervisor.id] = WorkspaceAgentState(workspaceId: Supervisor.id, sessionId: "demo-supervisor", status: .idle, approval: nil,
                                                                   queued: 0, error: nil, lastActivityAt: now - 60_000, harness: "claude")
        store.supervisorState = SupervisorState(turnsToday: 14, dayStartedAt: now - 6 * 3_600_000, unanswered: ["wA": 1], lastTurnAt: now - 60_000)
        store.meetings = meetings()
        store.alignments = Dictionary(uniqueKeysWithValues: alignments().map { ($0.id, $0) })
        store.prompts["wA:coinbase.lead"] = .ready(ParsedPrompt(
            question: "Backfill the 41,208 old rows, or only fix new writes?",
            options: [
                PromptOption(key: "1", label: "Backfill old rows", description: nil),
                PromptOption(key: "2", label: "New writes only", description: nil),
            ],
            freeText: true
        ))
        store.workers["wA:share"] = shareWorkers()
        store.workspaceAgents["wA"] = agentState()
        // The sidebar's Ideas section and an idea page (IdeaSnapshot.swift).
        IdeaFixtures.load(into: store)
        store.attention["wA"] = attentionItems()
        // `--demo --card-media <media.json>`: the PR card carries that `[AttentionMedia]` list (as `--render-card-media`
        // reads it), for checking the card's media live: the strip's scrolling, the viewer's arrows.
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "--card-media"), i + 1 < args.count,
           let data = FileManager.default.contents(atPath: args[i + 1]),
           let media = try? JSONDecoder().decode([AttentionMedia].self, from: data),
           let k = store.attention["wA"]?.firstIndex(where: { $0.kind == .pr && $0.pr != nil }) {
            store.attention["wA"]?[k].media = media
        }
        // Open on the PR card, the one shaped like the design reference.
        store.attentionCurrent["wA"] = "pr:Lumen-Inc/lumen-app#2477"
        store.requests["wA"] = requestRecords()
        store.prStatus = prStatus()
        store.demoCards = cards()
        store.demoPlaybook = playbook()
        // The Overview's standup cards and the Workspace tab's Standup popover (`--demo` never calls `GET /standups`).
        store.standups = Dictionary(StandupFixtures.standups().map { ($0.workspaceId, $0) }, uniquingKeysWith: { a, _ in a })
        // The Overview's Slack card: made-up items (no real Slack content); its menu's actions only update the card.
        store.slackSummary = SlackSummary.demo()
        store.actionItems = ActionItemsSummary.demo()
    }

    // MARK: Fleet

    private static func agent(_ pane: String, _ name: String, _ status: AgentStatus, kind: String = "claude") -> Agent {
        Agent(paneId: pane, tabId: nil, workspaceId: "wA", kind: kind, name: name, topic: name, status: status, cwd: "~/code/lumen-app",
              sessionId: nil, hasTranscript: true, lastActivityAt: ago(minutes: 2), handle: kind)
    }

    private static func orch(_ id: String, _ ws: String, _ name: String, _ status: AgentStatus, level: AgentLevel = .project,
                             spawned: [SpawnedAgent] = [], needsYou: Bool = false, plan: ProjectPlan? = nil,
                             lastActivity: Double = 2, verdictFact: String? = nil, branch: String? = nil) -> Orchestrator {
        var lead = agent("\(id).lead", name, status)
        lead.lastActivityAt = ago(minutes: lastActivity)
        return Orchestrator(
            id: id, workspaceId: ws, name: name, leadPaneId: "\(id).lead", agents: [lead], status: status,
            lastActivityAt: ago(minutes: lastActivity), spawnCount: nil, spawned: spawned, needsYou: needsYou,
            verdict: verdictFact.map { Verdict(checkId: nil, orchestratorId: id, verdict: .needsYou, confidence: 1, fact: $0, checkedAt: now) },
            level: level, plan: plan,
            session: branch.map { SessionInfo(herdrWorkspaceId: "w-\(id)", branch: $0, path: "~/code/lumen-app.worktrees/\($0)", requestId: "r-\(id)") }
        )
    }

    private static func worker(_ pane: String, _ topic: String, _ status: AgentStatus, kind: String = "claude") -> SpawnedAgent {
        SpawnedAgent(paneId: pane, workspaceId: "wA", kind: kind, role: "task", status: status, topic: topic)
    }

    private static func todo(_ id: String, _ title: String, _ status: TodoStatus, detail: String? = nil, tag: String? = nil,
                             assignee: String? = nil, pane: String? = nil, pr: Int? = nil, meta: String? = nil) -> Todo {
        Todo(id: id, title: title, detail: detail, status: status, tag: tag, assignee: assignee, paneId: pane, pr: pr, meta: meta)
    }

    private static func pr(_ n: Int, _ title: String, _ state: PRState, detail: String? = nil, add: Int? = nil, del: Int? = nil) -> PullRequest {
        PullRequest(number: n, title: title, url: "\(repo)/pull/\(n)", detail: detail, state: state, additions: add, deletions: del)
    }

    static func sharePlan() -> ProjectPlan {
        ProjectPlan(
            orchestratorId: "wA:share", workspaceId: "wA", title: "Share links staging", status: .running,
            branch: "fleet/share-links", prd: "CAP-212", prdUrl: "https://linear.app/lumen/issue/CAP-212",
            waves: [
                Wave(n: 1, summary: "Share token table, public preview route, OG image renderer", status: .merged, note: nil, todos: [
                    todo("t1", "Share token table", .merged, pr: 412), todo("t2", "Public preview route", .merged, pr: 413),
                    todo("t3", "OG image renderer", .merged, pr: 415),
                ]),
                Wave(n: 2, summary: "Share sheet on the feed card, deep link handoff", status: .merged, note: nil, todos: [
                    todo("t4", "Share sheet on the feed card", .merged, pr: 418), todo("t5", "Deep link handoff", .merged, pr: 419),
                ]),
                Wave(n: 3, summary: "", status: .running, note: nil, todos: [
                    todo("t6", "Fix share sheet under the Dynamic Island", .merged, tag: "Island fix", assignee: "Claude Code", pane: "wA:share.w1", pr: 423),
                    todo("t7", "Show scan details on the shared signal", .running, detail: "Running tests · 14 of 22 passing", tag: "Scan details",
                         assignee: "Claude Code", pane: "wA:share.w2", meta: "12m"),
                    todo("t8", "Review the wave 3 pull requests", .review, detail: "Reading #424 · 1 of 2 reviewed", tag: "PR review",
                         assignee: "Devin cloud", pane: "wA:share.w3", meta: "3m"),
                    todo("t9", "Smoke test share links on staging", .queued, detail: "Waits on Scan details", assignee: "Claude Code", meta: "Queued"),
                ]),
                Wave(n: 4, summary: "Starts when wave 3 merges", status: .queued, note: "Starts when wave 3 merges", todos: [
                    todo("t10", "Revoke and expire links after 30 days", .queued, assignee: "Devin cloud", meta: "Queued"),
                    todo("t11", "Track share and open events", .queued, assignee: "Devin cloud", meta: "Queued"),
                ]),
            ],
            pullRequests: [
                pr(424, "Show scan details on the shared signal", .review, detail: "Draft · 14 of 22 checks passing", add: 312, del: 48),
                pr(423, "Fix share sheet under the Dynamic Island", .approved, detail: "Merged 6m ago · 22 of 22 checks passed", add: 86, del: 21),
                pr(412, "Share token table", .merged, add: 402, del: 31), pr(413, "Public preview route", .merged, add: 288, del: 40),
                pr(415, "OG image renderer", .merged, add: 214, del: 52), pr(418, "Share sheet on the feed card", .merged, add: 190, del: 44),
                pr(419, "Deep link handoff", .merged, add: 110, del: 20),
            ],
            finalPr: nil, startedAt: ago(minutes: 41), updatedAt: now
        )
    }

    private static func simplePlan(_ id: String, _ title: String, status: PlanStatus, waves: [(WaveStatus, Int, Int)]) -> ProjectPlan {
        var n = 0
        let ws = waves.enumerated().map { i, w -> Wave in
            let todos = (0..<w.2).map { k -> Todo in
                n += 1
                return todo("t\(n)", "Todo \(n)", k < w.1 ? .merged : (w.0 == .running && k == w.1 ? .running : .queued))
            }
            return Wave(n: i + 1, summary: "Wave \(i + 1)", status: w.0, note: nil, todos: todos)
        }
        return ProjectPlan(orchestratorId: id, workspaceId: "wA", title: title, status: status, branch: nil, prd: nil, prdUrl: nil,
                           waves: ws, pullRequests: [], finalPr: nil, startedAt: ago(minutes: 90), updatedAt: now)
    }

    /// Completion times on merged todos and waves (what the server stamps), spaced `step` minutes apart ending `endAgo` minutes ago.
    private static func stamped(_ plan: ProjectPlan, endAgo: Double, step: Double = 7) -> ProjectPlan {
        var p = plan
        let merged = p.waves.flatMap(\.todos).filter { $0.status == .merged }.count
        var k = 0
        for wi in p.waves.indices {
            for ti in p.waves[wi].todos.indices where p.waves[wi].todos[ti].status == .merged {
                p.waves[wi].todos[ti].completedAt = ago(minutes: endAgo + Double(merged - 1 - k) * step)
                k += 1
            }
            if p.waves[wi].status == .merged { p.waves[wi].completedAt = p.waves[wi].todos.compactMap(\.completedAt).max() }
        }
        return p
    }

    /// The todo list's children counts, as the server builds them (`itemProgress`).
    private static func withItem(_ o: Orchestrator, completedAt: Double? = nil, archivedAt: Double? = nil) -> Orchestrator {
        var o = o
        o.completedAt = completedAt
        o.archivedAt = archivedAt
        if let plan = o.plan, plan.totalCount > 0 { o.progress = ItemProgress(done: plan.doneCount, total: plan.totalCount) }
        else if !o.spawned.isEmpty { o.progress = ItemProgress(done: o.spawned.filter { $0.status == .done }.count, total: o.spawned.count) }
        return o
    }

    /// Closed tabs as list items: one done yesterday (still in the list), two archived.
    private static func closedSessions() -> [ClosedSession] {
        func closed(_ id: String, _ name: String, branch: String?, closedAgo: Double, archivedAgo: Double?, auto: Bool, plan: ProjectPlan?) -> ClosedSession {
            let closedAt = ago(minutes: closedAgo)
            return ClosedSession(id: "cs_\(id)", workspaceId: "wA", name: name, orchestratorId: "wA:\(id)", agentKind: "claude", agentSessionId: nil,
                                 cwd: "~/code/lumen-app", branch: branch, isWorktree: branch != nil, worktreeKept: false, kept: [], requestId: nil,
                                 kind: "feature", prs: [], reason: auto ? "PR merged to main" : "Closed by you", auto: auto, closedAt: closedAt,
                                 completedAt: closedAt, archivedAt: archivedAgo.map { ago(minutes: $0) },
                                 progress: plan.map { ItemProgress(done: $0.doneCount, total: $0.totalCount) }, plan: plan)
        }
        let walletPlan = stamped(simplePlan("wA:wallet", "Wallet connect retry", status: .done, waves: [(.merged, 3, 3)]), endAgo: 26 * 60)
        return [
            closed("wallet", "Wallet connect retry", branch: "fix/wallet-connect-retry", closedAgo: 26 * 60, archivedAgo: nil, auto: true, plan: walletPlan),
            closed("onboard", "Onboarding copy pass", branch: "feat/onboarding-copy", closedAgo: 3 * 24 * 60, archivedAgo: 2 * 24 * 60, auto: true, plan: nil),
            closed("pricing", "Pricing page A/B", branch: "feat/pricing-ab", closedAgo: 9 * 24 * 60, archivedAgo: 40, auto: false, plan: nil),
        ]
    }

    private static func workspaces() -> [Workspace] {
        var levantoPlan = stamped(simplePlan("wA:levanto", "Levanto gate verdicts", status: .done, waves: [(.merged, 2, 2), (.merged, 2, 2)]), endAgo: 35)
        levantoPlan.completedAt = ago(minutes: 35)
        levantoPlan.finalPr = PullRequest(number: 401, title: "Levanto gate verdicts", url: "\(repo)/pull/401", detail: nil, state: .merged, additions: nil, deletions: nil)
        let lumen = Workspace(
            id: "wA", name: "lumen-app", root: "~/code/lumen-app",
            orchestrators: ([
                orch("wA:share", "wA", "Share links staging", .working,
                     spawned: [worker("wA:share.w2", "Show scan details on the shared signal", .working),
                               worker("wA:share.w3", "Review the wave 3 pull requests", .idle, kind: "devin")],
                     plan: stamped(sharePlan(), endAgo: 6), branch: "fleet/share-links"),
                orch("wA:coinbase", "wA", "Coinbase schema fix", .blocked, needsYou: true,
                     plan: simplePlan("wA:coinbase", "Coinbase schema fix", status: .running, waves: [(.running, 1, 3)]),
                     lastActivity: 18, verdictFact: "backfill question"),
                orch("wA:feed", "wA", "Feed ranking v2", .working,
                     spawned: [worker("wA:feed.w1", "Rank by freshness", .working)],
                     plan: stamped(simplePlan("wA:feed", "Feed ranking v2", status: .running, waves: [(.merged, 6, 6), (.running, 3, 5), (.queued, 0, 3)]), endAgo: 12, step: 11),
                     branch: "fleet/feed-ranking-v2"),
                orch("wA:levanto", "wA", "Levanto gate verdicts", .done, plan: levantoPlan),
                orch("wA:candle", "wA", "Candle chart polish", .idle,
                     plan: ProjectPlan(orchestratorId: "wA:candle", workspaceId: "wA", title: "Candle chart polish", status: .draft,
                                       branch: nil, prd: nil, prdUrl: nil, waves: [], pullRequests: [], finalPr: nil, startedAt: nil, updatedAt: now)),
            ] as [Orchestrator]).map { o in
                // Levanto finished 35 minutes ago and is still in the list, checked, until archived.
                o.id == "wA:levanto" ? withItem(o, completedAt: ago(minutes: 35)) : withItem(o)
            },
            workspaceAgentId: nil, workspaceAgent: agentState(), closedSessions: closedSessions(), agentSessions: WorkspaceSessionsSnapshot.mixed(), scheduled: scheduled(), profile: nil
        )
        let contracts = Workspace(id: "wB", name: "lumen-contracts", root: nil, orchestrators: [
            orch("wB:vault", "wB", "Vault upgrade", .working),
            orch("wB:audit", "wB", "Audit fixes", .working),
        ], workspaceAgentId: nil, profile: nil)
        let levanto = Workspace(id: "wC", name: "levanto-sage", root: nil, orchestrators: [
            orch("wC:gate", "wC", "Gate rules", .idle),
        ], workspaceAgentId: nil, profile: nil)
        let simfleet = Workspace(id: "wD", name: "simfleet", root: nil, orchestrators: [
            orch("wD:slim", "wD", "Slim boot", .idle), orch("wD:lanes", "wD", "Metro lanes", .idle), orch("wD:cache", "wD", "Build cache", .idle),
        ], workspaceAgentId: nil, profile: nil)
        return [lumen, contracts, levanto, simfleet]
    }

    // MARK: Automations: reminders and routines

    /// The lumen Workspace's Automations section: the built-in health check, one user reminder, one routine.
    static func scheduled() -> ScheduledItems {
        let hour = 3_600_000.0
        let health = Reminder(
            id: "rm-health0a", workspaceId: "wA", orchestratorId: nil, title: "Session health check",
            task: "Check every active Session and report what changed.", when: "every 2h",
            schedule: .every(everyMs: 2 * hour), timezone: TimeZone.current.identifier, builtin: .health,
            enabled: true, status: .active, nextAt: now + 0.75 * hour, lastAt: ago(minutes: 75), runs: 14,
            lastResult: "3 moving · 1 stuck · 1 waiting on you", createdAt: ago(minutes: 60 * 48), createdBy: "shephrd")
        let followUp = Reminder(
            id: "rm-coinb01", workspaceId: "wA", orchestratorId: "wA:coinbase", title: "Coinbase backfill",
            task: "Ask whether the backfill question got an answer; nudge the user if not.", when: "tomorrow 9am",
            schedule: .once(at: today(9, 0) + 24 * hour), timezone: TimeZone.current.identifier, builtin: nil,
            enabled: true, status: .active, nextAt: today(9, 0) + 24 * hour, lastAt: nil, runs: 0,
            lastResult: nil, createdAt: ago(minutes: 40), createdBy: "user")
        let merged = Routine(
            id: "rt-share03", workspaceId: "wA", orchestratorId: "wA:share", title: "Share links wave 3 PR merged",
            check: .prMerged(prUrl: "\(repo)/pull/412"), everyMs: 10 * 60_000, expiresAt: now + 24 * hour,
            status: .active, nextAt: now + 6 * 60_000, createdAt: ago(minutes: 50), createdBy: "wA:share", checks: 5,
            last: Routine.LastCheck(at: ago(minutes: 4), answer: false, why: "PR #412 is still open", fingerprint: nil))
        var health2 = health
        health2.lastRun = SchedulerLogFixtures.run(5, itemId: health.id, status: .ok, minutesAgo: 75, durationMs: 1400, text: "3 moving · 1 stuck · 1 waiting on you")
        var merged2 = merged
        merged2.lastRun = SchedulerLogFixtures.run(9, .routine, itemId: merged.id, status: .ok, minutesAgo: 4, durationMs: 6200, text: "False: PR #412 is still open, checks pending")
        var fired = followUp
        fired.id = "rm-fired01"
        fired.title = "Ping the team about the release notes"
        fired.status = .done
        fired.nextAt = nil
        fired.lastAt = ago(minutes: 95)
        fired.runs = 1
        fired.lastRun = SchedulerLogFixtures.run(2, itemId: fired.id, status: .ok, minutesAgo: 95, durationMs: 800, text: "Delivered to the Workspace agent: Ping the team about the release notes")
        return ScheduledItems(reminders: [health2, followUp], routines: [merged2], finishedReminders: [fired])
    }

    // MARK: Workspace agent, Needs you, ledger

    private static func shephrdTool(_ tool: String, _ input: [String: String]) -> ToolCall {
        let json = (try? JSONSerialization.data(withJSONObject: input)).flatMap { String(data: $0, encoding: .utf8) }
        return ToolCall(name: "mcp__shephrd__\(tool)", hint: "", id: nil, state: .ok, detail: .mcp(server: "shephrd", tool: tool, input: json))
    }

    static func agentState() -> WorkspaceAgentState {
        WorkspaceAgentState(workspaceId: "wA", sessionId: "demo", status: .working, approval: nil, queued: 1, error: nil, lastActivityAt: now,
                            queue: [QueuedInput(id: "q1", kind: .report, text: "Session \"Share links staging\" finished its turn.", at: now)])
    }

    static func attentionItems() -> [AttentionItem] {
        [
            AttentionItem(id: "approval:ap1", workspaceId: "wA", kind: .approval, title: "Close “Candle chart polish” anyway?",
                          summary: "2 things could be lost: uncommitted changes in 3 files, and its branch isn't pushed.", at: ago(minutes: 4),
                          orchestratorId: "wA:candle", paneId: nil, requestId: nil, pr: nil,
                          options: [PromptOption(key: "close", label: "Close anyway", description: "Removes the worktree, including uncommitted changes."),
                                    PromptOption(key: "keep", label: "Keep it open", description: nil)],
                          actions: ["answer", "dismiss"]),
            AttentionItem(id: "blocked:wA:coinbase.lead", workspaceId: "wA", kind: .blocked,
                          title: "Coinbase schema fix: Backfill the 41,208 old rows, or only fix new writes?",
                          summary: "The schema fix is in. It is waiting on this before it runs the migration.", at: ago(minutes: 18),
                          orchestratorId: "wA:coinbase", paneId: "wA:coinbase.lead", requestId: nil, pr: nil,
                          options: [PromptOption(key: "1", label: "Backfill old rows", description: "Rewrites the 41,208 rows in one migration."),
                                    PromptOption(key: "2", label: "New writes only", description: nil)],
                          actions: ["answer", "open", "dismiss"]),
            AttentionItem(id: "pr:Lumen-Inc/lumen-app#2477", workspaceId: "wA", kind: .pr,
                          title: "fix(mobile): calm Identity layout while keyboard is open",
                          summary: "The Identity screen no longer jumps when the keyboard opens: the avatar and name stay put and only the form scrolls. Checks pass; it's ready to merge.",
                          at: ago(minutes: 2 * 24 * 60), orchestratorId: "wA:feed", paneId: nil, requestId: "r2",
                          pr: AttentionPr(url: "https://github.com/Lumen-Inc/lumen-app/pull/2477", number: 2477, repo: "Lumen-Inc/lumen-app",
                                          title: "fix(mobile): calm Identity layout while keyboard is open", additions: 104, deletions: 18,
                                          author: "Utkarshbhimte", state: "open", checks: "passing", reviewDecision: nil, mergeable: true),
                          options: [], actions: ["merge", "open", "dismiss"]),
            AttentionItem(id: "done:wA:levanto", workspaceId: "wA", kind: .done, title: "Levanto gate verdicts is done",
                          summary: "All 4 todos merged and the final PR is in main. Close the session when you've looked.", at: ago(minutes: 50),
                          orchestratorId: "wA:levanto", paneId: nil, requestId: "r1", pr: nil, options: [], actions: ["open", "close", "dismiss"]),
        ]
    }

    static func requestRecords() -> [RequestRecord] {
        [
            RequestRecord(id: "r3", workspaceId: "wA", text: "Price alerts on signals, same shape as share links", prompt: nil, status: .inProgress,
                          sessions: [], prs: [], createdAt: ago(minutes: 7), updatedAt: ago(minutes: 7)),
            RequestRecord(id: "r2", workspaceId: "wA", text: "Calm the Identity screen while the keyboard is open", prompt: nil, status: .review,
                          sessions: [RequestSession(orchestratorId: "wA:feed", paneId: "wA:feed.lead", label: "Feed ranking v2")],
                          prs: [RequestPR(url: "https://github.com/Lumen-Inc/lumen-app/pull/2477", number: 2477, title: "calm Identity layout")],
                          createdAt: ago(minutes: 3000), updatedAt: ago(minutes: 2)),
            RequestRecord(id: "r1", workspaceId: "wA", text: "Levanto gate verdicts", prompt: nil, status: .done,
                          sessions: [RequestSession(orchestratorId: "wA:levanto", paneId: "wA:levanto.lead", label: "Levanto gate verdicts")],
                          prs: [RequestPR(url: "\(repo)/pull/401", number: 401, title: nil)], createdAt: ago(minutes: 600), updatedAt: ago(minutes: 50)),
        ]
    }

    // MARK: Chat

    private static func msg(_ id: String, _ role: ChatRole, _ text: String, _ minutesAgo: Double, prUrl: String? = nil, tools: [ToolCall]? = nil) -> ChatMessage {
        ChatMessage(id: id, role: role, text: text, ts: ago(minutes: minutesAgo), tools: tools, prUrl: prUrl)
    }

    /// The Supervisor's chat (Overview → Supervisor): it looks across the Workspaces, opens a repo as a new one and
    /// instructs a Workspace agent.
    private static func supervisorTranscript() -> [ChatMessage] {
        [
            msg("s0", .user, "What's in flight across everything?", 12),
            msg("s0t", .tool, "", 11.8, tools: [shephrdTool("list_workspaces", [:]), shephrdTool("list_sessions", [:])]),
            msg("s1", .assistant, "3 Workspaces have live work. **lumen-app** has 6 agents on 3 projects; the Coinbase schema fix is waiting on you (backfill the 41,208 old rows, or only new writes). **docs-site** and **billing-service** are quiet.", 11),
            msg("s2", .user, "Open makerdock/shephrd-site as a Workspace and have its agent audit the landing page copy.", 6),
            msg("s3", .tool, "", 5.5, tools: [ToolCall(name: "Bash", hint: "git clone makerdock/shephrd-site"), shephrdTool("open_workspace", ["path": "~/code/shephrd-site"]),
                                                shephrdTool("instruct_workspace_agent", ["workspace": "shephrd-site", "text": "Audit the landing page copy and list what to tighten."])]),
            msg("s4", .assistant, "Cloned and opened **shephrd-site** as a Workspace, and asked its agent to audit the landing page copy. I'll tell you when it answers.", 5),
        ]
    }

    private static func transcripts() -> [String: [ChatMessage]] {
        [
            "agent:wA": [
                msg("w0", .user, "What's in flight?", 14),
                msg("w0t", .tool, "", 13.8, tools: [shephrdTool("list_sessions", [:])]),
                msg("w1", .assistant, "6 agents are running across 3 projects. Coinbase schema fix is waiting on you: its agent needs to know whether to backfill the 41,208 old rows or only fix new writes.", 12),
                msg("w2", .user, "Start a project for price alerts on signals. Same shape as share links.", 9),
                msg("w3", .tool, "", 8.5, tools: [ToolCall(name: "Read", hint: "docs/prd/share-links.md"), ToolCall(name: "Bash", hint: "linear issue create"), ToolCall(name: "Write", hint: "docs/prd/price-alerts.md")]),
                msg("w4", .assistant, "I wrote the PRD and sliced it into 9 todos over 3 waves. Starting it opens a new tab with its own agent.", 8),
                msg("w5", .user, "Go ahead, and ask share links to add a revoke button.", 7),
                msg("w5t", .tool, "", 6.9, tools: [
                    shephrdTool("spawn_session", ["title": "Price alerts for signals", "request": "Price alerts on signals, same shape as share links", "prompt": "Implement CAP-219 wave by wave."]),
                    shephrdTool("send_to_session", ["session": "wA:share", "prompt": "Add a revoke button to the share sheet (wave 4)."]),
                ]),
                msg("w6", .assistant, "Started **Price alerts for signals** in its own worktree, and asked Share links staging to add the revoke button to wave 4.", 6.8),
                msg("w7", .user, "[report] Session \"Share links staging\" (wA:share, fleet/share-links) finished its turn. Its last message: Wave 3 merged; revoke button queued for wave 4.", 3),
                msg("w8", .user, "[report] Session \"Feed ranking v2\" (wA:feed, fleet/feed-ranking-v2) opened PR #2477.", 2),
                msg("w9", .user, "[reminder] Coinbase backfill: Ask whether the backfill question got an answer; nudge the user if not. (about \"Coinbase schema fix\" [wA:coinbase])", 1.5),
                msg("w10", .user, "[reminder] Session health check: 1 stuck · 1 waiting on you · 1 done\n- Feed ranking v2 is stuck: the same failing test for 40 minutes.\n- Coinbase schema fix is still waiting on you: backfill or only new writes?\n- Levanto gate verdicts is done: final PR merged.", 1),
                // Chips: a parenthesised Session id, PR numbers (one with a thousands separator), and code that stays code.
                msg("w11", .assistant, "I sent those changes to the Feed ranking session (Feed ranking v2): it opened PR #2,477 and it's green. The Island fix from [Share links staging] landed as #423; **#424** is next. Text in code stays text: `gh pr view #424`, and `#fff` is a colour.", 1.5,
                    prUrl: "https://github.com/Lumen-Inc/lumen-app/pull/2477"),
                msg("w12", .assistant, "Merged: (PR #423) is in main.", 1, prUrl: "\(repo)/pull/423"),
            ] + RichDemo.messages(at: ago(minutes: 1)),
            // A closed Session's transcript (todo list → Wallet connect retry), read-only in `ClosedSessionView`.
            AppStore.closedPane("cs_wallet"): [
                msg("c1", .user, "Wallet connect drops on the second retry. Fix it and add a test.", 26 * 60 + 50),
                msg("c2", .assistant, "Found it: the retry reused the closed WebSocket. It now opens a fresh one each attempt, with a test for three retries in a row.", 26 * 60 + 30),
                msg("c3", .assistant, "Opened the PR. CI is green and it merged to main, so this Session closed itself.", 26 * 60 + 5),
            ],
            "wA:share.lead": [
                msg("s1", .assistant, "Wave 3 is running. Island fix merged as **#423**, Scan details is at 14 of 22 checks, and Devin is reading #424.", 9, prUrl: "\(repo)/pull/423"),
                msg("s2", .user, "Can the smoke test run on staging before wave 4 starts?", 6),
                msg("s3", .tool, "", 5.5, tools: [ToolCall(name: "Read", hint: "plan.json"), ToolCall(name: "report_plan", hint: "wave 3")]),
                msg("s4", .assistant, "Yes. I moved it ahead of wave 4: it runs on staging once Scan details merges, and wave 4 waits for it to pass. That adds about 10 minutes.", 5),
            ],
            "wA:coinbase.lead": [
                msg("c1", .assistant, "The schema fix is in. Before I run the migration: do you want me to backfill the 41,208 old rows, or only fix new writes?", 18),
            ],
        ]
    }

    /// Live PR status as `GET /prs` returns it: one open and green (Merge shows), one merged.
    private static func prStatus() -> [String: AttentionPr] {
        let open = AttentionPr(url: "https://github.com/Lumen-Inc/lumen-app/pull/2477", number: 2477, repo: "Lumen-Inc/lumen-app",
                               title: "fix(mobile): calm Identity layout while keyboard is open", additions: 104, deletions: 18,
                               author: "Utkarshbhimte", state: "open", checks: "passing", reviewDecision: "APPROVED", mergeable: true,
                               base: "main", head: "fleet/feed-ranking-v2", checkCounts: .init(passing: 9, failing: 0, pending: 0),
                               updatedAt: ago(minutes: 4))
        let merged = AttentionPr(url: "\(repo)/pull/423", number: 423, repo: "lumen/lumen-app",
                                 title: "Fix share sheet under the Dynamic Island", additions: 86, deletions: 21,
                                 author: "Utkarshbhimte", state: "merged", checks: "passing", reviewDecision: "APPROVED", mergeable: nil,
                                 base: "main", head: "fleet/share-links-island", checkCounts: .init(passing: 22, failing: 0, pending: 0),
                                 updatedAt: ago(minutes: 6))
        return [open.url: open, merged.url: merged]
    }

    private static func cards() -> [String: [ChatCard]] {
        [
            "w1": [.waiting(orchestratorId: "wA:coinbase")],
            "w4": [.prd(title: "Price alerts for signals", id: "CAP-219", summary: "9 todos in 3 waves", branch: "fleet/price-alerts",
                        url: "https://linear.app/lumen/issue/CAP-219",
                        prompt: "Run the plan in CAP-219 (Price alerts for signals) on fleet/price-alerts, wave by wave.")],
            "s4": [.todo(title: "Smoke test share links on staging", note: "Blocks wave 4")],
        ]
    }

    private static func shareWorkers() -> [WorkerContent] {
        [
            WorkerContent(paneId: "wA:share.w2", kind: "claude", status: .working, messages: [
                msg("x1", .user, "Implement CAP-224: show scan details on the shared signal.", 30),
                msg("x2", .tool, "", 29, tools: [ToolCall(name: "Read", hint: "app/signal/[id].tsx"), ToolCall(name: "Edit", hint: "components/ScanDetails.tsx")]),
                msg("x3", .assistant, "Scan details render on the shared page. Running the test suite now: 14 of 22 passing, fixing the snapshot diffs.", 3),
            ], terminal: nil),
            WorkerContent(paneId: "wA:share.w3", kind: "devin", status: .idle, messages: nil,
                          terminal: "devin> reading PR #424\n  ✓ 1 of 2 reviewed\n  … waiting on checks"),
        ]
    }

    // MARK: Calendar and alignment

    private static func meetings() -> [Meeting] {
        [
            Meeting(id: "m1", workspaceId: "wA", orchestratorId: nil, kind: .alignment, title: "Price alerts scope", subtitle: "Workspace agent",
                    startsAt: today(10, 30), durationMin: 20, prompt: "Scope price alerts on signals", recurrence: nil, status: .live, chips: [], createdAt: nil),
            Meeting(id: "m2", workspaceId: "wA", orchestratorId: "wA:coinbase", kind: .alignment, title: "Backfill old rows?", subtitle: "Coinbase · 10 min",
                    startsAt: today(11, 15), durationMin: 10, prompt: nil, recurrence: nil, status: .scheduled, chips: [], createdAt: nil),
            Meeting(id: "m3", workspaceId: "wA", orchestratorId: "wA:share", kind: .review, title: "Wave 4 sign-off", subtitle: "Share links · 15 min",
                    startsAt: today(14, 0), durationMin: 15, prompt: nil, recurrence: nil, status: .scheduled, chips: [], createdAt: nil),
            Meeting(id: "m4", workspaceId: "wA", orchestratorId: "wA:candle", kind: .alignment, title: "Candle chart polish", subtitle: "Needs a plan · 30 min",
                    startsAt: today(16, 30), durationMin: 30, prompt: nil, recurrence: nil, status: .scheduled, chips: ["PRD", "Plan", "Todos"], createdAt: nil),
        ]
    }

    private static func q(_ id: String, _ text: String, _ answer: String? = nil, options: [String] = []) -> AlignmentQuestion {
        AlignmentQuestion(id: id, text: text, options: options, answer: answer, answeredAt: answer == nil ? nil : ago(minutes: 3))
    }

    private static func alignments() -> [Alignment] {
        // Demo-only: the later questions are listed up front so "Alignment so far" matches the design.
        // A real server only sends questions the agent has asked.
        [
            Alignment(id: "a1", workspaceId: "wA", orchestratorId: "agent:wA", paneId: "agent:wA", topic: "Price alerts scope", meetingId: "m1", expected: 6,
                      questions: [
                        q("q1", "Who gets alerts?", "Anyone following the signal"),
                        q("q2", "What triggers an alert?", "Price crosses a level the user sets"),
                        q("q3", "If a signal crosses its alert price twice in an hour, do we notify again or stay quiet?", options: ["Every time", "Once an hour", "Once a day"]),
                        q("q4", "Push, in-app or email?"), q("q5", "Free for everyone, or a paid feature?"), q("q6", "What stays out of scope?"),
                      ],
                      outcome: "Answers go into the CAP-219 PRD when you end the call. Nothing starts until you approve it.",
                      status: .live, startedAt: ago(minutes: 6.2), endedAt: nil),
            Alignment(id: "a2", workspaceId: "wA", orchestratorId: "wA:coinbase", paneId: "wA:coinbase.lead", topic: "Backfill old rows?", meetingId: "m2", expected: 4,
                      questions: [q("b1", "Which table?", "signals_v2"), q("b2", "Backfill the 41,208 old rows, or only fix new writes?", options: ["Backfill old rows", "New writes only"])],
                      outcome: nil, status: .paused, startedAt: ago(minutes: 20), endedAt: nil),
            Alignment(id: "a3", workspaceId: "wA", orchestratorId: "wA:share", paneId: "wA:share.lead", topic: "Revoke and expiry", meetingId: nil, expected: 4,
                      questions: [
                        q("r1", "Expiry: fixed at 30 days for every link?", "Fixed at 30 days for every link"),
                        q("r2", "What should someone see when they open a revoked link?", options: ["Expired page", "Plain 404", "Redirect to app"]),
                        q("r3", "Track opens per link or per signal?"), q("r4", "Ship wave 4 behind a feature flag?"),
                      ],
                      outcome: "Answers go into wave 4's todos.", status: .live, startedAt: ago(minutes: 2.7), endedAt: nil),
            Alignment(id: "a4", workspaceId: "wA", orchestratorId: "wA:share", paneId: "wA:share.lead", topic: "Wave 4 sign-off", meetingId: "m3", expected: 3,
                      questions: [], outcome: nil, status: .done, startedAt: ago(minutes: 60), endedAt: ago(minutes: 59)),
        ]
    }

    // MARK: Demo actions

    static func reply(to text: String, in pane: String, store: AppStore) {
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            if var p = store.pending[pane], !p.isEmpty {
                let sent = p.removeFirst()
                store.pending[pane] = p
                store.merge([sent], into: pane)
            }
            store.merge([ChatMessage(id: UUID().uuidString, role: .assistant, text: "On it. (Demo mode: nothing was sent to an agent.)",
                                     ts: Date().timeIntervalSince1970 * 1000)], into: pane)
        }
    }

    static func startAlignment(orchestratorId: String, topic: String, store: AppStore) {
        let id = UUID().uuidString
        let ws = store.workspace(of: orchestratorId)?.id ?? "wA"
        store.alignments[id] = Alignment(id: id, workspaceId: ws, orchestratorId: orchestratorId, paneId: nil, topic: topic, meetingId: nil,
                                         expected: 3, questions: [], outcome: "Demo: answers stay on this Mac.", status: .live,
                                         startedAt: Date().timeIntervalSince1970 * 1000, endedAt: nil)
        store.voice?.alignmentId = id
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            guard var a = store.alignments[id] else { return }
            a.questions = [q("d1", "What's the one outcome this has to get right?", options: ["Speed", "Correctness", "Polish"])]
            store.alignments[id] = a
        }
    }
}

/// An inline card under a chat message. The wire format has no such thing yet (see the report in
/// docs/overview/STRUCTURE_MAC.md): live chats derive `waiting` cards from Orchestrators that need you and PR chips from
/// `ChatMessage.prUrl`; `prd` and `todo` cards only appear in demo mode.
enum ChatCard: Hashable {
    case waiting(orchestratorId: String)
    case prd(title: String, id: String, summary: String, branch: String, url: String?, prompt: String)
    case todo(title: String, note: String)
}

// MARK: - Playbook (demo)

/// `--demo` playbook: the global file, per-Workspace overrides and the shared history, edited the way the server's
/// `server/src/playbook/store.ts` does it (replace, reset, undo with the same staleness rule), so the sheet can be
/// clicked through without a server.
struct DemoPlaybook {
    var defaultText: String
    var global: String
    var overrides: [String: String]
    /// Newest first, like `PlaybookView.history`.
    var history: [PlaybookChange]

    /// Global, then the override under the server's fixed heading (`layerPlaybook`).
    static func layer(global: String, override: String?) -> String {
        let g = global.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let o = override?.trimmingCharacters(in: .whitespacesAndNewlines), !o.isEmpty else { return g }
        return "\(g)\n\n## This workspace (overrides the global playbook where they conflict)\n\n\(o)"
    }

    func view(_ workspaceId: String?) -> PlaybookView {
        let override = workspaceId.flatMap { overrides[$0] }
        let mine = history.filter { $0.scope == .global || ($0.workspaceId != nil && $0.workspaceId == workspaceId) }
        return PlaybookView(workspaceId: workspaceId, global: global, workspace: override,
                            effective: Self.layer(global: global, override: override), defaultText: defaultText,
                            history: Array(mine.prefix(50)))
    }

    private func current(_ scope: PlaybookScope, _ workspaceId: String?) -> String? {
        scope == .global ? global : workspaceId.flatMap { overrides[$0] }
    }

    private mutating func write(_ scope: PlaybookScope, _ workspaceId: String?, _ text: String?) {
        if scope == .global { global = text ?? defaultText } else if let id = workspaceId { overrides[id] = text }
    }

    /// `replace` and `reset` (the ops the app sends). Nothing is recorded when the text doesn't change.
    mutating func edit(_ e: PlaybookEdit) {
        let before = current(e.scope, e.workspaceId)
        let after: String?
        switch e.op {
        case .replace: after = e.text ?? ""
        case .reset: after = e.scope == .global ? defaultText : nil
        default: return
        }
        guard after != before else { return }
        write(e.scope, e.workspaceId, after)
        history.insert(PlaybookChange(id: "demo-\(UUID().uuidString.prefix(8))", at: Date().timeIntervalSince1970 * 1000, scope: e.scope,
                                      workspaceId: e.scope == .global ? nil : e.workspaceId, op: e.op, section: nil, rule: nil,
                                      reason: e.reason, by: e.by ?? .user, before: before, after: after, undoneBy: nil), at: 0)
    }

    /// Reverts one change, or returns why it can't (the server's 409 wording).
    mutating func undo(_ changeId: String) -> String? {
        guard let i = history.firstIndex(where: { $0.id == changeId }) else { return "No playbook change \(changeId)." }
        let target = history[i]
        if let by = target.undoneBy { return "Change \(changeId) was already undone by \(by)." }
        guard current(target.scope, target.workspaceId) == target.after else {
            let later = history[..<i].filter { $0.scope == target.scope && $0.workspaceId == target.workspaceId && $0.undoneBy == nil }
            let where_ = target.scope == .global ? "the global playbook" : "the \(target.workspaceId ?? "") override"
            let why = later.isEmpty ? "\(where_) was edited by hand since"
                : "\(where_) was changed again since (\(later.reversed().map { "\($0.id) \($0.op.rawValue)" }.joined(separator: ", "))); undo those first"
            return "Can't undo \(changeId): \(why)."
        }
        write(target.scope, target.workspaceId, target.before)
        let undo = PlaybookChange(id: "demo-\(UUID().uuidString.prefix(8))", at: Date().timeIntervalSince1970 * 1000, scope: target.scope,
                                  workspaceId: target.workspaceId, op: .undo, section: target.section, rule: target.rule,
                                  reason: "Undo \(changeId) (\(target.op.rawValue): \(target.reason))", by: .user, before: target.after, after: target.before, undoneBy: nil)
        history[i].undoneBy = undo.id
        history.insert(undo, at: 0)
        return nil
    }
}

extension DemoData {
    /// A shortened copy of the server's `DEFAULT_PLAYBOOK`.
    static let playbookDefault = """
    # Workspace agent playbook

    How the Workspace agent manages this workspace. Edit freely: changes apply on the agent's next turn. The hard safety
    rules (never touch main, merges/deploys/repo creation are the user's call) live in Shephrd itself and can't be changed here.

    ## User rules
    - Done or delivered work never needs the user: close it automatically, and keep it out of "Needs you".
    - When warning that something could be lost, name exactly what, where, and whether closing actually deletes it.
    - Every new ask gets classified as a feature or a bug and gets its own Session (a new herdr tab running Claude Code).
    - Big multi-part features: break them into tasks and give each task its own worker agent (fleet-dispatch). Don't build them in one pane.
    - Updates are short and plain, and only report changes. Don't re-send the same blocker over and over.

    ## Ship it or drop it
    - Every piece of work ends one of two ways: committed, PR'd, merged and live — or removed. Nothing gets parked.
    - Uncommitted or unpushed work in an idle Session → `send_to_session`: commit, push, open the PR (or update it).
    - PR open, checks green, mergeable, not draft → tell the user it's ready to merge; `merge_pr` once they say go.

    ## Reports and updates
    - 1–3 short lines, plain words, like texting a smart friend. No headers or tables; bullets only for several separate things.
    - Say what happened and what it means, not the mechanics. Lead with anything that needs the user.

    ## Style
    - Short and plain first, detail only if asked. Ask only when a request is genuinely ambiguous; otherwise pick a sensible default and say so.

    """

    /// The demo history: the agent rewrote a section yesterday and added a rule today; you created lumen-app's
    /// override, the agent removed one of its rules and you undid that.
    static func playbook() -> DemoPlaybook {
        let now = Date().timeIntervalSince1970 * 1000
        let min = 60_000.0
        let g0 = playbookDefault
        let g1 = g0.replacingOccurrences(
            of: "- 1–3 short lines, plain words, like texting a smart friend. No headers or tables; bullets only for several separate things.",
            with: "- One or two short lines, plain words. No headers or tables; bullets only for several separate things.\n- Put PR links first when there are any.")
        let rule = "Batch overnight updates into one morning message."
        let g2 = g1.replacingOccurrences(
            of: "- Updates are short and plain, and only report changes. Don't re-send the same blocker over and over.",
            with: "- Updates are short and plain, and only report changes. Don't re-send the same blocker over and over.\n- \(rule)")
        let migrations = "Ask before running anything in `supabase/migrations`."
        let o1 = """
        ## Ship it or drop it
        - This repo deploys from `staging`: point PRs at staging, never straight at main.
        - \(migrations)

        ## Reports and updates
        - Mention the Vercel preview URL with every PR.
        """
        let o0 = o1.replacingOccurrences(of: "- \(migrations)\n", with: "")
        func change(_ id: String, _ minutesAgo: Double, _ scope: PlaybookScope, _ op: PlaybookOp, section: String? = nil, rule: String? = nil,
                    _ reason: String, _ by: PlaybookAuthor, _ before: String?, _ after: String?, undoneBy: String? = nil) -> PlaybookChange {
            PlaybookChange(id: id, at: now - minutesAgo * min, scope: scope, workspaceId: scope == .global ? nil : "wA", op: op,
                           section: section, rule: rule, reason: reason, by: by, before: before, after: after, undoneBy: undoneBy)
        }
        let history = [
            change("pc-5", 12, .global, .appendRule, section: "User rules", rule: rule,
                   "You said: \"don't ping me at night, just give me one summary in the morning\".", .agent, g1, g2),
            change("pc-4", 48, .workspace, .undo, section: "Ship it or drop it", rule: migrations, "Undo pc-3 (remove-rule: You said migrations are fine to run without asking.)", .user, o0, o1),
            change("pc-3", 55, .workspace, .removeRule, section: "Ship it or drop it", rule: migrations,
                   "You said migrations are fine to run without asking.", .agent, o1, o0, undoneBy: "pc-4"),
            change("pc-2", 190, .workspace, .replace, "Edited in the app", .user, nil, o1),
            change("pc-1", 26 * 60, .global, .setSection, section: "Reports and updates",
                   "You asked for shorter updates with the PR links up front.", .agent, g0, g1),
        ]
        return DemoPlaybook(defaultText: playbookDefault, global: g2, overrides: ["wA": o1], history: history)
    }
}
