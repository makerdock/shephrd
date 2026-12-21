import AppKit
import SwiftUI

/// Entry point. Connects to the live server by default; `--demo` or `SHEPHRD_DEMO=1` loads fixture data instead.
/// `--self-check` runs the coverage check headless, prints JSON and exits (see `SelfCheckRunner`).
/// `--render-skills <dir>` renders Settings → Skills (Installed, Browse, Harness folders) and the Review sheets off screen (fixtures).
/// `--render-orbs <dir>` renders the orb panel off screen to PNGs (three frames ~0.4 s apart) and exits: no window.
/// `--render-workspace <workspaceId> <dir> [--demo]` renders the Workspace agent tab and its Needs-you cards off screen.
/// `--render-chat <paneId> <dir>` loads that pane's live content and renders its chat off screen to PNGs, then exits.
/// `--render-tab-close <dir>` renders the tab close button and its confirmation sheet off screen (demo fixtures).
/// `--render-todo-open <dir>` renders what clicking a closed todo and a sub-todo opens (demo fixtures).
/// `--render-session-todos <dir>` renders a Session's todo list column (empty, typical, all done, 50-item worst case) off screen.
/// `--render-plan-todos <dir>` renders the plan's Todos section (stale, live with Workers, worst case at 380 and 300 pt) off screen.
/// `--render-session-needs-you <dir>` renders a Session tab's Needs-you bar (none, one, two cards, mid-slide) off screen, then exits.
/// `--render-attachments <dir>` renders the composer's attachment strip (mixed images and files, worst-case names and counts) off screen, then exits.
/// `--render-slash <dir>` renders the composer's `/` skill list (typing, 200-skill worst case, commands group, narrow box, no match) off screen, then exits.
/// `--render-sent-attachments <dir>` renders sent bubbles with thumbnails and file chips, before and after, plus a worst case, off screen, then exits.
/// `--render-harness-marks <dir>` renders every `HarnessMark` (light and dark; 64, 13 and 12 pt), then exits.
/// `--render-project-header <dir>` renders the Session/Project tab header at a normal and a narrow width, plus the execution indicator in each state (own fixture), then exits.
/// `--render-queued <dir>` renders the chat's "Working… · N queued" row (count only, collapsed, open, worst case) from fixtures, then exits.
/// `--render-workspace-header <dir>` renders the Workspace agent tab header at 840, 600 and 420 pt (demo fixtures), then exits.
/// `--test-notification` posts one sample Needs-you notification locally, with Shephrd's sound (bundled app only).
/// `--render-notification-open <dir>` renders where clicking a Needs-you notification lands (demo fixtures).
/// `--render-merge-confirm <dir>` renders the inline merge confirm on the Needs-you and PR cards, in each state (demo fixtures).
/// `--render-open-board <dir>` renders the "Open board" button on the PR detail and the Needs-you cards, worst cases included (fixtures).
/// `--render-outcome-cards <dir>` renders the Needs-you card for each Session outcome (pr, plan, ops, answer), then exits.
/// `--render-recovery <dir> [--wire <json>]` renders agent recovery on the Needs-you column (fixtures, or a server's cards), then exits.
/// `--render-load <dir>` renders the load guard's sidebar indicator, its popover and the system cards (fixtures), then exits.
/// `--render-card-fixtures <dir>` renders the three wordy cards in `CardFixtures` (ops, PR, decision), then exits.
/// `--render-card-json <cards.json> <dir>` renders real cards as the server sent them (a JSON array of `AttentionItem`), then exits.
/// `--render-card-media <media.json> <dir>` renders a PR card with a server-produced media list (`CardMediaSnapshot`), then exits.
/// `--demo --card-media <media.json>` puts that media list on the demo PR card, to try the card's media live.
/// `--render-phone-access <dir>` renders Settings → Phone (phone access over Wi-Fi) from the live `/api/lan`, then exits.
/// `--render-public-host <dir>` renders Settings → Artifact host off, on and failed (fixtures, no server), then exits.
/// `--render-keys <dir> [--json <file>]` renders Settings → Keys & secrets from a saved `GET /api/keys` body (else the live one), then exits.
/// `--render-instabox <dir> [--live]` renders Settings → Instabox in each state (fixtures, or the live server's), then exits.
/// `--render-setup <dir> [--live]` renders the server setup screen in each state (fixtures, or the live server's), then exits.
/// `--render-repair-phones <dir>` renders the "Re-pair phones" QR sheet from a fixture link to repair-phones.png, then exits.
/// `--render-machines <dir>` renders the Machines page from fixtures to machines.png, then exits.
/// `--render-mac-mode <dir>` renders onboarding's "How should this Mac run Shephrd?" and Settings' mode row (fixtures), then exits.
/// `--render-updates <dir>` renders Settings → Updates in each state (fixtures), then exits.
/// `--render-terminal <dir>` renders a Workspace tab strip with a Terminal tab (a session, a running command, stopped, worst-case output, no token, shell ended) from fixtures, then exits.
/// `--render-takeover-fullbleed <dir>` renders the taken-over Session page full width, with its details column closed and open (`TakeoverFullBleedSnapshot`), then exits.
/// `--render-takeover <dir>` renders the Take over view (view only, in control, held by another window, worst-case screens, closed, failed) from fixtures, then exits.
/// `--render-dev <dir>` renders the Developer Tools tabs (App logs, Requests, Server logs, a worst-case burst) and a failed-then-retried send (fixtures), then exits.
/// `--render-settings <dir>` renders the whole Settings window (sidebar, title bar, page) for General, Supervisor, Prod watch (worst case: many Workspaces with long names), Artifact host, the Workspace agent model block, Memory and Updates (fixtures), then exits.
/// `--render-agent-config <dir>` renders the Outdated banner (every state, narrow, worst case), the Apply to all sheet, the Settings rows and the Workspace agent's switching and Revert strips from fixtures, then exits.
/// `--render-supervisor-settings <dir>` renders Settings → Supervisor (mode, caps, the phone's write switch) in two states (fixtures), then exits.
/// `--render-prodwatch-settings <dir>` renders Settings → Prod watch (detect-only, empty, on) from fixtures, then exits.
/// `--render-workspace-drawer <dir>` renders the Workspace right column before and after, the drawer chip and the side drawer (all sections, worst case, empty) from fixtures, then exits.
/// `--render-pr-viewer <dir>` renders the in-app PR viewer over the window (Conversation, Files changed, Checks; light and dark) and a review in progress, from `PRViewerFixtures`, then exits.
/// `--render-workspace-prs <dir>` renders the right column's Pull requests section (mixed states, empty, ten, worst-case text, one Session) from fixtures, then exits.
/// `--render-scheduler-logs <dir>` renders the Automations run-log sidebar (runs, expanded, empty, loading, failed, worst case) from fixtures, then exits.
/// `--render-workspace-prodwatch <dir>` renders a Workspace page's Prod watch section (anomalies, detect-only, empty, off) from fixtures, then exits.
/// `--render-add-workspace <dir>` renders the "Reopen or add a Workspace" sheet from the live `/api/workspaces/known`, then exits.
/// `--render-add-workspace-github <dir>` renders its GitHub tab from fixtures (no server), then exits.
/// `--render-server-switcher <dir> [--pair <shephrd://pair link>]` pairs a scratch connection store with a remote server (or
/// uses fixtures without `--pair`) and renders the switcher, its menu rows, Phone access and Add Workspace on it, then exits.
/// `--render-rich <dir>` renders the rich agent UI fixtures (`RichDemo`) off screen to PNGs, then exits.
/// `--render-media <dir>` renders inline chat images and videos and the full-size viewer off screen (own fixtures), then exits.
/// `--render-decisions <dir>` renders a decision's buttons under its chat message, open and picked (own fixtures), then exits.
/// `--render-ideas <dir>` renders the sidebar's Ideas section and an idea page from fixtures (`IdeaSnapshot`), then exits.
/// `--render-new-idea <dir>` renders the New idea sheet, empty and filled in, then exits.
/// `--render-idea-rename <dir>` renders an idea's Rename and "Suggest a name" (the title block, the sheet's states), then exits.
/// `--render-idea-steps <dir>` renders the six-step idea checklist (Research … Landing page … Brand & design system), the
/// landing page's screenshots, and an older idea's four steps, then exits.
/// `--render-idea-cards <dir>` renders the idea checklist's cards (#90): the logo pick with 3 logos, in Overview and on the idea page, then exits.
/// `--render-ideas-live <dir>` renders the real sidebar Ideas section and every idea's page from the live API (`SHEPHRD_URL`;
/// GETs only), then exits. `--render-idea <id> <dir>` renders that one idea's page the same way.
/// `--render-sidebar-tabs <dir>` renders the sidebar's Workspaces | Ideas tabs on demo fixtures: each tab, a mid-swipe
/// frame and a GIF of the swipe (`SidebarTabsSnapshot`), then exits.
/// `--render-floating-shell <dir>` renders the floating shell (`RootView`) on demo fixtures: both panels open, the sidebar
/// collapsed, and its hover-peek (`FloatingShellSnapshot`), then exits.
/// `--render-closed-sessions <dir>` renders the sidebar's "Closed & archived" section collapsed, expanded, a closed
/// Session's transcript opened from it, and a reopen landing on the new tab (demo fixtures, `ClosedSessionsSnapshot`).
/// `--render-needs-you-floating <dir>` renders the floating Needs-you bar (#177) on the Workspace agent tab and the
/// Overview, expanded, collapsed to its pill, and beside the side chat (demo fixtures), then exits.
/// `--render-secret-file <dir>` renders the file flavour of a `request_secret` card (empty, dragging over, attached, wrong
/// type, too big, network error, long name; demo fixtures, `SecretFileSnapshot`), then exits.
/// `--render-shell-side-chat <dir>` renders the shell with the real side chat in four states (both open on the Workspace
/// agent's chat, left collapsed, hover-peek, a Worker's chat) for #172, then exits.
/// `--render-server-windows <dir> --remote <api url> [--remote-name <name>] [--read-only]` renders real windows off screen
/// on one registry: This Mac and a remote server live at once, ⌘N on the remote, one window switched (`ServerWindowsSnapshot`).
/// `--render-replies <dir>` renders the reply flow (Reply, the quote above the composer, the sent reply, a Needs-you reply) off screen, then exits.
/// `shephrd://…` URLs (see `Links`) are handled by `onOpenURL`; every link inside the app goes through the same router.
/// `--render-call <dir>` renders the call screen (`CallView`) off screen along the scripted demo call, muted, ended and no-key, then exits.
/// `--call-demo` opens only the call screen running the scripted demo call (`RealtimeCall.demo()`): no server, key or mic.
/// `--render-machine-move <dir>` renders Settings → Move off screen in each state from fixtures, then exits.
/// `--orbs` opens only the voice orb gallery (`OrbStatesPanel`), for checking the Thinking Orbs mapping.
/// Demo-only screenshot helpers: `--tab <n>` opens the n-th project tab, `--voice` enters voice mode, `--palette` opens ⌘K.
/// `--playbook [workspace]` opens the Playbook sheet (on its Global tab, or on the selected Workspace's override).
@main
struct ShephrdApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    /// One `AppStore` per server, shared by the windows on it (`StoreRegistry`). Each window picks its own server.
    @State private var registry: StoreRegistry
    private let orbsOnly = ProcessInfo.processInfo.arguments.contains("--orbs")
    private let callDemo = ProcessInfo.processInfo.arguments.contains("--call-demo")

    init() {
        let args = ProcessInfo.processInfo.arguments
        if args.contains("--self-check") { SelfCheckRunner.runAndExit() }
        if let i = args.firstIndex(of: "--bench-chat"), i + 2 < args.count { ChatBench.runAndExit(workspaceId: args[i + 1], out: args[i + 2]) }
        if let i = args.firstIndex(of: "--render-closed-sessions"), i + 1 < args.count { ClosedSessionsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-needs-you-floating"), i + 1 < args.count { FloatingShellSnapshot.renderNeedsYouAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-orbs"), i + 1 < args.count { OrbSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-shell-steps"), i + 1 < args.count { ShellStepsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-reply-commands"), i + 1 < args.count { ReplyCommandSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-streaming"), i + 1 < args.count { StreamingSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-rich"), i + 1 < args.count { RichSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-call"), i + 1 < args.count { CallSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-media"), i + 1 < args.count { MediaSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-decisions"), i + 1 < args.count { DecisionSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-prompts"), i + 1 < args.count { PromptSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-cloud-link"), i + 1 < args.count { CloudLinkSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-offline-chat"), i + 1 < args.count { OfflineChatSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-replies"), i + 1 < args.count { ReplySnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-session-rows"), i + 1 < args.count { SessionRowSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-system-chips"), i + 1 < args.count { SystemChipSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-relays"), i + 1 < args.count { RelaySnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-chat"), i + 2 < args.count { ChatSnapshot.renderAndExit(paneId: args[i + 1], to: args[i + 2]) }
        if let i = args.firstIndex(of: "--render-side-chat"), i + 1 < args.count { SideChatSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-workspace"), i + 2 < args.count {
            WorkspaceSnapshot.renderAndExit(workspaceId: args[i + 1], to: args[i + 2], demo: args.contains("--demo"))
        }
        if let i = args.firstIndex(of: "--render-tab-close"), i + 1 < args.count { TabCloseSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-todo-open"), i + 1 < args.count { TodoOpenSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-session-todos"), i + 1 < args.count { SessionTodosSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-plan-todos"), i + 1 < args.count { PlanTodosSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-session-needs-you"), i + 1 < args.count { SessionNeedsYouSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-attachments"), i + 1 < args.count { AttachmentsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-composer-focus"), i + 1 < args.count { ComposerFocusSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-slash"), i + 1 < args.count { SlashSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-sent-attachments"), i + 1 < args.count { SentAttachmentsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-project-header"), i + 1 < args.count { ProjectHeaderSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-harness-marks"), i + 1 < args.count { HarnessMarkSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-workspace-header"), i + 1 < args.count { WorkspaceHeaderSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-notification-open"), i + 1 < args.count { NotificationOpenSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-merge-confirm"), i + 1 < args.count { MergeConfirmSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-open-board"), i + 1 < args.count { OpenBoardSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-overview"), i + 1 < args.count { OverviewSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-overview-tabs"), i + 1 < args.count { OverviewSnapshot.renderTabsAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-command-palette"), i + 1 < args.count { CommandPaletteSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-shortcuts"), i + 1 < args.count { ShortcutsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-workspace-standup"), i + 1 < args.count { WorkspaceStandupSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-outcome-cards"), i + 1 < args.count { OutcomeCardsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-load"), i + 1 < args.count { LoadSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-queued"), i + 1 < args.count { QueuedInputsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-card-fixtures"), i + 1 < args.count { OutcomeCardsSnapshot.renderFixturesAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-card-json"), i + 2 < args.count { OutcomeCardsSnapshot.renderJSONAndExit(json: args[i + 1], to: args[i + 2]) }
        if let i = args.firstIndex(of: "--render-card-media"), i + 2 < args.count { CardMediaSnapshot.renderAndExit(json: args[i + 1], to: args[i + 2]) }
        if let i = args.firstIndex(of: "--render-needs-you-narrow"), i + 1 < args.count { NeedsYouNarrowSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-secret-file"), i + 1 < args.count { SecretFileSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-secret-howto"), i + 1 < args.count { SecretHowToSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-recovery"), i + 1 < args.count {
            let wire = args.firstIndex(of: "--wire").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil }
            RecoverySnapshot.renderAndExit(to: args[i + 1], wire: wire)
        }
        if let i = args.firstIndex(of: "--render-phone-access"), i + 1 < args.count { PhoneAccessSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-public-host"), i + 1 < args.count { PublicHostSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-keys"), i + 1 < args.count {
            let json = args.firstIndex(of: "--json").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil }
            KeysSnapshot.renderAndExit(to: args[i + 1], json: json)
        }
        if let i = args.firstIndex(of: "--render-composio"), i + 1 < args.count {
            let search = args.firstIndex(of: "--search").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? ""
            ComposioSnapshot.renderAndExit(to: args[i + 1], demo: args.contains("--demo"), search: search)
        }
        if let i = args.firstIndex(of: "--render-instabox"), i + 1 < args.count { InstaboxSnapshot.renderAndExit(to: args[i + 1], live: args.contains("--live")) }
        if let i = args.firstIndex(of: "--render-repair-phones"), i + 1 < args.count { RepairPhonesSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-machines"), i + 1 < args.count { MachinesSnapshot.renderAndExit(to: args[i + 1], worst: args.contains("--worst")) }
        if let i = args.firstIndex(of: "--render-mac-mode"), i + 1 < args.count { MacModeSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-setup"), i + 1 < args.count { SetupSnapshot.renderAndExit(to: args[i + 1], live: args.contains("--live")) }
        if let i = args.firstIndex(of: "--render-machine-move"), i + 1 < args.count { MachineMoveSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-settings"), i + 1 < args.count { SettingsShellSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-agent-config"), i + 1 < args.count { AgentConfigSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-supervisor-settings"), i + 1 < args.count { SupervisorSettingsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-prodwatch-settings"), i + 1 < args.count { ProdWatchSettingsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-prodwatch-connect"), i + 1 < args.count { ProdWatchConnectSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-workspace-prodwatch"), i + 1 < args.count { WorkspaceProdWatchSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-workspace-drawer"), i + 1 < args.count { WorkspaceDrawerSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-workspace-prs"), i + 1 < args.count { WorkspacePullRequestsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-pr-viewer"), i + 1 < args.count { PRViewerSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-pr-review-bar"), i + 1 < args.count { PRReviewBarSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-scheduler-logs"), i + 1 < args.count { SchedulerLogsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-workspace-sessions"), i + 1 < args.count { WorkspaceSessionsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-workspace-artifacts"), i + 1 < args.count { WorkspaceArtifactsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-canvas"), i + 1 < args.count { CanvasSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-figma"), i + 1 < args.count { FigmaSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-updates"), i + 1 < args.count { UpdatesSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-terminal"), i + 1 < args.count { TerminalSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-takeover-fullbleed"), i + 1 < args.count { TakeoverFullBleedSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-takeover"), i + 1 < args.count { TakeoverSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-dev"), i + 1 < args.count { DevSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-mismatch"), i + 1 < args.count { VersionMismatchSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-agent-tools"), i + 1 < args.count { AgentToolsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-skills"), i + 1 < args.count { SkillsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-workspace-skills"), i + 1 < args.count { WorkspaceSkillsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-agent-info"), i + 1 < args.count { AgentInfoSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-add-workspace-github"), i + 1 < args.count { AddWorkspaceGitHubSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-add-workspace"), i + 1 < args.count { AddWorkspaceSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-clone-workspace"), i + 3 < args.count {
            CloneWorkspaceSnapshot.renderAndExit(to: args[i + 1], repoUrl: args[i + 2], parentDir: args[i + 3])
        }
        if let i = args.firstIndex(of: "--render-ideas"), i + 1 < args.count { IdeaSnapshot.renderIdeasAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-new-idea"), i + 1 < args.count { IdeaSnapshot.renderNewIdeaAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-idea-rename"), i + 1 < args.count { IdeaSnapshot.renderIdeaRenameAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-idea-steps"), i + 1 < args.count { IdeaSnapshot.renderIdeaStepsAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-idea-stages"), i + 1 < args.count { IdeaSnapshot.renderIdeaStagesAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-idea-cards"), i + 1 < args.count { IdeaSnapshot.renderIdeaCardsAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-idea-stuck"), i + 1 < args.count { IdeaSnapshot.renderIdeaStuckAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-ideas-live"), i + 1 < args.count { IdeaLiveSnapshot.renderAndExit(ideaId: nil, to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-idea"), i + 2 < args.count { IdeaLiveSnapshot.renderAndExit(ideaId: args[i + 1], to: args[i + 2]) }
        if let i = args.firstIndex(of: "--render-server-switcher"), i + 1 < args.count {
            let pair = args.firstIndex(of: "--pair").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil }
            ServerSwitcherSnapshot.renderAndExit(to: args[i + 1], pair: pair)
        }
        if let i = args.firstIndex(of: "--render-server-windows"), i + 1 < args.count {
            let value = { (flag: String) in args.firstIndex(of: flag).flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } }
            ServerWindowsSnapshot.renderAndExit(to: args[i + 1], remote: value("--remote") ?? "http://127.0.0.1:4872/api",
                                                remoteName: value("--remote-name") ?? "Remote server", readOnly: args.contains("--read-only"))
        }
        if let i = args.firstIndex(of: "--render-archive-cards"), i + 1 < args.count { ArchiveCardsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-sidebar-tabs"), i + 1 < args.count { SidebarTabsSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-floating-shell"), i + 1 < args.count { FloatingShellSnapshot.renderAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-shell-side-chat"), i + 1 < args.count { FloatingShellSnapshot.renderSideChatAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-chat-left"), i + 1 < args.count { FigmaSnapshot.renderChatLeftAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-side-chat-shell"), i + 1 < args.count { FloatingShellSnapshot.renderSideChatShellAndExit(to: args[i + 1]) }
        if let i = args.firstIndex(of: "--render-logo-sheet"), i + 2 < args.count {
            LogoSheetSnapshot.renderAndExit(sheet: args[i + 1], to: args[i + 2])
        }
        if let i = args.firstIndex(of: "--render-sidebar"), i + 1 < args.count {
            let logos = args.firstIndex(of: "--logos").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil }
            SidebarSnapshot.renderAndExit(to: args[i + 1], logos: logos)
        }
        MoveScratch.removeLeftovers()
        let demo = args.contains("--demo") || ProcessInfo.processInfo.environment["SHEPHRD_DEMO"] == "1"
        let registry = StoreRegistry(demo: demo)
        _registry = State(initialValue: registry)
        // Notification clicks go to a window on the server that posted them (`StoreRegistry.route`).
        MacNotifications.shared.router = { [weak registry] url, server in registry?.route(url, server: server) }
    }

    var body: some Scene {
        // A window per request: `WindowRequest` names its server (nil for the launch window, which uses its saved one).
        WindowGroup("Shephrd", for: WindowRequest.self) { $request in
            if orbsOnly {
                OrbStatesPanel(size: 110)
                    .padding(28)
                    .frame(width: 900, height: 280)
                    .background(Theme.page)
                    .appAppearance()
            } else if callDemo {
                CallDemoWindow().appAppearance()
            } else {
                ServerWindow(request: request).environment(registry)
            }
        }
        .handlesExternalEvents(matching: ["*"])
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1440, height: 900)
        .commands { ShephrdCommands(registry: registry) }
        // Settings → Phone, Apps and Agent tools talk to the server of the window used last.
        Settings { SettingsRoot().environment(registry) }
        // Dev mode (Settings → General): this app's log, its requests and the server's log. Opened from the View menu.
        Window("Developer Tools", id: "dev") { DevRoot().environment(registry) }
            .defaultSize(width: 980, height: 620)
    }
}

