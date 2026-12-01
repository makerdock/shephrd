import Foundation
import Observation

/// The clone the GitHub tab started (`GithubCloneJob`), owned by the sheet: the tab's own state goes when you switch to
/// Folder or URL, and the clone's progress and its failure must outlive that.
@MainActor @Observable
final class GithubCloneFlow {
    var job: GithubCloneJob?
    var error: String?

    var running: Bool { job?.state == .cloning || job?.state == .opening }

    /// Reads the job until it settles → the new Workspace's id, or nil when it failed (`job` or `error` says why) or the
    /// sheet closed.
    func follow(every delay: Duration = .milliseconds(400), read: (String) async throws -> GithubCloneJob) async -> String? {
        var misses = 0
        while let j = job, running {
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return nil }
            do {
                job = try await read(j.id)
                misses = 0
            } catch {
                guard !Task.isCancelled else { return nil }
                // One dropped poll is not a failed clone.
                misses += 1
                guard misses >= 5 else { continue }
                job = nil
                self.error = AddWorkspaceSheet.message(error)
            }
        }
        return job?.state == .done ? job?.workspaceId : nil
    }
}
