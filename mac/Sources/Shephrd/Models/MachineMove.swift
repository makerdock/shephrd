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