/// The menu bar's commands, on the key window's store and layout (`focusedSceneValue` in `ServerWindow`). With no
/// Shephrd window key (Settings in front, every window closed) they are disabled.
struct ShephrdCommands: Commands {
    let registry: StoreRegistry
    @FocusedValue(\.appStore) private var store
    @FocusedValue(\.windowLayout) private var layout
    @FocusedValue(\.windowServer) private var windowServer
    @Environment(\.openWindow) private var openWindow
    @AppStorage(DevMode.key) private var devMode = false

    /// ⌘N: a new window on the key window's server, else on the server used last.
    static func newWindowRequest(from keyWindowServer: String?, registry: StoreRegistry) -> WindowRequest {
        WindowRequest(serverId: registry.resolve(keyWindowServer ?? registry.lastServer))
    }

    var body: some Commands {
        CommandGroup(after: .appInfo) { CheckForUpdatesCommand() }
        CommandGroup(replacing: .newItem) {
            // ⌘N opens on the server of the window it came from.
            Button("New Window") { openWindow(value: Self.newWindowRequest(from: windowServer?.serverId, registry: registry)) }
                .shortcut(.newWindow)
            if !registry.demo && registry.connections.connections.count > 1 {
                Menu("Open Server in New Window") {
                    ForEach(registry.connections.connections) { c in
                        Button(c.name + (c.isRemote ? " · \(c.hostLabel)" : "")) { openWindow(value: WindowRequest(serverId: c.id)) }
                    }
                }
            }
        }
        // ⌘W closes the selected Session or Project tab (the × path), not the window.
        CommandGroup(replacing: .saveItem) {
            Button("Close Tab") {
                if case .terminal(let id)? = store?.selectedTab { store?.closeTerminal(id) }
                else if let store, let id = store.closableSelectedTab { store.requestClose(id) }
            }
            .shortcut(.closeTab)
            .disabled(!(store?.selectedTab.isTerminal ?? false) && (store?.closableSelectedTab == nil || store?.tabClose != nil))
        }
        CommandGroup(after: .toolbar) {
            // Only while Developer mode is on (Settings → General).
            Button("Developer Tools") { openWindow(id: "dev") }
                .shortcut(.devTools)
                .disabled(!devMode)
            // A shell on the server's machine as a tab of this Workspace (also in the tab strip's +).
            Button("New Terminal") { if let ws = store?.selectedWorkspace { store?.openTerminal(in: ws) } }
                .shortcut(.terminal)
                .disabled(store?.selectedWorkspace == nil)
            // The floating shell (`LayoutPrefs`): ⌃⌘S is macOS's sidebar shortcut (⌘S stays Save's).
            Button("Toggle Sidebar") { layout?.toggleSidebar() }
                .shortcut(.toggleSidebar)
                .disabled(layout == nil)
            Button("Toggle Side Chat") { layout?.toggleSideChat() }
                .shortcut(.toggleSideChat)
                .disabled(layout == nil)
            // Shephrd's window as a pending image in the side chat's composer (`WindowCapture`); opens the panel.
            Button("Attach Screenshot") { if let store { WindowCapture.attach(NSApp.keyWindow, to: store) } }
                .shortcut(.attachScreenshot)
                .disabled(store?.selectedWorkspace == nil)
            // A taken-over Session's details column, floating over its full-bleed terminal (`TakeoverStage`).
            Button("Toggle Details") { layout?.toggleTakeoverDetail() }
                .shortcut(.toggleDetails)
                .disabled(layout == nil || !(store?.isTakenOverTabSelected ?? false))
            // The pages' floating Needs-you bar (#177): collapses to its pill and back.
            Button("Toggle Inbox") { layout?.toggleNeedsYou() }
                .shortcut(.needsYou)
                .disabled(layout == nil)
            // The sidebar's Workspaces | Ideas tabs (`SidebarTabs`); a two-finger swipe on the sidebar does the same.
            Button("Show Workspaces") { store?.showSidebarTab(.workspaces) }
                .shortcut(.showWorkspaces)
                .disabled(store == nil)
            Button("Show Ideas") { store?.showSidebarTab(.ideas) }
                .shortcut(.showIdeas)
                .disabled(store == nil)
            Button("Previous Sidebar Tab") { if let t = store?.adjacentSidebarTab(-1) { store?.showSidebarTab(t) } }
                .shortcut(.previousSidebarTab)
                .disabled(store?.adjacentSidebarTab(-1) == nil)
            Button("Next Sidebar Tab") { if let t = store?.adjacentSidebarTab(1) { store?.showSidebarTab(t) } }
                .shortcut(.nextSidebarTab)
                .disabled(store?.adjacentSidebarTab(1) == nil)
            Button("Machines") { store?.openMachines() }
                .shortcut(.machines)
                .disabled(store == nil)
            Divider()
            Button("Jump to Workspace or Project…") { store?.showPalette.toggle() }
                .shortcut(.jumpTo)
                .disabled(store == nil)
            Button("Book Time with an Agent…") { store?.showBooking = true }
                .shortcut(.bookTime)
                .disabled(store == nil)
            Button("Playbook…") { store?.showPlaybook = true }
                .shortcut(.playbook)
                .disabled(store == nil)
        }
        CommandGroup(after: .help) {
            Button("Keyboard Shortcuts") { store?.showShortcuts = true }
                .shortcut(.showShortcuts)
                .disabled(store == nil)
        }
        // ⌘-arrows navigate when the composer is empty or no text field has focus; with text in the composer they
        // keep their text meaning (start/end of line or text) and ⌥⌘-arrows navigate instead. An item at the end
        // of its list is disabled, so the key falls through to the text field.
        CommandMenu("Navigate") {
            Button("Previous Workspace") { store?.navigate(.up) }
                .shortcut(.previousWorkspace)
                .disabled(store?.adjacentWorkspace(-1) == nil)
            Button("Next Workspace") { store?.navigate(.down) }
                .shortcut(.nextWorkspace)
                .disabled(store?.adjacentWorkspace(1) == nil)
            Button("Previous Tab") { store?.navigate(.left) }
                .shortcut(.previousTab)
                .disabled(store?.adjacentTab(-1) == nil)
            Button("Next Tab") { store?.navigate(.right) }
                .shortcut(.nextTab)
                .disabled(store?.adjacentTab(1) == nil)
            Divider()
            Section("While Typing in the Composer") {
                Button("Previous Workspace") { store?.navigate(.up, force: true) }
                    .shortcut(.previousWorkspaceTyping)
                    .disabled(store?.adjacentWorkspace(-1) == nil)
                Button("Next Workspace") { store?.navigate(.down, force: true) }
                    .shortcut(.nextWorkspaceTyping)
                    .disabled(store?.adjacentWorkspace(1) == nil)
                Button("Previous Tab") { store?.navigate(.left, force: true) }
                    .shortcut(.previousTabTyping)
                    .disabled(store?.adjacentTab(-1) == nil)
                Button("Next Tab") { store?.navigate(.right, force: true) }
                    .shortcut(.nextTabTyping)
                    .disabled(store?.adjacentTab(1) == nil)
            }
        }
    }
}

