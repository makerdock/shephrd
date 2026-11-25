import Foundation

// Renaming an idea (docs/API.md "Renaming an idea"): the `Codable` mirrors of `packages/shared/src/ideas.ts`
// `RenameIdeaRequest` / `RenameIdeaResult` / `IdeaNameSuggestion`, and the Rename sheet's rules. Foundation-only, so the
// iPhone compiles it too (`mobile/project.yml`). Tests: `IdeaRenameTests.swift`.

/// `POST /api/ideas/:id/rename` (`RenameIdeaRequest`): the new display name.
struct RenameIdeaRequest: Codable, Hashable, Sendable {
    var name: String
}

/// `POST /api/ideas/:id/rename` → `RenameIdeaResult`. `tabError`: the rename stands, but a herdr tab kept its old label.
struct RenameIdeaResult: Codable, Hashable, Sendable {
    var idea: Idea
    var previousName: String
    var tabsRenamed: Int
    var tabError: String?
}

/// `POST /api/ideas/:id/suggest-name` → `IdeaNameSuggestion`. `source` is `ai`, or `heuristic` when the model couldn't
/// answer and the name is the description's first words (kept a plain string, so a new source never fails decoding).
struct IdeaNameSuggestion: Codable, Hashable, Sendable {
    var name: String
    var source: String

    var isAI: Bool { source == "ai" }

    /// The line under the field once a suggestion is in it.
    var caption: String {
        isAI ? "Suggested by AI from the idea's description. Edit it as you like."
             : "AI naming isn't available right now, so this comes from the description's first words. Edit it as you like."
    }
}

/// A failed rename or suggestion, as the Rename sheet shows it (Mac and iPhone).
struct IdeaRequestError: Error, Hashable, Sendable { var message: String }

/// The Rename sheet's rules (the server checks them again: one line, 1–120 characters). Pure, so tests pin it.
enum IdeaRenameForm {
    static let maxName = 120

    /// The name as it will be sent: whitespace runs (newlines too) folded to one space, trimmed.
    static func cleaned(_ name: String) -> String {
        name.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }

    /// Why Rename is off, or nil when it can go. Unchanged counts as a problem with no message (the button is just off).
    static func problem(_ name: String, current: String) -> String? {
        let n = cleaned(name)
        if n.isEmpty { return "Type a name." }
        if n.count > maxName { return "The name is over \(maxName) characters." }
        if n.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) { return "The name can't contain control characters." }
        if n == current { return "" }
        return nil
    }

    /// The fine print: what a rename touches, and what it never does.
    static func footnote(id: String, isNote: Bool) -> String {
        isNote ? "Renames the note's title."
               : "Changes the name in the Ideas list, ⌘K, the agents' tabs and IDEA.md. The folder stays \(id), so nothing running is disturbed."
    }
}
