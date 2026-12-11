import Foundation
import Observation

/// Shared by the sheet and its off-screen end-to-end runner, so captures exercise the same request and navigation.
@MainActor @Observable
final class WorkspaceOpenFlow {
    var input = ""
    var parentDir = ""
    var busy: String?
    var phase: String?
    var error: String?
    /// Set while `error` is a refused duplicate repo: the sheet then offers "Open anyway" for this source.
    var duplicateSource: String?

    static func isRepoURL(_ input: String) -> Bool {
        let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
        return value.contains("://") || (!value.hasPrefix("/") && !value.hasPrefix("~") && value.contains(":"))
    }

    func setDefaultParent(home: String, remote: Bool) {
        guard parentDir.isEmpty else { return }
        parentDir = home
        if !remote {
            for suffix in ["/Documents/code", "/Documents"] {
                var directory: ObjCBool = false
                if FileManager.default.fileExists(atPath: home + suffix, isDirectory: &directory), directory.boolValue {
                    parentDir = home + suffix
                    break
                }
            }
        }
    }

    @discardableResult
    func open(_ source: String, store: AppStore, allowDuplicateRepo: Bool = false, changed: (() -> Void)? = nil) async -> OpenWorkspaceResult? {
        let source = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !source.isEmpty, busy == nil else { return nil }
        let clone = Self.isRepoURL(source)
        busy = source
        phase = clone ? "Cloning…" : "Opening…"
        error = nil
        duplicateSource = nil
        changed?()
        defer { busy = nil; phase = nil }
        do {
            let result: OpenWorkspaceResult
            if store.demo {
                try await Task.sleep(nanoseconds: 600_000_000)
                guard let ws = store.workspaces.first else { return nil }
                result = OpenWorkspaceResult(workspaceId: ws.id, root: ws.root ?? source)
            } else if clone {
                result = try await store.api.cloneWorkspace(repoUrl: source, parentDir: parentDir.trimmingCharacters(in: .whitespacesAndNewlines),
                                                         allowDuplicateRepo: allowDuplicateRepo ? true : nil)
            } else {
                result = try await store.api.openWorkspace(root: source, allowDuplicateRepo: allowDuplicateRepo ? true : nil)
            }
            phase = "Opening…"
            changed?()
            if !store.demo { await store.loadState() }
            store.select(workspace: result.workspaceId)
            store.tabByWorkspace[result.workspaceId] = .workspaceAgent
            return result
        } catch {
            self.error = AddWorkspaceSheet.message(error)
            if AddWorkspaceSheet.isDuplicateRepo(error) { duplicateSource = source }
            return nil
        }
    }
}
