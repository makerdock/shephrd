import XCTest
@testable import Shephrd

/// The auto-archive rule: only after 3 idle days, never with queued or running work (`WorkspaceArchive`, `AppStore.isArchived`).
final class WorkspaceArchiveTests: XCTestCase {
    private let hour: Double = 3_600_000
    private let now: Double = 2_000_000_000_000

    /// Each test gets its own preferences suite, removed in `tearDown`: `AppStore` persists `keptAt` and the archive keys
    /// there, and a shared named suite leaked them into later tests and later runs.
    private var suiteNames: [String] = []

    override func tearDown() {
        for name in suiteNames { UserDefaults(suiteName: name)?.removePersistentDomain(forName: name) }
        suiteNames = []
        super.tearDown()
    }

    private func freshPrefs() -> UserDefaults {
        let name = "dev.shephrd.test.archive-\(UUID().uuidString)"
        suiteNames.append(name)
        return UserDefaults(suiteName: name)!
    }

    // MARK: The pure rule

    func testTwoDaysTwentyThreeHoursIsNotIdleLongEnough() {
        XCTAssertFalse(WorkspaceArchive.isIdleLongEnough(lastActivity: now - 71 * hour, now: now))
    }

    func testThreeDaysIsIdleLongEnough() {
        XCTAssertTrue(WorkspaceArchive.isIdleLongEnough(lastActivity: now - 72 * hour, now: now))
        XCTAssertTrue(WorkspaceArchive.isIdleLongEnough(lastActivity: now - 100 * hour, now: now))
    }

    // MARK: The store

    /// An open Workspace is never auto-archived, so select another one; every fixture agent is idle and 4 days quiet.
    @MainActor private func quietStore() -> (AppStore, Workspace) {
        let prefs = freshPrefs()
        let store = AppStore(demo: true, prefs: prefs)
        DemoData.load(into: store)
        store.archivedWorkspaceKeys = []
        store.clock = { [now] in now }
        store.attention = [:]
        store.attentionSnoozed = [:]
        for i in store.state!.workspaces.indices {
            store.state!.workspaces[i].lastActivityAt = now - 96 * hour
            store.state!.workspaces[i].agentSessions = []
            store.state!.workspaces[i].workspaceAgent = .off(store.state!.workspaces[i].id)
            for j in store.state!.workspaces[i].orchestrators.indices {
                store.state!.workspaces[i].orchestrators[j].status = .idle
                store.state!.workspaces[i].orchestrators[j].needsYou = false
                store.state!.workspaces[i].orchestrators[j].lastActivityAt = now - 96 * hour
                for k in store.state!.workspaces[i].orchestrators[j].agents.indices {
                    store.state!.workspaces[i].orchestrators[j].agents[k].lastActivityAt = now - 96 * hour
                }
                for k in store.state!.workspaces[i].orchestrators[j].spawned.indices {
                    store.state!.workspaces[i].orchestrators[j].spawned[k].status = .idle
                }
            }
        }
        store.selectedWorkspaceId = store.state!.workspaces[0].id
        return (store, store.state!.workspaces[1])
    }

    @MainActor private func setActivity(_ store: AppStore, _ id: String, ago: Double) {
        let i = store.state!.workspaces.firstIndex { $0.id == id }!
        store.state!.workspaces[i].lastActivityAt = now - ago
        for j in store.state!.workspaces[i].orchestrators.indices {
            store.state!.workspaces[i].orchestrators[j].lastActivityAt = now - ago
            for k in store.state!.workspaces[i].orchestrators[j].agents.indices {
                store.state!.workspaces[i].orchestrators[j].agents[k].lastActivityAt = now - ago
            }
        }
    }

    @MainActor private func current(_ store: AppStore, _ id: String) -> Workspace { store.state!.workspaces.first { $0.id == id }! }

    @MainActor func testIdleThreeDaysArchivesAndTwoDaysTwentyThreeHoursStays() {
        let (store, ws) = quietStore()
        XCTAssertTrue(store.isArchived(current(store, ws.id)))
        setActivity(store, ws.id, ago: 71 * hour)
        XCTAssertFalse(store.isArchived(current(store, ws.id)))
        setActivity(store, ws.id, ago: 72 * hour)
        XCTAssertTrue(store.isArchived(current(store, ws.id)))
    }

