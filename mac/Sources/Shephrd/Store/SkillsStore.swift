import Foundation

// Settings → Skills (docs/API.md "Skills"): the registry's user-level skills. `GET /skills` loads the overview, the SSE
// `skills` event replaces it whole. Import, enable and update work from the Mac on localhost only (D3); a remote
// device may only disable and remove, so the views hide the rest (`SkillsLogic.canWrite`). Every write carries
// `X-Shephrd: 1` (APIClient). No skill file content is logged: errors carry the server's message and nothing else.

extension APIClient {
    /// `GET /skills`.
    func skillsOverview() async throws -> SkillsOverview { try await send(SkillsOverview.self, "GET", "skills") }

    /// `GET /skills/catalog?q&limit`: skills.sh search behind the server's adapter.
    func skillsCatalog(query: String, limit: Int = 24) async throws -> CatalogResult {
        try await send(CatalogResult.self, "GET", "skills/catalog",
                       query: [URLQueryItem(name: "q", value: query), URLQueryItem(name: "limit", value: String(limit))], timeout: APIClient.slowTimeout)
    }

    /// `GET /skills/catalog/:owner/:repo/:skillId`: stars, first seen and the three audits.
    func skillCatalogDetail(source: String, skillId: String) async throws -> CatalogDetail {
        try await send(CatalogDetail.self, "GET", "skills/catalog/\(source)/\(skillId)", timeout: APIClient.slowTimeout)
    }

    /// `POST /skills/import`: fetches into the store, pinned to a commit, as `pending-review`.
    func importSkill(_ source: SkillImportSource) async throws -> InstalledSkill {
        try await send(InstalledSkill.self, "POST", "skills/import", body: SkillImportRequest(source: source), timeout: APIClient.slowTimeout)
    }

    /// `GET /skills/:id/review[?toRef]`: files, flags and SKILL.md; with `toRef` the diff against the reviewed version.
    func skillReview(id: String, toRef: String? = nil) async throws -> SkillReview {
        try await send(SkillReview.self, "GET", "skills/\(id)/review",
                       query: toRef.map { [URLQueryItem(name: "toRef", value: $0)] } ?? [], timeout: APIClient.slowTimeout)
    }

    /// `POST /skills/:id/enable`: `reviewedHash` must be the hash the reviewer saw (409 otherwise).
    func enableSkill(id: String, reviewedHash: String, cloud: Bool) async throws -> InstalledSkill {
        try await send(InstalledSkill.self, "POST", "skills/\(id)/enable", body: SkillEnableRequest(reviewedHash: reviewedHash, cloud: cloud))
    }

    func disableSkill(id: String) async throws -> InstalledSkill { try await send(InstalledSkill.self, "POST", "skills/\(id)/disable") }

    /// `POST /skills/:id/update`: moves to `toRef` only if `reviewedHash` is the hash of what was reviewed.
    func updateSkill(id: String, toRef: String, reviewedHash: String) async throws -> InstalledSkill {
        try await send(InstalledSkill.self, "POST", "skills/\(id)/update", body: SkillUpdateRequest(toRef: toRef, reviewedHash: reviewedHash), timeout: APIClient.slowTimeout)
    }

    /// `POST /skills/:id/update/check`: records `update` when upstream moved; never applies it.
    func checkSkillUpdate(id: String) async throws -> InstalledSkill {
        try await send(InstalledSkill.self, "POST", "skills/\(id)/update/check", timeout: APIClient.slowTimeout)
    }

    /// `DELETE /skills/:id`: answers the new overview.
    func removeSkill(id: String) async throws -> SkillsOverview { try await send(SkillsOverview.self, "DELETE", "skills/\(id)") }

    /// `GET /workspaces/:id/skills`: the Workspace's project skills (primary checkout, read-only) and the user skills it sees.
    func workspaceSkills(workspaceId: String) async throws -> WorkspaceSkills {
        try await send(WorkspaceSkills.self, "GET", "workspaces/\(workspaceId)/skills", timeout: APIClient.slowTimeout)
    }

    /// `POST /workspaces/:id/skills/rescan`: bypasses the server's folder-mtime cache.
    func rescanWorkspaceSkills(workspaceId: String) async throws -> WorkspaceSkills {
        try await send(WorkspaceSkills.self, "POST", "workspaces/\(workspaceId)/skills/rescan", timeout: APIClient.slowTimeout)
    }

    /// `POST /skills/import` with a Workspace source: takes a project skill into the store as `pending-review`.
    func importWorkspaceSkill(workspaceId: String, name: String) async throws -> InstalledSkill {
        try await importSkill(.workspace(workspaceId: workspaceId, name: name))
    }

    /// `POST /skills/copy`: a branch + PR on the target repo, or an untracked local copy. Pushes and opens a PR only for `mode: .pr`.
    func copySkill(_ request: SkillCopyRequest) async throws -> SkillCopyResult {
        try await send(SkillCopyResult.self, "POST", "skills/copy", body: request, timeout: APIClient.slowTimeout)
    }

