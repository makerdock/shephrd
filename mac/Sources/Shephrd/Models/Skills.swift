import Foundation

// Swift mirrors of packages/shared/src/skills.ts: the Skills registry, a Workspace's project skills, the skills.sh
// catalog and the review / import / enable / update / copy requests (docs/API.md "Skills").
// Compiled into both the Mac app and the iOS app (mobile/project.yml), like Capabilities.swift: keep it Foundation-only.
// Skill content and skills.sh responses are untrusted; these types only carry names, hashes and verdicts.

enum SkillScope: String, LenientEnum {
    case user, unknown
    static let unknownCase = SkillScope.unknown
}

enum SkillState: String, LenientEnum {
    case pendingReview = "pending-review"
    case enabled, disabled, unknown
    static let unknownCase = SkillState.unknown
}

enum SkillSourceKind: String, LenientEnum {
    case skillsSh = "skills.sh"
    case github, workspace, builtin, unknown
    static let unknownCase = SkillSourceKind.unknown
}

/// The folders a project skill can sit in.
enum ProjectSkillDir: String, LenientEnum {
    case claude = ".claude/skills"
    case agents = ".agents/skills"
    case devin = ".devin/skills"
    case cognition = ".cognition/skills"
    case opencode = ".opencode/skills"
    case unknown
    static let unknownCase = ProjectSkillDir.unknown
}

enum SkillGitState: String, LenientEnum {
    case tracked, untracked, ignored, unknown
    static let unknownCase = SkillGitState.unknown
}

enum SkillFlagKind: String, LenientEnum {
    case nonMarkdown = "non-markdown"
    case executable, script, shebang
    case allowedTools = "allowed-tools"
    case inlineCommand = "inline-command"
    case large, symlink, unknown
    static let unknownCase = SkillFlagKind.unknown
}

struct SkillSource: Codable, Hashable, Sendable {
    var kind: SkillSourceKind
    var repo: String?
    var skillId: String?
    var path: String
    /// The 40-hex commit SHA the content was fetched at.
    var ref: String
    var treeSha: String?
    var requestedRef: String?
    var workspaceId: String?
}

struct SkillFlag: Codable, Hashable, Sendable {
    var kind: SkillFlagKind
    var path: String?
    var note: String
}

struct SkillAuditVerdict: Codable, Hashable, Sendable {
    var verdict: String
    var alerts: Int?
}

struct SkillAudits: Codable, Hashable, Sendable {
    var genTrust: SkillAuditVerdict?
    var socket: SkillAuditVerdict?
    var snyk: SkillAuditVerdict?
    var fetchedAt: Double
}

struct SkillUpdateInfo: Codable, Hashable, Sendable {
    var ref: String
    var hash: String
    var foundAt: Double
}

/// A skill in Shephrd's registry.
struct InstalledSkill: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var name: String
    var description: String
    var scope: SkillScope
    var state: SkillState
    var source: SkillSource
    var hash: String
    var reviewedHash: String?
    var reviewedAt: Double?
    var reviewedBy: String?
    var cloud: Bool
    var flags: [SkillFlag]
    var audits: SkillAudits?
    var update: SkillUpdateInfo?
    var collision: String?
}

struct ProjectSkillLocation: Codable, Hashable, Sendable {
    var dir: ProjectSkillDir
    var harnesses: [CapabilityHarness]
    var gitState: SkillGitState
}

/// One skill found in a Workspace's own checkout.
struct ProjectSkill: Codable, Hashable, Sendable, Identifiable {
    var name: String
    var description: String
    var dirs: [ProjectSkillLocation]
    var hash: String
    var flags: [SkillFlag]
    var provenance: SkillSource?
    var collidesWithUser: Bool

    var id: String { name }
}

struct SkillHarnessRoots: Codable, Hashable, Sendable {
    var user: [String]
    var project: [String]
}

/// `GET /api/skills` and the SSE `skills` payload.
struct SkillsOverview: Codable, Hashable, Sendable {
    var installed: [InstalledSkill]
    var harnessRoots: PerHarness<SkillHarnessRoots>
    var builtAt: Double
}

struct WorkspaceUserSkill: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var name: String
    var hidden: Bool
}

/// `GET /api/workspaces/:id/skills` (phone-readable).
struct WorkspaceSkills: Codable, Hashable, Sendable {
    var project: [ProjectSkill]
    var user: [WorkspaceUserSkill]
    var collisions: [String]
    var scannedAt: Double
}

struct CatalogSkill: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var source: String
    var skillId: String
    var name: String
    var installs: Int
}

struct CatalogResult: Codable, Hashable, Sendable {
    var skills: [CatalogSkill]
    var count: Int
    var stale: Bool?
}

/// A `CatalogSkill` plus what the skill's page shows (TS: `CatalogDetail extends CatalogSkill`, flat on the wire).
struct CatalogDetail: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var source: String
    var skillId: String
    var name: String
    var installs: Int
    var stars: Int?
    var firstSeen: String?
    var audits: SkillAudits?
}