    @MainActor func testRunningWorkBlocksArchiving() {
        let (store, ws) = quietStore()
        let i = store.state!.workspaces.firstIndex { $0.id == ws.id }!
        store.state!.workspaces[i].orchestrators[0].status = .working
        XCTAssertFalse(store.isArchived(current(store, ws.id)))
        store.state!.workspaces[i].orchestrators[0].status = .idle
        XCTAssertTrue(store.isArchived(current(store, ws.id)))
        // A running cloud Session (a row, with no working tab here) blocks it too.
        store.state!.workspaces[i].agentSessions = [session(.running, cloud: true)]
        XCTAssertFalse(store.isArchived(current(store, ws.id)))
        // Even a hand-archived Workspace is shown active while it runs, and the archive intent is kept.
        store.archivedWorkspaceKeys = [AppStore.archiveKey(ws)]
        XCTAssertFalse(store.isArchived(current(store, ws.id)))
        XCTAssertEqual(store.archivedWorkspaceKeys, [AppStore.archiveKey(ws)])
        store.state!.workspaces[i].agentSessions = []
        XCTAssertTrue(store.isArchived(current(store, ws.id)))
    }

    @MainActor func testWorkspaceAgentWorkBlocksArchiving() {
        let (store, ws) = quietStore()
        let i = store.state!.workspaces.firstIndex { $0.id == ws.id }!
        store.state!.workspaces[i].workspaceAgent?.queued = 1
        XCTAssertFalse(store.isArchived(current(store, ws.id)))
        store.state!.workspaces[i].workspaceAgent?.queued = 0
        store.state!.workspaces[i].workspaceAgent?.status = .working
        XCTAssertFalse(store.isArchived(current(store, ws.id)))
    }

    @MainActor func testQueuedWorkBlocksArchiving() {
        let (store, ws) = quietStore()
        let i = store.state!.workspaces.firstIndex { $0.id == ws.id }!
        // A launch waiting in the local queue (`local-queue.json`) for this Workspace.
        var load = SystemLoad(level: .busy)
        load.slots.queue = [SlotQueueItem(id: "q1", kind: "session", label: "Chat agent can do any app action", workspaceId: ws.id)]
        store.systemLoad = load
        XCTAssertFalse(store.isArchived(current(store, ws.id)))
        // Another Workspace's queue does not.
        store.systemLoad?.slots.queue[0].workspaceId = "elsewhere"
        XCTAssertTrue(store.isArchived(current(store, ws.id)))
        store.systemLoad?.slots.queue = []
        // A queued Session row (no tab yet) blocks it too.
        store.state!.workspaces[i].agentSessions = [session(.queued, cloud: false)]
        XCTAssertFalse(store.isArchived(current(store, ws.id)))
        store.state!.workspaces[i].agentSessions = [session(.done, cloud: false)]
        XCTAssertTrue(store.isArchived(current(store, ws.id)))
    }

    @MainActor func testUnarchivedByHandStaysOutUntilNewActivity() {
        let (store, ws) = quietStore()
        store.unarchive(current(store, ws.id))
        XCTAssertFalse(store.isArchived(current(store, ws.id)))
    }

    // MARK: The one-time restore

    @MainActor func testRestoreUnarchivesBusyAndRecentOnceAndLeavesIdleOnes() {
        let (store, _) = quietStore()
        let ids = store.state!.workspaces.map(\.id)
        let (recent, busy, idle) = (ids[1], ids[2], ids[0])
        setActivity(store, recent, ago: 71 * hour)
        let bi = store.state!.workspaces.firstIndex { $0.id == busy }!
        store.state!.workspaces[bi].agentSessions = [session(.running, cloud: true)]
        for id in [recent, busy, idle] { store.archivedWorkspaceKeys.insert(AppStore.archiveKey(current(store, id))) }
        let restored = store.restoreWronglyArchivedOnce()
        XCTAssertEqual(Set(restored), Set([recent, busy].map { id in current(store, id).name }))
        XCTAssertFalse(store.isManuallyArchived(current(store, recent)))
        XCTAssertFalse(store.isManuallyArchived(current(store, busy)))
        XCTAssertTrue(store.isManuallyArchived(current(store, idle)))
        // One time only: a second pass restores nothing, even for a Workspace archived since.
        store.archivedWorkspaceKeys.insert(AppStore.archiveKey(current(store, recent)))
        XCTAssertEqual(store.restoreWronglyArchivedOnce(), [])
        XCTAssertTrue(store.isManuallyArchived(current(store, recent)))
    }

    private func session(_ state: AgentSessionState, cloud: Bool) -> AgentSessionRow {
        AgentSessionRow(id: "s1", requestId: nil, title: "t", branch: nil, state: state, outcome: nil, prs: [], startedAt: 1, endedAt: nil,
                        closedId: nil, archived: false, cloud: cloud)
    }
}
