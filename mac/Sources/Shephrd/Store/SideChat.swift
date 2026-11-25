import Foundation
import Observation

/// One chat the right side panel can mount (`SideChatPanel`): the Workspace agent, a Session/Project's lead (or another
/// agent in its tab), or a Worker it spawned. Any of them renders through `ChatView(paneId:)`: the Workspace agent's
/// headless pane is `agent:<workspaceId>`, the rest are herdr panes (`GET /agents/:paneId/content`).
struct SideChatTarget: Identifiable, Hashable {
    enum Kind: Hashable { case workspaceAgent, project, worker }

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

    static func mountKey(_ workspaceId: String) -> String { "sideChat.mount.\(workspaceId)" }
}

extension AppStore {
    /// Every chat the side panel can mount for `ws`, in picker order: the Workspace agent, then each Session/Project's
    /// lead, the other agents in its tab and its Workers.
    func sideChatTargets(in ws: Workspace) -> [SideChatTarget] {
        var out = [SideChatTarget(paneId: AppStore.agentPane(ws.id), kind: .workspaceAgent, label: "Workspace agent",
                                  detail: ws.displayName, orchestratorId: nil, status: agentState(ws.id).status.agentStatus)]
        var seen: Set<String> = [out[0].paneId]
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
        }
        return out
    }

    /// The chat the side panel shows for `ws`: its last mount while that pane still exists, else the Workspace agent.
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
