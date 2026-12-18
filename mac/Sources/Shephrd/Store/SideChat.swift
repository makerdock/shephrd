import Foundation
import Observation

/// One chat the right side panel can mount (`SideChatPanel`): the Supervisor (the default; its pane is `Supervisor.paneId`,
/// the same transcript as the Overview's Supervisor page), the Workspace agent, a Session/Project's lead (or another
/// agent in its tab), or a Worker it spawned. Any of them renders through `ChatView(paneId:)`: the Workspace agent's
/// headless pane is `agent:<workspaceId>`, the rest are herdr panes (`GET /agents/:paneId/content`).
struct SideChatTarget: Identifiable, Hashable {
    enum Kind: Hashable { case supervisor, workspaceAgent, project, worker }

    var paneId: String
    var kind: Kind
    /// What the picker and the panel header say ("Workspace agent", "Share links staging", a Worker's topic).
    var label: String
    /// The second line: the Project a Worker belongs to, an agent's kind.
    var detail: String?
    /// The Session/Project the pane belongs to; nil for the Workspace agent.
    var orchestratorId: String?
    var status: AgentStatus?

    var id: String { paneId }
}

/// The side panel's per-Workspace mount: which chat it shows, kept in UserDefaults as `sideChat.mount.<workspaceId>`,
/// and a request for the panel's composer to take keyboard focus (`openInSideChat`, or a pick in the picker). The
/// panel's composer never takes focus on its own, so it can't steal it from the main chat's.
@MainActor
@Observable
final class SideChatState {
    /// Mounts set this run, by Workspace id. A Workspace not in here reads its saved mount from the prefs.
    var mounts: [String: String] = [:]
    /// Set to put keyboard focus in the side panel's composer; the composer sets it back once it has taken it. A flag,
    /// not a counter: the panel (or a freshly mounted chat) may appear after the request was made.
    var wantsFocus = false
    /// Bumped by `openInSideChat(paneId:)`: `RootView` answers each bump with `LayoutPrefs.showSideChat()`, so store-side
    /// callers (a row's menu, a sheet, a link) can open the panel without reaching the window's layout.
    var openRequest = 0
    /// Images waiting to go into a side composer's box (`queueSideChatImage`), by that box's draft key. The composer showing
    /// the key takes them (`Composer.takeQueued`) and they become its pending attachments, removable until sent.
    var pending: [String: [ComposerAttachment]] = [:]

    static func mountKey(_ workspaceId: String) -> String { "sideChat.mount.\(workspaceId)" }
    /// The draft key of the side panel's composer on chat `paneId` (apart from the main page's box on the same chat).
    static func draftKey(_ paneId: String) -> String { paneId + "#side" }
}

extension AppStore {
    /// Every chat the side panel can mount for `ws`, in picker order: the Supervisor, the Workspace agent, then each Session/Project's
    /// lead, the other agents in its tab and its Workers.
    func sideChatTargets(in ws: Workspace) -> [SideChatTarget] {
        var out = [SideChatTarget(paneId: Supervisor.paneId, kind: .supervisor, label: "Supervisor",
                                  detail: "Every Workspace", orchestratorId: nil, status: agentState(Supervisor.id).status.agentStatus),
                   SideChatTarget(paneId: AppStore.agentPane(ws.id), kind: .workspaceAgent, label: "Workspace agent",
                                  detail: ws.displayName, orchestratorId: nil, status: agentState(ws.id).status.agentStatus)]
        var seen: Set<String> = Set(out.map(\.paneId))
        for o in projects(in: ws) {
            for (i, a) in o.agents.enumerated() where seen.insert(a.paneId).inserted {
                let label = i == 0 ? o.displayName : "\(o.displayName) · @\(a.handle ?? a.kind)"
                out.append(SideChatTarget(paneId: a.paneId, kind: .project, label: label,
                                          detail: i == 0 ? ProjectSummary.subtitle(o, plan: plan(for: o), prompt: prompts[o.leadPaneId]) : (a.topic ?? a.kind),
                                          orchestratorId: o.id, status: a.status))
            }
            let todos = plan(for: o)?.allTodos ?? []
            func topic(_ pane: String) -> String? { todos.first { $0.paneId == pane }.map { $0.tag ?? $0.title } }
            for s in o.spawned where seen.insert(s.paneId).inserted {
                out.append(SideChatTarget(paneId: s.paneId, kind: .worker, label: s.topic ?? topic(s.paneId) ?? s.paneId,
                                          detail: o.displayName, orchestratorId: o.id, status: s.status))
            }
            // Workers the server listed (`GET /orchestrators/:id/workers`) that the state hasn't carried yet.
            for w in workers[o.id] ?? [] where seen.insert(w.paneId).inserted {
                out.append(SideChatTarget(paneId: w.paneId, kind: .worker, label: topic(w.paneId) ?? w.paneId,
                                          detail: o.displayName, orchestratorId: o.id, status: w.status))
            }
            // Panes the plan's todos name that neither list carries yet: still mountable ("Open in side chat" on a todo).
            for t in todos {
                guard let pane = t.paneId, seen.insert(pane).inserted else { continue }
                out.append(SideChatTarget(paneId: pane, kind: .worker, label: t.tag ?? t.title,
                                          detail: o.displayName, orchestratorId: o.id, status: nil))
            }
        }
        return out
    }

