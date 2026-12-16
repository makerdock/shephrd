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
    /// `ARTIFACT_DECISION_LIMITS` in packages/shared/src/artifacts.ts. Counted in UTF-16 units, as the server does: a Swift
    /// `count` sees one character in a letter with a thousand marks on it.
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
                  let nonce = dict["nonce"] as? String, !nonce.isEmpty, nonce.utf16.count <= 128,
                  let choice = dict["choice"] as? String, choice == "approve" || choice == "request-changes"
            else { return nil }
            var note: String?
            if let raw = dict["note"] {
                guard let n = raw as? String, n.utf16.count <= maxNote else { return nil }
                note = n.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : n
            }
            var answers: [ArtifactDecisionAnswer] = []
            if let raw = dict["answers"] {
                guard let list = raw as? [[String: Any]], list.count <= maxAnswers else { return nil }
                for item in list {
                    guard Set(item.keys) == ["id", "question", "answer"],
                          let id = item["id"] as? String, id.utf16.count <= maxId,
                          let q = item["question"] as? String, q.utf16.count <= maxText,
                          let a = item["answer"] as? String, a.utf16.count <= maxText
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

    /// Whether a server answer to a decision ends the viewer: only the whole plan approved. The page sends a decision
    /// only for Approve or Request changes (its answers to single questions stay on the page until then, and Approve has
    /// no partial form), so `choice` and the server's own `approved` status are the whole signal. Request changes
    /// leaves the plan a draft, and a failed call never gets here (it throws).
    static func closesViewer(choice: String, result: ArtifactDecisionResult) -> Bool {
        choice == "approve" && result.ok && result.status == "approved"
    }

    /// A fresh per-load nonce (never a secret: it only ties a decision to the page load the host answered).
    static func newNonce() -> String { UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased() }

    /// The page's text with nothing hidden in it: control and invisible format characters (bidi overrides, tag characters)
    /// go, so what the confirmation shows is what is sent. Newlines, tabs and the emoji joiners stay.
    /// The other characters that draw nothing go too (variation selectors, Hangul fillers, the braille blank), and padding
    /// that would push text out of sight is collapsed (`tidy`). The host runs it once, before the prompt and the request.
    static func visible(_ s: String) -> String {
        let all = Array(s.unicodeScalars)
        var out = String.UnicodeScalarView()
        var last: Unicode.Scalar?
        for (i, u) in all.enumerated() {
            let next: Unicode.Scalar? = i + 1 < all.count ? all[i + 1] : nil
            guard let kept = shown(u, after: last, before: next) else { continue }
            out.append(kept)
            last = kept
        }
        return tidy(String(out))
    }

    /// `u` as it is kept after `last` (the scalar kept before it) and before `next`, or nil when it draws nothing.
    private static func shown(_ u: Unicode.Scalar, after last: Unicode.Scalar?, before next: Unicode.Scalar?) -> Unicode.Scalar? {
        switch u.value {
        case 0x09, 0x0A:
            return u
        case 0x0D:
            return next?.value == 0x0A ? nil : "\n"
        case 0x0B, 0x0C, 0x85, 0x2028, 0x2029: // every other line break, as the plain one, so `tidy` counts it
            return "\n"
        case 0x2800, 0x1D159: // the braille blank and the null notehead: symbols that draw as empty space
            return nil
        case 0xFE0F: // emoji style: only right after an emoji, or in a keycap (digit, FE0F, 20E3)
            guard let last, last.properties.isEmoji, !last.isASCII || next?.value == 0x20E3 else { return nil }
            return u
        case 0x200D: // the joiner: only between two emoji
            guard let last, let next, last.value == 0xFE0F || isPicture(last), isPicture(next) else { return nil }
            return u
        default:
            let p = u.properties
            let hidden = p.generalCategory == .control || p.generalCategory == .format || p.isDefaultIgnorableCodePoint
            return hidden ? nil : u
        }
    }

    /// An emoji that isn't a plain digit, `#` or `*`.
    private static func isPicture(_ u: Unicode.Scalar) -> Bool { !u.isASCII && u.properties.isEmoji }

    /// Spaces or tabs in a row that stay as typed (an indent); a longer run becomes one space.
    static let maxBlankRun = 4

    /// Trimmed, no spaces at line ends, long runs of spaces or tabs as one space, and at most one blank line in a row.
    private static func tidy(_ s: String) -> String {
        var lines: [String] = []
        for line in s.split(separator: "\n", omittingEmptySubsequences: false) {
            var out = String.UnicodeScalarView()
            var blanks: [Unicode.Scalar] = []
            for u in line.unicodeScalars {
                if u.value == 0x09 || u.properties.generalCategory == .spaceSeparator { blanks.append(u); continue }
                if blanks.count > maxBlankRun { out.append(" ") } else { out.append(contentsOf: blanks) }
                blanks.removeAll()
                out.append(u)
            }
            let text = String(out)
            if text.isEmpty && lines.last?.isEmpty == true { continue }
            lines.append(text)
        }
        return lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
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
    /// How long the note is, for the sheet: code points, so marks stacked on a letter each count.
    var length: Int { note.unicodeScalars.count }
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
    /// Called once the server has accepted an approval of the whole plan: the viewer goes back to where it was opened.
    var onApproved: (@MainActor () -> Void)?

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
            // Cleaned once, here: the prompt and the request are both built from these.
            let shown = note.map(ArtifactBridge.visible) ?? ""
            await decide(choice, note: shown.isEmpty ? nil : shown,
                         answers: answers.map { ArtifactDecisionAnswer(id: ArtifactBridge.visible($0.id), question: ArtifactBridge.visible($0.question),
                                                                       answer: ArtifactBridge.visible($0.answer)) })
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
    private func decide(_ choice: String, note: String?, answers: [ArtifactDecisionAnswer]) async {
        guard declined < Self.maxDeclined else { return refuse("Not sent. Close this page and open it again to decide.") }
        // What the server would refuse is said before the sheet, not after the user confirmed it.
        if choice == "request-changes" && note == nil && !answers.contains(where: { !$0.answer.isEmpty }) { return refuse("Say what to change first.") }
        let full = ArtifactBridge.fullNote(note: note, answers: answers)
        guard full.utf16.count <= ArtifactBridge.maxNote else {
            return refuse("The note and answers are \(full.utf16.count) characters together; the limit is \(ArtifactBridge.maxNote). Shorten them.")
        }
        do {
            let state = try await backend.state()
            guard state.decidable, let deliveredAt = state.deliveredAt else { return refuse("This plan is not open for a decision.") }
            let prompt = ArtifactDecisionPrompt(title: ArtifactBridge.visible(state.title), choice: choice, note: full)
            // The plan and delivery this prompt is about, from the server's state (never the page): it answers 409 when
            // another one took their place while the sheet was up.
            let request = ArtifactDecisionRequest(choice: choice, version: version, planId: state.planId, deliveredAt: deliveredAt,
                                                  note: note, answers: answers)
            guard await confirm(prompt) else {
                declined += 1
                return refuse("Not sent.")
            }
            let r = try await backend.decide(request)
            run(ArtifactBridge.script(ArtifactBridge.Result(ok: r.ok, status: r.status)))
            // Only after the server said yes. A refusal or an error took the `refuse` path above and the page shows it.
            if ArtifactBridge.closesViewer(choice: choice, result: r) { onApproved?() }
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
