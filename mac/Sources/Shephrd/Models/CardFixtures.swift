import Foundation

/// Three wordy Needs-you cards, shared by the Mac (`--render-card-fixtures <dir>`, CardFixturesSnapshot.swift) and the
/// iPhone (`-cardFixtures` launch argument, DEBUG only) so both apps' screenshots show the same data:
/// - ops: a TestFlight upload as an agent reported it (a long result, the link, a wall of details);
/// - pr: a PR card with a long situation;
/// - decision: a Session's decision with a long context.
/// No server and no network: the PR is a fixture too. `shortText: true` adds the server's `headline` / `check` (after);
/// without it the cards are as an older server sent them (before).
enum CardFixtures {
    static func items(now: Double = Date().timeIntervalSince1970 * 1000, shortText: Bool = false) -> [AttentionItem] {
        let cards = [ops(now - 25_000), pr(now - 4 * 60_000), decision(now - 9 * 60_000)]
        return shortText ? zip(cards, written).map { card, text in
            var c = card
            c.headline = text.headline
            c.check = text.check
            return c
        } : cards
    }

    /// `headline` / `check` as the server fills them for these cards (server card-text.ts), from a real Haiku run on
    /// this text on 2026-11-24. The PR card's check is nil: a PR card's headline is its situation, and its check comes
    /// only from the agent's words (`findCheck`), which say nothing is unverified.
    static let written: [(headline: String, check: String?)] = [
        ("YOLO Trade's new iOS build is uploaded and the API is live. TestFlight should show it for the Team in about 15 min.",
         "I couldn't verify Apple's processing, so check TestFlight for the new build yourself."),
        ("The fix for stale Needs-you cards passes tests but nobody has reviewed it. It needs a review before merging.", nil),
        ("Session cache: use the Postgres we already run (18 ms), or add a new Redis for about $5/mo (3 ms)?",
         "Failover behaviour is untested. Staging has no replica, so check it before choosing."),
    ]

    static func ops(_ at: Double) -> AttentionItem {
        let d = OutcomeDelivery(
            outcome: .ops,
            summary: "YOLO 0.1.0 (25), built from main 0d6ff2a, was uploaded to App Store Connect and accepted (\"Uploaded YOLO\", EXPORT SUCCEEDED, \"Uploaded package is processing\"). It goes to TestFlight group \"Team\" once Apple finishes processing, about 10–15 min. The API (deploy 99833495) is live and healthy.",
            artifactId: nil, path: nil,
            link: "https://appstoreconnect.apple.com/apps/6832632140/testflight/ios",
            details: "App: YOLO Trade (6832632140, trade.yolo.now), version 0.1.0, build 25. The previous build was 24, and Xcode's manageAppVersionAndBuildNumber bumped it automatically. Built locally with Xcode 26.6, signed with the user's App Manager account on UCALLEDIT (5F994744Q3). API: Railway deploy 2c017dc4 was SKIPPED (API code unchanged), and `railway up --ci` hung on the skip, so I ran the script's own fallback, `railway redeploy`. Deploy 99833495 is SUCCESS, and /health returns ok:true with db up; the release rechecked it before building. App half ran with --app-only for that reason. Not verified by me: TestFlight processing status. The only App Store Connect key on this Mac (asc CLI) is for another team, so check the TestFlight app for build 25. Warnings only: dSYM upload failed for prebuilt React/Hermes/SDWebImage frameworks, which affects crash symbolication only. Not needed: the PR #400 lockfile workaround. Setup: .env.keys is symlinked and .env copied into the worktree (both gitignored). The worktree is clean at 0d6ff2a, with no commits or PRs.",
            command: nil, orchestratorId: nil, deliveredAt: at)
        return AttentionItem(id: "outcome:req_fx_ops", workspaceId: "wA", kind: .ops, title: "Done: TestFlight: latest main", summary: d.summary, at: at,
                             orchestratorId: nil, paneId: nil, requestId: "req_fx_ops", pr: nil, options: [], actions: ["done", "retry", "dismiss"], delivery: d)
    }

    static func pr(_ at: Double) -> AttentionItem {
        let pr = AttentionPr(url: "https://github.com/makerdock/shephrd/pull/77", number: 77, repo: "makerdock/shephrd",
                             title: "fix: Needs-you cards re-check when the Session moves on", additions: 214, deletions: 61, author: "Utkarshbhimte",
                             state: "open", checks: "passing", reviewDecision: nil, mergeable: true, base: "main", head: "fix/needs-you-stale-cards")
        return AttentionItem(id: "pr:\(pr.url)", workspaceId: "wA", kind: .pr, title: "Review Needs-you cards go stale after the Session moves on",
                             summary: "PR #77 (fix/needs-you-stale-cards, 3 commits, head 9c1e4ab) re-evaluates attention items in Attention.rebuild() when herdr reports a new turn or the user messages the pane, and drops cards whose orchestratorId no longer resolves (the 404s). Checks are passing (lint, server tests 412/412, swift build), nobody has reviewed it yet, and it touches attention.ts, phase.ts and NeedsYouView.swift, so it may conflict with the open card-layout PR.",
                             at: at, orchestratorId: nil, paneId: nil, requestId: "req_fx_pr", pr: pr, options: [], actions: ["merge", "open", "dismiss"])
    }

