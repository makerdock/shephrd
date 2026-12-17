import CoreSpotlight
import SwiftUI

@main
struct ShephrdMobileApp: App {
    @UIApplicationDelegateAdaptor(PushDelegate.self) private var pushDelegate
    @State private var store = MobileStore.shared

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(store)
                // Light or dark with the system (Aqua redesign; it was dark only).
                .tint(Theme.accent)
                .onOpenURL { store.open($0) }
                .onAppear { pushDelegate.store = store }
                // Once paired (again): ask for notifications and register with APNs (Push.swift).
                .task(id: store.connection?.deviceId) { if store.connection != nil { await Push.start() } }
                // Siri's "Call Shephrd about ‹Workspace›" learns the Workspace names (CallIntents.swift).
                .onChange(of: store.workspaces.map(\.id)) { ShephrdShortcuts.updateAppShortcutParameters() }
                // Spotlight finds the Workspaces by name, and a tapped result opens one (OpenIntents.swift).
                .onChange(of: store.workspaces.map(\.displayName), initial: true) {
                    if store.state != nil { WorkspaceSpotlight.index(store.workspaces) }
                }
                .onContinueUserActivity(CSSearchableItemActionType) { WorkspaceSpotlight.open($0, store: store) }
        }
    }
}

struct RootView: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        #if DEBUG
        // `-cardFixtures`: the Needs-you deck on `CardFixtures` (no server), for before/after screenshots of the cards.
        if ProcessInfo.processInfo.arguments.contains("-cardFixtures") {
            CardFixturesScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-workspaceTodoFixture") {
            // `-workspaceTodoFixture [none|typical|worst]`: the Workspace's combined todo list on made-up data (WorkspaceTodoList.swift).
            WorkspaceTodoFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-sessionTodosFixture") {
            // `-sessionTodosFixture [none|typical|worst]`: a Session's Todos sheet on made-up lists (SessionTodoList.swift).
            SessionTodosFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-attachmentsFixture") {
            // `-attachmentsFixture [mixed|worst]`: the composer's attachment strip on made-up images and files (AttachmentsFixture.swift).
            AttachmentsFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-slashFixture") {
            // `-slashFixture [typical|worst|none]`: the composer's `/` suggestion list on made-up skills (SlashFixture.swift).
            SlashFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-callFixture") {
            // `-callFixture`: the call screen on a scripted demo call (no key, no Mac); `-callFixture noKey` the no-key screen.
            CallFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-standupFixture") {
            // `-standupFixture [full|quiet|empty|bar]`: the Standup sheet on `StandupFixtures` (StandupSheet.swift).
            StandupFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-relayFixture") {
            // `-relayFixture [session|workspace|open-session|open-workspace|before-session|before-workspace]`: messages between agents (RelayViews.swift).
            RelayFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-cloudLinkFixture") {
            // `-cloudLinkFixture [before|cached|reconnecting|paused|none|old|huge]`: a dropped cloud Session's chat (CloudLinkChatView.swift).
            CloudLinkFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-schedulerLogsFixture") {
            // `-schedulerLogsFixture [list|empty|worst]`: a reminder's run log on made-up runs, no server (SchedulerLogsView.swift).
            SchedulerLogsFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-slackFixture") {
            SlackFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-prFixture") {
            // `-prFixture [mixed|ten|worst|empty]`: the Todo page's Pull requests section on made-up PRs (PullRequestsSection.swift).
            PullRequestsFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-prodWatchFixture") {
            // `-prodWatchFixture [open|folded]`: the Workspace's Prod watch group on made-up sources and anomalies (ProdWatchSection.swift).
            ProdWatchFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-ideaRenameFixture") {
            // `-ideaRenameFixture [list|page|sheet|suggested|fallback]`: Rename and "Suggest a name" on fixture ideas (IdeaRenameFixtures.swift).
            IdeaRenameFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-ideaStepsFixture") {
            // `-ideaStepsFixture [page|older]`: the six-step idea checklist, or an older idea's four (IdeaStepsFixtures.swift).
            IdeaStepsFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-supervisorFixture") {
            // `-supervisorFixture [-overviewSegment standup]`: the Overview's Supervisor | Standup segments on fixtures, no server (SupervisorFixtures.swift).
            SupervisorFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-chatStreamFixture") {
            // `-chatStreamFixture -selectedWorkspace fx0`: a reply streaming into a fixture chat, then a reconnect (ChatStreamFixture.swift).
            ChatStreamFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-agentActivityFixture") {
            // `-agentActivityFixture [old-server|no-list] -selectedWorkspace fx0`: the Workspace agent working, with Stop and queued inputs (AgentActivity.swift).
            AgentActivityFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-unpairFixture") {
            // `-unpairFixture [confirm|unreachable]`: the Unpair confirmation, or "Forget anyway", on a fixture server (UnpairDialogs.swift).
            UnpairFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-machinesFixture") {
            // `-machinesFixture [servers|cloud|nomac]`: the Machines page on made-up servers, boxes and NoMac (MachinesView.swift).
            MachinesFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-homeFixture") {
            // `-homeFixture`: the projects pager and bar on made-up projects with long chats (HomeFixtures.swift).
            HomeFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-addProjectFixture") {
            // `-addProjectFixture [list|search|clone|failed|signedout|nogh|access|offline|worst|folder]`: Add project's GitHub tab on made-up repos (AddProjectFixtures.swift).
            AddProjectFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-secretFixture") {
            // `-secretFixture [steps|worst]`: a request_secret card with its numbered steps and links, no server (SecretFixtures.swift).
            SecretFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-skillsFixture") {
            // `-skillsFixture [list|search|unavailable]`: the Workspace Skills page on made-up skills, phone scope (SkillsView.swift).
            SkillsFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-agentToolsFixture") {
            // `-agentToolsFixture [list|policy]`: the Agent tools list or Workspace toggles on fixtures, phone scope (AgentTools.swift).
            AgentToolsFixtureScreen()
        } else if ProcessInfo.processInfo.arguments.contains("-keysFixture") {
            // `-keysFixture`: the read-only Keys & secrets page on made-up keys, no server (PhoneKeysView.swift).
            NavigationStack { PhoneKeysView(fixture: PhoneKeysFixtures.status) }
        } else if let i = ProcessInfo.processInfo.arguments.firstIndex(of: "-settingsFixture") {
            // `-settingsFixture [claude|eve|signed-out|long|loading]`: the Settings page on made-up settings, no server (PhoneSettingsView.swift).
            let args = ProcessInfo.processInfo.arguments
            let name = i + 1 < args.count ? args[i + 1] : "claude"
            if let p = args.firstIndex(of: "-settingsPage"), p + 1 < args.count {
                NavigationStack { PhoneSettingsPageFixture(page: args[p + 1], fixture: name) }
            } else {
            NavigationStack { PhoneSettingsView(fixture: name == "loading" ? nil : PhoneSettingsFixtures.settings(name), stayLoading: name == "loading") }
            }
        } else {
            home
        }
        #else
        home
        #endif
    }

    @ViewBuilder private var home: some View {
        // Pairing ↔ the home, and one server's home → another's, swap as pages (`Motion.pageSwap`).
        ZStack {
            if store.connection == nil || store.pendingLink != nil || store.addingServer {
                PairView().motionTransition(Motion.pageSwap)
            } else {
                // Keyed on the connection: switching servers starts the home over (selection, stacks, sheets).
                ProjectsHome().id(store.serverGeneration).modifier(ArtifactViewerPresenter()).modifier(CallPresenter()).unpairDialogs()
                    .motionTransition(Motion.pageSwap)
            }
        }
        .motion(Motion.page, value: store.connection == nil || store.pendingLink != nil || store.addingServer)
        .motion(Motion.page, value: store.serverGeneration)
    }
}

