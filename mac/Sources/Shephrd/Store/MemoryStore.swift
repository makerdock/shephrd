import Foundation
import Observation

// Settings → Memory (docs/API.md "Memory list"): what Shephrd learned, read a page at a time and deleted for good. A server
// from before the route answers 404, which the page says in words.

/// What the page is showing: one Workspace, the global memories or all of them, one kind or all, and the search words.
struct MemoryFilter: Hashable, Sendable {
    enum Scope: Hashable, Sendable { case all, global, workspace(String) }
    var scope: Scope = .all
    var kind: MemoryKind?
    var query = ""

    /// Something narrows the list.
    var narrows: Bool { scope != .all || kind != nil || !trimmedQuery.isEmpty }
    var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// `GET /memory`'s query. An empty `workspaceId` is the global memories; left out, every Workspace. `stale=1`: old,
    /// unused memories are listed too, since recall still finds them.
    func queryItems(before: String?, limit: Int = 50) -> [URLQueryItem] {
        var items = [URLQueryItem(name: "limit", value: String(limit)), URLQueryItem(name: "stale", value: "1")]
        switch scope {
        case .all: break
        case .global: items.append(URLQueryItem(name: "workspaceId", value: ""))
        case .workspace(let id): items.append(URLQueryItem(name: "workspaceId", value: id))
        }
        if let kind { items.append(URLQueryItem(name: "kind", value: kind.rawValue)) }
        if !trimmedQuery.isEmpty { items.append(URLQueryItem(name: "q", value: trimmedQuery)) }
        if let before { items.append(URLQueryItem(name: "before", value: before)) }
        return items
    }
}

extension APIClient {
    /// `GET /memory`: one page, newest first.
    func memories(_ filter: MemoryFilter, before: String?) async throws -> MemoryPage {
        try await send(MemoryPage.self, "GET", "memory", query: filter.queryItems(before: before))
    }

    /// `DELETE /memory/:id`: forgets it for good. The chat or card it came from stays.
    func deleteMemory(id: Int) async throws -> MemoryDeleteResult {
        try await send(MemoryDeleteResult.self, "DELETE", "memory/\(id)")
    }
}

/// The Memory page's list: one filter's pages, and the deletes.
@MainActor @Observable
final class MemoryListModel {
    typealias Fetch = @MainActor (_ filter: MemoryFilter, _ before: String?) async throws -> MemoryPage
    typealias Remove = @MainActor (_ id: Int) async throws -> MemoryDeleteResult

    /// `unsupported`: the server is from before the route (404).
    enum Phase: Equatable { case loading, loaded, unsupported, failed(String) }

    private(set) var entries: [MemoryEntry] = []
    private(set) var total = 0
    private(set) var nextBefore: String?
    private(set) var phase: Phase = .loading
    private(set) var loadingMore = false
    /// Ids with a delete in flight, so a button can't fire twice.
    private(set) var deleting: Set<Int> = []
    /// The last delete's or next page's failure; the loaded rows stay.
    private(set) var actionError: String?

    @ObservationIgnored private var fetch: Fetch?
    @ObservationIgnored private var remove: Remove?
    @ObservationIgnored private var serverId: String?
    @ObservationIgnored private var filter = MemoryFilter()
    /// Counts reloads: an answer to an older question is dropped.
    @ObservationIgnored private var generation = 0

    init() {}

    /// A fixed list, for off-screen renders.
    init(page: MemoryPage?, phase: Phase = .loaded) {
        entries = page?.entries ?? []
        total = page?.total ?? 0
        nextBefore = page?.nextBefore
        self.phase = phase
    }

    /// Which server the list reads from. Ids mean nothing on another server, so a switch drops every row with the old calls.
    func connect(serverId: String, fetch: @escaping Fetch, remove: @escaping Remove) {
        if self.serverId != serverId {
            generation += 1
            entries = []
            total = 0
            nextBefore = nil
            deleting = []
            actionError = nil
            phase = .loading
        }
        self.serverId = serverId
        self.fetch = fetch
        self.remove = remove
    }

    /// The first page of `filter`. The rows on screen stay until it arrives.
    func load(_ filter: MemoryFilter) async {
        guard let fetch else { return }
        self.filter = filter
        generation += 1
        let mine = generation
        loadingMore = false
        do {
            let page = try await fetch(filter, nil)
            guard mine == generation else { return }
            entries = page.entries
            total = page.total
            nextBefore = page.nextBefore
            actionError = nil
            phase = .loaded
        } catch {
            // Cancelled: the filter changed while it ran, and the next load is on its way.
            guard mine == generation, !Self.isCancelled(error) else { return }
            entries = []
            total = 0
            nextBefore = nil
            phase = Self.status(error) == 404 ? .unsupported : .failed(error.localizedDescription)
        }
    }

    func retry() async {
        phase = .loading
        await load(filter)
    }

    func loadMore() async {
        guard let fetch, let before = nextBefore, !loadingMore else { return }
        let mine = generation
        loadingMore = true
        do {
            let page = try await fetch(filter, before)
            guard mine == generation else { return }
            let known = Set(entries.map(\.id))
            entries += page.entries.filter { !known.contains($0.id) }
            total = page.total
            nextBefore = page.nextBefore
            actionError = nil
        } catch {
            guard mine == generation else { return }
            if !Self.isCancelled(error) { actionError = error.localizedDescription }
        }
        loadingMore = false
    }

    func delete(_ entry: MemoryEntry) async {
        guard let remove, !deleting.contains(entry.id) else { return }
        let server = serverId
        deleting.insert(entry.id)
        do {
            let answer = try await remove(entry.id)
            let gone = Set(answer.removed + [entry.id])
            guard server == serverId else { return }
            deleting.remove(entry.id)
            let before = entries.count
            entries.removeAll { gone.contains($0.id) }
            total = max(0, total - (before - entries.count))
            actionError = nil
            if entries.isEmpty && nextBefore != nil { await loadMore() }
        } catch {
            guard server == serverId else { return }
            deleting.remove(entry.id)
            if Self.isCancelled(error) { return }
            let code = Self.status(error)
            // Deleted elsewhere (404) or merged into a newer one since (409): the list is out of date.
            if code == 404 || code == 409 { await load(filter) }
            if code != 404 { actionError = error.localizedDescription }
        }
    }

    private static func status(_ error: Error) -> Int? {
        if case APIClient.APIError.http(let status, _) = error { return status }
        return nil
    }

    private static func isCancelled(_ error: Error) -> Bool {
        error is CancellationError || (error as? URLError)?.code == .cancelled
    }
}
