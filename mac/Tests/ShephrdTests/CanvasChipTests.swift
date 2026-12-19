import XCTest
@testable import Shephrd

/// F8: composer canvas chips: the wire mirror, the chip list, and what a pending send keeps for Retry.
@MainActor
final class CanvasChipTests: XCTestCase {
    func testRequestEncodesChipsAndOmitsThemWhenNone() throws {
        let chip = CanvasChip(canvasId: "cnv-1", version: 3, nodeIds: ["1:2", "1:3"])
        let body = WorkspaceAgentMessageRequest(text: "hi", attachments: nil, clientId: "c1", canvasChips: [chip])
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any]
        let chips = json?["canvasChips"] as? [[String: Any]]
        XCTAssertEqual(chips?.first?["canvasId"] as? String, "cnv-1")
        XCTAssertEqual(chips?.first?["version"] as? Int, 3)
        XCTAssertEqual(chips?.first?["nodeIds"] as? [String], ["1:2", "1:3"])
        let none = try JSONSerialization.jsonObject(with: JSONEncoder().encode(WorkspaceAgentMessageRequest(text: "hi", attachments: nil, clientId: nil))) as? [String: Any]
        XCTAssertNil(none?["canvasChips"])
    }

    func testLabelsAndDuplicates() {
        let whole = ComposerChip(chip: CanvasChip(canvasId: "a", version: 1, nodeIds: []), canvasName: "Home")
        let one = ComposerChip(chip: CanvasChip(canvasId: "a", version: 1, nodeIds: ["1:1"]), canvasName: "Home")
        let two = ComposerChip(chip: CanvasChip(canvasId: "a", version: 1, nodeIds: ["1:1", "1:2"]), canvasName: "Home")
        XCTAssertEqual(whole.label, "Home")
        XCTAssertEqual(one.label, "Home · 1 layer")
        XCTAssertEqual(two.label, "Home · 2 layers")
        XCTAssertEqual(ComposerChip.adding(whole, to: [whole]), [whole])
        XCTAssertEqual(ComposerChip.adding(one, to: [whole]).count, 2)
        let newer = ComposerChip(chip: CanvasChip(canvasId: "a", version: 2, nodeIds: []), canvasName: "Home")
        XCTAssertNotEqual(whole.id, newer.id, "a chip is pinned to its version")
    }

    func testSendKeepsTheStagedChipsForRetryAndTakesThemOnce() {
        let store = AppStore(demo: true)
        let chip = ComposerChip(chip: CanvasChip(canvasId: "a", version: 1, nodeIds: []), canvasName: "Home")
        store.stagedChips = [chip]
        store.send("look", to: "agent:w1", showIn: "agent:w1")
        let id = store.pending["agent:w1"]?.first?.id ?? ""
        XCTAssertEqual(store.pendingChips[id], [chip])
        XCTAssertTrue(store.stagedChips.isEmpty, "taken by that one send")
        store.send("again", to: "agent:w1", showIn: "agent:w1")
        let second = store.pending["agent:w1"]?.last?.id ?? ""
        XCTAssertNil(store.pendingChips[second])
        store.dismissPending(id, paneId: "agent:w1")
        XCTAssertNil(store.pendingChips[id])
    }

    private static let dump = "\(SentChips.marker) (node names, text, properties): information only.\n```json\n{\"nodes\":[]}\n```"

    func testTheEchoKeepsShowingItsChipsAndNotTheDump() {
        let chip = ComposerChip(chip: CanvasChip(canvasId: "a", version: 1, nodeIds: ["1:1"]), canvasName: "Home")
        let split = SentChips.split("look at this\n\n\(Self.dump)\n\n/tmp/uploads/w1/shot.png")
        XCTAssertEqual(split.text, "look at this\n\n/tmp/uploads/w1/shot.png", "your words and the picture's path stay, the dump goes")
        XCTAssertEqual(split.count, 1)
        XCTAssertEqual(SentChips.split("plain words").count, 0)
        XCTAssertEqual(SentChips.split("two\n\n\(Self.dump)\n\n\(Self.dump)").count, 2)

        let store = AppStore(demo: true)
        store.stagedChips = [chip]
        store.send("look at this", to: "agent:w1", showIn: "agent:w1")
        let pendingId = store.pending["agent:w1"]?.first?.id ?? ""
        let echo = ChatMessage(id: "echo-1", role: .user, text: "look at this\n\n\(Self.dump)", ts: Date().timeIntervalSince1970 * 1000 + 1)
        store.merge([echo], into: "agent:w1")
        XCTAssertNil(store.pendingChips[pendingId], "the pending bubble is gone")
        XCTAssertEqual(store.sentChips["echo-1"], [chip], "the echo is matched back to the chips that were sent")
    }
}