#if DEBUG
/// The three wordy fixture cards (`CardFixtures`, shared with the Mac), one per page, in the real deck.
/// `-cardFixtures` alone shows the ops card; `-cardFixture pr` / `decision` / `media` (the ops card with screenshots) / `stuck-trust` / `stuck-permission` / `stuck-devin` / `stuck-unknown` picks another
/// (`pr-media -cardMediaJSON <file>`: the PR card with a server-produced media list, CardMediaFixtures.swift); `-cardRaw` leaves out the
/// server's short text. Live PR status: `pr-merged` (merged elsewhere: ✓ Merged + Dismiss) and `pr-conflicts` (a Merge
/// the server refused: the plain line, then Fix conflicts).
struct CardFixturesScreen: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        let args = ProcessInfo.processInfo.arguments
        // With the server's short text (headline, check), unless `-cardRaw`: the cards as an older server sent them.
        let items = CardFixtures.items(shortText: !args.contains("-cardRaw"))
        let pick = args.firstIndex(of: "-cardFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "ops"
        let index = ["ops": 0, "media": 0, "pr": 1, "pr-media": 1, "pr-merged": 1, "pr-conflicts": 1, "decision": 2][pick] ?? 0
        // `stuck-trust` / `stuck-permission` / `stuck-devin` / `stuck-unknown`: an agent stuck on a terminal prompt (`CardFixtures.stuck`).
        let stuck = ["stuck-trust": 0, "stuck-permission": 1, "stuck-devin": 2, "stuck-unknown": 3][pick].map { CardFixtures.stuck()[$0] }
        var item = stuck ?? items[index]
        if pick == "media" {
            // QA screenshots on the card (CardMediaFixtures.swift): three stored copies and one that is gone.
            item.media = CardMediaFixtures.media()
            CardMediaFixtures.seed()
        }
        if pick == "pr-media", let json = args.firstIndex(of: "-cardMediaJSON").flatMap({ $0 + 1 < args.count ? args[$0 + 1] : nil }) {
            // The PR card with the media a server produced for a real PR (CardMediaFixtures.media(json:)).
            item.media = CardMediaFixtures.media(json: json)
        }
        if pick == "pr-merged" {
            item.pr?.state = "merged"
            item.mergeBlocker = "merged"
            item.actions = ["open", "dismiss"]
        } else if pick == "pr-conflicts" {
            item.pr?.mergeable = false
            item.pr?.mergeState = "DIRTY"
            item.mergeBlocker = "conflicts"
            item.actions = ["open", "dismiss"]
            if item.orchestratorId == nil { item.closedId = "cs_fixture" }
        }
        return ScrollView {
            // Aqua: the deck on the aqua field, as the app shows it (`NeedsField`, Inbox.swift).
            NeedsField(count: 1) { NeedsYouDeck(items: [item]) }
        }
        .background(Theme.bg)
        .onAppear {
            if pick == "pr-conflicts", let url = item.pr?.url {
                store.showMergeFailure(CardMergeFailure(message: "Can't merge: it conflicts with main.", detail: "X Pull request is not mergeable: the merge commit cannot be cleanly created."), for: url)
            }
        }
    }
}
#endif

