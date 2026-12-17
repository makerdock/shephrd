import Foundation

/// What the canvas page may say to the app (`webkit.messageHandlers.canvas.postMessage`). Everything from the page is
/// untrusted: this is a strict allowlist. A message is one of five shapes with exactly the keys below, within the caps
/// below; anything else (an unknown type, a missing or extra key, a wrong type, an oversize value, a scene the server
/// would refuse) parses to nil and is dropped. Contract: `mac/web/canvas/README.md` ("Host contract").
///
///     {type:'ready', schemaVersion:1}
///     {type:'save', baseVersion:Int, scene:{schemaVersion:1, nodes:[…]}}
///     {type:'selection', count:Int, ids:[String]}            ids ≤ 200
///     {type:'copy', svg:String, png?:String(base64)}
///     {type:'error', message:String}                          ≤ 300 chars
enum CanvasMessage: Equatable {
    case ready
    case save(baseVersion: Int, scene: CanvasScene)
    case selection(count: Int, ids: [String])
    case copy(svg: String, png: Data?)
    case error(String)

    enum Limit {
        /// The server's own cap on a scene (`SHEPHRD_CANVAS_MAX_SCENE_BYTES`, 5 MB) and node count.
        static let sceneBytes = 5 * 1024 * 1024
        static let nodes = 5000
        static let selectionIds = 200
        static let idLength = 128
        static let nameLength = 500
        static let svgBytes = 5 * 1024 * 1024
        /// Base64 characters of a PNG (about 10 MB of image).
        static let pngBase64 = 14 * 1024 * 1024
        static let errorLength = 300
        static let version = 1_000_000_000
        static let propsDepth = 16
    }

    static func parse(_ body: Any) -> CanvasMessage? {
        guard let m = body as? [String: Any], let type = m["type"] as? String else { return nil }
        func keys(_ required: Set<String>, optional: Set<String> = []) -> Bool {
            let k = Set(m.keys)
            return k.isSubset(of: required.union(optional).union(["type"])) && required.union(["type"]).isSubset(of: k)
        }
        switch type {
        case "ready":
            guard keys(["schemaVersion"]), int(m["schemaVersion"]) == 1 else { return nil }
            return .ready
        case "save":
            guard keys(["baseVersion", "scene"]), let base = int(m["baseVersion"]), (0...Limit.version).contains(base),
                  let scene = parseScene(m["scene"]) else { return nil }
            return .save(baseVersion: base, scene: scene)
        case "selection":
            guard keys(["count", "ids"]), let count = int(m["count"]), (0...Limit.nodes).contains(count),
                  let ids = m["ids"] as? [Any], ids.count <= Limit.selectionIds, count >= ids.count else { return nil }
            var out: [String] = []
            for i in ids {
                guard let s = i as? String, !s.isEmpty, s.utf8.count <= Limit.idLength else { return nil }
                out.append(s)
            }
            return .selection(count: count, ids: out)
        case "copy":
            guard keys(["svg"], optional: ["png"]), let svg = m["svg"] as? String, svg.utf8.count <= Limit.svgBytes else { return nil }
            var png: Data?
            if let raw = m["png"] {
                // `png` is optional, but a present one must be a base64 string, never null.
                guard let s = raw as? String, s.utf8.count <= Limit.pngBase64, let d = Data(base64Encoded: s) else { return nil }
                png = d
            }
            return .copy(svg: svg, png: png)
        case "error":
            guard keys(["message"]), let s = m["message"] as? String, s.count <= Limit.errorLength else { return nil }
            return .error(s)
        default:
            return nil
        }
    }

    // MARK: Pieces

    /// An integral JSON number (never a Bool, which bridges to NSNumber too).
    private static func int(_ v: Any?) -> Int? {
        guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
        let d = n.doubleValue
        guard d.isFinite, d == d.rounded(), abs(d) < 9e15 else { return nil }
        return Int(d)
    }

    private static func number(_ v: Any?) -> Double? {
        guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else { return nil }
        return n.doubleValue
    }

    private static let nodeKeys: Set<String> = ["id", "type", "name", "x", "y", "w", "h", "parentId", "props"]

    /// The scene: schemaVersion 1, nodes within the caps, each node exactly the wire keys with a known type and unique id,
    /// `props` plain JSON. Checked by hand (not just decoded) so a bad shape is named by what is wrong with it.
    static func parseScene(_ raw: Any?) -> CanvasScene? {
        guard let s = raw as? [String: Any], Set(s.keys) == ["schemaVersion", "nodes"], int(s["schemaVersion"]) == 1,
              let nodes = s["nodes"] as? [Any], nodes.count <= Limit.nodes else { return nil }
        var ids = Set<String>()
        var out: [CanvasNode] = []
        out.reserveCapacity(nodes.count)
        for n in nodes {
            guard let d = n as? [String: Any], Set(d.keys).isSubset(of: nodeKeys), nodeKeys.subtracting(["parentId"]).isSubset(of: Set(d.keys)),
                  let id = d["id"] as? String, !id.isEmpty, id.utf8.count <= Limit.idLength, ids.insert(id).inserted,
                  let typeRaw = d["type"] as? String, let type = CanvasNodeType(rawValue: typeRaw), type != .unknown,
                  let name = d["name"] as? String, name.count <= Limit.nameLength,
                  let x = number(d["x"]), let y = number(d["y"]), let w = number(d["w"]), let h = number(d["h"]), w >= 0, h >= 0,
                  let props = d["props"] as? [String: Any], isPlainJSON(props, depth: 0) else { return nil }
            var parent: String?
            if let p = d["parentId"], !(p is NSNull) {
                guard let ps = p as? String, !ps.isEmpty, ps.utf8.count <= Limit.idLength else { return nil }
                parent = ps
            }
            guard let data = try? JSONSerialization.data(withJSONObject: props),
                  let json = try? JSONDecoder().decode([String: CanvasJSON].self, from: data) else { return nil }
            out.append(CanvasNode(id: id, type: type, name: name, x: x, y: y, w: w, h: h, parentId: parent, props: json))
        }
        // The whole scene's size, as the server counts it (its JSON).
        guard let size = try? JSONEncoder().encode(CanvasScene(nodes: out)).count, size <= Limit.sceneBytes else { return nil }
        return CanvasScene(nodes: out)
    }

    /// Strings, finite numbers, bools, null, arrays and objects, no deeper than `Limit.propsDepth`.
    private static func isPlainJSON(_ v: Any, depth: Int) -> Bool {
        guard depth <= Limit.propsDepth else { return false }
        switch v {
        case is NSNull, is String: return true
        case let n as NSNumber: return n.doubleValue.isFinite
        case let a as [Any]: return a.allSatisfy { isPlainJSON($0, depth: depth + 1) }
        case let o as [String: Any]: return o.values.allSatisfy { isPlainJSON($0, depth: depth + 1) }
        default: return false
        }
    }
}
