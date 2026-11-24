import Foundation

/// Server-Sent Events client for `GET /api/events`.
/// Reads the stream with `URLSession.bytes(for:)`, hands each `data:` line's JSON to the store (which decodes it as a
/// `ServerEvent` and records any failure with its keyPath), and reconnects
/// with exponential backoff (1 s doubling to 15 s) whenever the connection drops or can't be made.
/// It uses the client's connection: the bearer token on the request and, for a remote server, a session that pins the
/// listener's certificate. A 401 from a remote server stops it (`.unauthorized`): retrying a dead token never helps.
final class EventStream {
    enum Status: Equatable {
        case connecting
        case open
        /// Couldn't connect; the next try is in `retryIn` seconds.
        case offline(reason: String, retryIn: Double)
        /// A remote server refused the token (expired or revoked). The stream has stopped; pair again.
        case unauthorized
    }

    private let api: APIClient
    private var task: Task<Void, Never>?

    init(api: APIClient) { self.api = api }

    /// Starts the stream. `onPayload` (one `data:` line's JSON) and `onStatus` are called on the main actor.
    func start(onPayload: @escaping @MainActor (Data) -> Void, onStatus: @escaping @MainActor (Status) -> Void) {
        stop()
        let api = self.api
        task = Task.detached(priority: .userInitiated) {
            var backoff: Double = 1
            // A long-lived stream: no request timeout, and a session that doesn't cache.
            let config = URLSessionConfiguration.default
            config.timeoutIntervalForRequest = .infinity
            config.timeoutIntervalForResource = .infinity
            config.requestCachePolicy = .reloadIgnoringLocalCacheData
            let session = api.isRemote
                ? APIClient.makeSession(fingerprint: api.fingerprint, pinned: true, configuration: config)
                : URLSession(configuration: config)
            // The session holds its delegate strongly: release both when the stream ends (a switch, or the app quitting).
            defer { session.invalidateAndCancel() }

            retry: while !Task.isCancelled {
                await onStatus(.connecting)
                var req = api.request("GET", "events")
                req.timeoutInterval = .infinity
                req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                var reason = "Connection closed"
                do {
                    let (bytes, response) = try await session.bytes(for: req)
                    if let http = response as? HTTPURLResponse, http.statusCode != 200 {
                        if http.statusCode == 401 && api.isRemote {
                            await onStatus(.unauthorized)
                            break retry
                        }
                        throw APIClient.APIError.http(status: http.statusCode, body: "")
                    }
                    await onStatus(.open)
                    backoff = 1
                    for try await line in bytes.lines {
                        if Task.isCancelled { break }
                        guard line.hasPrefix("data:") else { continue }
                        let payload = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
                        guard let data = payload.data(using: .utf8) else { continue }
                        // Decoding happens in the store, so a malformed event never kills the stream.
                        await onPayload(data)
                    }
                } catch {
                    if Task.isCancelled { break }
                    reason = error.localizedDescription
                }
                if Task.isCancelled { break }
                await onStatus(.offline(reason: reason, retryIn: backoff))
                try? await Task.sleep(nanoseconds: UInt64(backoff * 1_000_000_000))
                backoff = min(backoff * 2, 15)
            }
        }
    }

    func stop() {
        task?.cancel()
        task = nil
    }
}
