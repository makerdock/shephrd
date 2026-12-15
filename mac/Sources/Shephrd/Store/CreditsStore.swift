import Foundation
import Observation

// The sidebar footer's credit status: `GET /credits?range=` (docs/API.md "Credits and quota"), polled every minute while
// the sidebar is up and its server is online. A failing read keeps the last good one, so the chip never flickers to nothing.

extension APIClient {
    func credits(range: CreditRange, refresh: Bool = false) async throws -> CreditsResponse {
        try await send(CreditsResponse.self, "GET", "credits", query: Self.creditsQuery(range: range, refresh: refresh))
    }

    /// In `query`, never in the path: `request` percent-encodes a "?" there, which the server answers with a 404.
    static func creditsQuery(range: CreditRange, refresh: Bool) -> [URLQueryItem] {
        [URLQueryItem(name: "range", value: range.rawValue)] + (refresh ? [URLQueryItem(name: "refresh", value: "1")] : [])
    }
}

@MainActor @Observable
final class CreditsStore {
    private(set) var response: CreditsResponse?
    var range: CreditRange = .day { didSet { if range != oldValue { Task { await load() } } } }

    /// The server these readings are from (`AppStore.serverId`): another server's window never shows them.
    let serverId: String
    @ObservationIgnored private let source: @MainActor (CreditRange, Bool) async throws -> CreditsResponse
    static let interval: Duration = .seconds(60)

    init(serverId: String, source: @escaping @MainActor (CreditRange, Bool) async throws -> CreditsResponse) {
        self.serverId = serverId
        self.source = source
    }

    func load(refresh: Bool = false) async {
        let asked = range
        // An answer for the range switched away from meanwhile is dropped.
        if let r = try? await source(asked, refresh), asked == range { response = r }
    }

    /// Reads now, then every `interval`, until the calling task is cancelled.
    func poll() async {
        while !Task.isCancelled {
            await load()
            try? await Task.sleep(for: CreditsStore.interval)
        }
    }
}
