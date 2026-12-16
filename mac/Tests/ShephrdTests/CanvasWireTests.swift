import XCTest
@testable import Shephrd

/// The design-canvas wire mirrors in `Wire.swift` (packages/shared/src/canvases.ts): decode what the server sends, encode a save.
final class CanvasWireTests: XCTestCase {
    func testDecodesACanvasWithItsScene() throws {
        let json = """
        {"id":"cnv-0123456789ab","workspaceId":"w1","name":"Home","version":3,"nodeCount":2,"bytes":240,"createdAt":1,"updatedAt":2,
         "scene":{"schemaVersion":1,"nodes":[
           {"id":"a","type":"FRAME","name":"Frame","x":0,"y":0,"w":100,"h":50,"parentId":null,"props":{"fill":"#fff","pad":[1,2],"o":{"k":true,"n":null}}},
           {"id":"b","type":"TEXT","name":"Hi","x":1.5,"y":2,"w":10,"h":10,"parentId":"a","props":{}}]}}
        """
        let c = try JSONDecoder().decode(DesignCanvas.self, from: Data(json.utf8))
        XCTAssertEqual(c.version, 3)
        XCTAssertEqual(c.scene.nodes.map(\.type), [.frame, .text])
        XCTAssertNil(c.scene.nodes[0].parentId)
        XCTAssertEqual(c.scene.nodes[1].parentId, "a")
        XCTAssertEqual(c.scene.nodes[0].props["pad"], .array([.number(1), .number(2)]))
        XCTAssertEqual(c.scene.nodes[0].props["o"], .object(["k": .bool(true), "n": .null]))
        XCTAssertTrue(CanvasSummary.isValidId(c.id))
        XCTAssertFalse(CanvasSummary.isValidId("cnv-XYZ"))
    }

    func testAnUnknownNodeTypeDoesNotFailTheDecode() throws {
        let json = #"{"id":"a","type":"STAR","name":"","x":0,"y":0,"w":0,"h":0,"parentId":null,"props":{}}"#
        XCTAssertEqual(try JSONDecoder().decode(CanvasNode.self, from: Data(json.utf8)).type, .unknown)
    }

    func testEncodesASaveWithAnExplicitNullParent() throws {
        let node = CanvasNode(id: "a", type: .rect, name: "R", x: 0, y: 0, w: 1, h: 1, parentId: nil, props: ["fill": .string("red")])
        let body = SaveCanvasRequest(baseVersion: 2, scene: CanvasScene(nodes: [node]), name: nil)
        let obj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any]
        XCTAssertEqual(obj?["baseVersion"] as? Int, 2)
        let scene = obj?["scene"] as? [String: Any]
        XCTAssertEqual(scene?["schemaVersion"] as? Int, 1)
        let n = (scene?["nodes"] as? [[String: Any]])?.first
        XCTAssertEqual(n?["type"] as? String, "RECT")
        XCTAssertTrue(n?["parentId"] is NSNull, "parentId is a required key: null, not absent")
    }

    func testDecodesAConflictAndAVersion() throws {
        let c = try JSONDecoder().decode(CanvasConflict.self, from: Data(#"{"error":"stale","currentVersion":7}"#.utf8))
        XCTAssertEqual(c.currentVersion, 7)
        let v = try JSONDecoder().decode(CanvasVersion.self, from: Data(#"{"canvasId":"cnv-0123456789ab","version":7,"createdAt":1,"author":"user","bytes":9}"#.utf8))
        XCTAssertEqual(v.id, "cnv-0123456789ab@7")
    }
}
