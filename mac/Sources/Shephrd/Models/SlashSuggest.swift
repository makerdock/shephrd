import Foundation

// The composer's `/` autocomplete (docs/API.md "Composer skills"): the wire mirror of `ComposerSkills`
// (packages/shared/src/skills.ts) and the pure rules for when the list opens, how it filters and what picking inserts.
// Foundation only: compiled into the iPhone app through `mobile/project.yml` and tested in the Mac's test target
// (`SlashSuggestTests`). The views (Mac `Composer`, iPhone `ChatView`) own the popover and the keys.

/// Where a skill comes from; the badge on its row.
enum ComposerSkillSource: String, Codable, Hashable, Sendable {
    case project, user, plugin, taught

    var badge: String { rawValue }
}

/// One skill row: name, one line, source. No body and no path: the server keeps both.
struct ComposerSkill: Codable, Hashable, Sendable, Identifiable {
    var name: String
    var description: String
    var source: ComposerSkillSource
    var id: String { name }
}

/// A built-in chat command, listed in a group of its own.
struct ComposerCommand: Codable, Hashable, Sendable, Identifiable {
    var name: String
    var description: String
    var id: String { name }
}

/// `GET /api/workspaces/:id/composer-skills`.
struct ComposerSkills: Codable, Hashable, Sendable {
    var skills: [ComposerSkill]
    var commands: [ComposerCommand]
    /// Changes whenever `skills` does.
    var version: String

    static let empty = ComposerSkills(skills: [], commands: [], version: "")
}

/// One row of the popover: a skill or a built-in command.
struct SlashItem: Hashable, Sendable, Identifiable {
    enum Kind: Hashable, Sendable { case command, skill(ComposerSkillSource) }
    var name: String
    var description: String
    var kind: Kind
    var id: String { (kind == .command ? "cmd:" : "skill:") + name }
}

/// What the popover shows: built-in commands first, then skills, each already filtered and ranked.
struct SlashResult: Equatable, Sendable {
    var commands: [SlashItem]
    var skills: [SlashItem]
    /// Matches left out by `limit` (the popover says "N more: keep typing").
    var hidden: Int

    var items: [SlashItem] { commands + skills }
    var isEmpty: Bool { commands.isEmpty && skills.isEmpty }
}

enum SlashSuggest {
    /// The most rows the popover shows at once.
    static let limit = 8

    /// The `/query` being typed at the end of the text, or nil: the `/` must start the text or follow whitespace, and
    /// what follows it (up to the end) holds no whitespace and no second `/` (a path like `/usr/bin` is not a skill).
    /// The query is what comes after the slash, possibly empty.
    static func query(in text: String) -> String? {
        guard let slash = text.lastIndex(of: "/") else { return nil }
        if slash != text.startIndex {
            let before = text[text.index(before: slash)]
            guard before.isWhitespace else { return nil }
        }
        let rest = text[text.index(after: slash)...]
        guard !rest.contains(where: { $0.isWhitespace || $0 == "/" }) else { return nil }
        return String(rest)
    }

    /// The text with the `/query` at its end replaced by `/name ` (a trailing space, so the arguments start right away).
    static func insert(_ name: String, into text: String) -> String {
        guard let slash = text.lastIndex(of: "/"), query(in: text) != nil else { return text + "/\(name) " }
        return String(text[..<slash]) + "/\(name) "
    }

    /// How well `name` matches `query`, lower first, nil for no match (case-insensitive): 0 the name starts with it,
    /// 1 a word of it does (`fleet-task` for `task`; a plugin's `plugin:skill` for `skill`), 2 it appears inside,
    /// 3 its letters appear in order (`ftk` for `fleet-task`).
    static func rank(_ name: String, query: String) -> Int? {
        if query.isEmpty { return 0 }
        let n = name.lowercased(), q = query.lowercased()
        if n.hasPrefix(q) { return 0 }
        let words = n.split(whereSeparator: { "-:_.".contains($0) })
        if words.dropFirst().contains(where: { $0.hasPrefix(q) }) { return 1 }
        if n.contains(q) { return 2 }
        var rest = Substring(n)
        for ch in q {
            guard let hit = rest.firstIndex(of: ch) else { return nil }
            rest = rest[rest.index(after: hit)...]
        }
        return 3
    }

    /// The row Return picks, or nil when Return sends the text as typed: the highlighted row if the user moved the
    /// highlight to it (`moved`), else only when its name starts with a non-empty query. A looser match is never taken
    /// unasked, so a message ending in `/tmp` or `/cost` still sends. A name already typed in full sends too.
    static func returnPick(_ result: SlashResult, query: String, highlighted: Int, moved: Bool) -> SlashItem? {
        let rows = result.items
        guard !rows.isEmpty else { return nil }
        let item = rows[min(max(0, highlighted), rows.count - 1)]
        if item.name.lowercased() == query.lowercased() { return nil }
        if moved { return item }
        return !query.isEmpty && rank(item.name, query: query) == 0 ? item : nil
    }

    /// The popover's rows for `query`: commands and skills, best match first (ties by name), at most `limit` rows in all.
    static func results(for query: String, in list: ComposerSkills, limit: Int = SlashSuggest.limit) -> SlashResult {
        func ranked(_ items: [SlashItem]) -> [SlashItem] {
            var scored: [(item: SlashItem, rank: Int)] = []
            for item in items {
                if let r = rank(item.name, query: query) { scored.append((item, r)) }
            }
            scored.sort { a, b in
                if a.rank != b.rank { return a.rank < b.rank }
                return a.item.name.localizedCaseInsensitiveCompare(b.item.name) == .orderedAscending
            }
            return scored.map(\.item)
        }
        let commands = ranked(list.commands.map { SlashItem(name: $0.name, description: $0.description, kind: .command) })
        let skills = ranked(list.skills.map { SlashItem(name: $0.name, description: $0.description, kind: .skill($0.source)) })
        let shownCommands = Array(commands.prefix(limit))
        let shownSkills = Array(skills.prefix(max(0, limit - shownCommands.count)))
        return SlashResult(commands: shownCommands, skills: shownSkills, hidden: commands.count + skills.count - shownCommands.count - shownSkills.count)
    }
}
