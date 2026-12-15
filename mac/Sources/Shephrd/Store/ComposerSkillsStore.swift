import Foundation

// The composer's `/` autocomplete list (docs/API.md "Composer skills"). Read when a composer first shows `/`, kept per
// Workspace, and read again after `staleAfter` or once a `skills` / `capabilities` event says the set may have changed
// (those clear `composerSkillsReadAt`). A failed read keeps the last list; the popover just has nothing new.

extension APIClient {
    /// `GET /workspaces/:id/composer-skills`.
    func composerSkills(workspaceId: String) async throws -> ComposerSkills {
        try await send(ComposerSkills.self, "GET", "workspaces/\(workspaceId)/composer-skills")
    }
}

extension AppStore {
    /// A list older than this is read again the next time the popover opens.
    static let composerSkillsStaleAfter: TimeInterval = 30

    /// The Workspace's list for the popover: what is cached now.
    func composerSkills(for workspaceId: String?) -> ComposerSkills {
        workspaceId.flatMap { composerSkills[$0] } ?? .empty
    }

    /// The composer typed a `/`: read the list when it was never read, is stale, or an event cleared it.
    func touchComposerSkills(_ workspaceId: String?) {
        guard let workspaceId else { return }
        if let at = composerSkillsReadAt[workspaceId], Date().timeIntervalSince(at) <= Self.composerSkillsStaleAfter { return }
        Task { await refreshComposerSkills(workspaceId) }
    }

    func refreshComposerSkills(_ workspaceId: String) async {
        // Mark it read first, so the views asking again while this is in flight don't start another.
        composerSkillsReadAt[workspaceId] = Date()
        guard let list = try? await api.composerSkills(workspaceId: workspaceId) else { return }
        if composerSkills[workspaceId] != list { composerSkills[workspaceId] = list }
    }
}
