import Foundation

// Swift mirrors of `packages/shared/src/figma.ts` (docs/API.md "Figma"). Text from Figma (file, page and component names, owners,
// errors) is untrusted: views show it as plain text, truncated, never as markup or a link.

/// `FigmaState`: what the server knows about the token.
enum FigmaState: String, LenientEnum {
    case unconfigured, unknown, ok, invalid, limited
    case other
    static let unknownCase = FigmaState.other
}

/// What Figma's 429 headers said, as seen. `limitedUntil` is epoch ms; null when not limited.
struct FigmaRateObserved: Codable, Hashable, Sendable {
    var planTier: String?
    var limitType: String?
    var limitedUntil: Double?
    var observedAt: Double
}

/// `GET /figma/status`.
struct FigmaStatus: Codable, Hashable, Sendable {
    struct User: Codable, Hashable, Sendable {
        var handle: String
        var email: String?
    }
    var configured: Bool
    var hint: String?
    var state: FigmaState
    var user: User?
    var rate: FigmaRateObserved?
    var lastError: String?
    var checkedAt: Double?

    /// When Figma's rate limit ends (nil when the server is not waiting).
    var limitedUntil: Date? { rate?.limitedUntil.map { Date(timeIntervalSince1970: $0 / 1000) } }
}

/// One page of a linked file. `canvasId` is set once the page is imported.
struct FigmaPageRef: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var name: String
    var canvasId: String?
    var nodeCount: Int?
    var truncated: Bool
    var importedVersion: String?
    var contentHash: String?
    var removed: Bool?

    var isImported: Bool { canvasId != nil }
}

struct FigmaComponentRef: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var name: String
    var description: String?
}

/// A Figma file linked to a Workspace (`FigmaFile`).
struct FigmaFile: Codable, Hashable, Identifiable, Sendable {
    var key: String
    var workspaceId: String
    var name: String
    var owner: String?
    var editorType: String?
    var version: String
    var lastModified: Double?
    var pages: [FigmaPageRef]
    var components: [FigmaComponentRef]
    var linkedAt: Double
    var fetchedAt: Double
    var lastOpenedAt: Double

    var id: String { key }
    var lastModifiedDate: Date? { lastModified.map { Date(timeIntervalSince1970: $0 / 1000) } }
    /// Pages Figma still lists.
    var livePages: [FigmaPageRef] { pages.filter { $0.removed != true } }
}

struct LinkFigmaFileRequest: Codable, Sendable {
    var url: String
}

/// What one Update did to a page.
struct FigmaPageUpdate: Codable, Hashable, Identifiable, Sendable {
    enum Result: String, LenientEnum {
        case unchanged, updated, new, removed, conflict, skipped, error
        case other
        static let unknownCase = Result.other
    }
    var id: String
    var name: String
    var result: Result
    var canvasId: String?
    var nodeCount: Int?
    var error: String?
}

/// `POST …/figma/files/:key/update`.
struct UpdateFigmaFileResult: Codable, Hashable, Sendable {
    enum Status: String, LenientEnum {
        case upToDate = "up-to-date", updated, limited
        case other
        static let unknownCase = Status.other
    }
    var status: Status
    var file: FigmaFile
    var pages: [FigmaPageUpdate]
    var retryAfterSec: Int?
    var checkedAt: Double
}

/// `POST …/figma/files/:key/pages/:pageId/import`.
struct ImportFigmaPageResult: Codable, Hashable, Sendable {
    struct Stats: Codable, Hashable, Sendable {
        var nodes: Int
        var images: Int
        var rasterized: Int
        var unknownTypes: [String]
        var approximated: Int
    }
    var file: FigmaFile
    var canvas: CanvasSummary
    var stats: Stats
    var warnings: [String]
    var truncated: Bool
}
