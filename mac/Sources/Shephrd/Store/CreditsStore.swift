import Foundation
import Observation

// The bottom-right status's data: `GET /credits?range=` (docs/API.md "Credits and quota"), polled every minute while the
// window is up. A failing read keeps the last good one, so the chip never flickers to nothing.

extension APIClient {
    func credits(range: CreditRange, refresh: Bool = false) async throws -> CreditsResponse {
        try await send(CreditsResponse.self, "GET", "credits?range=\(range.rawValue)" + (refresh ? "&refresh=1" : ""))
    }
}

@MainActor @Observable
final class CreditsStore {
    private(set) var response: CreditsResponse?
    var range: CreditRange = .day { didSet { if range != oldValue { Task { await load() } } } }

    @ObservationIgnored private let source: (CreditRange, Bool) async throws -> CreditsResponse
    @ObservationIgnored private var loop: Task<Void, Never>?
    static let interval: Duration = .seconds(60)

    init(source: @escaping (CreditRange, Bool) async throws -> CreditsResponse) {
        self.source = source
    }

    func load(refresh: Bool = false) async {
        if let r = try? await source(range, refresh) { response = r }
    }

    func start() {
        guard loop == nil else { return }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                await self?.load()
                try? await Task.sleep(for: CreditsStore.interval)
            }
        }
    }

    func stop() {
        loop?.cancel()
        loop = nil
    }
}
