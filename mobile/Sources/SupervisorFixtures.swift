import SwiftUI

#if DEBUG
/// `-supervisorFixture`: the real Overview (`OverviewPage`) on made-up projects, Needs-you cards, standups and a Supervisor
/// chat, with no server (`loadChat` and the loads return at once without a connection). It opens on the Supervisor segment;
/// `-overviewSegment standup` opens Standup (OverviewSegment.launch). Never pointed at a live server, so never at port 4848.
struct SupervisorFixtureScreen: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        NavigationStack {
            OverviewPage(showAll: .constant(false))
        }
        .inboxModalHost()
        .onAppear { store.seedSupervisorFixture(SupervisorFixtures.seed()) }
    }
}

enum SupervisorFixtures {
    struct Seed {
        var state: FleetState
        var attention: [String: [AttentionItem]]
        var standups: [String: Standup]
        var chat: [ChatMessage]
        var agent: WorkspaceAgentState
        var supervisorState: SupervisorState
        var settings: SupervisorSettings
    }

    static let names = ["wA": "lumen-app", "wB": "lumen-contracts", "wC": "simfleet", "wD": "harbor-ios", "wE": "atlas-docs", "wF": "pixel-lab"]

    static func seed(now: Double = Date().timeIntervalSince1970) -> Seed {
        let workspaces = names.keys.sorted().map {
            Workspace(id: $0, name: names[$0] ?? $0, root: nil, orchestrators: [], workspaceAgentId: nil, profile: nil)
        }
        let cards = CardFixtures.items(shortText: true)
        return Seed(
            state: FleetState(herdrConnected: true, herdrVersion: nil, workspaces: workspaces, updatedAt: nil),
            attention: cardsOverride(cards, now: now) ?? ["wA": cards, Supervisor.id: [CardFixtures.supervisorDecision(now * 1000 - 3 * 60_000)]],
            standups: Dictionary(uniqueKeysWithValues: StandupFixtures.standups().map { ($0.workspaceId, $0) }),
            chat: chat(now: now),
            agent: WorkspaceAgentState(workspaceId: Supervisor.id, sessionId: nil, status: .idle, approval: nil, queued: 0, error: nil,
                                       lastActivityAt: now * 1000, harness: "claude"),
            supervisorState: SupervisorState(turnsToday: 12, dayStartedAt: now * 1000, unanswered: ["wA": 1], lastTurnAt: now * 1000),
            settings: .defaults)
    }

    /// `-fixtureCards N` (the Inbox sheet's worst cases): exactly N Needs-you cards instead of the usual four: the fixtures
    /// repeated under new ids, every 4th with a very long title and every 5th with six choices. Nil without the argument.
    static func cardsOverride(_ base: [AttentionItem], now: Double) -> [String: [AttentionItem]]? {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-fixtureCards"), i + 1 < args.count, let n = Int(args[i + 1]), n >= 0 else { return nil }
        var pool = base + [CardFixtures.supervisorDecision(now * 1000 - 3 * 60_000)]
        // `-fixtureTall`: only decisions with a very long context, so a card taller than the page opens under Details.
        if args.contains("-fixtureTall") {
            var d = base[base.count - 1]
            if var chat = d.chat {
                chat.context = (1...40).map { "Point \($0): the benchmark, the failover test and the cost estimate all point the same way." }.joined(separator: " ")
                d.chat = chat
                d.summary = chat.context ?? d.summary
            }
            pool = [d]
        }
        let cards: [AttentionItem] = (0..<n).map { k in
            var c = pool[k % pool.count]
            c.id = "\(c.id)#\(k)"
            c.at = now * 1000 - Double(k + 1) * 60_000
            if k % 4 == 3 {
                c.title = "Review: a very long card title that keeps going and going so the Inbox sheet has to wrap it over many lines, Supercalifragilisticexpialidocious_and_an_unbreakable_identifier_that_is_far_wider_than_an_iPhone_SE"
                c.headline = c.title
            }
            if k % 5 == 4, var chat = c.chat {
                for j in 3...6 { chat.choices.append(ChatChoice(key: "x\(j)", label: "Option \(j) with a longer label", reply: "Option \(j)", description: "Extra choice \(j) to make the actions tall.")) }
                c.chat = chat
                c.options = chat.choices.map { PromptOption(key: $0.key, label: $0.label, description: $0.description) }
            }
            return c
        }
        // Spread over the projects so the groups show; the Supervisor's own stay under the Supervisor.
        var out: [String: [AttentionItem]] = [:]
        for c in cards { out[c.workspaceId, default: []].append(c) }
        return out
    }

    /// A short exchange: a question, the Supervisor's answer, an instruction it relayed and the user's follow-up.
    static func chat(now: Double) -> [ChatMessage] {
        func ago(_ minutes: Double) -> Double { now - minutes * 60 }
        return [
            ChatMessage(id: "sv1", role: .user, text: "What is blocking lumen-app right now?", ts: ago(18)),
            ChatMessage(id: "sv2", role: .assistant,
                        text: "Two things. The Coinbase venue fix needs your call: backfill the 41,208 old rows, or only fix new writes? And #2479 has failing checks; I have asked its Workspace agent to look at them.",
                        ts: ago(17)),
            ChatMessage(id: "sv3", role: .user, text: "Only fix new writes. Then open the atlas-docs repo as a Workspace and have it draft a changelog.", ts: ago(6)),
            ChatMessage(id: "sv4", role: .assistant,
                        text: "Done. I told lumen-app's agent to fix new writes only, opened atlas-docs as a Workspace, and asked its agent to draft the changelog from the last ten merged PRs. I will tell you when the draft is ready.",
                        ts: ago(5)),
        ]
    }
}
#endif
