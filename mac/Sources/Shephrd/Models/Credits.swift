import Foundation

// Credits and quota (`GET /api/credits`, server/src/credits/, docs/API.md "Credits and quota"): mirrors
// `CreditsResponse` in packages/shared/src/credits.ts. Foundation only. Every nullable field decodes leniently and an
// unknown state from a newer server reads as `.unknown`, so a new provider or state never fails the whole list.

enum CreditState: String, LenientEnum {
    case ok, warn, over, unknown
    case notConnected = "not_connected"
    case error
    static let unknownCase = CreditState.unknown
}

struct CreditPoint: Codable, Hashable, Sendable {
    var t: Double
    var used: Double?
    var balance: Double?

    var date: Date { Date(timeIntervalSince1970: t / 1000) }
    /// What the chart plots: use when the provider reports one, else the balance left.
    var value: Double? { used ?? balance }
}

struct CreditSnapshot: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var label: String
    var icon: String = "gauge"
    var state: CreditState = .unknown
    var used: Double?
    var limit: Double?
    var balance: Double?
    var unit: String = ""
    var resetsAt: Double?
    var fetchedAt: Double = 0
    var stale: Bool = false
    var hint: String?
    var error: String?
    var history: [CreditPoint] = []

    init(id: String, label: String, icon: String = "gauge", state: CreditState = .unknown, used: Double? = nil, limit: Double? = nil,
         balance: Double? = nil, unit: String = "", resetsAt: Double? = nil, fetchedAt: Double = 0, stale: Bool = false,
         hint: String? = nil, error: String? = nil, history: [CreditPoint] = []) {
        self.id = id; self.label = label; self.icon = icon; self.state = state; self.used = used; self.limit = limit
        self.balance = balance; self.unit = unit; self.resetsAt = resetsAt; self.fetchedAt = fetchedAt; self.stale = stale
        self.hint = hint; self.error = error; self.history = history
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? id
        icon = try c.decodeIfPresent(String.self, forKey: .icon) ?? "gauge"
        state = try c.decodeIfPresent(CreditState.self, forKey: .state) ?? .unknown
        used = try c.decodeIfPresent(Double.self, forKey: .used)
        limit = try c.decodeIfPresent(Double.self, forKey: .limit)
        balance = try c.decodeIfPresent(Double.self, forKey: .balance)
        unit = try c.decodeIfPresent(String.self, forKey: .unit) ?? ""
        resetsAt = try c.decodeIfPresent(Double.self, forKey: .resetsAt)
        fetchedAt = try c.decodeIfPresent(Double.self, forKey: .fetchedAt) ?? 0
        stale = try c.decodeIfPresent(Bool.self, forKey: .stale) ?? false
        hint = try c.decodeIfPresent(String.self, forKey: .hint)
        error = try c.decodeIfPresent(String.self, forKey: .error)
        history = try c.decodeIfPresent([CreditPoint].self, forKey: .history) ?? []
    }
}

enum CreditRange: String, CaseIterable, Codable, Sendable {
    case day = "24h", week = "7d"
    var label: String { self == .day ? "24 h" : "7 d" }
}

struct CreditsResponse: Codable, Hashable, Sendable {
    var providers: [CreditSnapshot] = []
    var worst: CreditState = .ok
    var range: String = "24h"
    var fetchedAt: Double = 0

    init(providers: [CreditSnapshot] = [], worst: CreditState = .ok, range: String = "24h", fetchedAt: Double = 0) {
        self.providers = providers; self.worst = worst; self.range = range; self.fetchedAt = fetchedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // A provider that fails to decode is skipped, not the whole list.
        var list = try c.nestedUnkeyedContainer(forKey: .providers)
        var out: [CreditSnapshot] = []
        while !list.isAtEnd {
            if let p = try? list.decode(CreditSnapshot.self) { out.append(p) } else { _ = try? list.decode(Skip.self) }
        }
        providers = out
        worst = try c.decodeIfPresent(CreditState.self, forKey: .worst) ?? .ok
        range = try c.decodeIfPresent(String.self, forKey: .range) ?? "24h"
        fetchedAt = try c.decodeIfPresent(Double.self, forKey: .fetchedAt) ?? 0
    }

    private struct Skip: Decodable {}
}