    /// A skill's `cloud` toggle on an enabled skill is a re-enable of the same reviewed hash (the server keeps the review).
    func setSkillCloud(_ skill: InstalledSkill, cloud: Bool) async throws -> InstalledSkill {
        try await enableSkill(id: skill.id, reviewedHash: skill.reviewedHash ?? skill.hash, cloud: cloud)
    }
}

extension AppStore {
    func loadSkills() async {
        guard !demo else { return }
        do { skillsOverview = try await api.skillsOverview() } catch {
            // Keep the last overview; the view shows its own error from the action that failed.
        }
    }

    /// Replaces the overview with what a write answered (the SSE event does the same a moment later).
    func applySkill(_ skill: InstalledSkill) {
        guard var o = skillsOverview else { return }
        if let i = o.installed.firstIndex(where: { $0.id == skill.id }) { o.installed[i] = skill } else { o.installed.append(skill) }
        skillsOverview = o
    }
}

/// What the Skills views decide, kept pure so it is tested without a window.
enum SkillsLogic {
    /// Import, enable, update and cloud toggles: the Mac on localhost, never read-only, never a remote device (D3).
    static func canWrite(remote: Bool, readOnly: Bool = APIClient.readOnly) -> Bool { !remote && !readOnly }
    /// Disable and remove: localhost or a `full`-scope device, still never in a read-only render.
    static func canDisableOrRemove(readOnly: Bool = APIClient.readOnly) -> Bool { !readOnly }

    static func shortSha(_ ref: String) -> String { String(ref.prefix(7)) }

    static func stateLabel(_ s: SkillState) -> String {
        switch s {
        case .enabled: "Enabled"
        case .pendingReview: "Needs review"
        case .disabled: "Disabled"
        case .unknown: "Unknown"
        }
    }

    /// `owner/repo @ abc1234`; a Workspace or built-in skill has no repo.
    static func sourceLine(_ s: SkillSource) -> String {
        switch s.kind {
        case .builtin: return "Built in"
        case .workspace: return "From a Workspace"
        default:
            let repo = s.repo ?? "unknown source"
            return s.ref.isEmpty ? repo : "\(repo) @ \(shortSha(s.ref))"
        }
    }

    static func githubURL(_ s: SkillSource) -> URL? {
        guard let repo = s.repo, s.ref.count == 40, repo.split(separator: "/").count == 2 else { return nil }
        let path = s.path.isEmpty ? "" : "/" + s.path
        return URL(string: "https://github.com/\(repo)/tree/\(s.ref)\(path)")
    }

    /// The server said the hash reviewed is no longer the current one.
    static func isStaleReview(_ error: Error) -> Bool {
        if case APIClient.APIError.http(let status, _) = error { return status == 409 }
        return false
    }

    static let staleReviewMessage = "The skill changed, review again."

    static func message(for error: Error) -> String {
        isStaleReview(error) ? staleReviewMessage : error.localizedDescription
    }

    /// Installed list order: what needs a look first, then by name.
    static func sorted(_ skills: [InstalledSkill]) -> [InstalledSkill] {
        func rank(_ s: InstalledSkill) -> Int { s.state == .pendingReview ? 0 : (s.update != nil ? 1 : 2) }
        return skills.sorted { rank($0) != rank($1) ? rank($0) < rank($1) : $0.name < $1.name }
    }

    /// `owner/repo` or `owner/repo/skillId` pasted into the Import field; nil when it is neither.
    static func parseImport(_ text: String) -> SkillImportSource? {
        var t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        for prefix in ["https://github.com/", "https://skills.sh/"] where t.hasPrefix(prefix) { t.removeFirst(prefix.count) }
        let parts = t.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        let ok = { (p: String) in !p.isEmpty && p.allSatisfy { $0.isLetter || $0.isNumber || "-_.".contains($0) } }
        guard (parts.count == 2 || parts.count == 3), parts.allSatisfy(ok) else { return nil }
        return .repo(repo: "\(parts[0])/\(parts[1])", skillId: parts.count == 3 ? parts[2] : nil, path: nil, ref: nil)
    }

    /// A file's size as the review tree shows it.
    static func size(_ bytes: Int) -> String {
        bytes < 1024 ? "\(bytes) B" : String(format: "%.1f KB", Double(bytes) / 1024)
    }

    /// The review's change to what is enabled: the hash and ref the Update button sends.
    static func updateTarget(_ review: SkillReview) -> (ref: String, hash: String)? {
        review.skill.update.map { ($0.ref, $0.hash) }
    }
}

/// A Workspace as the Skills views list it (id and name only, so a render needs no fleet state).
struct SkillWorkspaceChoice: Hashable, Identifiable, Sendable {
    var id: String
    var name: String
}

/// How the per-Workspace Skills section lays out `WorkspaceSkills` (pure, tested).
enum WorkspaceSkillsDigest {
    static let untrackedWarning = "untracked: not in cloud boxes"

