import Foundation
import SQLite3

// Wispr Flow has no API for dictation history, so this reads Wispr's own local database on this Mac, read-only and only
// when you switch it on (Settings → Apps → "Meetings & dictation"). New dictations are sent to the Shephrd server on this
// Mac only, never to a paired remote one
// (`POST /api/action-items/wispr/ingest`), which pulls out your to-dos and drops the text; nothing is stored here but a
// cursor (the newest dictation already sent). The database is `~/Library/Application Support/Wispr Flow/flow.sqlite`.
// It is not a documented format: the reader looks for a `History` table with text and timestamp columns and says
// "not recognised" when the layout differs. With Wispr's "Never store" privacy setting there is nothing to read.
// Not verified against a real Wispr install (written on a box without a Mac): see docs/overview/STRUCTURE_MAC.md.

enum WisprReader {
    static let enabledKey = "wisprReaderEnabled"
    static let cursorKey = "wisprReaderCursor"
    static let batch = 20
    static let first = 7 * 24 * 3600.0

    static var databaseURL: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Wispr Flow/flow.sqlite")
    }

    enum Outcome: Equatable {
        case entries([WisprEntry])
        case missing
        case unrecognised
    }

    private static let textColumns = ["formattedText", "formatted_text", "asrText", "asr_text", "text"]
    private static let timeColumns = ["timestamp", "createdAt", "created_at"]
    private static let idColumns = ["transcriptEntityId", "id", "uuid"]

    /// Dictations newer than `after` (ms epoch), oldest first, at most `limit`. Opens the file read-only; never writes.
    static func read(at url: URL = databaseURL, after: Double, limit: Int = batch) -> Outcome {
        guard FileManager.default.fileExists(atPath: url.path) else { return .missing }
        var db: OpaquePointer?
        guard sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let db else { return .unrecognised }
        defer { sqlite3_close(db) }
        sqlite3_busy_timeout(db, 1000)
        guard let table = tableName(db), let cols = columns(db, table),
              let text = textColumns.first(where: cols.contains), let time = timeColumns.first(where: cols.contains) else { return .unrecognised }
        let id = idColumns.first(where: cols.contains)
        let sql = "SELECT \(id.map { "\"\($0)\"" } ?? "rowid"), \"\(time)\", \"\(text)\" FROM \"\(table)\" WHERE \"\(text)\" IS NOT NULL AND length(\"\(text)\") > 0 ORDER BY \"\(time)\" ASC"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return .unrecognised }
        defer { sqlite3_finalize(stmt) }
        var out: [WisprEntry] = []
        var rows = 0, dated = 0
        while out.count < limit, sqlite3_step(stmt) == SQLITE_ROW {
            rows += 1
            guard let at = millis(stmt, 1) else { continue }
            dated += 1
            guard at > after, let t = sqlite3_column_text(stmt, 2) else { continue }
            let rawId = sqlite3_column_text(stmt, 0).map { String(cString: $0) } ?? String(Int(at))
            out.append(WisprEntry(id: rawId, at: at, text: String(cString: t)))
        }
        // Dictations, but not one readable time: say so instead of an empty list for ever.
        if rows > 0, dated == 0 { return .unrecognised }
        return .entries(out)
    }

    private static func tableName(_ db: OpaquePointer) -> String? {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND lower(name) = 'history'", -1, &stmt, nil) == SQLITE_OK, let stmt else { return nil }
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW, let n = sqlite3_column_text(stmt, 0) else { return nil }
        return String(cString: n)
    }

    private static func columns(_ db: OpaquePointer, _ table: String) -> Set<String>? {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "PRAGMA table_info(\"\(table)\")", -1, &stmt, nil) == SQLITE_OK, let stmt else { return nil }
        defer { sqlite3_finalize(stmt) }
        var names = Set<String>()
        while sqlite3_step(stmt) == SQLITE_ROW { if let n = sqlite3_column_text(stmt, 1) { names.insert(String(cString: n)) } }
        return names
    }

    /// A timestamp column as ms epoch: a number (seconds or ms) or a date string.
    private static func millis(_ stmt: OpaquePointer, _ col: Int32) -> Double? {
        switch sqlite3_column_type(stmt, col) {
        case SQLITE_INTEGER, SQLITE_FLOAT:
            let v = sqlite3_column_double(stmt, col)
            return v < 1e12 ? v * 1000 : v
        case SQLITE_TEXT:
            guard let c = sqlite3_column_text(stmt, col) else { return nil }
            return millis(String(cString: c))
        default:
            return nil
        }
    }

    /// ISO-8601, the same with spaces ("2026-12-14 10:00:00.000 +00:00", as SQLite libraries write it; UTC when it names
    /// no zone), or a number as text.
    static func millis(_ text: String) -> Double? {
        if let v = Double(text) { return v < 1e12 ? v * 1000 : v }
        var s = text.trimmingCharacters(in: .whitespaces)
        if let gap = s.firstIndex(of: " ") { s.replaceSubrange(gap...gap, with: "T") }
        s = s.replacingOccurrences(of: " ", with: "")
        if s.range(of: "(Z|[+-][0-9]{2}:?[0-9]{2})$", options: .regularExpression) == nil { s += "Z" }
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let g = ISO8601DateFormatter()
        return (f.date(from: s) ?? g.date(from: s)).map { $0.timeIntervalSince1970 * 1000 }
    }
}

extension AppStore {
    var wisprReaderEnabled: Bool { UserDefaults.standard.bool(forKey: WisprReader.enabledKey) }

    /// Switch the reader on or off (Settings). On starts it now; the cursor starts a week back the first time.
    func setWisprReader(_ on: Bool) {
        UserDefaults.standard.set(on, forKey: WisprReader.enabledKey)
        wisprReaderTask?.cancel()
        wisprReaderTask = nil
        if on { startWisprReader() } else { wisprReaderState = nil }
    }

    /// Starts the loop when it's switched on (idempotent): a pass at once, then every 5 minutes. Only on this Mac's own
    /// server: dictation is never sent to a remote one, and the one cursor belongs to one server.
    func startWisprReader() {
        guard !demo, !isRemote, wisprReaderEnabled, wisprReaderTask == nil else { return }
        wisprReaderTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.wisprPass()
                try? await Task.sleep(for: .seconds(300))
            }
        }
    }

    private func wisprPass() async {
        let defaults = UserDefaults.standard
        let stored = defaults.double(forKey: WisprReader.cursorKey)
        var cursor = stored > 0 ? stored : (Date().timeIntervalSince1970 - WisprReader.first) * 1000
        // File reads off the main actor.
        while true {
            let after = cursor
            let outcome = await Task.detached { WisprReader.read(after: after) }.value
            switch outcome {
            case .missing:
                wisprReaderState = "Wispr Flow's data wasn't found on this Mac."
                return
            case .unrecognised:
                wisprReaderState = "Wispr Flow's data isn't in a layout Shephrd recognises."
                return
            case .entries(let entries):
                guard let newest = entries.map(\.at).max() else {
                    wisprReaderState = wisprReaderState?.hasPrefix("Wispr") == true ? nil : wisprReaderState
                    return
                }
                do {
                    _ = try await api.ingestWispr(entries)
                    cursor = newest
                    defaults.set(cursor, forKey: WisprReader.cursorKey)
                    wisprReaderState = nil
                } catch {
                    wisprReaderState = "Couldn't send dictation to Shephrd: \(Self.slackError(error))"
                    return
                }
                if entries.count < WisprReader.batch { return }
            }
        }
    }
}
