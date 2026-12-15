import Foundation

// Mirror of `AttentionSummary` (packages/shared/src/shephrd.ts), `GET /api/attention/summary`. Shared by the Mac app,
// the iPhone app and the widget extension (Phase 2 compiles this file in as-is): keep it Foundation-only, with no
// dependency on Wire.swift. Field names and `verb` raw values match the TypeScript type exactly.

struct AttentionSummary: Codable, Equatable, Sendable {
    /// Epoch ms the server built the answer. Not part of its ETag.
    var generatedAt: Double
    /// Everything waiting: the app's badge. `items` is cut to 12; this counts them all.
    var total: Int
    /// One row per scope (a Workspace, `ideas`, `supervisor`) with something waiting, newest first.
    var workspaces: [Scope]
    /// Newest first, at most 12.
    var items: [Item]

    struct Scope: Codable, Equatable, Sendable, Identifiable {
        var id: String
        var name: String
        var count: Int
        var newestAt: Double
    }

    enum Verb: String, Codable, Equatable, Sendable {
        case answer, review, merge, read
    }

    struct Item: Codable, Equatable, Sendable, Identifiable {
        var id: String
        var workspaceId: String
        var workspaceName: String
        /// `AttentionItem.kind`, kept a string so a new kind never fails the whole decode.
        var kind: String
        var verb: Verb
        /// Redacted, one line, at most 80 characters.
        var title: String
        var at: Double
        /// Present when one tap settles it (`decision` is `acknowledge`).
        var quick: Quick?

        struct Quick: Codable, Equatable, Sendable {
            var decision: String
        }
    }
}