/// Settings (⌘,): the editor file links open in, the primary harness new agents start on, this Mac's Needs-you
/// notifications, phone access over the same Wi-Fi, outside apps through Composio (Apps), Sessions in cloud boxes (Instabox), the MCP servers and
/// skills orchestrators get (Agent tools), and what Shephrd remembers (Memory). The harnesses and models agents run on
/// (primary agent, Workers, the Workspace agents' model and Claude endpoint) are all in General → Agents.
struct SettingsView: View {
    var body: some View {
        @Bindable var updater = AppUpdate.shared
        // The sidebar's aqua badges: what each page reported as waiting on you, plus a waiting app update.
        var badges = SettingsBadges.shared.counts
        if updater.available { badges[.updates] = max(badges[.updates, default: 0], 1) }
        return SettingsShell(selection: $updater.settingsTab, badges: badges) { tab in
            switch tab {
            case .general: GeneralSettingsView()
            case .setup: SetupSettingsView()
            case .updates: UpdatesSettingsView()
            case .phone: PhoneAccessView()
            case .apps: ComposioSettingsView()
            case .instabox: InstaboxSettingsView()
            case .keys: KeysSettingsView()
            case .artifactHost: PublicHostSettingsView()
            case .memory: MemorySettingsView()
            case .agentTools: AgentToolsSettingsView()
            case .skills: SkillsSettingsView()
            case .supervisor: SupervisorSettingsView()
            case .prodwatch: ProdWatchSettingsView()
            case .automations: AutomationsSettingsView()
            case .move: MachineMoveView()
            }
        }
        .appAppearance()
    }
}

