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

    static let names = ["wA": "capacitr-app", "wB": "capacitr-contracts", "wC": "simfleet", "wD": "harbor-ios", "wE": "atlas-docs", "wF": "pixel-lab"]

    static func seed(now: Double = Date().timeIntervalSince1970) -> Seed {
        let workspaces = names.keys.sorted().map {
            Workspace(id: $0, name: names[$0] ?? $0, root: nil, orchestrators: [], workspaceAgentId: nil, profile: nil)
        }
        let cards = CardFixtures.items(shortText: true)
        return Seed(
            state: FleetState(herdrConnected: true, herdrVersion: nil, workspaces: workspaces, updatedAt: nil),
            attention: ["wA": cards, Supervisor.id: [CardFixtures.supervisorDecision(now * 1000 - 3 * 60_000)]],
            standups: Dictionary(uniqueKeysWithValues: StandupFixtures.standups().map { ($0.workspaceId, $0) }),
            chat: chat(now: now),
            agent: WorkspaceAgentState(workspaceId: Supervisor.id, sessionId: nil, status: .idle, approval: nil, queued: 0, error: nil,
                                       lastActivityAt: now * 1000, harness: "claude"),
            supervisorState: SupervisorState(turnsToday: 12, dayStartedAt: now * 1000, unanswered: ["wA": 1], lastTurnAt: now * 1000),
            settings: .defaults)
    }

    /// A short exchange: a question, the Supervisor's answer, an instruction it relayed and the user's follow-up.
    static func chat(now: Double) -> [ChatMessage] {
        func ago(_ minutes: Double) -> Double { now - minutes * 60 }
        return [
            ChatMessage(id: "sv1", role: .user, text: "What is blocking capacitr-app right now?", ts: ago(18)),
            ChatMessage(id: "sv2", role: .assistant,
                        text: "Two things. The Coinbase venue fix needs your call: backfill the 41,208 old rows, or only fix new writes? And #2479 has failing checks; I have asked its Workspace agent to look at them.",
                        ts: ago(17)),
            ChatMessage(id: "sv3", role: .user, text: "Only fix new writes. Then open the atlas-docs repo as a Workspace and have it draft a changelog.", ts: ago(6)),
            ChatMessage(id: "sv4", role: .assistant,
                        text: "Done. I told capacitr-app's agent to fix new writes only, opened atlas-docs as a Workspace, and asked its agent to draft the changelog from the last ten merged PRs. I will tell you when the draft is ready.",
                        ts: ago(5)),
        ]
    }
}
#endif
