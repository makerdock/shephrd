import CryptoKit
import Foundation
import Security

// Shared by the Mac app and the iPhone app (mobile/project.yml compiles this file in as-is): keep it Foundation-only
// (no AppKit/UIKit). The Mac uses it for every remote server connection (`ServerConnection`), the phone for its Mac.

/// Accepts the Mac's self-signed certificate only when its SHA-256 matches the fingerprint from the pairing link.
/// Anything else (another device on the Wi-Fi answering on that address) is refused before a byte of the token is sent.
/// It answers both the session-level and the task-level challenge: the async `bytes(for:)` used by the event stream
/// asks the task delegate, and without it the stream fails as "certificate invalid" while plain requests work.
final class PinningDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    let fingerprint: String?

    init(fingerprint: String?) { self.fingerprint = fingerprint }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        urlSession(session, didReceive: challenge, completionHandler: completionHandler)
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust else {
            return completionHandler(.performDefaultHandling, nil)
        }
        guard let fingerprint,
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let leaf = chain.first else {
            return completionHandler(.cancelAuthenticationChallenge, nil)
        }
        let der = SecCertificateCopyData(leaf) as Data
        let hex = SHA256.hash(data: der).map { String(format: "%02x", $0) }.joined()
        if hex == fingerprint {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }
}
