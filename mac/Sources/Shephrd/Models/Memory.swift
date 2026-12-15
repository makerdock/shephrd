import Foundation

/// Long-term memory's wire models (`MemoryEntry`, `MemoryPage`, `MemoryDeleteResult` in `packages/shared/src/shephrd.ts`;
/// docs/API.md "Memory list"). Foundation only.

/// What a memory is: the first four are distilled (your preferences, decisions, facts, outcomes), the rest raw events.
enum MemoryKind: String, LenientEnum {
    case preference, decision, fact, outcome, request, pr, plan, report, reply, note, unknown
    static let unknownCase = MemoryKind.unknown

    /// The kind filter's order: what Shephrd concluded first, then what happened.
    static let listed: [MemoryKind] = [.preference, .decision, .fact, .outcome, .request, .pr, .plan, .report, .reply, .note]

    var title: String {
        switch self {
        case .preference: return "Preference"
        case .decision: return "Decision"
        case .fact: return "Fact"
        case .outcome: return "Outcome"
        case .request: return "Request"
        case .pr: return "Pull request"
        case .plan: return "Plan"
        case .report: return "Report"
        case .reply: return "Reply"
        case .note: return "Note"
        case .unknown: return "Other"
        }
    }
}

struct MemoryEntry: Decodable, Hashable, Identifiable, Sendable {
    var id: Int
    var kind: MemoryKind
    /// "" = a global memory, seen from every Workspace.
    var workspaceId: String
    var ref: String
    var text: String
    /// Milliseconds since 1970.
    var ts: Double
    /// Old and never used: recall still finds it, agents aren't told it on their own.
    var stale: Bool
    /// Older memories merged into this one; a delete takes them too.
    var folded: Int

    var date: Date { Date(timeIntervalSince1970: ts / 1000) }

    /// The text on one line, cut to `max` characters: what the confirm and VoiceOver name it by.
    func excerpt(_ max: Int = 140) -> String {
        let line = text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        return line.count > max ? String(line.prefix(max)) + "…" : line
    }
}

struct MemoryPage: Decodable, Hashable, Sendable {
    var entries: [MemoryEntry]
    /// Pass as `before` for the next page; nil on the last one.
    var nextBefore: String?
    /// Every memory that matches the filters.
    var total: Int
}

/// `DELETE /memory/:id`: every id that is gone (merged and same-worded ones included).
struct MemoryDeleteResult: Decodable, Hashable, Sendable {
    var removed: [Int]
}
