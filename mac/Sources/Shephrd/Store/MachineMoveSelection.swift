import Foundation

// What the Move tab's Select and Review stages know, as plain values: rows, groups, search, filter, the two Select all
// scopes, and the disk maths. No requests and no views.

enum MoveFilter: String, CaseIterable, Identifiable, Sendable {
    case all = "All", active = "Active", archived = "Archived"
    var id: String { rawValue }
}

/// One project on the source, with why it can't be selected.
struct MoveRow: Identifiable, Hashable, Sendable {
    var project: MigrationInventoryProject
    /// "Moved to <name>": its latest export is `moved`.
    var movedTo: String?
    /// Why it can't be selected; nil when it can.
    var reason: String?

    var id: String { project.workspaceId }
    var selectable: Bool { reason == nil }

    init(project: MigrationInventoryProject, latest: MigrationExport?) {
        self.project = project
        if latest?.state == "moved" {
            movedTo = latest?.receipt?.destination.name ?? "another machine"
            reason = "Moved to \(movedTo!)"
        } else if !project.blockers.isEmpty {
            reason = project.blockers.joined(separator: " ")
        } else if project.repo == nil {
            reason = "It has no GitHub repo, so the other machine has nothing to clone."
        }
    }
}

/// Rows that share one GitHub repo. A project with no known repo is a group of its own.
struct MoveGroup: Identifiable, Hashable, Sendable {
    var id: String
    var repo: RepoIdentity?
    var rows: [MoveRow]
    var isShared: Bool { rows.count > 1 }
}

struct MoveSelection: Equatable, Sendable {
    var rows: [MoveRow] = []
    var search = ""
    var filter = MoveFilter.all
    /// Workspace ids. Only `toggle` and the Select all scopes write it, so it never holds an unselectable row.
    private(set) var selected: Set<String> = []

    /// Rows from a fresh inventory. A selected project that can't be selected any more drops out.
    mutating func update(inventory: MigrationInventory, exports: [MigrationExport]) {
        let latest = Dictionary(grouping: exports, by: \.workspaceId).compactMapValues { $0.max { $0.createdAt < $1.createdAt } }
        rows = inventory.projects.map { MoveRow(project: $0, latest: latest[$0.workspaceId]) }
        selected.formIntersection(selectableOnSource)
    }

    var shown: [MoveRow] {
        let words = search.lowercased().split(separator: " ")
        return rows.filter { row in
            switch filter {
            case .all: break
            case .active: if row.project.archived { return false }
            case .archived: if !row.project.archived { return false }
            }
            let text = "\(row.project.name) \(row.project.repo.map { "\($0.owner)/\($0.repo)" } ?? "")".lowercased()
            return words.allSatisfy { text.contains($0) }
        }
    }

    /// The shown rows, grouped by repo in the order the source lists them.
    var groups: [MoveGroup] {
        var order: [String] = []
        var byKey: [String: MoveGroup] = [:]
        for row in shown {
            let key = row.project.repo?.key ?? "workspace:\(row.id)"
            if byKey[key] == nil {
                order.append(key)
                byKey[key] = MoveGroup(id: key, repo: row.project.repo, rows: [])
            }
            byKey[key]!.rows.append(row)
        }
        return order.compactMap { byKey[$0] }
    }

    var selectableShown: Set<String> { Set(shown.filter(\.selectable).map(\.id)) }
    var selectableOnSource: Set<String> { Set(rows.filter(\.selectable).map(\.id)) }

    /// The selection in the order the source lists it, so group members move one after another.
    var ordered: [MoveRow] {
        let picked = rows.filter { selected.contains($0.id) }
        var seen: Set<String> = []
        return picked.flatMap { row -> [MoveRow] in
            guard seen.insert(row.id).inserted else { return [] }
            guard let key = row.project.repo?.key else { return [row] }
            let rest = picked.filter { $0.project.repo?.key == key && seen.insert($0.id).inserted }
            return [row] + rest
        }
    }

    /// How many selected projects the search or filter hides.
    var hiddenSelected: Int { selected.subtracting(shown.map(\.id)).count }

    mutating func toggle(_ id: String) {
        if selected.contains(id) { selected.remove(id) } else if selectableOnSource.contains(id) { selected.insert(id) }
    }

    mutating func toggle(group: MoveGroup) {
        let ids = Set(group.rows.filter(\.selectable).map(\.id))
        if ids.isSubset(of: selected) { selected.subtract(ids) } else { selected.formUnion(ids) }
    }

    /// Everything the current search and filter shows.
    mutating func selectAllShown() { selected.formUnion(selectableShown) }
    /// Everything selectable on the source, shown or not.
    mutating func selectAllOnSource() { selected = selectableOnSource }
    mutating func clear() { selected = [] }

    var selectShownLabel: String { "Select all \(selectableShown.count) shown" }
    func selectSourceLabel(_ name: String) -> String { "Select all \(selectableOnSource.count) on \(name)" }
}

/// The destination's free space against what the selection needs.
struct MoveDisk: Equatable, Sendable {
    var free: Int64?
    var total: Int64?
    /// nil until there are estimates.
    var required: Int64?
    /// What the projects take on the source, without dependencies and build output; nil until there are estimates.
    var sourceUsage: Int64?
    /// Projects that share a repo are counted once each, so the sum is the most it can be.
    var isUpperBound = false

    init(storage: MigrationStorage?, exports: [MigrationExport]) {
        free = storage.map { max(0, $0.freeBytes) }
        total = storage.map { max(0, $0.totalBytes) }
        let estimates = exports.compactMap(\.estimate)
        required = estimates.isEmpty ? nil : estimates.reduce(Int64(0)) { Self.add($0, $1.requiredBytes) }
        sourceUsage = estimates.isEmpty ? nil : estimates.reduce(Int64(0)) { Self.add($0, $1.sourceUsageBytes) }
        let keys = exports.filter { $0.estimate != nil }.compactMap { $0.repo?.key }
        isUpperBound = Set(keys).count < keys.count
    }

    /// Known, and too little room.
    var isShort: Bool {
        guard let free, let required else { return false }
        return required > free
    }

    /// Both figures are known and it fits: what Start needs.
    var fits: Bool { free != nil && required != nil && !isShort }

    /// A server's figures are data: a sum that would overflow stays at the top instead of crashing.
    private static func add(_ a: Int64, _ b: Int64) -> Int64 {
        let (sum, over) = a.addingReportingOverflow(max(0, b))
        return over ? .max : sum
    }

    /// What one project, or all of them, takes on the source. Never exact, and said so.
    static func usageWords(_ bytes: Int64, on source: String) -> String {
        "Uses about \(text(max(0, bytes))) on \(source) (estimate, without dependencies and build output)"
    }

    func totalUsageWords(on source: String) -> String? {
        guard let sourceUsage else { return nil }
        return "On \(source) they use about \(Self.text(sourceUsage)) (estimate, without dependencies and build output"
            + (isUpperBound ? "; upper bound: some share one repo" : "") + ")."
    }

    static func text(_ bytes: Int64) -> String { ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file) }
}
