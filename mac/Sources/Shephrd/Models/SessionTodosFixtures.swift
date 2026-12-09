import Foundation

/// Made-up Session todo lists for the off-screen renders (`--render-session-todos`, the iPhone's `-sessionTodosFixture`)
/// and previews: a realistic one, and the worst case (50 items, a long title, an unbreakable one, non-Latin text, emoji,
/// declined items with long reasons). Compiled into the iPhone app too, so Foundation only.
enum SessionTodosFixtures {
    private static func item(_ n: Int, _ title: String, _ status: SessionTodoStatus, parent: Int? = nil, by: SessionTodoAuthor = .agent,
                             reason: String? = nil, log: [(String, Int?)] = [], minutesAgo: Double = 30) -> SessionTodo {
        let now = Date().timeIntervalSince1970 * 1000
        let at = now - minutesAgo * 60_000
        return SessionTodo(
            id: "s\(n)", title: title, status: status, declinedReason: reason, parentId: parent.map { "s\($0)" }, addedBy: by,
            log: log.map { SessionTodoLog(at: at, by: by, text: $0.0, subtaskId: $0.1.map { "s\($0)" }) },
            createdAt: at - 600_000, updatedAt: at, completedAt: status == .done || status == .declined ? at : nil
        )
    }

    /// A Session half-way through a feature: done items folded, one in progress with subtasks, a declined item, one the user added.
    static var typical: [SessionTodo] {
        [
            item(1, "Read the plan store and the report route", .done, log: [("Found where the card dedupe runs", nil)], minutesAgo: 80),
            item(2, "Add the per-Session todo store", .done, minutesAgo: 60),
            item(3, "Expose todo_* tools over MCP", .inProgress),
            item(4, "Cloud allowlist entries", .done, parent: 3, log: [("Five tools, one route each", nil)], minutesAgo: 20),
            item(5, "Plugin tool schemas", .inProgress, parent: 3),
            item(6, "Parity fixtures for the five tools", .pending, parent: 3),
            item(7, "Refuse delivered while items are open", .pending),
            item(8, "Rewrite the Session brief for older clients", .declined, reason: "Low backwards-compat bar: the user reinstalls old clients, so there is nothing to migrate.", minutesAgo: 15),
            item(9, "Show the list in the iPhone Todo view", .pending, by: .user),
            item(10, "Check the Workspace agent can add to another Session's list", .pending, by: .orchestrator),
        ]
    }

    /// The worst case for layout: 50 items, long and odd titles, long declined reasons, deep subtask counts.
    static var worst: [SessionTodo] {
        var out: [SessionTodo] = []
        var n = 0
        func add(_ title: String, _ status: SessionTodoStatus, parent: Int? = nil, by: SessionTodoAuthor = .agent, reason: String? = nil, log: [(String, Int?)] = []) -> Int {
            n += 1
            out.append(item(n, title, status, parent: parent, by: by, reason: reason, log: log, minutesAgo: Double(120 - n)))
            return n
        }
        for i in 1...14 { _ = add("Finished step \(i) of the migration", .done) }
        _ = add("Rework the reconciliation of the session ledger so that a request that spans several Sessions, each with its own branch, worktree, box and pull request, still resolves to one card on the Needs you list without the user ever seeing a duplicate", .inProgress,
                log: [("Three of the five Sessions are reconciled; the two on the old branch naming still double count", nil)])
        let p = n
        _ = add("Backfill", .done, parent: p, log: [("Wrote the backfill", nil)])
        _ = add("Reconcile https://example.com/a/very/long/path/that/has/no/spaces/at/all/and/keeps/going/and/going/and/going/until/it/is/cut", .inProgress, parent: p)
        _ = add("🚀 Ship it 🎉 — 在所有设备上测试 — اختبار على جميع الأجهزة — テストを実行する", .pending, parent: p)
        _ = add("ThisIsOneUnbreakableTitleWithNoSpacesAtAllThatKeepsGoingPastTheEdgeOfTheColumnToSeeWhatHappens_and_more_and_more", .pending)
        _ = add("Add dark-mode screenshots", .declined, reason: "The change has no visual surface in dark mode: the list inherits the existing tokens, so a second set of screenshots would only repeat the first. If a reviewer asks for them they take a minute to capture with the --render flag, so this is cheap to reverse. Skipped on purpose, not forgotten.")
        _ = add("Ask the user which of two designs they prefer", .declined, by: .orchestrator, reason: "Decided by the user in chat: option B.")
        _ = add("A", .pending)
        _ = add("Added by the user", .pending, by: .user)
        while n < 50 { _ = add("Pending item \(n + 1)", .pending, by: n % 7 == 0 ? .orchestrator : .agent) }
        return out
    }
}
