import Foundation

// The status's words and tones, pure so `CreditsFormattingTests` pins them: "x of y used", the reset time, the chip's
// text, and which tone a state gets. Colour is never the only signal: every tone also has a word and a symbol.

enum CreditTone: Equatable {
    case ok, warn, over, quiet
}

enum CreditsFormatting {
    static func tone(_ s: CreditState) -> CreditTone {
        switch s {
        case .ok: .ok
        case .warn: .warn
        case .over, .error: .over
        case .unknown, .notConnected: .quiet
        }
    }

    /// Warn from 80 %, over above 100 % (the server decides the state; this is the bar's fill, capped at 1).
    static func fraction(_ s: CreditSnapshot) -> Double? {
        guard let used = s.used, let limit = s.limit, limit > 0 else { return nil }
        return min(1, max(0, used / limit))
    }

    static func amount(_ v: Double, unit: String) -> String {
        switch unit {
        case "usd": return v >= 100 ? String(format: "$%.0f", v) : String(format: "$%.2f", v)
        case "minutes": return "\(Int(v.rounded()).formatted()) min"
        case "tokens": return Int(v.rounded()).formatted() + " tok"
        default: return v == v.rounded() ? Int(v).formatted() : String(format: "%.1f", v) + (unit.isEmpty ? "" : " \(unit)")
        }
    }

    /// "$12.40 of $40.00 used", "$2.40 left", "$14.00 used", or the quiet "Not connected".
    static func usage(_ s: CreditSnapshot) -> String {
        switch s.state {
        case .notConnected: return "Not connected"
        case .error where s.used == nil && s.balance == nil: return "Unavailable"
        default: break
        }
        if let used = s.used, let limit = s.limit { return "\(amount(used, unit: s.unit)) of \(amount(limit, unit: s.unit)) used" }
        if let used = s.used { return "\(amount(used, unit: s.unit)) used" }
        if let b = s.balance { return "\(amount(b, unit: s.unit)) left" }
        return "No reading yet"
    }

    /// The amount left under a limit ("$27.60 left"), when there is one.
    static func remaining(_ s: CreditSnapshot) -> String? {
        guard s.used != nil, let limit = s.limit, let used = s.used else { return nil }
        return used > limit ? "\(amount(used - limit, unit: s.unit)) over" : "\(amount(limit - used, unit: s.unit)) left"
    }

    /// "resets in 3 d", "resets in 5 h", "resets in 20 min"; nil without a reset or once it has passed.
    static func reset(_ s: CreditSnapshot, now: Date = Date()) -> String? {
        guard let at = s.resetsAt else { return nil }
        let secs = at / 1000 - now.timeIntervalSince1970
        guard secs > 0 else { return nil }
        if secs >= 86_400 { return "resets in \(Int((secs / 86_400).rounded())) d" }
        if secs >= 3600 { return "resets in \(Int((secs / 3600).rounded())) h" }
        return "resets in \(max(1, Int((secs / 60).rounded()))) min"
    }

    /// The providers that need a look: warn, over or failing, worst first, then those whose refresh failed (`stale`: an
    /// old "ok" proves nothing now). Not-connected ones never count.
    static func attention(_ r: CreditsResponse) -> [CreditSnapshot] {
        func rank(_ s: CreditSnapshot) -> Int {
            switch s.state {
            case .over: 4
            case .warn: 3
            case .error: 2
            default: s.stale ? 1 : 0
            }
        }
        return r.providers.filter { rank($0) > 0 }.sorted { rank($0) > rank($1) }
    }

    /// The words for warn and over. A provider with only a balance (NoMac) has no quota to be near or over: it runs out.
    static func level(_ s: CreditSnapshot) -> String? {
        let balanceOnly = s.limit == nil && s.balance != nil
        switch s.state {
        case .over: return balanceOnly ? "almost out" : "over quota"
        case .warn: return balanceOnly ? "low" : "near quota"
        default: return nil
        }
    }

    /// The chip: the worst provider's name and amount, or a quiet summary.
    static func chip(_ r: CreditsResponse) -> (text: String, tone: CreditTone, symbol: String) {
        if let w = attention(r).first {
            // Still "ok" here means a stale reading: quiet, but never the green "Credits ok".
            guard w.state == .over || w.state == .warn || w.state == .error else { return ("\(w.label) out of date", .quiet, "clock.arrow.circlepath") }
            let symbol = w.state == .warn ? "exclamationmark.triangle.fill" : "exclamationmark.octagon.fill"
            return ("\(w.label) \(level(w) ?? "unavailable")", tone(w.state), symbol)
        }
        if r.providers.contains(where: { $0.state == .ok }) { return ("Credits ok", .ok, "checkmark.circle") }
        return ("Credits", .quiet, "gauge")
    }

    /// For VoiceOver on a chart: "From $1.00 to $4.00 over 12 readings".
    static func chartSummary(_ s: CreditSnapshot) -> String {
        let vs = s.history.compactMap(\.value)
        guard let a = vs.first, let b = vs.last else { return "No history yet" }
        return "From \(amount(a, unit: s.unit)) to \(amount(b, unit: s.unit)) over \(vs.count) readings"
    }
}