    /// A skill with any copy that git doesn't carry: a cloud box clones the repo, so it never gets that copy.
    static func isUntracked(_ s: ProjectSkill) -> Bool {
        s.dirs.contains { $0.gitState == .untracked || $0.gitState == .ignored }
    }

    static func warning(_ s: ProjectSkill) -> String? { isUntracked(s) ? untrackedWarning : nil }

    /// The harnesses that read any of the skill's folders, once each, in a fixed order.
    static func harnesses(_ s: ProjectSkill) -> [CapabilityHarness] {
        let all = Set(s.dirs.flatMap(\.harnesses))
        return [.claude, .codex, .devin, .opencode].filter(all.contains)
    }

    static func harnessLabel(_ h: CapabilityHarness) -> String {
        switch h {
        case .claude: "Claude"
        case .codex: "Codex"
        case .devin: "Devin"
        case .opencode: "OpenCode"
        case .unknown: "Other"
        }
    }

    static func gitLabel(_ g: SkillGitState) -> String {
        switch g {
        case .tracked: "tracked"
        case .untracked: "untracked"
        case .ignored: "ignored"
        case .unknown: "unknown"
        }
    }

    /// `.claude/skills (tracked) · .agents/skills (untracked)`.
    static func dirsLine(_ s: ProjectSkill) -> String {
        s.dirs.map { "\($0.dir.rawValue) (\(gitLabel($0.gitState)))" }.joined(separator: " · ")
    }

    /// Untracked ones first (they need a look), then by name.
    static func sortedProject(_ skills: [ProjectSkill]) -> [ProjectSkill] {
        skills.sorted { isUntracked($0) != isUntracked($1) ? isUntracked($0) : $0.name < $1.name }
    }

    /// The user skills, hidden ones last.
    static func sortedUser(_ skills: [WorkspaceUserSkill]) -> [WorkspaceUserSkill] {
        skills.sorted { $0.hidden != $1.hidden ? !$0.hidden : $0.name < $1.name }
    }

    /// Names that are both a project and a user skill (the server's list, plus any project skill flagged).
    static func collisionNames(_ s: WorkspaceSkills) -> [String] {
        Set(s.collisions).union(s.project.filter(\.collidesWithUser).map(\.name)).sorted()
    }

    static func collisionLine(_ name: String) -> String {
        "\(name) is both a project skill and a user skill here. The project's copy wins in the harnesses that read both."
    }

    /// The Workspace's policy with `name` hidden (`hidden: true`) or shown. Hidden, not blocked: the skill stays installed.
    static func policy(_ p: WorkspaceCapabilityPolicy, setting name: String, hidden: Bool) -> WorkspaceCapabilityPolicy {
        var next = p
        next.skills.deny = AgentToolsPolicy.set(p.skills.deny, name, present: hidden)
        return next
    }
}

/// What the Copy sheet decides (pure, tested).
enum SkillCopyLogic {
    /// `.claude/skills` is on by default; `.agents/skills` (Codex, Devin, OpenCode) is optional.
    static let dirChoices: [ProjectSkillDir] = [.claude, .agents]
    static let defaultDirs: Set<ProjectSkillDir> = [.claude]

    static func buttonTitle(_ mode: SkillCopyMode) -> String { mode == .local ? "Copy" : "Open PR" }

    static func modeTitle(_ mode: SkillCopyMode) -> String {
        mode == .local ? "Local only (untracked, not in cloud boxes)" : "Open a PR"
    }

    /// Every Workspace but the source.
    static func targets(_ all: [SkillWorkspaceChoice], excluding sourceId: String?) -> [SkillWorkspaceChoice] {
        all.filter { $0.id != sourceId }
    }

    static func canSubmit(target: String?, dirs: Set<ProjectSkillDir>, writes: Bool, busy: Bool) -> Bool {
        writes && !busy && target != nil && !dirs.isEmpty
    }

    static func request(from: SkillCopyFrom, target: String, dirs: Set<ProjectSkillDir>, mode: SkillCopyMode) -> SkillCopyRequest {
        SkillCopyRequest(from: from, toWorkspaceId: target, dirs: dirChoices.filter(dirs.contains), mode: mode)
    }

    /// Where the skill lands, per folder, before anything is sent.
    static func destinations(name: String, dirs: Set<ProjectSkillDir>) -> [String] {
        dirChoices.filter(dirs.contains).map { "\($0.rawValue)/\(name)/" }
    }

    /// A failed result says the server's words as they are; a good one says what happened.
    static func resultLine(_ r: SkillCopyResult) -> String {
        switch r.state {
        case .prOpened: "Opened a PR" + (r.branch.map { " from \($0)" } ?? "") + "."
        case .writtenLocal: "Copied \(r.files.count) file\(r.files.count == 1 ? "" : "s"). Untracked: not in cloud boxes."
        case .failed, .unknown: r.error ?? "The copy failed."
        }
    }

    static func failed(_ r: SkillCopyResult) -> Bool { r.state == .failed || r.state == .unknown }
}