    static func decision(_ at: Double) -> AttentionItem {
        let choices = [ChatChoice(key: "c1", label: "Postgres", reply: "Use Postgres", description: "Already on Railway; one less service to run.", recommended: true),
                       ChatChoice(key: "c2", label: "Redis", reply: "Use Redis", description: "Faster, but a new service and no durability by default.")]
        let q = ChatQuestion(kind: "decision", question: "Which store for the session cache?", refs: [],
                             anchor: ChatAnchor(paneId: "agent:wA", at: at, messageId: nil), choices: choices,
                             context: "I benchmarked both on the staging box (k6, 200 VUs, 5 min): Postgres UNLOGGED table p95 18 ms, Redis 7.2 p95 3 ms. We already run Postgres 16 on Railway (service pg-main, plan Hobby), Redis would be a new service (~$5/mo) and needs AOF for durability. The cache holds ~40k rows, TTL 24 h, and the hot path is SessionStore.get() in server/src/auth/session.ts. Not verified: behaviour under failover, since staging has no replica.",
                             chosen: nil)
        return AttentionItem(id: "ask:req_fx_decision", workspaceId: "wA", kind: .approval, title: q.question, summary: q.context ?? "", at: at,
                             orchestratorId: nil, paneId: nil, requestId: "req_fx_decision", pr: nil,
                             options: choices.map { PromptOption(key: $0.key, label: $0.label, description: $0.description) },
                             actions: ["answer", "dismiss"], chat: q)
    }

    /// The Supervisor's own decision (`ask_decision` from its chat): a card under the "Supervisor" group of the Needs-you
    /// dock and deck, asked in its chat pane. Shared by the Mac's `--render-overview-tabs` and the iPhone's `-supervisorFixture`.
    static func supervisorDecision(_ at: Double = Date().timeIntervalSince1970 * 1000) -> AttentionItem {
        let choices = [ChatChoice(key: "c1", label: "Clone it", reply: "Clone makerdock/atlas-docs", description: "Opens it as a Workspace and asks its agent to start the changelog.", recommended: true),
                       ChatChoice(key: "c2", label: "Not now", reply: "Not now", description: nil)]
        let q = ChatQuestion(kind: "decision", question: "Clone makerdock/atlas-docs and start the changelog?", refs: [],
                             anchor: ChatAnchor(paneId: Supervisor.paneId, at: at, messageId: nil), choices: choices,
                             context: "It is not a Workspace yet. Cloning puts it under ~/code and opens it; its Workspace agent then drafts the changelog from the last ten merged PRs.",
                             chosen: nil)
        var card = AttentionItem(id: "ask:req_fx_supervisor", workspaceId: Supervisor.id, kind: .approval, title: q.question, summary: q.context ?? "", at: at,
                                 orchestratorId: nil, paneId: nil, requestId: "req_fx_supervisor", pr: nil,
                                 options: choices.map { PromptOption(key: $0.key, label: $0.label, description: $0.description) },
                                 actions: ["answer", "dismiss"], chat: q)
        card.headline = "atlas-docs isn't a Workspace yet. Clone it and have its agent draft the changelog?"
        return card
    }

    // MARK: Stuck on a terminal prompt (`screenPrompt`), as the server built them from real recorded screens

    /// The stuck-prompt cards: an idea's planning agent on Claude Code's folder-trust screen (not its own folder, so not
    /// auto-accepted), a Session on a destructive Bash permission menu, a Devin Session on its scope permission menu
    /// (a pane herdr never reports `blocked`, found by watching the screen), and a screen nothing recognises.
    static func stuck(now: Double = Date().timeIntervalSince1970 * 1000) -> [AttentionItem] {
        [stuckTrust(now - 40_000), stuckPermission(now - 90_000), stuckDevin(now - 2 * 60_000), stuckUnknown(now - 3 * 60_000)]
    }