/// Settings → General: this Mac's mode, the harnesses new agents run on, file links, notifications and Developer mode.
///
/// Aqua redesign: Appearance comes first (System / Light / Dark, `Appearance.key`; every window follows it through
/// `.appAppearance()`).
struct GeneralSettingsView: View {
    @Environment(AppStore.self) private var store
    @AppStorage(Appearance.key) private var appearance = Appearance.system.rawValue
    @AppStorage("editor") private var editor = Links.Editor.auto.rawValue
    @AppStorage(MacNotifications.mutedKey) private var notificationsMuted = false
    @AppStorage(DevMode.key) private var devMode = false
    @Environment(\.openWindow) private var openWindow
    /// `GET /api/settings`: nil until it loads (or on a server without the route — then the pickers stay hidden).
    @State private var harness: HarnessSettings?
    @State private var savingHarness = false
    @State private var harnessError: String?
    @State private var migrationJobs: [SessionMigrationJob] = []
    /// `GET /api/orchestrator/harness`: what the Workspace agents run on, shared with the model block below. It is
    /// refetched after every save, on appear and when the app comes forward (it was read once, which let a label outlive
    /// a change made elsewhere). Only eve differs from the primary agent; nil (not loaded, or a failed read) leaves the rows out.
    @State private var workspaceAgent: OrchestratorHarnessStore
    private let previewEndpoint: OrchestratorModelStatus?
    private let previewModels: [OrchestratorModelOption]
    /// The Supervisor's own harness and model (`GET /api/supervisor/harness`); `.unsupported` on a server without the route.
    @State private var supervisorHarness: SupervisorHarnessStore
    private let previewSupervisor: SupervisorPreview?

