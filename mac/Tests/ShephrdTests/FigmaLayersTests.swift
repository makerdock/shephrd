import XCTest
@testable import Shephrd

final class FigmaLayersTests: XCTestCase {
    private func n(_ id: String, _ name: String, _ type: CanvasNodeType = .rect, parent: String? = nil, props: [String: CanvasJSON] = [:]) -> CanvasNode {
        CanvasNode(id: id, type: type, name: name, x: 0, y: 0, w: 1, h: 1, parentId: parent, props: props)
    }
    private var sample: [CanvasNode] {
        [n("F1", "Home", .frame, props: ["figma": .bool(true), "figmaId": .string("1:1")]), n("a", "Title", .text, parent: "F1"), n("b", "Hero image", .image, parent: "F1"),
         n("F2", "Settings", .frame), n("c", "Toggle", .rect, parent: "F2"), n("note", "check spacing", .text, parent: "F1", props: ["local": .bool(true)])]
    }

    func testRootsAreTopLayerFirstAndChildrenOnlyWhenOpen() {
        let t = FigmaLayerTree(nodes: sample)
        XCTAssertEqual(t.roots, ["F2", "F1"], "the scene's last root is the top layer")
        XCTAssertEqual(t.rows(expanded: []).rows.map(\.id), ["F2", "F1"])
        let open = t.rows(expanded: ["F1"]).rows
        XCTAssertEqual(open.map(\.id), ["F2", "F1", "note", "b", "a"])
        XCTAssertEqual(open.map(\.depth), [0, 0, 1, 1, 1])
        XCTAssertTrue(open[1].hasChildren && open[1].expanded && open[1].isFigma)
        XCTAssertTrue(open[2].isLocal && !open[2].isFigma)
    }

    func testSearchIsFlatCaseInsensitiveAndFindsClosedBranches() {
        let t = FigmaLayerTree(nodes: sample)
        XCTAssertEqual(t.rows(expanded: [], query: "TOG").rows.map(\.id), ["c"])
        XCTAssertEqual(t.rows(expanded: [], query: "  ").rows.count, 2, "a blank query is no query")
        XCTAssertTrue(t.rows(expanded: [], query: "zzz").rows.isEmpty)
    }

    func testAnOrphanBecomesARootAndFigmaIdsAreLookedUp() {
        let t = FigmaLayerTree(nodes: [n("x", "Lost", parent: "gone"), n("y", "Y", props: ["figmaId": .string("9:9")])])
        XCTAssertEqual(Set(t.roots), ["x", "y"])
        XCTAssertEqual(t.nodeId(figmaId: "9:9"), "y"); XCTAssertNil(t.nodeId(figmaId: "0:0"))
    }

    func testAncestorsOutermostFirst() {
        let t = FigmaLayerTree(nodes: [n("r", "R", .frame), n("m", "M", .frame, parent: "r"), n("l", "L", parent: "m")])
        XCTAssertEqual(t.ancestors(of: "l"), ["r", "m"]); XCTAssertEqual(t.ancestors(of: "r"), [])
    }

    func testTwentyThousandNodesBuildFastAndRowsAreCapped() {
        var list: [CanvasNode] = []
        for p in 0..<20 {
            list.append(n("p\(p)", "Page frame \(p)", .frame))
            for i in 0..<999 { list.append(n("p\(p)n\(i)", "Layer \(i)", parent: "p\(p)")) }
        }
        let t0 = Date()
        let t = FigmaLayerTree(nodes: list)
        let build = Date().timeIntervalSince(t0) * 1000
        let all = Set(t.roots)
        let t1 = Date()
        let r = t.rows(expanded: all)
        let rowsMs = Date().timeIntervalSince(t1) * 1000
        print("layers 20,000 nodes: build \(Int(build)) ms, rows \(Int(rowsMs)) ms")
        XCTAssertEqual(r.rows.count, 600); XCTAssertEqual(r.hidden, 20000 - 600)
        XCTAssertLessThan(build, 2000); XCTAssertLessThan(rowsMs, 500)
        XCTAssertEqual(t.rows(expanded: [], query: "Layer 998", limit: 5).rows.count, 5)
        XCTAssertEqual(t.rows(expanded: [], query: "Layer 998", limit: 5).hidden, 15)
    }

    /// A chain 20,000 deep with every node open: flattening is iterative (it overflowed the stack), and a layer at the bottom opens all its ancestors.
    func testADeepChainIsFlattenedWithoutOverflowAndAncestorsHaveNoLimit() {
        let depth = 20_000
        var nodes = [n("d0", "L0", .frame)]
        for i in 1..<depth { nodes.append(n("d\(i)", "L\(i)", .frame, parent: "d\(i - 1)")) }
        let t = FigmaLayerTree(nodes: nodes)
        let open = Set(nodes.map(\.id))
        let r = t.rows(expanded: open)
        XCTAssertEqual(r.rows.count, 600)
        XCTAssertEqual(r.hidden, depth - 600)
        XCTAssertEqual(r.rows.last?.depth, 599)
        let anc = t.ancestors(of: "d\(depth - 1)")
        XCTAssertEqual(anc.count, depth - 1, "no 64-level limit")
        XCTAssertEqual(anc.first, "d0"); XCTAssertEqual(anc.last, "d\(depth - 2)")
    }

    func testASelectedLayerPastTheRowCapIsStillListed() {
        var nodes = [n("d0", "L0", .frame)]
        for i in 1..<2_000 { nodes.append(n("d\(i)", "L\(i)", .frame, parent: "d\(i - 1)")) }
        let t = FigmaLayerTree(nodes: nodes)
        let open = Set(nodes.map(\.id))
        XCTAssertFalse(t.rows(expanded: open).rows.contains { $0.id == "d1999" })
        let r = t.rows(expanded: open, pinned: ["d1999"])
        XCTAssertEqual(r.rows.last?.id, "d1999")
        XCTAssertEqual(r.rows.last?.depth, 1999)
        XCTAssertEqual(r.rows.count, 601)
        XCTAssertEqual(r.hidden, 2_000 - 601)
    }

    func testAParentLoopEndsInsteadOfSpinning() {
        let t = FigmaLayerTree(nodes: [n("a", "A", parent: "b"), n("b", "B", parent: "a")])
        XCTAssertEqual(Set(t.ancestors(of: "a")), ["b"])
    }

    func testIndentKeepsStepping() {
        XCTAssertEqual(FigmaLayerRow.indent(8), 96)
        XCTAssertGreaterThan(FigmaLayerRow.indent(9), FigmaLayerRow.indent(8))
        XCTAssertGreaterThan(FigmaLayerRow.indent(30), FigmaLayerRow.indent(12))
        XCTAssertLessThanOrEqual(FigmaLayerRow.indent(20_000), 170)
    }
}
