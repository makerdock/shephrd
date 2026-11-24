import Foundation

/// The socket under a `RealtimeCall`. A protocol so tests and UI previews can inject `FakeRealtimeTransport`.
///
/// Callbacks may arrive on any thread, one at a time and in order; `RealtimeCall` hops them to the main actor.
protocol RealtimeTransport: AnyObject {
    /// Opens the socket with `Authorization: Bearer <bearer>`. `onMessage` gets each text frame;
    /// `onClose` fires once when the socket closes on its own (nil reason when it closed cleanly), never after `close()`.
    func connect(url: URL, bearer: String, onMessage: @escaping (String) -> Void, onClose: @escaping (String?) -> Void)
    func send(_ text: String)
    func close()
}

/// The real socket: `URLSessionWebSocketTask`. Never logs or surfaces the bearer token; close reasons
/// are generic words, not the error's text (which can echo the request).
final class URLSessionRealtimeTransport: RealtimeTransport {
    private let session: URLSession
    private var task: URLSessionWebSocketTask?
    private var receiveLoop: Task<Void, Never>?
    private let lock = NSLock()
    private var closedByUs = false

    init(session: URLSession = URLSession(configuration: .default)) {
        self.session = session
    }

    func connect(url: URL, bearer: String, onMessage: @escaping (String) -> Void, onClose: @escaping (String?) -> Void) {
        var request = URLRequest(url: url)
        request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        let task = session.webSocketTask(with: request)
        // Audio deltas are large; the default 1 MB cap is plenty, but raise it so a long burst never closes the socket.
        task.maximumMessageSize = 16 * 1024 * 1024
        lock.withLock { self.task = task; closedByUs = false }
        task.resume()
        receiveLoop = Task.detached { [weak self] in
            while true {
                do {
                    let message = try await task.receive()
                    switch message {
                    case .string(let text): onMessage(text)
                    case .data(let data): if let text = String(data: data, encoding: .utf8) { onMessage(text) }
                    @unknown default: break
                    }
                } catch {
                    guard let self, !self.lock.withLock({ self.closedByUs }) else { return }
                    let code = task.closeCode
                    onClose(code == .normalClosure ? nil : "The call's connection dropped.")
                    return
                }
            }
        }
    }

    func send(_ text: String) {
        guard let task = lock.withLock({ self.task }) else { return }
        task.send(.string(text)) { _ in
            // A failed send surfaces as a receive error, which closes the call; nothing to do here.
        }
    }

    func close() {
        let task: URLSessionWebSocketTask? = lock.withLock {
            closedByUs = true
            defer { self.task = nil }
            return self.task
        }
        task?.cancel(with: .normalClosure, reason: nil)
        receiveLoop?.cancel()
        receiveLoop = nil
    }
}