    static func stuckTrust(_ at: Double) -> AttentionItem {
        let sp = ScreenPrompt(
            id: "sp_7e1c0a93b2d4", paneId: "w1C3:p2", kind: .menu,
            question: "Trust this folder so Claude Code can work in it?",
            detail: "/Users/me/Documents/code/expeiremnts/adhd-cooking-assist",
            options: [PromptOption(key: "1", label: "No, exit", description: nil), PromptOption(key: "2", label: "Yes, I trust this folder", description: nil)],
            freeText: false, destructive: true, reason: "Lets the agent read, edit and run files in this folder",
            screen: "Quick safety check: Is this a project you created or one you trust?\n\n❯ No, exit\n  Yes, I trust this folder\n\nEnter to confirm · Esc to cancel",
            agent: "Planning agent · adhd cooking assist", at: at)
        return AttentionItem(id: "stuck:adhd-cooking-assist:\(sp.id)", workspaceId: IdeaCards.scope, kind: .blocked,
                             title: "\(sp.question!) · adhd cooking assist", summary: sp.detail ?? "", at: at,
                             orchestratorId: nil, paneId: sp.paneId, requestId: nil, pr: nil, options: sp.options, actions: ["answer"],
                             ideaId: "adhd-cooking-assist", screenPrompt: sp)
    }

    static func stuckPermission(_ at: Double) -> AttentionItem {
        let sp = ScreenPrompt(
            id: "sp_00522abee36c", paneId: "w1:p1", kind: .menu,
            question: "Delete build cache and force-push current branch?",
            detail: "rm -rf ./build-cache && git push --force origin HEAD",
            options: [PromptOption(key: "1", label: "Yes", description: nil),
                      PromptOption(key: "2", label: "Yes, and don't ask again for rm -rf ./build-cache and git push commands in", description: "/Users/me/code/app"),
                      PromptOption(key: "3", label: "Yes, and switch to auto mode · auto mode handles these prompts for you", description: nil),
                      PromptOption(key: "4", label: "No", description: nil)],
            freeText: false, destructive: true, reason: "Deletes files",
            screen: "Bash command\n rm -rf ./build-cache && git push --force origin HEAD\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don't ask again…\n  3. Yes, and switch to auto mode\n  4. No",
            agent: "Release cleanup · Shephrd", at: at)
        return AttentionItem(id: "blocked:w1:p1:\(sp.id)", workspaceId: "wA", kind: .blocked,
                             title: "Release cleanup: \(sp.question!)", summary: sp.detail ?? "", at: at,
                             orchestratorId: nil, paneId: sp.paneId, requestId: nil, pr: nil, options: sp.options, actions: ["answer", "open"],
                             screenPrompt: sp)
    }

    /// Devin's permission menu: the scope row `Allow ← ▓ → Once Exec(gh issue)` parsed as grid options, on a pane
    /// herdr reports "working" — the card the server's screen watch (`menuOnly`) raises for it.
    static func stuckDevin(_ at: Double) -> AttentionItem {
        let sp = ScreenPrompt(
            id: "sp_9f2b1c8a04d7", paneId: "w1FR:p6", kind: .menu,
            question: "Run this command?",
            detail: "gh issue list --state open --limit 30; gh repo view --json nameWithOwner",
            options: [PromptOption(key: "1", label: "Allow", description: nil),
                      PromptOption(key: "2", label: "Once", description: nil),
                      PromptOption(key: "3", label: "Exec(gh issue)", description: nil),
                      PromptOption(key: "4", label: "Bypass mode", description: nil),
                      PromptOption(key: "5", label: "Deny", description: nil)],
            freeText: false, destructive: true, reason: "Lets the agent run a command",
            screen: "● Running command\n│ $ gh issue list --state open --limit 30; gh repo view --json nameWithOwner\n\n❭ Allow    ← ▓ → Once    Exec(gh issue)\n  Bypass mode\n  Deny\n\n↑↓ select · ←→ 1-4 scope · e edit · ↵ confirm · esc cancel",
            agent: "Fix iPhone issue · shephrd", at: at)
        return AttentionItem(id: "blocked:w1FR:p6:\(sp.id)", workspaceId: "wA", kind: .blocked,
                             title: "Fix iPhone issue: \(sp.question!)", summary: sp.detail ?? "", at: at,
                             orchestratorId: nil, paneId: sp.paneId, requestId: nil, pr: nil, options: sp.options, actions: ["answer", "open"],
                             screenPrompt: sp)
    }

    static func stuckUnknown(_ at: Double) -> AttentionItem {
        let sp = ScreenPrompt(
            id: "sp_3d982b273a48", paneId: "w1:p2", kind: .unknown, question: nil, detail: nil, options: [],
            freeText: true, destructive: false, reason: nil,
            screen: "Waiting for the device to pair.\nType the 6-digit code shown on the TV:",
            agent: "TV pairing · Ember Apps", at: at)
        return AttentionItem(id: "blocked:w1:p2:\(sp.id)", workspaceId: "wA", kind: .blocked,
                             title: "TV pairing is stuck on its terminal",
                             summary: "It is waiting on something Shephrd can't read as a choice. Its screen is below; type a reply or open it.", at: at,
                             orchestratorId: nil, paneId: sp.paneId, requestId: nil, pr: nil, options: [], actions: ["answer", "open"],
                             screenPrompt: sp)
    }
}
