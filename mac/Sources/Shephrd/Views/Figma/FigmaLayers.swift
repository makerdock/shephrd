import Foundation

/// One row of the Layers list.
struct FigmaLayerRow: Identifiable, Equatable {
    var id: String
    var name: String
    var type: CanvasNodeType
    var depth: Int
    var hasChildren: Bool
    var expanded: Bool
    /// Imported from Figma (read-only on the canvas) or the user's own mark.
    var isFigma: Bool
    var isLocal: Bool
}

/// The open page's nodes as a tree for the Layers list. Built once per scene in O(n); rows are made on demand and capped, so a
/// 20,000-node page never puts 20,000 views on screen. Names are untrusted text: shown plain.
struct FigmaLayerTree {
    private let nodes: [String: CanvasNode]
    private let children: [String?: [String]]   // top layer first (the scene's z-order, reversed), like Figma's panel
    let roots: [String]
    let count: Int
    private let byFigmaId: [String: String]

    init(nodes list: [CanvasNode]) {
        var byId: [String: CanvasNode] = [:]
        byId.reserveCapacity(list.count)
        var kids: [String?: [String]] = [:]
        var figma: [String: String] = [:]
        for n in list {
            byId[n.id] = n
            if case .string(let f)? = n.props["figmaId"], figma[f] == nil { figma[f] = n.id }
        }
        for n in list { kids[n.parentId.flatMap { byId[$0] == nil ? nil : $0 }, default: []].append(n.id) }
        for k in Array(kids.keys) { kids[k] = kids[k]!.reversed() }
        nodes = byId; children = kids; roots = kids[nil] ?? []; count = list.count; byFigmaId = figma
    }

    func node(_ id: String) -> CanvasNode? { nodes[id] }
    /// The scene node of a Figma node id (`props.figmaId`), for a component's "show on canvas".
    func nodeId(figmaId: String) -> String? { byFigmaId[figmaId] }
    func childCount(_ id: String) -> Int { children[id]?.count ?? 0 }

    /// The rows to draw: the open branches (roots first), or, with a query, the nodes whose name contains it (flat, in z-order,
    /// top first). At most `limit` rows; `hidden` says how many more there are.
    func rows(expanded: Set<String>, query: String = "", limit: Int = 600) -> (rows: [FigmaLayerRow], hidden: Int) {
        var out: [FigmaLayerRow] = []
        var hidden = 0
        func row(_ n: CanvasNode, _ depth: Int, flat: Bool) -> FigmaLayerRow {
            let kids = childCount(n.id)
            return FigmaLayerRow(id: n.id, name: n.name, type: n.type, depth: depth, hasChildren: !flat && kids > 0, expanded: expanded.contains(n.id),
                                 isFigma: n.props["figma"] == .bool(true), isLocal: n.props["local"] == .bool(true))
        }
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if !q.isEmpty {
            var stack = roots.reversed().map { $0 }
            while let id = stack.popLast() {   // depth first, top layer first
                guard let n = nodes[id] else { continue }
                if n.name.localizedCaseInsensitiveContains(q) { if out.count < limit { out.append(row(n, 0, flat: true)) } else { hidden += 1 } }
                stack.append(contentsOf: (children[id] ?? []).reversed())
            }
            return (out, hidden)
        }
        func walk(_ ids: [String], _ depth: Int) {
            for id in ids {
                guard let n = nodes[id] else { continue }
                if out.count >= limit { hidden += 1 + (expanded.contains(id) ? subtreeSize(id) - 1 : 0); continue }
                out.append(row(n, depth, flat: false))
                if expanded.contains(id), let c = children[id] { walk(c, depth + 1) }
            }
        }
        walk(roots, 0)
        return (out, hidden)
    }

    private func subtreeSize(_ id: String) -> Int { 1 + (children[id] ?? []).reduce(0) { $0 + subtreeSize($1) } }

    /// The ancestors of a node, outermost first (to open the branches that hold a selected layer).
    func ancestors(of id: String) -> [String] {
        var out: [String] = []
        var p = nodes[id]?.parentId
        while let a = p, nodes[a] != nil, out.count < 64 { out.insert(a, at: 0); p = nodes[a]?.parentId }
        return out
    }
}
