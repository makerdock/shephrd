import XCTest
@testable import Shephrd

/// The canvas page's messages (`CanvasMessage.parse`): a strict allowlist, everything from the page is untrusted.
final class CanvasBridgeTests: XCTestCase {
    private func node(_ id: String = "n1", type: String = "FRAME", parent: Any? = NSNull(), extra: [String: Any] = [:]) -> [String: Any] {
        var n: [String: Any] = ["id": id, "type": type, "name": "Card", "x": 0, "y": 1.5, "w": 320, "h": 200, "parentId": parent as Any, "props": ["fill": "#fff", "pad": [1, 2]]]
        for (k, v) in extra { n[k] = v }
        return n
    }
    private func save(nodes: [Any]? = nil, base: Any = 3, scene: [String: Any]? = nil, extra: [String: Any] = [:]) -> [String: Any] {
        var m: [String: Any] = ["type": "save", "baseVersion": base, "scene": scene ?? ["schemaVersion": 1, "nodes": nodes ?? [node()]]]
        for (k, v) in extra { m[k] = v }
        return m
    }

    // MARK: Accepted

    func testAssetsRequestIsStrict() {
        let h = String(repeating: "ab", count: 32)
        XCTAssertEqual(CanvasMessage.parse(["type": "assets", "hashes": [h]]), .assets(hashes: [h]))
        XCTAssertNil(CanvasMessage.parse(["type": "assets", "hashes": []]), "empty")
        XCTAssertNil(CanvasMessage.parse(["type": "assets", "hashes": (0..<51).map { _ in h }]), "over 50")
        XCTAssertNil(CanvasMessage.parse(["type": "assets", "hashes": [h.uppercased()]]), "lowercase hex only")
        XCTAssertNil(CanvasMessage.parse(["type": "assets", "hashes": [String(h.dropLast())]]), "64 characters")
        XCTAssertNil(CanvasMessage.parse(["type": "assets", "hashes": ["../" + String(h.dropFirst(3))]]), "a path never gets through")
        XCTAssertNil(CanvasMessage.parse(["type": "assets", "hashes": [h], "extra": 1]))
        XCTAssertNil(CanvasMessage.parse(["type": "assets", "hashes": [5]]))
    }

    /// Measured in the NoMac run (printed): a 20,000-node Figma page is validated without a second whole-scene encode.
    func testAFigmaSizedSaveIsCheckedQuickly() {
        let nodes = (0..<20000).map { node("n\($0)", extra: ["props": ["fill": "#123456", "figma": true, "figmaId": "1:\($0)", "text": String(repeating: "x", count: 200)]]) }
        let t = Date()
        let m = CanvasMessage.parse(save(nodes: nodes), caps: .figma)
        let ms = Date().timeIntervalSince(t) * 1000
        print("figma 20,000-node parse: \(Int(ms)) ms")
        XCTAssertNotNil(m)
        XCTAssertLessThan(ms, 5000)
    }

    func testFigmaCapsAreLargerButOnlyWhenAsked() {
        let many = (0..<6000).map { node("n\($0)") }
        XCTAssertNil(CanvasMessage.parse(save(nodes: many)), "a hand-made canvas stops at 5,000")
        XCTAssertNotNil(CanvasMessage.parse(save(nodes: many), caps: .figma))
        let tooMany = (0...CanvasMessage.Caps.figma.nodes).map { node("n\($0)") }
        XCTAssertNil(CanvasMessage.parse(save(nodes: tooMany), caps: .figma), "20,000 is the Figma cap")
        XCTAssertNotNil(CanvasMessage.parse(["type": "selection", "count": 12000, "ids": ["a"]], caps: .figma))
        XCTAssertNil(CanvasMessage.parse(["type": "selection", "count": 12000, "ids": ["a"]]))
    }

    func testReadySelectionCopyAndError() {
        XCTAssertEqual(CanvasMessage.parse(["type": "ready", "schemaVersion": 1]), .ready)
        XCTAssertEqual(CanvasMessage.parse(["type": "selection", "count": 2, "ids": ["a", "b"]]), .selection(count: 2, ids: ["a", "b"]))
        XCTAssertEqual(CanvasMessage.parse(["type": "copy", "svg": "<svg/>"]), .copy(svg: "<svg/>", png: nil))
        XCTAssertEqual(CanvasMessage.parse(["type": "copy", "svg": "<svg/>", "png": Data([1, 2, 3]).base64EncodedString()]), .copy(svg: "<svg/>", png: Data([1, 2, 3])))
        XCTAssertEqual(CanvasMessage.parse(["type": "error", "message": "boom"]), .error("boom"))
    }

