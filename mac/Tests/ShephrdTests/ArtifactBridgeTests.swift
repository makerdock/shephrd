import XCTest
@testable import Shephrd

/// The plan page's bridge: what the host accepts from a page, which frames it trusts, and how it talks back.
final class ArtifactBridgeTests: XCTestCase {
    private let id = "art-0123456789ab"

    func testReadyIsExactlyTypeAndVersion() {
        XCTAssertEqual(ArtifactBridge.parse(["type": "shephrd:ready", "v": 1]), .ready)
        XCTAssertNil(ArtifactBridge.parse(["type": "shephrd:ready", "v": 1, "x": 1]))
        XCTAssertNil(ArtifactBridge.parse(["type": "shephrd:ready", "v": 2]))
        XCTAssertNil(ArtifactBridge.parse(["type": "shephrd:ready", "v": true]), "true is not version 1")
        XCTAssertNil(ArtifactBridge.parse(["type": "shephrd:ready"]))
        XCTAssertNil(ArtifactBridge.parse("shephrd:ready"))
        XCTAssertNil(ArtifactBridge.parse(["type": "shephrd:eval", "v": 1, "code": "1"]), "unknown types are dropped")
    }

    func testDecisionParsesTheTwoChoicesAndTheirAnswers() {
        let body: [String: Any] = ["type": "shephrd:decision", "v": 1, "nonce": "abc", "choice": "request-changes", "note": "split T3",
                                   "answers": [["id": "Q1", "question": "Scope?", "answer": "Mac only"]]]
        XCTAssertEqual(ArtifactBridge.parse(body), .decision(nonce: "abc", choice: "request-changes", note: "split T3",
                                                             answers: [ArtifactDecisionAnswer(id: "Q1", question: "Scope?", answer: "Mac only")]))
        XCTAssertEqual(ArtifactBridge.parse(["type": "shephrd:decision", "v": 1, "nonce": "abc", "choice": "approve"]),
                       .decision(nonce: "abc", choice: "approve", note: nil, answers: []))
    }

    func testDecisionRejectsAnythingElse() {
        func decision(_ patch: [String: Any]) -> Any {
            var b: [String: Any] = ["type": "shephrd:decision", "v": 1, "nonce": "abc", "choice": "approve"]
            for (k, v) in patch { b[k] = v }
            return b
        }
        XCTAssertNil(ArtifactBridge.parse(decision(["choice": "done"])), "only approve / request-changes travel")
        XCTAssertNil(ArtifactBridge.parse(decision(["planId": "plan_x"])), "the page names no plan")
        XCTAssertNil(ArtifactBridge.parse(decision(["nonce": ""])))
        XCTAssertNil(ArtifactBridge.parse(decision(["note": String(repeating: "x", count: 4001)])))
        XCTAssertNil(ArtifactBridge.parse(decision(["note": 3])))
        XCTAssertNil(ArtifactBridge.parse(decision(["answers": Array(repeating: ["id": "q", "question": "q", "answer": "a"], count: 41)])))
        XCTAssertNil(ArtifactBridge.parse(decision(["answers": [["id": "q", "question": "q", "answer": "a", "extra": 1]]])))
        XCTAssertNil(ArtifactBridge.parse(decision(["answers": [["id": String(repeating: "i", count: 41), "question": "q", "answer": "a"]]])))
        XCTAssertNotNil(ArtifactBridge.parse(decision(["answers": Array(repeating: ["id": "q", "question": "q", "answer": "a"], count: 40)])))
    }

    func testOnlyTheMainFrameOfThisArtifactIsTrusted() {
        let own = URL(string: "shephrd-artifact://\(id)/")!
        XCTAssertTrue(ArtifactBridge.trusted(isMainFrame: true, url: own, artifactId: id))
        XCTAssertFalse(ArtifactBridge.trusted(isMainFrame: false, url: own, artifactId: id), "an iframe")
        XCTAssertFalse(ArtifactBridge.trusted(isMainFrame: true, url: URL(string: "shephrd-artifact://art-other/")!, artifactId: id))
        XCTAssertFalse(ArtifactBridge.trusted(isMainFrame: true, url: URL(string: "https://example.com/")!, artifactId: id))
        XCTAssertFalse(ArtifactBridge.trusted(isMainFrame: true, url: nil, artifactId: id))
    }

    func testReplyIsJSONOnlyAndEscapesWhatCouldBreakOut() throws {
        let nasty = "a\"b</script>\u{2028}\\"
        let js = ArtifactBridge.script(ArtifactBridge.Context(platform: "mac", nonce: "n", planId: "plan_1", requestId: "req_1", title: nasty,
                                                              status: "draft", decidable: true))
        XCTAssertTrue(js.hasPrefix("window.shephrdHost&&window.shephrdHost({"))
        XCTAssertFalse(js.contains("\u{2028}"))
        let json = String(js.dropFirst("window.shephrdHost&&window.shephrdHost(".count).dropLast())
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        XCTAssertEqual(obj["title"] as? String, nasty, "round-trips as data, never as code")
        XCTAssertEqual(obj["type"] as? String, "shephrd:context")
        XCTAssertEqual(obj["embedded"] as? Bool, true)
        let failed = ArtifactBridge.script(ArtifactBridge.Result(ok: false, error: "409"))
        XCTAssertTrue(failed.contains("\"shephrd:result\"") && failed.contains("\"ok\":false") && !failed.contains("status"))
    }

