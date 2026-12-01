import Foundation

/// The iPhone pairing screen's "enter by hand" fields (server address, code, certificate fingerprint) read as a pairing
/// target, or the first thing still missing, so the screen can say why Pair is off instead of only disabling it.
/// The rules are the ones `PairView` always applied: an address with a host, a non-empty code, and for an https address
/// the server's 64-hex certificate fingerprint (a self-signed certificate is never trusted unpinned).
/// Foundation only, and compiled into the iOS app (mobile/project.yml) so the Mac's test target can check it.
enum ManualPairEntry: Equatable {
    case ready(url: URL, code: String, fingerprint: String?)
    case needsAddress
    case needsCode
    /// An https address without a full fingerprint.
    case needsFingerprint

    static func read(address: String, code: String, fingerprint: String) -> ManualPairEntry {
        guard let url = URL(string: address.trimmingCharacters(in: .whitespaces)), url.host != nil else { return .needsAddress }
        guard !code.isEmpty else { return .needsCode }
        let fp = fingerprint.lowercased().filter(\.isHexDigit)
        if url.scheme == "https" && fp.count != 64 { return .needsFingerprint }
        return .ready(url: url, code: code, fingerprint: fp.isEmpty ? nil : fp)
    }

    /// Nothing typed in any of the three fields.
    static func isEmpty(address: String, code: String, fingerprint: String) -> Bool {
        [address, code, fingerprint].allSatisfy { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    /// One line under the form on what Pair still needs; nil when ready.
    var hint: String? {
        switch self {
        case .ready: nil
        case .needsAddress: "Enter the server address, like https://192.168.1.5:4849."
        case .needsCode: "Enter the pairing code."
        case .needsFingerprint: "An https address also needs the certificate fingerprint, under Advanced."
        }
    }
}