    /// Fixtures for `--render-settings`: the Supervisor control with no server.
    struct SupervisorPreview {
        var models: [OrchestratorModelOption] = []
        var typed: String?
        var error: String?
    }

    /// `previewHarness`: off-screen renders (`--render-settings`) draw the pickers with no server.
    init(previewHarness: HarnessSettings? = nil, previewWorkspaceChat: OrchestratorHarnessStatus? = nil,
         previewEndpoint: OrchestratorModelStatus? = nil, previewModels: [OrchestratorModelOption] = [],
         previewSupervisorHarness: SupervisorHarnessStore? = nil, previewSupervisor: SupervisorPreview? = nil) {
        _supervisorHarness = State(initialValue: previewSupervisorHarness ?? SupervisorHarnessStore())
        self.previewSupervisor = previewSupervisor
        _harness = State(initialValue: previewHarness)
        _workspaceAgent = State(initialValue: OrchestratorHarnessStore(status: previewWorkspaceChat))
        self.previewEndpoint = previewEndpoint
        self.previewModels = previewModels
    }

    /// The Workspace agents run on eve, not on the primary agent.
    private var onEve: Bool { workspaceAgent.status?.driver == .eve }

    var body: some View {
        SettingsPage(status: SettingsStatusText.make("", "This Mac and this window.")) {
            SettingsSection(title: "Appearance") {
                SettingsRow(title: "Theme", subtitle: "Light, dark, or whatever macOS is set to") {
                    SettingsSegmented("Theme", selection: $appearance, options: Appearance.allCases.map { ($0.rawValue, $0.title) })
                }
            }

            MacModeSettings()

            SettingsSection(title: "Agents", footer: harness == nil ? nil : "The primary agent runs new sessions and Workspace chats. Changing it switches Workspace chats at the end of their turn. Open local Sessions get an Outdated banner and move when you choose, keeping their plan, worktree and recent conversation. eve runs Workspace chats only, on an OpenAI-compatible model (Workspace agent model below), and stays when the primary agent changes. Workers keep their own setting. Cloud sessions currently use Claude.") {
                if let harness {
                    SettingsRow(icon: "person.crop.circle", title: "Primary agent", subtitle: onEve ? "Runs new sessions" : "Runs new sessions and Workspace chats") {
                        SettingsSegmented("Primary agent", selection: Binding(
                            get: { harness.orchestrator },
                            set: { kind in saveHarness { $0.orchestrator = kind } }
                        ), options: TabAgentKind.allCases.map { ($0, $0.displayName) })
                    }
                    if workspaceAgent.status != nil {
                        SettingsRow(icon: "bubble.left.and.bubble.right", title: "Workspace chats run on", subtitle: onEve ? "eve, on an OpenAI-compatible model" : "The primary agent") {
                            SettingsSegmented("Workspace chats run on", selection: Binding(
                                get: { onEve },
                                set: { eve in saveWorkspaceChat(eve: eve) }
                            ), options: [(false, "Primary agent"), (true, "eve")])
                        }
                    }
                    SettingsRow(icon: "hammer", title: "New Workers run on", subtitle: "The harness a Worker starts on") {
                        SettingsSegmented("New Workers run on", selection: Binding(
                            get: { harness.worker },
                            set: { kind in saveHarness { $0.worker = kind } }
                        ), options: TabAgentKind.allCases.map { ($0, $0.displayName) })
                    }
                    AgentConfigSettingsRows(model: store.agentConfig)
                } else if store.demo {
                    SettingsRow(icon: "person.crop.circle", title: "Primary agent", subtitle: "Not available in demo mode")
                } else {
                    SettingsSkeleton(rows: 2)
                }
            }
            .disabled(savingHarness)

            // The model the Workspace agents run, and Claude's endpoint: it saves explicitly (it restarts them), so it is
            // outside the instant-save pickers' `.disabled`. Hidden in demo and on a server without the route.
            if !store.demo || previewEndpoint != nil, workspaceAgent.status != nil {
                WorkspaceAgentModelSection(harness: workspaceAgent, previewEndpoint: previewEndpoint, previewModels: previewModels)
            }

            // The Supervisor's own harness and model. Hidden in demo; "not available" on a server without the route.
            if !store.demo || previewSupervisor != nil {
                SupervisorHarnessSection(harness: supervisorHarness, previewModels: previewSupervisor?.models,
                                         previewTyped: previewSupervisor?.typed, previewError: previewSupervisor?.error)
            }

            if let harnessError { SettingsNotice(text: harnessError) }
            let pending = migrationJobs.filter { $0.state == "queued" || $0.state == "migrating" }.count
            if pending > 0 {
                SettingsNotice(text: "\(pending) session migration(s) pending. Active turns, approvals and high Mac load finish first.", isError: false)
            }
            ForEach(migrationJobs.filter { $0.state == "failed" }, id: \.orchestratorId) { job in
                SettingsNotice(text: "\(store.orchestrator(job.orchestratorId)?.displayName ?? job.orchestratorId): \(job.error ?? "Migration failed") — retry from the session's Migrate menu.")
            }

            SettingsSection(title: "Files", footer: store.isRemote ? "File links open only for This Mac. \(store.serverName)'s files are on that box." : nil) {
                SettingsRow(icon: "doc.text", title: "Open file links in") {
                    SettingsMenuPicker("Open file links in", selection: $editor, options: Links.Editor.allCases.map { ($0.rawValue, $0.label) })
                }
            }

            SettingsSection(title: "Notifications", footer: "A notification for each new Needs-you card: a decision, an answer, a PR or plan ready, a blocked Session. This Mac only; the phone has its own switch.") {
                // This Mac only: the phone has its own switch (and the server stops pushing to it while it is off).
                SettingsRow(icon: "bell", title: "Notify me when something needs me") {
                    Toggle("Notify me when something needs me", isOn: Binding(get: { !notificationsMuted }, set: { notificationsMuted = !$0 })).labelsHidden().toggleStyle(.settingsSwitch)
                }
            }

            SettingsSection(title: "Developer", footer: devMode ? "Shows this app's log, every call it makes to the server (method, path, status, time, request id; never a body) and the server's log, read-only and redacted. Click a request id to see the server's lines for that call." : "Adds Developer Tools to the View menu (⌥⌘L): this app's log, its requests to the server, and the server's own log.") {
                SettingsRow(icon: "wrench.and.screwdriver", title: "Developer mode") {
                    Toggle("Developer mode", isOn: $devMode).labelsHidden().toggleStyle(.settingsSwitch)
                }
                if devMode {
                    SettingsRow(icon: "terminal", title: "Developer Tools") {
                        Button("Open") { openWindow(id: "dev") }
                    }
                    .motionTransition(Motion.item)
                }
            }
        }
        // Skeleton → pickers, a save pending → saved or failed, the Developer Tools row, the migration notes.
        .motion(value: harness == nil)
        .motion(Motion.quick, value: savingHarness)
        .motion(value: workspaceAgent.status)
        .motion(value: harnessError)
        .motion(value: devMode)
        .motion(value: migrationJobs.map(\.state))
        // In --demo `api` is still the live localhost client: leave the pickers out rather than touch a real server.
        .task(id: store.serverId) {
            guard !store.demo else { return }
            harness = try? await store.api.harnessSettings()
            await workspaceAgent.refresh { try await store.api.orchestratorHarness() }
            var tick = 0
            while !Task.isCancelled {
                migrationJobs = (try? await store.api.send([SessionMigrationJob].self, "GET", "session-migrations")) ?? []
                tick += 1
                // A change from the phone or another window: look again every ten seconds, never mid-save.
                if tick % 5 == 0, !savingHarness { await workspaceAgent.refresh { try await store.api.orchestratorHarness() } }
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            guard !store.demo, !savingHarness else { return }
            Task { await workspaceAgent.refresh { try await store.api.orchestratorHarness() } }
        }
    }

    /// A picker moved: optimistic, then `PUT /api/settings` answers the stored object (the phone may have moved the other level).
    private func saveHarness(_ edit: (inout HarnessSettings) -> Void) {
        guard var next = harness else { return }
        edit(&next)
        savingHarness = true
        harnessError = nil
        Task {
            defer { savingHarness = false }
            do {
                harness = try await store.api.setHarnessSettings(next)
                // A new primary moves the Workspace agents with it (unless they run on eve): read what they run on now.
                await workspaceAgent.refresh { try await store.api.orchestratorHarness() }
            } catch { harnessError = error.localizedDescription }
        }
    }

    /// "Workspace chats run on" moved: optimistic, then `PUT /api/orchestrator/harness` answers what is in effect.
    /// eve is its own driver. "Primary agent" clears the setting (all three fields null), so the Workspace agents
    /// inherit the primary agent and the primary itself is left as it is. The model is cleared both ways: an eve model
    /// id means nothing to Codex or Devin, and the reverse.
    private func saveWorkspaceChat(eve: Bool) {
        guard let previous = workspaceAgent.status, eve != onEve else { return }
        if eve { workspaceAgent.show(OrchestratorHarnessStatus(driver: .eve, harness: .eve, model: nil)) }
        savingHarness = true
        harnessError = nil
        Task {
            defer { savingHarness = false }
            do {
                workspaceAgent.apply(try await store.api.setOrchestratorHarness(eve
                    ? OrchestratorHarnessUpdate(driver: .set(.eve), harness: .set(.eve), model: .clear)
                    : OrchestratorHarnessUpdate(driver: .clear, harness: .clear, model: .clear)))
            } catch {
                workspaceAgent.apply(previous)
                harnessError = error.localizedDescription
            }
        }
    }
}

/// Makes a plain `swift run` binary behave like an app: a Dock icon, a menu bar, and focus on launch.
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        // Needs-you notifications: become their delegate before a click that launched the app is delivered.
        MacNotifications.shared.install()
        HangWatchdog.start()
        if CommandLine.arguments.contains("--test-notification") { MacNotifications.shared.postTest() }
        // `SHEPHRD_NO_ACTIVATE=1`: open the window without taking focus (measurement and screenshot runs while you work).
        if ProcessInfo.processInfo.environment["SHEPHRD_NO_ACTIVATE"] != "1" { NSApp.activate(ignoringOtherApps: true) }
        applyWindowSize()
        // Releases: now, then every 4 hours (also says to a relaunch helper that this version started).
        MainActor.assumeIsolated { AppUpdate.shared.startChecking() }
    }

    /// Screenshot helper: `--window-size <w>x<h>` (points) resizes the main window once it exists.
    private func applyWindowSize() {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "--window-size"), i + 1 < args.count else { return }
        let parts = args[i + 1].split(separator: "x").compactMap { Double($0) }
        guard parts.count == 2 else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            guard let window = NSApp.windows.first(where: { $0.isVisible && $0.canBecomeMain }) else { return }
            window.setFrame(NSRect(x: 40, y: 40, width: parts[0], height: parts[1]), display: true)
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
