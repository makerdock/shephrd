import Foundation
import Observation

/// One reminder's or routine's run log as a list view reads it, **shared with the iPhone app** (Foundation + Observation
/// only; `mobile/project.yml` compiles it). `fetch(before)` is `GET …/scheduler/:kind/:itemId/runs` (nil = the newest page).
/// `reload()` re-reads the newest page and keeps any older pages already loaded, so a run that finishes while the list is
/// open updates in place without collapsing it.
@MainActor @Observable
final class SchedulerLogModel {
    typealias Fetch = @MainActor (_ before: Int?) async throws -> SchedulerRunPage

    enum Phase: Equatable { case loading, loaded, failed(String) }

    private(set) var runs: [SchedulerRun] = []
    /// The next page's cursor; nil when every kept run is loaded.
    private(set) var nextBefore: Int?
    private(set) var phase: Phase = .loading
    private(set) var loadingMore = false
    /// Why the last "older runs" page failed; the loaded rows stay.
    private(set) var moreError: String?
    @ObservationIgnored private let fetch: Fetch

    init(fetch: @escaping Fetch) { self.fetch = fetch }

    /// A fixed list, for off-screen renders and previews.
    init(runs: [SchedulerRun], nextBefore: Int? = nil, phase: Phase = .loaded) {
        self.runs = runs
        self.nextBefore = nextBefore
        self.phase = phase
        self.fetch = { _ in SchedulerRunPage(runs: [], nextBefore: nil) }
    }

    func reload() async {
        do {
            let page = try await fetch(nil)
            if let tail = page.runs.last, let oldest = runs.last, oldest.id < tail.id {
                runs = page.runs + runs.filter { $0.id < tail.id }
            } else {
                runs = page.runs
                nextBefore = page.nextBefore
            }
            phase = .loaded
        } catch {
            // Keep what is already on screen when a refresh fails; only a first load shows the error.
            if runs.isEmpty { phase = .failed(error.localizedDescription) }
        }
    }

    func loadMore() async {
        guard let before = nextBefore, !loadingMore else { return }
        loadingMore = true
        moreError = nil
        defer { loadingMore = false }
        do {
            let page = try await fetch(before)
            let known = Set(runs.map(\.id))
            runs += page.runs.filter { !known.contains($0.id) }
            nextBefore = page.nextBefore
        } catch {
            moreError = error.localizedDescription
        }
    }

    func retry() async {
        phase = .loading
        await reload()
    }
}
