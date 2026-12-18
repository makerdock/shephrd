import XCTest
@testable import Shephrd

/// Settings → General → Agents, the Supervisor's harness and model: lenient decoding (old and new servers), the PATCH
/// encoding, the store on a server without the route and offline, the model list reuse, the menu, and the `warning`.
@MainActor
final class SupervisorHarnessTests: XCTestCase {
    private func status(_ json: String) throws -> SupervisorHarnessStatus {
        try JSONDecoder().decode(SupervisorHarnessStatus.self, from: Data(json.utf8))
    }

    private func body(_ u: SupervisorHarnessUpdate) throws -> [String: Any] {
        try JSONSerialization.jsonObject(with: JSONEncoder().encode(u)) as? [String: Any] ?? [:]
    }

    // MARK: Decoding

    func testDefaultStatusDecodesWithItsDefaultModel() throws {
        let s = try status(#"{"driver":"sdk","harness":"claude","model":"claude-fable-5-2","defaultModel":"claude-fable-5-2"}"#)
        XCTAssertEqual(s.harnessName, "Claude Code")
        XCTAssertEqual(s.runningModel(), "claude-fable-5-2")
    }

    func testMissingAndUnknownFieldsNeverFail() throws {
        let bare = try status("{}")
        XCTAssertEqual(bare.harnessName, "Claude Code")
        XCTAssertEqual(bare.runningModel(), "Claude Code's default")
        let future = try status(#"{"driver":"mcp","harness":"gemini","model":null,"extra":1}"#)
        XCTAssertEqual(future.harnessName, "gemini")
    }

    func testUnsetModelShowsDefaultThenHarnessDefaultNeverBlank() throws {
        XCTAssertEqual(try status(#"{"harness":"codex","model":null}"#).runningModel(), "Codex's default")
        XCTAssertEqual(try status(#"{"harness":"claude","model":"","defaultModel":"claude-fable-5-2"}"#).runningModel(), "claude-fable-5-2")
    }

    func testEveIsNotOffered() {
        XCTAssertEqual(SupervisorHarnessStatus.harnesses.map(\.id), ["claude", "codex", "devin"])
    }

    func testWorkspaceAgentStateDecodesWarningAndIsOptional() throws {
        let with = #"{"workspaceId":"w","status":"idle","warning":"claude-fable-5-2 was rejected, running on the default model"}"#
        XCTAssertEqual(try JSONDecoder().decode(WorkspaceAgentState.self, from: Data(with.utf8)).warning,
                       "claude-fable-5-2 was rejected, running on the default model")
        XCTAssertNil(try JSONDecoder().decode(WorkspaceAgentState.self, from: Data(#"{"workspaceId":"w","status":"idle"}"#.utf8)).warning)
        XCTAssertNil(try JSONDecoder().decode(WorkspaceAgentState.self, from: Data(#"{"workspaceId":"w","status":"idle","warning":null}"#.utf8)).warning)
    }

    // MARK: The PATCH

    func testSwitchSetsDriverAndHarnessAndClearsTheModel() throws {
        let b = try body(.switching(to: "codex"))
        XCTAssertEqual(b["driver"] as? String, "acpx")
        XCTAssertEqual(b["harness"] as? String, "codex")
        XCTAssertTrue(b["model"] is NSNull)
        XCTAssertEqual(try body(.switching(to: "claude"))["driver"] as? String, "sdk")
    }

    func testModelUpdateTouchesOnlyTheModelAndEmptyClears() throws {
        let set = try body(.model("  claude-opus-5-5 "))
        XCTAssertEqual(set["model"] as? String, "claude-opus-5-5")
        XCTAssertEqual(set.count, 1)
        XCTAssertTrue(try body(.model("  "))["model"] is NSNull)
        XCTAssertTrue(try body(SupervisorHarnessUpdate()).isEmpty)
    }

    // MARK: The store

    func testRouteMissingIsUnsupportedNotAnError() async {
        let store = SupervisorHarnessStore()
        await store.refresh { throw APIClient.APIError.http(status: 404, body: "") }
        XCTAssertEqual(store.availability, .unsupported)
        XCTAssertNil(store.status)
        XCTAssertNil(store.readError)
    }

    func testOfflineKeepsWhatWasShownAndSaysSo() async {
        struct Down: Error {}
        let store = SupervisorHarnessStore(status: SupervisorHarnessStatus(driver: "sdk", harness: "claude", model: "x"))
        await store.refresh { throw Down() }
        XCTAssertEqual(store.status?.model, "x")
        XCTAssertEqual(store.availability, .available)
        XCTAssertNotNil(store.readError)
        await store.refresh { SupervisorHarnessStatus(driver: "sdk", harness: "claude", model: "y") }
        XCTAssertEqual(store.status?.model, "y")
        XCTAssertNil(store.readError)
    }

    // MARK: The model list and menu

    func testWorkspaceListIsUsedOnlyForTheSameHarness() {
        let list = OrchestratorModelList(driver: .acpx, harness: .codex, models: [OrchestratorModelOption(id: "gpt", name: nil)])
        XCTAssertEqual(SupervisorHarnessSection.models(from: list, forHarness: "codex").map(\.id), ["gpt"])
        XCTAssertTrue(SupervisorHarnessSection.models(from: list, forHarness: "claude").isEmpty)
        XCTAssertTrue(SupervisorHarnessSection.models(from: nil, forHarness: "claude").isEmpty)
        XCTAssertTrue(SupervisorHarnessSection.models(from: OrchestratorModelList(driver: .sdk, harness: .claude, models: []), forHarness: nil).isEmpty)
    }

    func testMenuNamesTheServersDefaultAndClipsLongIds() {
        let long = String(repeating: "m", count: 90)
        let rows = SupervisorHarnessSection.menuOptions(models: [OrchestratorModelOption(id: "a", name: nil)], current: long, defaultModel: "claude-fable-5-2")
        XCTAssertEqual(rows.first?.title, "Default (claude-fable-5-2)")
        XCTAssertEqual(rows.first { $0.value == long }?.title.count, 30)
        XCTAssertEqual(rows.last?.value, WorkspaceAgentModelSection.otherId)
        XCTAssertEqual(SupervisorHarnessSection.menuOptions(models: [], current: "", defaultModel: nil).first?.title, "Default")
    }

    func testClippedModelNameKeepsStartAndEnd() {
        XCTAssertEqual(clippedModelName("claude-fable-5-2"), "claude-fable-5-2")
        let c = clippedModelName("claude-opus-5-5-20261201-extremely-long-preview-build")
        XCTAssertEqual(c.count, 30)
        XCTAssertTrue(c.hasPrefix("claude-opus-5-5-2") && c.hasSuffix("build") && c.contains("…"))
    }
}
