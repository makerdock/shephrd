import Foundation

/// Demo project standups (Foundation only): the Mac's `--demo` and `--render-overview` / `--render-workspace-standup`
/// renders, and the iPhone's `-standupFixture` screen (compiled in through mobile/project.yml). Nothing private.
enum StandupFixtures {
    /// One standup per project: wA capacitr-app, wB capacitr-contracts, wC levanto-sage (the demo Workspaces), then wD,
    /// wE docs-site and wF billing-service, long and short, so the masonry grid has cards of mixed heights to pack.
    static func standups(now: Double = Date().timeIntervalSince1970 * 1000) -> [Standup] {
        func ago(_ minutes: Double) -> Double { now - minutes * 60_000 }
        let gh = "https://github.com/Capacitr-Inc/capacitr-app/pull/"
        return [
            Standup(id: "wA", workspaceId: "wA", needsYou: true, agents: 4,
                    done: ["Merged the share-link preview API and its cache (#2471)", "Wallet connect retry shipped and closed",
                           "Feed freshness score landed behind a flag"],
                    doing: ["Share links: scan details and the PR review, wave 3 of 4",
                            "Feed ranking v2: ranking by freshness, 3 of 5 todos merged"],
                    blocked: ["Coinbase venue fix: backfill the 41,208 old rows, or only fix new writes?",
                              "#2479 has failing checks"],
                    next: ["Review and merge #2477", "Share links wave 4: the public page"],
                    prs: [StandupPr(url: gh + "2477", number: 2477, state: "open", checks: "passing"),
                          StandupPr(url: gh + "2479", number: 2479, state: "open", checks: "failing"),
                          StandupPr(url: gh + "2481", number: 2481, state: "draft", checks: "pending")],
                    lastActiveAt: ago(1), generatedAt: ago(1), source: "model"),
            Standup(id: "wB", workspaceId: "wB", needsYou: true, agents: 2,
                    done: ["The vault's storage layout diff is clean"],
                    doing: ["Upgrade test against a mainnet fork", "Audit finding M-2: the reentrancy guard on withdraw"],
                    blocked: ["Deploy the upgrade to Sepolia first, or straight to mainnet?"],
                    next: ["Deploy the vault upgrade"],
                    lastActiveAt: ago(3), generatedAt: ago(2), source: "model"),
            Standup(id: "wC", workspaceId: "wC", agents: 1,
                    done: ["Gate rules plan approved"], doing: [], blocked: [],
                    next: ["Wave 2 once the verdict table lands"],
                    lastActiveAt: ago(26 * 60), generatedAt: ago(20), source: "facts"),
            // Three more, long and short, so the masonry grid has cards of mixed heights to pack.
            Standup(id: "wD", workspaceId: "wD", agents: 3,
                    done: ["Slim boot trims the simulator to 1.1 GB", "Metro lanes lease ports per worktree",
                           "Build cache hits on a clean checkout", "Device claims expire after an idle hour"],
                    doing: ["Android emulator slimming, 2 of 4 todos merged"], blocked: [],
                    next: ["Release 0.4 once the emulator work lands"],
                    lastActiveAt: ago(40), generatedAt: ago(30), source: "model"),
            Standup(id: "wE", workspaceId: "wE", agents: 1,
                    done: [], doing: ["Docs site: the API reference pages"], blocked: [], next: [],
                    lastActiveAt: ago(90), generatedAt: ago(60), source: "facts"),
            Standup(id: "wF", workspaceId: "wF", agents: 2,
                    done: ["Invoice PDFs render the tax lines", "Stripe webhooks retry with backoff"],
                    doing: ["Proration for mid-cycle plan changes", "Dunning emails: the third reminder"],
                    blocked: [],
                    next: ["Ship proration behind a flag", "Backfill invoices for October"],
                    lastActiveAt: ago(3 * 60), generatedAt: ago(2 * 60), source: "model"),
        ]
    }
}