    func testSaveCarriesTheSceneAsTheWireModel() throws {
        guard case .save(let base, let scene)? = CanvasMessage.parse(save(nodes: [node(), node("n2", type: "TEXT", parent: "n1")])) else { return XCTFail("rejected") }
        XCTAssertEqual(base, 3)
        XCTAssertEqual(scene.schemaVersion, 1)
        XCTAssertEqual(scene.nodes.map(\.id), ["n1", "n2"])
        XCTAssertNil(scene.nodes[0].parentId)
        XCTAssertEqual(scene.nodes[1].parentId, "n1")
        XCTAssertEqual(scene.nodes[0].y, 1.5)
        XCTAssertEqual(scene.nodes[0].props["pad"], .array([.number(1), .number(2)]))
    }

    func testAnEmptySceneAndAMissingParentKeyAreFine() {
        XCTAssertNotNil(CanvasMessage.parse(save(nodes: [])))
        var n = node(); n["parentId"] = nil
        XCTAssertNotNil(CanvasMessage.parse(save(nodes: [n])))
    }

    // MARK: Malformed

    func testNotAnObjectOrNoKnownType() {
        for body: Any in ["ready", 5, [1], NSNull(), [String: Any](), ["type": 3], ["type": "open", "url": "http://x"], ["type": "READY", "schemaVersion": 1]] {
            XCTAssertNil(CanvasMessage.parse(body), "\(body)")
        }
    }

    func testExactKeysOnEveryMessage() {
        XCTAssertNil(CanvasMessage.parse(["type": "ready"]))
        XCTAssertNil(CanvasMessage.parse(["type": "ready", "schemaVersion": 2]))
        XCTAssertNil(CanvasMessage.parse(["type": "ready", "schemaVersion": 1, "x": 1]))
        XCTAssertNil(CanvasMessage.parse(["type": "ready", "schemaVersion": true]), "a Bool is not 1")
        XCTAssertNil(CanvasMessage.parse(["type": "selection", "count": 1]))
        XCTAssertNil(CanvasMessage.parse(["type": "selection", "count": 1, "ids": ["a"], "more": 1]))
        XCTAssertNil(CanvasMessage.parse(["type": "copy"]))
        XCTAssertNil(CanvasMessage.parse(["type": "copy", "svg": "x", "html": "<b>"]))
        XCTAssertNil(CanvasMessage.parse(["type": "copy", "svg": "x", "png": NSNull()]))
        XCTAssertNil(CanvasMessage.parse(["type": "copy", "svg": "x", "png": "not base64!!"]))
        XCTAssertNil(CanvasMessage.parse(["type": "error", "message": "m", "stack": "s"]))
        XCTAssertNil(CanvasMessage.parse(["type": "error", "message": 5]))
        XCTAssertNil(CanvasMessage.parse(save(extra: ["name": "renamed"])), "the page cannot rename or add fields")
        var noScene = save(); noScene["scene"] = nil
        XCTAssertNil(CanvasMessage.parse(noScene))
    }

    func testSaveVersionMustBeAnIntegerInRange() {
        for base: Any in ["3", 3.5, -1, true, NSNull(), Double.nan, 2_000_000_000, [3]] {
            XCTAssertNil(CanvasMessage.parse(save(base: base)), "\(base)")
        }
        XCTAssertNotNil(CanvasMessage.parse(save(base: 0)))
    }

