import Foundation

// Shared by the Mac app and the iPhone app (mobile/project.yml compiles this file in as-is): keep it Foundation-only
// (no AppKit/UIKit), so the Mac's test target checks the phone's rules too (`PairHealthTests`).

/// How close a pairing's token is to running out. Tokens carry `expiresAt` (ms since 1970, `LanPairResponse.expiresAt`);
/// past it the server answers 401 and the connection has to be paired again. Within `warnDays` the switcher (Mac) and
/// the Servers menu (phone) say so ahead of time.
enum PairExpiry: Equatable, Sendable {
    /// Runs out within `warnDays`: in `days` whole days, rounded up (0 = later today).
    case soon(days: Int)
    case expired

    static let warnDays = 3

    /// Nil when there is no expiry, or it is more than `warnDays` away.
    static func of(_ expiresAt: Double?, now: Date = Date()) -> PairExpiry? {
        guard let expiresAt else { return nil }
        let left = expiresAt / 1000 - now.timeIntervalSince1970
        if left <= 0 { return .expired }
        let days = Int((left / 86_400).rounded(.down))
        return days < warnDays ? .soon(days: days) : nil
    }

    /// "Pairing expires today" / "… in 1 day" / "… in 2 days" / "Pairing expired".
    var text: String {
        switch self {
        case .expired: return "Pairing expired"
        case .soon(let days):
            switch days {
            case 0: return "Pairing expires today"
            case 1: return "Pairing expires in 1 day"
            default: return "Pairing expires in \(days) days"
            }
        }
    }
}

/// Re-pairing a server (Mac: the offline banner's or switcher's "Re-pair…"; phone: the error's "Re-pair") redeems a
/// fresh code and swaps the URL, certificate, token and expiry into the connection that is already there, so its id,
/// name and everything keyed on it (the Mac window's Workspaces, the phone's selection) stay. That is only right when
/// the code came from the same server: this compares the server id the pairing answered with to the connection's.
enum RepairMatch: Equatable, Sendable {
    case same
    /// The code is for another server (`name`): replacing would point this connection's windows at a different box.
    case different(name: String)

    static func check(expectedId: String, pairedId: String, pairedName: String) -> RepairMatch {
        expectedId == pairedId ? .same : .different(name: pairedName)
    }

    /// The warning the re-pair sheet shows for `.different`; nil for `.same`.
    func warning(replacing name: String) -> String? {
        guard case .different(let other) = self else { return nil }
        return "That code is for \(other), not \(name). Nothing was replaced: add it as another server, or get a code from \(name)."
    }
}

/// Why a paired server can't be used right now, told apart so the screen can offer the right fix: an expired or revoked
/// token needs a new code ("Re-pair"); a changed certificate (the server was reinstalled, or something else answers on
/// that address) needs a new code too, since the pin comes from it; an unreachable server may only have moved
/// ("Edit address").
enum ConnectionProblem: Equatable, Sendable {
    /// 401 after `expiresAt`.
    case expired
    /// 401 before `expiresAt`: the server forgot or revoked this device.
    case revoked
    /// The server's certificate no longer matches the pinned fingerprint (nothing was sent).
    case certificateChanged
    /// Anything else: offline, wrong address, timeout. `detail` is the system's words.
    case unreachable(detail: String)

    /// Sorts a failure. `unauthorized`: the server answered 401 to the token. `expiresAt`: the pairing's, ms since 1970.
    /// A pin failure surfaces as a cancelled request (`PinningDelegate` cancels the challenge) or an untrusted
    /// certificate, depending on the OS: callers only pass errors from a client that is still current, so a cancel here
    /// is the pin, not a server switch.
    static func classify(_ error: Error, unauthorized: Bool, expiresAt: Double?, now: Date = Date()) -> ConnectionProblem {
        if unauthorized {
            if let expiresAt, expiresAt <= now.timeIntervalSince1970 * 1000 { return .expired }
            return .revoked
        }
        if let url = error as? URLError {
            switch url.code {
            case .cancelled, .serverCertificateUntrusted, .serverCertificateHasUnknownRoot, .serverCertificateHasBadDate,
                 .serverCertificateNotYetValid:
                return .certificateChanged
            case .timedOut:
                return .unreachable(detail: "It didn't answer in time.")
            case .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed:
                return .unreachable(detail: "Nothing answered at that address.")
            case .notConnectedToInternet, .networkConnectionLost:
                return .unreachable(detail: "This device lost its network connection.")
            default:
                break
            }
        }
        return .unreachable(detail: error.localizedDescription)
    }

