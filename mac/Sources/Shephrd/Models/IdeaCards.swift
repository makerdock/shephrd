import Foundation

// Idea cards (#90): the idea checklist's approval cards (server `ideas/pipeline.ts`) are `AttentionItem`s that belong to
// no Workspace — `workspaceId` "ideas", `ideaId`, id `idea:<ideaId>:<item>`, `options` = the choices — pushed on the SSE
// `attention` event (scope "ideas") and listed by `GET /api/attention/ideas`. Every choice, Request changes included,
// is answered with `POST /api/ideas/:id/answer {item, choice, note?}` (also on the LAN, so the phone answers the same
// way). This is the adapter both apps put in front of their existing Needs-you card views. Foundation only: the iPhone
// app compiles it too (mobile/project.yml).

/// `POST /api/ideas/:id/answer`'s body.
struct IdeaAnswerRequest: Encodable, Equatable, Sendable {
    /// `prd`, `flows`, `screens`, `brand`.
    var item: String
    /// `start`, `retry`, `rerun`, `redirect`, `mockups`, `1`/`2`/`3`, `reroll` (and `approve` / `approve-mockups` for a
    /// step an older server left in review). The steps run back to back on their own: the only idea cards left are a
    /// failed run's Retry and an agent stuck on a terminal prompt.
    var choice: String
    var note: String?
}

enum IdeaCards {
    /// The "Needs you" scope of idea cards: their `workspaceId` and the `attention` event's.
    static let scope = "ideas"
    /// The choice that sends a note back (the card's Redirect, and Request changes on the logo pick).
    static let redirect = "redirect"

    /// `idea:<ideaId>:<item>` → (ideaId, item); nil for any other card id.
    static func parse(_ cardId: String) -> (ideaId: String, item: String)? {
        let parts = cardId.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "idea", !parts[1].isEmpty, !parts[2].isEmpty else { return nil }
        return (String(parts[1]), String(parts[2]))
    }

    /// A choice that opens the note field instead of answering at once.
    static func needsNote(_ key: String) -> Bool { key == redirect }

    /// The answer for option `key` (with the note for a redirect); nil for a card that isn't an idea card, or a redirect
    /// without a note.
    static func answer(_ card: AttentionItem, choice key: String, note: String? = nil) -> IdeaAnswerRequest? {
        guard let item = card.ideaItem else { return nil }
        let text = note?.trimmingCharacters(in: .whitespacesAndNewlines)
        if needsNote(key), text?.isEmpty ?? true { return nil }
        return IdeaAnswerRequest(item: item, choice: key, note: needsNote(key) ? text : nil)
    }

    /// The card offers a free-text redirect: a Redirect option, or Request changes (the logo pick's).
    static func offersNote(_ card: AttentionItem) -> Bool {
        card.options.contains { needsNote($0.key) } || card.actions.contains("request-changes")
    }

    /// What the button that opens the note field says: "Redirect", or the logo pick's "Request changes".
    static func noteLabel(_ card: AttentionItem) -> String {
        card.options.contains { needsNote($0.key) } ? "Redirect" : "Request changes"
    }

    /// The server's title is "<what> · <idea name>" ("Pick a logo · Streamer Reaction"): the idea goes first, so a
    /// list mixing ideas (the Overview) reads by idea — "Streamer Reaction: Pick a logo".
    static func displayTitle(_ card: AttentionItem, ideaName: String? = nil) -> String {
        if let r = card.title.range(of: " · ", options: .backwards) {
            let what = String(card.title[..<r.lowerBound])
            let name = ideaName ?? String(card.title[r.upperBound...])
            return "\(name): \(what)"
        }
        if let ideaName { return "\(ideaName): \(card.title)" }
        return card.title
    }

    /// The idea's name from the card's title, for when the idea list hasn't arrived yet.
    static func ideaName(_ card: AttentionItem) -> String? {
        card.title.range(of: " · ", options: .backwards).map { String(card.title[$0.upperBound...]) }
    }

    /// What an item id reads as on a card ("Logo & branding").
    static func itemLabel(_ item: String) -> String {
        switch item {
        case "prd": return "PRD"
        case "flows": return "User flows"
        case "screens": return "Screens"
        case "brand": return "Logo & branding"
        default: return item
        }
    }
}

extension AttentionItem {
    /// An idea checklist card (answered with `/api/ideas/:id/answer`, never a Workspace agent route).
    var isIdeaCard: Bool { ideaId != nil || workspaceId == IdeaCards.scope }

    /// Its idea: `ideaId`, else from the id.
    var cardIdeaId: String? { ideaId ?? IdeaCards.parse(id)?.ideaId }

    /// Its checklist item (`prd`, `flows`, `screens`, `brand`), from the id.
    var ideaItem: String? { isIdeaCard ? IdeaCards.parse(id)?.item : nil }
}
