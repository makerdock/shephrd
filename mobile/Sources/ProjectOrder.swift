import Foundation

/// The user's own order of the projects in the bottom bar (and the pager), per device. Long-press a tile in
/// `ProjectBar` and drag it to reorder; the drop saves it here. Stored in `UserDefaults` as the Workspace ids in order
/// (`ProjectOrder.key`, one id per line, so `@AppStorage` can hold it). A project the saved order doesn't know yet goes
/// at the end, in the server's order; a project that's gone is dropped from the saved order (`reconciled`).
enum ProjectOrder {
    static let key = "projectOrder"

    static func decode(_ raw: String) -> [String] {
        raw.split(separator: "\n").map(String.init)
    }

    static func encode(_ ids: [String]) -> String {
        ids.joined(separator: "\n")
    }

    /// The saved order with the gone ids dropped and the unknown ones appended in `current`'s order.
    static func reconciled(saved: [String], current: [String]) -> [String] {
        let live = Set(current)
        var seen = Set<String>()
        var out = saved.filter { live.contains($0) && seen.insert($0).inserted }
        out += current.filter { seen.insert($0).inserted }
        return out
    }

    /// `items` in the saved order (new ones last).
    static func sorted<T: Identifiable>(_ items: [T], saved: [String]) -> [T] where T.ID == String {
        let order = reconciled(saved: saved, current: items.map(\.id))
        let rank = Dictionary(uniqueKeysWithValues: order.enumerated().map { ($1, $0) })
        return items.sorted { (rank[$0.id] ?? .max) < (rank[$1.id] ?? .max) }
    }

    /// Moving the tile at `from` to `to` (both indices into `ids`).
    static func moving(_ ids: [String], from: Int, to: Int) -> [String] {
        guard ids.indices.contains(from) else { return ids }
        var out = ids
        let id = out.remove(at: from)
        out.insert(id, at: min(max(0, to), out.count))
        return out
    }
}
