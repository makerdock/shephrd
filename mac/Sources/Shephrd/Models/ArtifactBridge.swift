import Foundation
import WebKit

// The one way a plan page talks to the app (docs/API.md "Artifact bridge"). Shared by the Mac and iPhone viewers
// (mobile/project.yml compiles this file too, so it imports only Foundation and WebKit).
//
// A plan page built by plan-lens posts its Needs-you answer to ONE script message handler, `shephrd`. This file is the
// whole trust boundary on the app side:
//
// - `ArtifactBridge.parse` accepts exactly two message types, with exact keys and the server's limits; anything else is nil.
// - `ArtifactBridge.trusted` only lets the main frame of this artifact's own origin through (a handler is exposed to every
//   frame, including ones the page creates).
// - The page sends no plan id and no URL. The host decides for the artifact id it loaded (`POST /artifacts/:id/decision`),
//   which finds the plan itself, and a decision needs the nonce this load was given.
// - Replies are `evaluateJavaScript` of a fixed call whose only argument is JSON we encode ourselves. Nothing the page sent
//   is ever evaluated, and no token, URL or API origin goes into the page.

enum ArtifactBridge {
    static let handlerName = "shephrd"
    static let version = 1
    /// `ARTIFACT_DECISION_LIMITS` in packages/shared/src/artifacts.ts.
    static let maxNote = 4000
    static let maxAnswers = 40
    static let maxText = 2000
    static let maxId = 40

    enum Message: Equatable {
        case ready
        case decision(nonce: String, choice: String, note: String?, answers: [ArtifactDecisionAnswer])
    }

    /// A page message, or nil for anything outside the protocol (an unknown type or key, a wrong type, a limit exceeded).
    static func parse(_ body: Any) -> Message? {
        guard let dict = body as? [String: Any], isOne(dict["v"]), let type = dict["type"] as? String else { return nil }
        switch type {
        case "shephrd:ready":
            return Set(dict.keys) == ["type", "v"] ? .ready : nil
        case "shephrd:decision":
            let allowed: Set<String> = ["type", "v", "nonce", "choice", "note", "answers"]
            guard Set(dict.keys).isSubset(of: allowed),
                  let nonce = dict["nonce"] as? String, !nonce.isEmpty, nonce.count <= 128,
                  let choice = dict["choice"] as? String, choice == "approve" || choice == "request-changes"
            else { return nil }
            var note: String?
            if let raw = dict["note"] {
                guard let n = raw as? String, n.count <= maxNote else { return nil }
                note = n.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : n
            }
            var answers: [ArtifactDecisionAnswer] = []
            if let raw = dict["answers"] {
                guard let list = raw as? [[String: Any]], list.count <= maxAnswers else { return nil }
                for item in list {
                    guard Set(item.keys) == ["id", "question", "answer"],
                          let id = item["id"] as? String, id.count <= maxId,
                          let q = item["question"] as? String, q.count <= maxText,
                          let a = item["answer"] as? String, a.count <= maxText
                    else { return nil }
                    answers.append(ArtifactDecisionAnswer(id: id, question: q, answer: a))
                }
            }
            return .decision(nonce: nonce, choice: choice, note: note, answers: answers)
        default:
            return nil
        }
    }

    /// `v` must be the number 1, not `true` (which bridges to the same NSNumber).
    private static func isOne(_ v: Any?) -> Bool {
        guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return false }
        return n.intValue == version
    }

    /// Only the top frame of this artifact's own origin may talk: `shephrd-artifact://<id>/…`.
    static func trusted(isMainFrame: Bool, url: URL?, artifactId: String) -> Bool {
        guard isMainFrame, let url, url.scheme == ArtifactWeb.scheme, url.host == artifactId else { return false }
        return true
    }

    /// A fresh per-load nonce (never a secret: it only ties a decision to the page load the host answered).
    static func newNonce() -> String { UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased() }

    // MARK: Host → page

    struct Context: Encodable, Equatable {
        var type = "shephrd:context"
        var v = ArtifactBridge.version
        var embedded = true
        var platform: String
        var nonce: String
        var planId: String
        var requestId: String
        var title: String
        var status: String
        var decidable: Bool
    }

    struct Result: Encodable, Equatable {
        var type = "shephrd:result"
        var v = ArtifactBridge.version
        var ok: Bool
        var status: String?
        var error: String?
    }

    /// `window.shephrdHost(<json>)`, the argument being our own encoding of a fixed struct. U+2028/2029 are escaped too.
    static func script<T: Encodable>(_ payload: T) -> String {
        let data = (try? JSONEncoder().encode(payload)) ?? Data("null".utf8)
        let json = String(decoding: data, as: UTF8.self)
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        return "window.shephrdHost&&window.shephrdHost(\(json))"
    }
}

/// The handler one viewer registers for its artifact. It owns this load's nonce and the two server calls.
@MainActor
final class ArtifactBridgeHost: NSObject, WKScriptMessageHandler {
    struct Backend {
        var state: () async throws -> ArtifactDecisionState
        var decide: (ArtifactDecisionRequest) async throws -> ArtifactDecisionResult
    }

    let artifactId: String
    let platform: String
    private let backend: Backend
    weak var webView: WKWebView?
    private(set) var nonce: String?
    private var sending = false

    init(artifactId: String, platform: String, backend: Backend) {
        self.artifactId = artifactId
        self.platform = platform
        self.backend = backend
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard ArtifactBridge.trusted(isMainFrame: message.frameInfo.isMainFrame, url: message.frameInfo.request.url, artifactId: artifactId),
              let msg = ArtifactBridge.parse(message.body)
        else { return }
        switch msg {
        case .ready:
            Task { await sendContext() }
        case .decision(let nonce, let choice, let note, let answers):
            guard nonce == self.nonce, !sending else { return }
            Task { await decide(ArtifactDecisionRequest(choice: choice, note: note, answers: answers)) }
        }
    }

    /// The page asked: read the plan this artifact is (404 = not a plan: say nothing, the page stays copy-only) and hand
    /// it a new nonce.
    func sendContext() async {
        guard let state = try? await backend.state() else { return }
        let n = ArtifactBridge.newNonce()
        nonce = n
        run(ArtifactBridge.script(ArtifactBridge.Context(platform: platform, nonce: n, planId: state.planId, requestId: state.requestId,
                                                         title: state.title, status: state.status, decidable: state.decidable)))
    }

    private func decide(_ request: ArtifactDecisionRequest) async {
        sending = true
        defer { sending = false }
        do {
            let r = try await backend.decide(request)
            run(ArtifactBridge.script(ArtifactBridge.Result(ok: r.ok, status: r.status)))
        } catch {
            run(ArtifactBridge.script(ArtifactBridge.Result(ok: false, error: String(error.localizedDescription.prefix(200)))))
        }
    }

    private func run(_ js: String) { webView?.evaluateJavaScript(js, completionHandler: nil) }
}