#if DEBUG
/// `-slackFixture`: the Overview's Slack section on made-up data (`SlackSummary.demo()`, no server, no real Slack
/// content), for screenshots: the triage list (long-press a row for its menu, on three made-up projects), then
/// "Connect Slack". `-slackFixture empty`: nothing to triage, so the section is left out.
struct SlackFixtureScreen: View {
    /// `-slackFixture empty`: nothing to triage, between Needs you and the projects: the Slack section is left out.
    private var empty: Bool { ProcessInfo.processInfo.arguments.contains("empty") }
    private let projects = [
        Workspace(id: "wA", name: "lumen-app", root: nil, orchestrators: [], workspaceAgentId: nil, profile: nil),
        Workspace(id: "wB", name: "lumen-contracts", root: nil, orchestrators: [], workspaceAgentId: nil, profile: nil),
        Workspace(id: "wC", name: "simfleet", root: nil, orchestrators: [], workspaceAgentId: nil, profile: nil),
    ]

    var body: some View {
        let demo = SlackSummary.demo()
        ScrollView {
            VStack(alignment: .leading, spacing: 26) {
                if empty {
                    placeholder("Inbox", "Nothing needs you right now.")
                    SlackSummarySection(fixture: SlackSummary(state: "ready", windowStart: demo.windowStart, generatedAt: demo.generatedAt, source: "model", error: nil, team: nil))
                    placeholder("Projects", "The standups follow here: no Slack section, since nothing in Slack needs triage.")
                } else {
                    SlackSummarySection(fixture: demo, fixtureProjects: projects)
                    SlackSummarySection(fixture: SlackSummary(state: "not-connected", windowStart: demo.windowStart, generatedAt: nil, error: nil, team: nil))
                }
            }
            .padding(.vertical, 16)
        }
        .background(Theme.bg)
    }

    private func placeholder(_ title: String, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionHeader(title: title)
            Text(text).font(.subheadline).foregroundStyle(Theme.text2)
                .padding(14).frame(maxWidth: .infinity, alignment: .leading)
                .card(radius: Theme.Radius.card)
        }
        .padding(.horizontal, Theme.Space.margin)
    }
}
#endif

// `Palette` (the older colour names) now lives in Theme.swift, mapped onto the redesign's tokens.