    /// The chat the side panel shows for `ws`: its last mount while that pane still exists, else the Supervisor (no saved choice, or its pane is gone).
    func sideChatTarget(for ws: Workspace) -> SideChatTarget {
        let targets = sideChatTargets(in: ws)
        let saved = sideChat.mounts[ws.id] ?? prefs.string(forKey: SideChatState.mountKey(ws.id))
        return targets.first { $0.paneId == saved } ?? targets[0]
    }

    /// Mount `paneId` in the side panel for `workspaceId` (and remember it), and give its composer keyboard focus.
    /// Opening the panel itself is the caller's (`LayoutPrefs`).
    func openInSideChat(paneId: String, workspaceId: String) {
        setSideChatMount(paneId: paneId, workspaceId: workspaceId)
        sideChat.wantsFocus = true
    }

    /// "Open in side chat" from anywhere a Session or Worker appears: mounts `paneId` in its Workspace's side panel, gives
    /// the panel's composer focus, and asks `RootView` to open the panel (`openRequest`). A pane in another Workspace
    /// selects that Workspace first, since the panel shows the selected one's chats.
    func openInSideChat(paneId: String) {
        // The Supervisor belongs to no Workspace: it mounts in the selected one's panel.
        let wsId = paneId == Supervisor.paneId ? selectedWorkspace?.id : sideChatWorkspaceId(ofPane: paneId)
        guard let wsId else {
            toast = "No agent \(paneId) in the fleet"
            return
        }
        if wsId != selectedWorkspace?.id { selectedWorkspaceId = wsId }
        openInSideChat(paneId: paneId, workspaceId: wsId)
        sideChat.openRequest &+= 1
    }

    /// The Workspace whose side panel can mount `paneId`: the Workspace agent's own, or the one holding the Project whose
    /// agent, Worker or todo it is.
    func sideChatWorkspaceId(ofPane paneId: String) -> String? {
        if let ws = AppStore.workspaceId(ofAgentPane: paneId) { return ws }
        for ws in workspaces {
            for o in ws.orchestrators {
                if o.agents.contains(where: { $0.paneId == paneId }) || o.spawned.contains(where: { $0.paneId == paneId })
                    || workers[o.id]?.contains(where: { $0.paneId == paneId }) == true
                    || plan(for: o)?.allTodos.contains(where: { $0.paneId == paneId }) == true { return ws.id }
            }
        }
        return nil
    }

    /// `requestComposerFocus`, skipped while the side panel's composer has a focus request pending (an "Open in side chat"
    /// that also switched Workspace or closed a sheet), so the main composer doesn't take the focus that was asked for.
    func requestComposerFocus(force: Bool, unlessSideChat: Bool) {
        if unlessSideChat && sideChat.wantsFocus { return }
        requestComposerFocus(force: force)
    }

    /// True on the Overview's Supervisor page, where the side chat is hidden: that page already shows the Supervisor chat.
    var supervisorPageShowing: Bool { showOverview && overviewTab == .supervisor }

    /// Queues `data` (a PNG) as a pending attachment of the side panel's composer on the chat it shows now, and opens the
    /// panel. False, with a toast, with no Workspace open or when that box already holds the most attachments.
    @discardableResult
    func queueSideChatImage(_ data: Data, name: String) -> Bool {
        guard let ws = selectedWorkspace else { return false }
        let key = SideChatState.draftKey(sideChatTarget(for: ws).paneId)
        let held = (composerAttachments[key]?.items.count ?? 0) + (sideChat.pending[key]?.count ?? 0)
        guard held < AttachmentList.maxCount else {
            toast = "At most \(AttachmentList.maxCount) attachments"
            return false
        }
        guard let attachment = AttachmentList.make(data: data, contentType: "image/png", name: name) else {
            toast = "Couldn't attach the screenshot"
            return false
        }
        // Only the shown chat's box is waiting for one: an image queued for a chat since left goes with it.
        for (k, list) in sideChat.pending where k != key { for a in list where a.ownsFile { try? FileManager.default.removeItem(at: a.file) } }
        sideChat.pending = [key: (sideChat.pending[key] ?? []) + [attachment]]
        sideChat.openRequest &+= 1
        return true
    }

    /// Remember the mount without asking for focus.
    func setSideChatMount(paneId: String, workspaceId: String) {
        sideChat.mounts[workspaceId] = paneId
        prefs.set(paneId, forKey: SideChatState.mountKey(workspaceId))
    }
}

private extension WorkspaceAgentStatus {
    /// The picker's status dot for the headless agent, in the herdr agents' terms.
    var agentStatus: AgentStatus {
        switch self {
        case .working, .starting: return .working
        case .waiting, .error: return .blocked
        default: return .idle
        }
    }
}