    func testSceneSchemaChecks() {
        XCTAssertNil(CanvasMessage.parse(save(scene: ["schemaVersion": 2, "nodes": []])))
        XCTAssertNil(CanvasMessage.parse(save(scene: ["nodes": []])))
        XCTAssertNil(CanvasMessage.parse(save(scene: ["schemaVersion": 1, "nodes": [], "version": 4])), "scene keys are exactly schemaVersion + nodes")
        XCTAssertNil(CanvasMessage.parse(save(scene: ["schemaVersion": 1, "nodes": "x"])))
        XCTAssertNil(CanvasMessage.parse(save(nodes: [node(type: "STAR")])), "an unknown node type is refused, not stored")
        XCTAssertNil(CanvasMessage.parse(save(nodes: [node(type: "unknown")])))
        XCTAssertNil(CanvasMessage.parse(save(nodes: [node(), node()])), "duplicate ids")
        XCTAssertNil(CanvasMessage.parse(save(nodes: [node("")])))
        XCTAssertNil(CanvasMessage.parse(save(nodes: [node(extra: ["onclick": "x"])])), "extra node key")
        XCTAssertNil(CanvasMessage.parse(save(nodes: [node(extra: ["w": -1])])))
        XCTAssertNil(CanvasMessage.parse(save(nodes: [node(extra: ["x": "0"])])))
        XCTAssertNil(CanvasMessage.parse(save(nodes: [node(extra: ["y": Double.infinity])])))
        XCTAssertNil(CanvasMessage.parse(save(nodes: [node(extra: ["props": "x"])])))
        XCTAssertNil(CanvasMessage.parse(save(nodes: [node(parent: 7)])))
        XCTAssertNil(CanvasMessage.parse(save(nodes: ["a string"])))
        var missing = node(); missing["h"] = nil
        XCTAssertNil(CanvasMessage.parse(save(nodes: [missing])))
    }

    func testPropsMustBePlainJSONAndShallow() {
        XCTAssertNil(CanvasMessage.parse(save(nodes: [node(extra: ["props": ["d": Date()]])])))
        var deep: Any = "leaf"
        for _ in 0..<40 { deep = ["k": deep] }
        XCTAssertNil(CanvasMessage.parse(save(nodes: [node(extra: ["props": ["deep": deep]])])))
    }

    // MARK: Oversize

    func testSelectionCaps() {
        XCTAssertNil(CanvasMessage.parse(["type": "selection", "count": 201, "ids": (0..<201).map { "n\($0)" }]), "ids are capped at 200")
        XCTAssertNotNil(CanvasMessage.parse(["type": "selection", "count": 5000, "ids": (0..<200).map { "n\($0)" }]), "the count may exceed the ids sent")
        XCTAssertNil(CanvasMessage.parse(["type": "selection", "count": 1, "ids": ["a", "b"]]), "count below the ids")
        XCTAssertNil(CanvasMessage.parse(["type": "selection", "count": 5001, "ids": []]))
        XCTAssertNil(CanvasMessage.parse(["type": "selection", "count": -1, "ids": []]))
        XCTAssertNil(CanvasMessage.parse(["type": "selection", "count": 1, "ids": [String(repeating: "a", count: 129)]]))
        XCTAssertNil(CanvasMessage.parse(["type": "selection", "count": 1, "ids": [5]]))
    }

    func testErrorMessageCapIsThreeHundredCharacters() {
        XCTAssertNotNil(CanvasMessage.parse(["type": "error", "message": String(repeating: "e", count: 300)]))
        XCTAssertNil(CanvasMessage.parse(["type": "error", "message": String(repeating: "e", count: 301)]))
    }

    func testCopyCaps() {
        XCTAssertNil(CanvasMessage.parse(["type": "copy", "svg": String(repeating: "s", count: CanvasMessage.Limit.svgBytes + 1)]))
        XCTAssertNil(CanvasMessage.parse(["type": "copy", "svg": "x", "png": String(repeating: "A", count: CanvasMessage.Limit.pngBase64 + 4)]))
    }

    func testSceneCaps() {
        let tooMany = (0...CanvasMessage.Caps.standard.nodes).map { node("n\($0)") }
        XCTAssertNil(CanvasMessage.parse(save(nodes: tooMany)), "over 5000 nodes")
        let atCap = (0..<CanvasMessage.Caps.standard.nodes).map { node("n\($0)") }
        XCTAssertNotNil(CanvasMessage.parse(save(nodes: atCap)))
        // Few nodes, one huge image: over the server's 5 MB scene cap.
        let big = node(extra: ["props": ["src": "data:image/png;base64," + String(repeating: "A", count: CanvasMessage.Caps.standard.sceneBytes)]])
        XCTAssertNil(CanvasMessage.parse(save(nodes: [big])))
        XCTAssertNil(CanvasMessage.parse(save(nodes: [node(extra: ["name": String(repeating: "n", count: 501)])])))
    }
}
