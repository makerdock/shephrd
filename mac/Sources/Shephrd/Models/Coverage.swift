import Foundation

// "Does the app show everything herdr has?" Two independent checks:
// - `AuditReport`: the server's `GET /api/audit`, herdr agents the server's model places nowhere.
// - `SelfCheck`: after every `state` decode, the raw JSON counts vs. what decoded vs. what the UI places somewhere.
//   That catches app-side drops (a decode that lost an array, a placement rule that skips an Orchestrator).

// MARK: - Server audit

struct AuditCounts: Codable, Hashable, Sendable {
    var workspaces: Int?
    var tabs: Int?
    var orchestrators: Int?
    var agents: Int?
    var workers: Int?
}

struct AuditMissing: Codable, Hashable, Sendable, Identifiable {
    var paneId: String
    var workspaceId: String?
    var tabId: String?
    var kind: String?
    var reason: String?
    var id: String { paneId }
}

/// `GET /api/audit`.
struct AuditReport: Codable, Hashable, Sendable {
    var ok: Bool?
    var checkedAt: Double?
    var herdr: AuditCounts?
    var shown: AuditCounts?
    @DefaultEmpty var missing: [AuditMissing] = []
    @DefaultEmpty var notes: [String] = []
    /// Per pane: `ok`, `pending` (a session that hasn't had its first message), `missing`, `terminal`.
    var transcripts: [String: String]?
}

// MARK: - Client self-check

struct Counts: Codable, Hashable, Sendable {
    var workspaces = 0
    var orchestrators = 0
    var agents = 0
    var workers = 0
}

struct SelfCheck: Codable, Hashable, Sendable {
    var ok: Bool
    var checkedAt: Double
    /// Counted straight from the JSON with JSONSerialization.
    var raw: Counts
    /// Counted from the decoded `FleetState`.
    var decoded: Counts
    /// Counted from what the UI places: sidebar Workspaces, the Workspace agent tab + Project tabs, every agent of each
    /// tab (the agent switcher), every Worker (the Subagents sheet).
    var shown: Counts
    var mismatches: [String]
    /// Every event or response that failed to decode since launch (type + keyPath + reason).
    var decodeFailures: [String]
}

enum Coverage {
    /// Where the UI places Orchestrators: the Workspace agent tab plus one tab per Project. Shared by the store and the
    /// self-check so the check tests the real rule.
    /// The Workspace agent is headless now (`Workspace.workspaceAgent`, pane `agent:<id>`): no tab is it. A legacy
    /// Workspace agent tab (`workspaceAgentId`) is shown as an ordinary Project tab.
    static func workspaceAgent(in ws: Workspace) -> Orchestrator? { nil }

    static func projects(in ws: Workspace) -> [Orchestrator] {
        ws.orchestrators
    }

    static func rawCounts(_ data: Data) -> Counts? {
        rawCountsByWorkspace(data).map(total)
    }

    /// Raw counts per Workspace id, straight from the JSON: of a whole state (a bare FleetState or a `{type:"state",
    /// state}` event), so a `state-patch` can replace the counts of the Workspaces whose Orchestrators it carries.
    static func rawCountsByWorkspace(_ data: Data) -> [(id: String, counts: Counts)]? {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        let state = (obj["state"] as? [String: Any]) ?? obj
        guard let wss = state["workspaces"] as? [[String: Any]] else { return nil }
        return wss.map { ((($0["id"] as? String) ?? ""), counts(ofWorkspace: $0)) }
    }

    /// Raw counts of a `state-patch` event, by Workspace id, for the patches that carry `orchestrators`.
    static func rawPatchCounts(_ data: Data) -> [String: Counts] {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let wss = obj["workspaces"] as? [[String: Any]] else { return [:] }
        var out: [String: Counts] = [:]
        for ws in wss where ws["orchestrators"] != nil { if let id = ws["id"] as? String { out[id] = counts(ofWorkspace: ws) } }
        return out
    }

    static func total(_ list: [(id: String, counts: Counts)]) -> Counts {
        var c = Counts()
        c.workspaces = list.count
        for (_, w) in list {
            c.orchestrators += w.orchestrators
            c.agents += w.agents
            c.workers += w.workers
        }
        return c
    }

    private static func counts(ofWorkspace ws: [String: Any]) -> Counts {
        var c = Counts()
        let orchs = ws["orchestrators"] as? [[String: Any]] ?? []
        c.orchestrators = orchs.count
        for o in orchs {
            c.agents += (o["agents"] as? [Any])?.count ?? 0
            c.workers += (o["spawned"] as? [Any])?.count ?? 0
        }
        return c
    }

    static func check(raw data: Data?, decoded state: FleetState?, decodeFailures: [String]) -> SelfCheck {
        check(rawCounts: data.flatMap(rawCounts), decoded: state, decodeFailures: decodeFailures)
    }

