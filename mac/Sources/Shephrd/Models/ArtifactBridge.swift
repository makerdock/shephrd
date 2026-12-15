import Foundation
import Observation
import WebKit

// The one way a plan page talks to the app (docs/API.md "Artifact bridge"). Shared by the Mac and iPhone viewers
// (mobile/project.yml compiles this file too, so it imports only Foundation, Observation and WebKit).
//
// A plan page built by plan-lens posts its Needs-you answer to ONE script message handler, `shephrd`. This file is the
// whole trust boundary on the app side:
//
// - `ArtifactBridge.parse` accepts exactly two message types, with exact keys and the server's limits; anything else is nil.
// - `ArtifactBridge.trusted` only lets the main frame of this artifact's own origin through (a handler is exposed to every
//   frame, including ones the page creates).
// - The page sends no plan id and no URL. The host decides for the artifact id it loaded (`POST /artifacts/:id/decision`),
//   which finds the plan itself, and a decision needs the nonce this load was given.
// - None of that proves a person tapped anything: the page's own script can post the message. So every decision waits for
//   a native confirmation (`ArtifactDecisionConfirmer`, a sheet the page can't reach or dismiss) that shows the server's
//   plan title, the choice and the full text that will be sent. No confirmation, no call to the server.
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

    /// The page's text with nothing hidden in it: control and invisible format characters (bidi overrides, tag characters)
    /// go, so what the confirmation shows is what is sent. Newlines, tabs and the emoji joiners stay.
    static func visible(_ s: String) -> String {
        var out = String.UnicodeScalarView()
        for u in s.unicodeScalars {
            let hidden = u.properties.generalCategory == .control || u.properties.generalCategory == .format
            if !hidden || u == "\n" || u == "\t" || u.value == 0x200C || u.value == 0x200D { out.append(u) }
        }
        return String(out)
    }

    /// Everything a decision sends, as the server folds it (`decisionNote` in server/src/artifacts/decision.ts).
    static func fullNote(note: String?, answers: [ArtifactDecisionAnswer]) -> String {
        var parts: [String] = []
        if let note, !note.isEmpty { parts.append(note) }
        if !answers.isEmpty {
            parts.append("Answers from the artifact:\n" + answers.map { "\($0.id). \($0.question) → \($0.answer.isEmpty ? "open" : $0.answer)" }.joined(separator: "\n"))
        }
        return parts.joined(separator: "\n\n")
    }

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

/// What the confirmation shows: the plan's title from the server (never the page's), the choice and the full text.
struct ArtifactDecisionPrompt: Identifiable, Equatable {
    let id = UUID()
    var title: String
    var choice: String
    var note: String

    var approves: Bool { choice == "approve" }
    var question: String { approves ? "Approve this plan?" : "Request changes to this plan?" }
    var confirmLabel: String { approves ? "Approve" : "Request changes" }
}

/// One viewer's pending confirmation. The host awaits `ask`; the viewer shows `asking` in a native sheet and calls
/// `answer`. Closing the sheet or the viewer is a no.
@MainActor
@Observable
final class ArtifactDecisionConfirmer {
    private(set) var asking: ArtifactDecisionPrompt?
    @ObservationIgnored private var waiting: CheckedContinuation<Bool, Never>?

    /// True only once the user confirmed this prompt. A second prompt while one is up is refused.
    func ask(_ prompt: ArtifactDecisionPrompt) async -> Bool {
        guard waiting == nil else { return false }
        return await withCheckedContinuation { c in
            waiting = c
            asking = prompt
        }
    }

    /// Answers the prompt `id`; a late answer for an earlier prompt does nothing.
    func answer(_ id: UUID, _ yes: Bool) {
        guard asking?.id == id else { return }
        let c = waiting
        waiting = nil
        asking = nil
        c?.resume(returning: yes)
    }

    func cancel() { if let id = asking?.id { answer(id, false) } }
}

/// The handler one viewer registers for its artifact. It owns this load's nonce and the two server calls.
@MainActor
final class ArtifactBridgeHost: NSObject, WKScriptMessageHandler {
    struct Backend {
        var state: () async throws -> ArtifactDecisionState
        var decide: (ArtifactDecisionRequest) async throws -> ArtifactDecisionResult
    }

    /// Cancelled confirmations before this viewer stops asking, so a page can't keep the sheet coming back.
    static let maxDeclined = 3

    let artifactId: String
    /// The version this viewer opened. The server refuses (409) a decision on any other, so a plan republished since
    /// can't be approved unseen; after a republish the user reopens the artifact.
    let version: Int
    let platform: String
    private let backend: Backend
    private let confirm: @MainActor (ArtifactDecisionPrompt) async -> Bool
    weak var webView: WKWebView?
    private(set) var nonce: String?
    private var sending = false
    private var declined = 0

    init(artifactId: String, version: Int, platform: String, backend: Backend,
         confirm: @escaping @MainActor (ArtifactDecisionPrompt) async -> Bool) {
        self.artifactId = artifactId
        self.version = version
        self.confirm = confirm
        self.platform = platform
        self.backend = backend
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard ArtifactBridge.trusted(isMainFrame: message.frameInfo.isMainFrame, url: message.frameInfo.request.url, artifactId: artifactId),
              let msg = ArtifactBridge.parse(message.body)
        else { return }
        Task { await receive(msg) }
    }

    /// A message that passed `trusted` and `parse`.
    func receive(_ msg: ArtifactBridge.Message) async {
        switch msg {
        case .ready:
            await sendContext()
        case .decision(let nonce, let choice, let note, let answers):
            // `sending` covers the confirmation too: a page can't stack prompts.
            guard nonce == self.nonce, !sending else { return }
            sending = true
            defer { sending = false }
            await decide(ArtifactDecisionRequest(
                choice: choice, version: version, note: note.map(ArtifactBridge.visible),
                answers: answers.map { ArtifactDecisionAnswer(id: ArtifactBridge.visible($0.id), question: ArtifactBridge.visible($0.question),
                                                              answer: ArtifactBridge.visible($0.answer)) }))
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

    /// Asks the user natively, then calls the server. Nothing is sent without that yes.
    private func decide(_ request: ArtifactDecisionRequest) async {
        guard declined < Self.maxDeclined else { return refuse("Not sent. Close this page and open it again to decide.") }
        do {
            let state = try await backend.state()
            guard state.decidable else { return refuse("This plan is not open for a decision.") }
            let prompt = ArtifactDecisionPrompt(title: state.title, choice: request.choice,
                                                note: ArtifactBridge.fullNote(note: request.note, answers: request.answers))
            guard await confirm(prompt) else {
                declined += 1
                return refuse("Not sent.")
            }
            let r = try await backend.decide(request)
            run(ArtifactBridge.script(ArtifactBridge.Result(ok: r.ok, status: r.status)))
        } catch {
            refuse(error.localizedDescription)
        }
    }

    /// The page unlocks its buttons and shows `why`.
    private func refuse(_ why: String) {
        run(ArtifactBridge.script(ArtifactBridge.Result(ok: false, error: String(why.prefix(200)))))
    }

    private func run(_ js: String) { webView?.evaluateJavaScript(js, completionHandler: nil) }
}