    func testNoncesAreFreshAndConfigurationRegistersOnlyTheBridge() async throws {
        XCTAssertNotEqual(ArtifactBridge.newNonce(), ArtifactBridge.newNonce())
        await MainActor.run {
            let handler = ArtifactSchemeHandler(artifactId: id) { _ in throw URLError(.cancelled) }
            let host = ArtifactBridgeHost(artifactId: id, version: 1, platform: "mac", backend: .init(
                state: { throw URLError(.cancelled) }, decide: { _ in throw URLError(.cancelled) }), confirm: { _ in false })
            let c = ArtifactWeb.configuration(handler: handler, bridge: host)
            XCTAssertNotNil(c.urlSchemeHandler(forURLScheme: ArtifactWeb.scheme))
            XCTAssertFalse(c.preferences.javaScriptCanOpenWindowsAutomatically)
        }
    }

    // MARK: The native confirmation

    /// Records what reached the server.
    @MainActor private final class Sent { var requests: [ArtifactDecisionRequest] = [] }

    @MainActor private func host(_ sent: Sent, decidable: Bool = true,
                                 confirm: @escaping @MainActor (ArtifactDecisionPrompt) async -> Bool) -> ArtifactBridgeHost {
        ArtifactBridgeHost(artifactId: id, version: 3, platform: "mac", backend: .init(
            state: { ArtifactDecisionState(planId: "plan_1", requestId: "req_1", title: "Server title", status: "draft", decidable: decidable) },
            decide: { r in
                await MainActor.run { sent.requests.append(r) }
                return ArtifactDecisionResult(ok: true, status: "approved")
            }), confirm: confirm)
    }

    @MainActor func testAnUnconfirmedDecisionNeverReachesTheBackend() async throws {
        let sent = Sent()
        var asked: [ArtifactDecisionPrompt] = []
        let h = host(sent) { asked.append($0); return false }
        await h.receive(.ready)
        let nonce = try XCTUnwrap(h.nonce)
        await h.receive(.decision(nonce: "stale", choice: "approve", note: nil, answers: []))
        XCTAssertTrue(asked.isEmpty, "a stale nonce isn't even asked about")
        for _ in 0..<(ArtifactBridgeHost.maxDeclined + 2) {
            await h.receive(.decision(nonce: nonce, choice: "approve", note: "ship it", answers: []))
        }
        XCTAssertTrue(sent.requests.isEmpty)
        XCTAssertEqual(asked.count, ArtifactBridgeHost.maxDeclined, "a page can't keep asking")
    }

    @MainActor func testTheConfirmationShowsTheServersTitleAndAllThatIsSent() async throws {
        let sent = Sent()
        var asked: [ArtifactDecisionPrompt] = []
        let h = host(sent) { asked.append($0); return true }
        await h.receive(.ready)
        let nonce = try XCTUnwrap(h.nonce)
        await h.receive(.decision(nonce: nonce, choice: "request-changes", note: "split\u{202E} T3",
                                  answers: [.init(id: "Q1", question: "Scope?", answer: "Mac only"), .init(id: "Q2", question: "Key?", answer: "")]))
        let p = try XCTUnwrap(asked.first)
        XCTAssertEqual(p.title, "Server title")
        XCTAssertEqual(p.confirmLabel, "Request changes")
        XCTAssertEqual(p.note, "split T3\n\nAnswers from the artifact:\nQ1. Scope? → Mac only\nQ2. Key? → open")
        let r = try XCTUnwrap(sent.requests.first)
        XCTAssertEqual(ArtifactBridge.fullNote(note: r.note, answers: r.answers), p.note, "shown is sent")
        XCTAssertEqual(r.version, 3, "the version this viewer opened")
    }

    @MainActor func testAPlanThatIsNotOpenIsNotAskedAbout() async throws {
        let sent = Sent()
        var asked = 0
        let h = host(sent, decidable: false) { _ in asked += 1; return true }
        await h.receive(.ready)
        let nonce = try XCTUnwrap(h.nonce)
        await h.receive(.decision(nonce: nonce, choice: "approve", note: nil, answers: []))
        XCTAssertEqual(asked, 0)
        XCTAssertTrue(sent.requests.isEmpty)
    }

    @MainActor func testTheConfirmerAnswersOnlyThePromptOnScreen() async {
        let c = ArtifactDecisionConfirmer()
        let prompt = ArtifactDecisionPrompt(title: "t", choice: "approve", note: "")
        let first = Task { await c.ask(prompt) }
        while c.asking == nil { await Task.yield() }
        let stacked = await c.ask(ArtifactDecisionPrompt(title: "u", choice: "approve", note: ""))
        XCTAssertFalse(stacked, "one prompt at a time")
        c.answer(UUID(), true)
        XCTAssertNotNil(c.asking, "another prompt's answer does nothing")
        c.cancel()
        let answered = await first.value
        XCTAssertFalse(answered)
        XCTAssertNil(c.asking)
    }
}
