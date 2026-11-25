import Foundation

/// The ⌘K palette's matching and ordering (`CommandPalette`, `Store/PaletteStore.swift`). Foundation-only, so it is
/// tested without a view. Tests: `PaletteSearchTests.swift`.
enum PaletteSearch {
    /// How well `query` fuzzy-matches `text`, case-insensitively: every query character must appear in order
    /// ("lvs" matches "levanto-sage"). nil when it doesn't match; higher is better. Runs of consecutive
    /// characters, characters at the start of a word, and a match at the very start score more, so "lev" ranks
    /// "levanto-sage" above "build-level". An empty query matches everything with 0.
    static func score(_ query: String, in text: String) -> Int? {
        let q = Array(query.lowercased().filter { !$0.isWhitespace })
        guard !q.isEmpty else { return 0 }
        let t = Array(text.lowercased())
        // Greedy from each place the first character occurs, keeping the best: "con" in "capacitr-contracts" scores
        // the "con" run, not the c at the start.
        let best = t.indices.filter { t[$0] == q[0] }.compactMap { greedy(q, t, from: $0) }.max()
        // Of two equal matches, the shorter name is the closer one.
        return best.map { $0 * 100 - min(t.count, 99) }
    }

    private static func greedy(_ q: [Character], _ t: [Character], from start: Int) -> Int? {
        var score = 0
        var qi = 0
        var previous: Int?
        for ti in start..<t.count where qi < q.count && t[ti] == q[qi] {
            score += 1
            if let p = previous, p == ti - 1 { score += 5 } // A run.
            if ti == 0 { score += 8 } else if !t[ti - 1].isLetter && !t[ti - 1].isNumber { score += 4 } // A word start.
            previous = ti
            qi += 1
        }
        return qi == q.count ? score : nil
    }

    /// A Workspace as the palette ranks it.
    struct Candidate: Equatable {
        var id: String
        var name: String
        /// When you last opened it (ms; `AppStore.workspaceVisitedAt`), nil if never on this Mac.
        var visitedAt: Double?
        var archived: Bool
    }

    /// The palette's Workspace rows, by id. With no query: the Workspaces you opened most recently first, then
    /// the rest (active before archived, in server order), and the current one last, since picking it goes nowhere.
    /// With a query: only the ones whose name fuzzy-matches, best match first, ties broken the same way.
    static func workspaces(_ candidates: [Candidate], current: String?, query: String) -> [String] {
        let q = query.trimmingCharacters(in: .whitespaces)
        let scored: [(offset: Int, c: Candidate, score: Int)] = candidates.enumerated().compactMap { i, c in
            score(q, in: c.name).map { (i, c, $0) }
        }
        return scored.sorted { a, b in
            if a.score != b.score { return a.score > b.score }
            let aCurrent = a.c.id == current, bCurrent = b.c.id == current
            if aCurrent != bCurrent { return bCurrent }
            if a.c.visitedAt != b.c.visitedAt { return (a.c.visitedAt ?? -1) > (b.c.visitedAt ?? -1) }
            if a.c.archived != b.c.archived { return b.c.archived }
            return a.offset < b.offset
        }
        .map(\.c.id)
    }

    /// An idea as the palette ranks it.
    struct IdeaCandidate: Equatable {
        var id: String
        var name: String
        /// ISO 8601 (`Idea.updatedAt`).
        var updatedAt: String
        var archived: Bool
    }

    /// The palette's idea rows, by id, archived ones included (picking one brings it back). Best match first; ties and
    /// an empty query: ideas in the list before archived ones, then the most recently changed.
    static func ideas(_ candidates: [IdeaCandidate], query: String) -> [String] {
        let q = query.trimmingCharacters(in: .whitespaces)
        let scored: [(offset: Int, c: IdeaCandidate, score: Int)] = candidates.enumerated().compactMap { i, c in
            score(q, in: c.name).map { (i, c, $0) }
        }
        return scored.sorted { a, b in
            if a.score != b.score { return a.score > b.score }
            if a.c.archived != b.c.archived { return b.c.archived }
            if a.c.updatedAt != b.c.updatedAt { return a.c.updatedAt > b.c.updatedAt }
            return a.offset < b.offset
        }
        .map(\.c.id)
    }
}
