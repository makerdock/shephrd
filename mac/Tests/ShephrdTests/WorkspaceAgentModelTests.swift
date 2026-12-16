import XCTest
@testable import Shephrd

/// Settings → General → Agents, the Workspace agent's harness and model: the status decoding (the label that read "eve"
/// for a stored Claude SDK setting), the shared store that refreshes after a save, the effective model shown for an unset
/// one, the PATCH encoding, and the model menu's rows.
@MainActor
final class WorkspaceAgentModelTests: XCTestCase {
    private func status(_ json: String) throws -> OrchestratorHarnessStatus {
        try JSONDecoder().decode(OrchestratorHarnessStatus.self, from: Data(json.utf8))
    }

    // MARK: Decoding

    func testStoredClaudeSdkDecodesAsClaudeNotEve() throws {
        let s = try status(#"{"driver":"sdk","harness":"claude","model":null}"#)
        XCTAssertEqual(s.driver, .sdk)
        XCTAssertEqual(s.harness, .claude)
        XCTAssertNil(s.model)
        XCTAssertEqual(s.harnessName, "Claude Code")
        XCTAssertNotEqual(s.driver, .eve)
    }

    func testEveAndAnOlderServerWithoutDefaultModelDecode() throws {
        let eve = try status(#"{"driver":"eve","harness":"eve","model":null,"defaultModel":"subq-savant-1.4"}"#)
        XCTAssertEqual(eve.driver, .eve)
        XCTAssertEqual(eve.defaultModel, "subq-savant-1.4")
        XCTAssertNil(try status(#"{"driver":"acpx","harness":"codex","model":"gpt-5.2"}"#).defaultModel)
    }

    func testModelListDecodes() throws {
        let json = #"{"driver":"sdk","harness":"claude","models":[{"id":"default","name":"Default (recommended)"},{"id":"opus"}]}"#
        let list = try JSONDecoder().decode(OrchestratorModelList.self, from: Data(json.utf8))
        XCTAssertEqual(list.models.map(\.title), ["Default (recommended)", "opus"])
    }

    // MARK: The model shown

    func testUnsetModelShowsWhatRunsNeverBlank() throws {
        XCTAssertEqual(try status(#"{"driver":"sdk","harness":"claude","model":null}"#).runningModel(), "Claude Code's default")
        XCTAssertEqual(try status(#"{"driver":"acpx","harness":"devin","model":null}"#).runningModel(), "Devin's default")
        XCTAssertEqual(try status(#"{"driver":"eve","harness":"eve","model":null,"defaultModel":"subq-savant-1.4"}"#).runningModel(), "subq-savant-1.4")
        XCTAssertEqual(try status(#"{"driver":"acpx","harness":"codex","model":"gpt-5.2"}"#).runningModel(), "gpt-5.2")
    }

    func testAnEndpointModelBeatsTheOverrideOnTheSdkOnly() throws {
        let sdk = try status(#"{"driver":"sdk","harness":"claude","model":"opus"}"#)
        XCTAssertEqual(sdk.runningModel(endpointModel: "GLM-5.3"), "GLM-5.3")
        XCTAssertEqual(sdk.runningModel(endpointModel: ""), "opus")
        let codex = try status(#"{"driver":"acpx","harness":"codex","model":"gpt-5.2"}"#)
        XCTAssertEqual(codex.runningModel(endpointModel: "GLM-5.3"), "gpt-5.2")
    }

    // MARK: The shared store (the stale label)

    func testStoreRefreshReplacesAStaleEveAfterASaveElsewhere() async throws {
        let store = OrchestratorHarnessStore(status: OrchestratorHarnessStatus(driver: .eve, harness: .eve, model: nil))
        XCTAssertEqual(store.status?.driver, .eve)
        // The file now says sdk/claude (written by the phone, a Workspace agent, another window).
        await store.refresh { try self.status(#"{"driver":"sdk","harness":"claude","model":null}"#) }
        XCTAssertEqual(store.status?.driver, .sdk)
        XCTAssertEqual(store.status?.harnessName, "Claude Code")
    }

    func testStoreKeepsWhatItShowedWhenTheReadFails() async {
        struct Down: Error {}
        let store = OrchestratorHarnessStore(status: OrchestratorHarnessStatus(driver: .sdk, harness: .claude, model: "opus"))
        await store.refresh { throw Down() }
        XCTAssertEqual(store.status?.model, "opus")
    }

    func testApplyTakesTheServersAnswerAsIs() {
        let store = OrchestratorHarnessStore()
        XCTAssertNil(store.status)
        store.show(OrchestratorHarnessStatus(driver: .eve, harness: .eve, model: nil))
        store.apply(OrchestratorHarnessStatus(driver: .sdk, harness: .claude, model: "sonnet"))
        XCTAssertEqual(store.status, OrchestratorHarnessStatus(driver: .sdk, harness: .claude, model: "sonnet"))
    }

    // MARK: The PATCH

    func testModelOnlyUpdateEncodesJustTheModel() throws {
        func body(_ u: OrchestratorHarnessUpdate) throws -> [String: Any] {
            try JSONSerialization.jsonObject(with: JSONEncoder().encode(u)) as? [String: Any] ?? [:]
        }
        let set = try body(OrchestratorHarnessUpdate(model: .set("opus")))
        XCTAssertEqual(set["model"] as? String, "opus")
        XCTAssertNil(set["driver"])
        XCTAssertNil(set["harness"])
        let clear = try body(OrchestratorHarnessUpdate(model: .clear))
        XCTAssertTrue(clear["model"] is NSNull)
        XCTAssertTrue(try body(OrchestratorHarnessUpdate()).isEmpty)
    }

    // MARK: The menu and the sidebar

    func testMenuRowsStartWithDefaultKeepAnUnlistedValueAndEndWithOther() {
        let models = [OrchestratorModelOption(id: "default", name: "Default"), OrchestratorModelOption(id: "sonnet", name: "Sonnet")]
        let rows = WorkspaceAgentModelSection.menuOptions(models: models, current: "my-model", defaultTitle: "Default")
        XCTAssertEqual(rows.map(\.value), ["", "sonnet", "my-model", WorkspaceAgentModelSection.otherId])
        let listed = WorkspaceAgentModelSection.menuOptions(models: models, current: "sonnet", defaultTitle: "Default")
        XCTAssertEqual(listed.map(\.value), ["", "sonnet", WorkspaceAgentModelSection.otherId])
    }

    func testTheOrchestratorPageIsGone() {
        XCTAssertFalse(SettingsGroup.allCases.flatMap(\.tabs).contains { "\($0)" == "orchestrator" })
        XCTAssertEqual(Set(SettingsGroup.allCases.flatMap(\.tabs)).count, SettingsGroup.allCases.flatMap(\.tabs).count)
    }
}