    /// `rawCounts` nil: no raw JSON to compare with (demo data), so only decoded against shown is checked.
    static func check(rawCounts: Counts?, decoded state: FleetState?, decodeFailures: [String]) -> SelfCheck {
        var mismatches: [String] = []
        let raw = rawCounts ?? Counts()
        var decoded = Counts(), shown = Counts()
        if let state {
            decoded.workspaces = state.workspaces.count
            shown.workspaces = state.workspaces.count
            var seen = Set<String>()
            for ws in state.workspaces {
                decoded.orchestrators += ws.orchestrators.count
                for o in ws.orchestrators {
                    decoded.agents += o.agents.count
                    decoded.workers += o.spawned.count
                    if !seen.insert(o.id).inserted { mismatches.append("Orchestrator \(o.id) appears twice") }
                }
                let placed = (workspaceAgent(in: ws).map { [$0] } ?? []) + projects(in: ws)
                shown.orchestrators += placed.count
                shown.agents += placed.reduce(0) { $0 + $1.agents.count }
                shown.workers += placed.reduce(0) { $0 + $1.spawned.count }
                let placedIds = Set(placed.map(\.id))
                for o in ws.orchestrators where !placedIds.contains(o.id) {
                    mismatches.append("\(ws.name): tab \(o.id) “\(o.name)” is not shown as a tab")
                }
                if let id = ws.workspaceAgentId, !ws.orchestrators.contains(where: { $0.id == id }) {
                    mismatches.append("\(ws.name): workspaceAgentId \(id) names no Orchestrator")
                }
                for o in ws.orchestrators where o.agents.isEmpty {
                    mismatches.append("\(ws.name): tab \(o.id) has no agents[]; its lead \(o.leadPaneId) can't be shown")
                }
            }
        } else {
            mismatches.append("No FleetState decoded")
        }
        if rawCounts != nil {
            for (name, r, d) in [("workspaces", raw.workspaces, decoded.workspaces), ("orchestrators", raw.orchestrators, decoded.orchestrators),
                                 ("agents", raw.agents, decoded.agents), ("workers", raw.workers, decoded.workers)] where r != d {
                mismatches.append("\(name): \(r) in the JSON, \(d) decoded")
            }
        }
        for (name, d, s) in [("orchestrators", decoded.orchestrators, shown.orchestrators), ("agents", decoded.agents, shown.agents),
                             ("workers", decoded.workers, shown.workers)] where d != s {
            mismatches.append("\(name): \(d) decoded, \(s) shown")
        }
        return SelfCheck(ok: mismatches.isEmpty && decodeFailures.isEmpty, checkedAt: Date().timeIntervalSince1970 * 1000,
                         raw: raw, decoded: decoded, shown: shown, mismatches: mismatches, decodeFailures: decodeFailures)
    }
}

// MARK: - Decode diagnostics

enum DecodeDiagnostics {
    /// "type=state keyPath=state.workspaces[3].orchestrators[0].status: typeMismatch String (…)".
    static func describe(_ error: Error, type: String) -> String {
        guard let e = error as? DecodingError else { return "type=\(type) \(error.localizedDescription)" }
        func path(_ p: [CodingKey]) -> String {
            p.map { k in k.intValue.map { "[\($0)]" } ?? ".\(k.stringValue)" }.joined().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        }
        switch e {
        case .typeMismatch(let t, let c): return "type=\(type) keyPath=\(path(c.codingPath)): expected \(t) (\(c.debugDescription))"
        case .valueNotFound(let t, let c): return "type=\(type) keyPath=\(path(c.codingPath)): null where \(t) is required"
        case .keyNotFound(let k, let c): return "type=\(type) keyPath=\(path(c.codingPath + [k])): missing key"
        case .dataCorrupted(let c): return "type=\(type) keyPath=\(path(c.codingPath)): \(c.debugDescription)"
        @unknown default: return "type=\(type) \(e)"
        }
    }

    /// The `type` of an SSE payload, without decoding the rest.
    static func eventType(_ data: Data) -> String {
        struct T: Decodable { var type: String? }
        return (try? JSONDecoder().decode(T.self, from: data))?.type ?? "?"
    }

    /// Writes to stderr and appends to `~/Library/Logs/Shephrd/decode.log` (an app opened from Finder has no stderr).
    static func log(_ line: String) {
        let entry = "[shephrd] decode failure \(line)\n"
        FileHandle.standardError.write(Data(entry.utf8))
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Shephrd", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = dir.appendingPathComponent("decode.log")
        let stamped = Data("\(ISO8601DateFormatter().string(from: Date())) \(entry)".utf8)
        if let h = try? FileHandle(forWritingTo: file) {
            h.seekToEndOfFile(); h.write(stamped); try? h.close()
        } else {
            try? stamped.write(to: file)
        }
    }

    static var logPath: String { "~/Library/Logs/Shephrd/decode.log" }

    /// Logs every element `DefaultEmpty` skipped during the last decode, tagged with the payload `type`.
    static func drainSkipped(type: String) -> [String] {
        DecodeIssues.drain().map { "\(describe($0, type: type)) (element skipped, rest kept)" }
    }
}
