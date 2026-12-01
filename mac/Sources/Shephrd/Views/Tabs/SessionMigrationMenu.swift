import SwiftUI

struct SessionMigrationJob: Decodable {
    var orchestratorId: String
    var to: String
    var state: String
    var error: String?
}

struct SessionMigrationMenu: View {
    @Environment(AppStore.self) private var store
    let orchestrator: Orchestrator

    var body: some View {
        if ["claude", "codex", "devin"].contains(orchestrator.agents.first?.kind ?? ""), orchestrator.session?.cloud == nil {
            Menu("Migrate session to…") {
                ForEach([TabAgentKind.codex, .claude, .devin], id: \.self) { kind in
                    Button(kind.displayName) { migrate(to: kind) }
                        .disabled(orchestrator.agents.first?.kind == kind.rawValue || store.demo)
                }
                if let current = TabAgentKind(rawValue: orchestrator.agents.first?.kind ?? "") {
                    Divider()
                    Button("Retry last handoff") { migrate(to: current) }.disabled(store.demo)
                }
            }
        }
    }

    private func migrate(to kind: TabAgentKind) {
        Task {
            do {
                struct Body: Encodable { var harness: String }
                _ = try await store.api.send(SessionMigrationJob.self, "POST", "sessions/\(orchestrator.id)/migrate", body: Body(harness: kind.rawValue))
                store.toast = "Migration to \(kind.displayName) queued. It will start when this session is idle."
                for _ in 0..<90 {
                    try await Task.sleep(for: .seconds(2))
                    let jobs = try await store.api.send([SessionMigrationJob].self, "GET", "session-migrations")
                    guard let job = jobs.first(where: { $0.orchestratorId == orchestrator.id }) else { return }
                    if job.state == "failed" { store.toast = "Migration failed: \(job.error ?? "Unknown error")"; return }
                    if job.state == "complete" {
                        store.toast = "Session migrated to \(kind.displayName)."
                        await store.loadState()
                        return
                    }
                }
            } catch { store.toast = "Migration: \(error.localizedDescription)" }
        }
    }
}
