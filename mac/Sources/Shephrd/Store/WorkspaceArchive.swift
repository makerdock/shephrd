import Foundation

/// When a Workspace may archive itself, and what keeps it out of Archive. Pure (the store passes its readings in), so the
/// 3-day edge is tested with an injected clock (`WorkspaceArchiveTests`). Server side: `Workspace.lastActivityAt`
/// (`server/src/workspace-agent/last-activity.ts`).
enum WorkspaceArchive {
    /// A Workspace archives itself only after this long with no activity: 3 days, in ms.
    static let idleLimit: Double = 3 * 24 * 60 * 60 * 1000

    /// True once `lastActivity` (ms; 0 = never) is at least `idleLimit` before `now`: 2 days 23 hours stays, 3 days archives.
    static func isIdleLongEnough(lastActivity: Double, now: Double) -> Bool {
        now - lastActivity >= idleLimit
    }

    /// Queued or running work: a Session, Project or Worker working (`running`, counted by the store), a Session row
    /// that is queued, running, blocked or needs you (cloud boxes are rows too, and so is a launch still waiting for
    /// a slot, which has no tab), a launch in the local queue (`local-queue.json`, as `systemLoad.slots.queue`) for this
    /// Workspace, or the Workspace agent working or with inputs queued.
    static func isBusy(_ ws: Workspace, running: Int, slotQueue: [SlotQueueItem]) -> Bool {
        if running > 0 { return true }
        if ws.agentSessions.contains(where: { $0.state.isActive }) { return true }
        if slotQueue.contains(where: { $0.workspaceId == ws.id }) { return true }
        if let agent = ws.workspaceAgent {
            if (agent.queued ?? 0) > 0 || agent.status == .working || agent.status == .starting { return true }
        }
        return false
    }
}
