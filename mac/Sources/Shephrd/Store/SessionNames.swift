import Foundation

/// A Session's short name (2–4 words: "Image viewer", "Pager top right") for the Workspace agent's chat rows: "Started ·
/// Image viewer", "Closed · Pager top right". Closed Sessions leave live state, so the server keeps a record per id
/// (`GET /session-records`, server/src/store/session-records.ts); an old row whose Session it never saw falls back to
/// shortening the title the call carried.
enum SessionNames {
    private static let label = try! NSRegularExpression(pattern: #"^(?:feature|feat|bug|fix|plan|ops|answer|question|task)\s*[:\-–—]\s*"#, options: [.caseInsensitive])
    private static let filler: Set<String> = ["a", "an", "the", "to", "for", "of", "in", "on", "and", "add", "make"]

    /// The same shortening the server applies when the Workspace agent passes no `shortName` (`shortenTitle`).
    static func shorten(_ title: String) -> String {
        var t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let ns = t as NSString
        if let m = label.firstMatch(in: t, range: NSRange(location: 0, length: ns.length)) { t = ns.substring(from: m.range.upperBound) }
        let clause = t.split(whereSeparator: { ".:;(\n".contains($0) }).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
        let words = (clause.isEmpty ? title : clause).split(whereSeparator: \.isWhitespace).map(String.init)
        var start = 0
        while start < words.count - 2, filler.contains(words[start].lowercased()) { start += 1 }
        var picked: [String] = []
        for w in words.dropFirst(start).prefix(4) {
            if picked.count >= 2, (picked + [w]).joined(separator: " ").count > 28 { break }
            picked.append(w)
        }
        while picked.count > 2, filler.contains(picked[picked.count - 1].lowercased()) { picked.removeLast() }
        let out = picked.joined(separator: " ").trimmingCharacters(in: CharacterSet(charactersIn: ", "))
        guard let first = out.first else { return String(title.trimmingCharacters(in: .whitespaces).prefix(28)) }
        return first.uppercased() + out.dropFirst()
    }

    /// Whether `s` is a tab id (`w1:t64`) or a closed-session id (`cs_1a2b`) rather than a name.
    /// herdr's ids are digits and capitals (`w1F0:tG`), and one a machine move made is `wZ:mt1a2b…` (server/src/machine-move/ids.ts).
    static func isId(_ s: String) -> Bool {
        s.hasPrefix("cs_") || s.range(of: #"^w[0-9A-Z]+:(?:t[0-9A-Z]+|mt[0-9a-f]+)$"#, options: .regularExpression) != nil
    }
}

extension AppStore {
    /// The ids a Session row may be about: the one its result names, then the one the call was given.
    func sessionIds(outcome: SessionToolOutcome, input: [String: Any]) -> [String] {
        var ids: [String] = []
        switch outcome {
        case .opens(let id), .closed(let id): ids.append(id)
        default: break
        }
        for key in ["session", "id"] { if let v = input[key] as? String, SessionNames.isId(v) { ids.append(v) } }
        var seen = Set<String>()
        return ids.filter { seen.insert($0).inserted }
    }

    /// The row's tag. Preference: the live tab's own short name, the server's record, what the call itself said
    /// (`shortName` it passed or its result carried), the title shortened, the closed Session's name shortened, then the id.
    func sessionName(ids: [String], input: [String: Any], resultShortName: String?) -> String {
        for id in ids {
            if let o = workspace(of: id)?.orchestrators.first(where: { $0.id == id }) {
                return o.session?.shortName ?? sessionRecords[id]?.shortName ?? SessionNames.shorten(title(of: o))
            }
        }
        for id in ids { if let r = sessionRecords[id] { return r.shortName } }
        if let s = resultShortName?.trimmingCharacters(in: .whitespaces), !s.isEmpty { return s }
        if let s = (input["shortName"] as? String)?.trimmingCharacters(in: .whitespaces), !s.isEmpty { return s }
        if let t = input["title"] as? String, !t.trimmingCharacters(in: .whitespaces).isEmpty { return SessionNames.shorten(t) }
        for id in ids { if let c = closedSession(id) ?? workspaces.lazy.flatMap(\.closedSessions).first(where: { $0.orchestratorId == id }) { return SessionNames.shorten(c.name) } }
        if let ref = input["session"] as? String ?? input["id"] as? String, !SessionNames.isId(ref) { return SessionNames.shorten(ref) }
        return ids.first ?? (input["session"] as? String) ?? "session"
    }

    /// The PR a Session ended with, for the expanded row: its record's first.
    func sessionRecord(_ ids: [String]) -> SessionRecord? {
        ids.lazy.compactMap { self.sessionRecords[$0] }.first
    }

    /// The ids to ask the server about: the ones never asked for, and, once more, one whose record was read while its
    /// Session was open and whose tab has gone since (the record now has its closed id and PRs).
    func sessionRecordsToAsk(_ ids: [String]) -> [String] {
        ids.filter { id in
            guard sessionRecordsAsked.contains(id) else { return true }
            guard let known = sessionRecords[id], known.closedAt == nil else { return false }
            return workspace(of: id) == nil && !sessionRecordsAsked.contains(Self.goneKey(id))
        }
    }

    private static func goneKey(_ id: String) -> String { "\(id)#gone" }

    /// Asks the server for records of ids not yet known (a Session that has left live state, an old row); once per id,
    /// and once more after it closes (`sessionRecordsToAsk`).
    func loadSessionRecords(_ ids: [String]) async {
        let fresh = sessionRecordsToAsk(ids)
        guard !fresh.isEmpty, !demo else { return }
        let marks = fresh.map { sessionRecordsAsked.contains($0) ? Self.goneKey($0) : $0 }
        sessionRecordsAsked.formUnion(marks)
        guard let found = try? await api.sessionRecords(ids: fresh) else {
            sessionRecordsAsked.subtract(marks) // unreachable now: ask again next time
            return
        }
        sessionRecords.merge(found) { _, new in new }
    }
}