struct SkillReviewFile: Codable, Hashable, Sendable {
    var path: String
    var size: Int
    var flag: SkillFlag?
}

enum SkillChangeStatus: String, LenientEnum {
    case added, modified, removed, unknown
    static let unknownCase = SkillChangeStatus.unknown
}

struct SkillChange: Codable, Hashable, Sendable {
    var path: String
    var status: SkillChangeStatus
}

struct SkillDiffFrom: Codable, Hashable, Sendable {
    var ref: String
    var hash: String
    var changed: [SkillChange]
    /// All of them when `changed` is cut at 200.
    var changedTotal: Int?
}

/// `GET /api/skills/:id/review`.
struct SkillReview: Codable, Hashable, Sendable {
    var skill: InstalledSkill
    var files: [SkillReviewFile]
    var flags: [SkillFlag]
    var skillMd: String?
    var diffFrom: SkillDiffFrom?
    /// The whole skill in numbers; `files` is cut at 200 for a big one.
    var summary: SkillReviewSummary?
}

struct SkillReviewSummary: Codable, Hashable, Sendable {
    var fileCount: Int
    var totalBytes: Int
    var filesShown: Int
    var flagCounts: [String: Int]
}

/// `POST /api/skills/import`: a repo to fetch, or a Workspace's project skill to take in.
enum SkillImportSource: Codable, Hashable, Sendable {
    case repo(repo: String, skillId: String?, path: String?, ref: String?)
    case workspace(workspaceId: String, name: String)

    private enum Keys: String, CodingKey { case repo, skillId, path, ref, workspaceId, name }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        if let workspaceId = try c.decodeIfPresent(String.self, forKey: .workspaceId) {
            self = .workspace(workspaceId: workspaceId, name: try c.decode(String.self, forKey: .name))
        } else {
            self = .repo(repo: try c.decode(String.self, forKey: .repo),
                         skillId: try c.decodeIfPresent(String.self, forKey: .skillId),
                         path: try c.decodeIfPresent(String.self, forKey: .path),
                         ref: try c.decodeIfPresent(String.self, forKey: .ref))
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case let .repo(repo, skillId, path, ref):
            try c.encode(repo, forKey: .repo)
            try c.encodeIfPresent(skillId, forKey: .skillId)
            try c.encodeIfPresent(path, forKey: .path)
            try c.encodeIfPresent(ref, forKey: .ref)
        case let .workspace(workspaceId, name):
            try c.encode(workspaceId, forKey: .workspaceId)
            try c.encode(name, forKey: .name)
        }
    }
}

struct SkillImportRequest: Codable, Hashable, Sendable {
    var source: SkillImportSource
}

/// `POST /api/skills/:id/enable`: `reviewedHash` must equal the skill's current `hash`.
struct SkillEnableRequest: Codable, Hashable, Sendable {
    var reviewedHash: String
    var cloud: Bool?
}

/// `POST /api/skills/:id/update`.
struct SkillUpdateRequest: Codable, Hashable, Sendable {
    var toRef: String
    var reviewedHash: String
}

/// Where a copied skill comes from: a Workspace's project skill, or a registry skill.
enum SkillCopyFrom: Codable, Hashable, Sendable {
    case project(workspaceId: String, name: String)
    case user(id: String)

    private enum Keys: String, CodingKey { case kind, workspaceId, name, id }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        if try c.decode(String.self, forKey: .kind) == "user" {
            self = .user(id: try c.decode(String.self, forKey: .id))
        } else {
            self = .project(workspaceId: try c.decode(String.self, forKey: .workspaceId),
                            name: try c.decode(String.self, forKey: .name))
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case let .project(workspaceId, name):
            try c.encode("project", forKey: .kind)
            try c.encode(workspaceId, forKey: .workspaceId)
            try c.encode(name, forKey: .name)
        case let .user(id):
            try c.encode("user", forKey: .kind)
            try c.encode(id, forKey: .id)
        }
    }
}

enum SkillCopyMode: String, LenientEnum {
    case pr, local, unknown
    static let unknownCase = SkillCopyMode.unknown
}

/// `POST /api/skills/copy`. `dirs` are `.claude/skills` and/or `.agents/skills`.
struct SkillCopyRequest: Codable, Hashable, Sendable {
    var from: SkillCopyFrom
    var toWorkspaceId: String
    var dirs: [ProjectSkillDir]
    var mode: SkillCopyMode
}

enum SkillCopyState: String, LenientEnum {
    case prOpened = "pr-opened"
    case writtenLocal = "written-local"
    case failed, unknown
    static let unknownCase = SkillCopyState.unknown
}

struct SkillCopyResult: Codable, Hashable, Sendable {
    var state: SkillCopyState
    var branch: String?
    var prUrl: String?
    var files: [String]
    var error: String?
}
