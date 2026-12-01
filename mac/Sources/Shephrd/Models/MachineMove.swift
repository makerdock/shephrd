import Foundation

/// `Codable` mirrors of `packages/shared/src/migration.ts`: moving Workspaces between machines. The Mac relays a
/// manifest as the bytes it got (its hash covers them), so only what the review shows is decoded here.

struct RepoIdentity: Codable, Hashable, Sendable {
    /// `github.com/<owner>/<repo>`, lower case: what two machines compare.
    var key: String
    var owner: String
    var repo: String
}

/// Something on the source that doesn't move, with why.
struct MigrationExclusion: Codable, Hashable, Sendable {
    var what: String
    var count: Int
    var reason: String
}

/// A file carried beside a manifest, addressed by its content.
struct MigrationBlob: Codable, Hashable, Sendable {
    var sha256: String
    var bytes: Int64
    /// `artifact`, `upload` or `git-bundle`.
    var kind: String
    var path: String
}

/// The part of a manifest the review and the relay read.
struct MigrationManifestHead: Codable, Hashable, Sendable {
    struct Source: Codable, Hashable, Sendable { var serverId: String; var name: String }
    struct Workspace: Codable, Hashable, Sendable { var id: String; var name: String; var archived: Bool }
    var format: String
    var version: Int
    var exportId: String
    var createdAt: Double
    var source: Source
    var repo: RepoIdentity
    var workspace: Workspace
    var blobs: [MigrationBlob]
    var exclusions: [MigrationExclusion]
}

struct MigrationInventoryProject: Codable, Hashable, Identifiable, Sendable {
    var workspaceId: String
    var name: String
    var root: String?
    var archived: Bool
    var repo: RepoIdentity?
    /// Rows per table, by table name.
    var counts: [String: Int]
    var openOrchestrators: Int
    var archivedItems: Int
    var pendingDecisions: Int
    var exclusions: [MigrationExclusion]
    /// Why it can't be selected. Empty when it can.
    var blockers: [String]

    var id: String { workspaceId }
}

struct MigrationInventory: Codable, Hashable, Sendable {
    var at: Double
    var projects: [MigrationInventoryProject]
}

struct MigrationImportResult: Codable, Hashable, Sendable {
    var exportId: String
    var workspaceId: String
    var replayed: Bool
    var inserted: [String: Int]
    var memoriesKept: Int
    var playbookKept: Bool
}

// MARK: - Transfer and jobs (the routes are listed in migration.ts)

struct MigrationStorage: Codable, Hashable, Sendable {
    var path: String
    var freeBytes: Int64
    var totalBytes: Int64
}

/// Estimates, except `blobBytes`, which is measured.
struct MigrationEstimate: Codable, Hashable, Sendable {
    var sourceUsageBytes: Int64
    var blobBytes: Int64
    var stagingBytes: Int64
    var cloneBytes: Int64
    var worktreeBytes: Int64
    var headroomBytes: Int64
    var requiredBytes: Int64
}

struct MigrationBlocker: Codable, Hashable, Sendable {
    /// `MigrationBlocker.kind` as sent; a newer server may send one this app doesn't know.
    var kind: String
    var message: String
    var paths: [String]
}

struct MigrationReceipt: Codable, Hashable, Sendable {
    struct Destination: Codable, Hashable, Sendable { var serverId: String; var name: String }
    var exportId: String
    var manifestSha256: String
    var destination: Destination
    var workspaceId: String
    var counts: [String: Int]
    var blobs: Int
    var heads: [String: String]
    var verifiedAt: Double
}

struct MigrationExport: Codable, Hashable, Identifiable, Sendable {
    var exportId: String
    var workspaceId: String
    var name: String
    var repo: RepoIdentity?
    /// `scanning`, `blocked`, `ready`, `failed`, `moved`.
    var state: String
    var blockers: [MigrationBlocker]
    var error: String?
    var manifestSha256: String?
    var manifestBytes: Int64
    var blobCount: Int
    var estimate: MigrationEstimate?
    var receipt: MigrationReceipt?
    var createdAt: Double
    var updatedAt: Double

    var id: String { exportId }
}

struct MigrationJobRequest: Codable, Hashable, Sendable {
    var exportId: String
    var manifestSha256: String
    var manifestBytes: Int64
    var repo: RepoIdentity
    var name: String
    var estimate: MigrationEstimate
}

struct MigrationUpload: Codable, Hashable, Sendable {
    var stored: Int64
    var complete: Bool
}

struct MigrationProblem: Codable, Hashable, Sendable {
    /// `disk`, `auth`, `network`, `conflict`, `incompatible`, `checksum`, `verify`, `internal`.
    var code: String
    var message: String
    var command: String?
}

struct MigrationAssist: Codable, Hashable, Sendable {
    /// `starting`, `working`, `checking`, `solved`, `gave-up`.
    var state: String
    var step: String
    var paneId: String?
    var attempts: Int
    var maxAttempts: Int
    var note: String?
}

struct MigrationJob: Codable, Hashable, Identifiable, Sendable {
    struct RenamedBranch: Codable, Hashable, Sendable { var from: String; var to: String }
    var id: String
    var exportId: String
    var name: String
    var repo: RepoIdentity
    /// `waiting`, `running`, `paused`, `blocked`, `failed`, `cancelled`, `done`.
    var state: String
    /// `preflight`, `transfer`, `clone`, `restore`, `import`, `verify`, `receipt`.
    var step: String
    var done: [String]
    var progress: Double?
    var problem: MigrationProblem?
    var assist: MigrationAssist?
    var estimate: MigrationEstimate
    var storage: MigrationStorage?
    var blobsStored: [String]
    var workspaceId: String?
    var root: String?
    var renamedBranches: [RenamedBranch]
    var receipt: MigrationReceipt?
    var createdAt: Double
    var updatedAt: Double
}