    /// The banner's first line, naming the server.
    func title(_ server: String) -> String {
        switch self {
        case .expired: return "The pairing with \(server) expired"
        case .revoked: return "\(server) no longer accepts this device"
        case .certificateChanged: return "\(server)'s certificate changed"
        case .unreachable: return "Can't reach \(server)"
        }
    }

    /// What to do about it.
    var detail: String {
        switch self {
        case .expired: return "Its token ran out. Re-pair with a new code from the server."
        case .revoked: return "Its token was revoked or the server forgot it. Re-pair with a new code."
        case .certificateChanged:
            return "It doesn't match the certificate this device paired with, so nothing was sent. If the server was reinstalled, re-pair; otherwise check the address."
        case .unreachable(let detail): return "\(detail) Retrying…"
        }
    }

    /// The fix to lead with: a new code, or (unreachable) a new address.
    var needsRepair: Bool {
        if case .unreachable = self { return false }
        return true
    }
}

/// "Revoke and forget" (Mac) / "Unpair" (iPhone): `DELETE /api/lan/me` asks the server to revoke the calling device's own
/// token before the device forgets the server. The server revokes only the token that asked (no id in the request).
enum RevokeOutcome: Equatable, Sendable {
    /// The server revoked this device's token (2xx).
    case revoked
    /// The server already refused the token (401: expired or revoked), so there is nothing left to revoke.
    case alreadyGone
    /// The server wasn't reached or didn't answer 2xx/401 (`reason` is for the dialog). The token stays valid until it expires.
    case failed(reason: String)

    /// The server no longer honours the token, so forgetting loses nothing.
    var tokenIsDead: Bool { self == .revoked || self == .alreadyGone }
}

enum ServerRevoke {
    /// `DELETE <url>` (the server's `…/api/lan/me`) with `token`. No token means nothing to revoke. `host` names the server in
    /// the reason when it can't be reached.
    static func send(to url: URL, token: String?, host: String, session: URLSession) async -> RevokeOutcome {
        guard let token else { return .alreadyGone }
        var req = URLRequest(url: url)
        req.httpMethod = "DELETE"
        req.timeoutInterval = 8
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        do {
            let (_, response) = try await session.data(for: req)
            guard let http = response as? HTTPURLResponse else { return .failed(reason: "Unreadable answer from \(host)") }
            switch http.statusCode {
            case 200..<300: return .revoked
            case 401: return .alreadyGone
            default: return .failed(reason: "The server answered HTTP \(http.statusCode)")
            }
        } catch {
            if case .certificateChanged = ConnectionProblem.classify(error, unauthorized: false, expiresAt: nil) {
                return .failed(reason: "\(host)'s certificate changed")
            }
            return .failed(reason: "Couldn't reach \(host)")
        }
    }

    /// The note under "Forget anyway": the token is still good on the server until it runs out (`expiresAt`, ms since 1970).
    static func staysValidNote(expiresAt: Double?) -> String {
        guard let expiresAt else { return "The token stays valid on the server until it expires." }
        let date = Date(timeIntervalSince1970: expiresAt / 1000)
        return "The token stays valid on the server until \(date.formatted(date: .abbreviated, time: .shortened))."
    }
}

/// A server that couldn't be asked to revoke this device's token when it was unpaired: the "Forget anyway" dialog.
struct UnpairProblem: Equatable, Sendable {
    var id: String
    var name: String
    /// The pairing's expiry, ms since 1970.
    var expiresAt: Double?
    var reason: String

    var title: String { "Couldn't reach \(name)" }

    var message: String {
        "\(reason), so this phone's token wasn't revoked. \(ServerRevoke.staysValidNote(expiresAt: expiresAt)) Forget anyway removes it from this phone only; revoke the device from the Mac later."
    }
}
