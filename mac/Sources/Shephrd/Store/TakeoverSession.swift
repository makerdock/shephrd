import Foundation
import Observation

/// What a takeover needs from the server (`/api/agents/:paneId/takeover*`); the app uses `APITakeoverTransport`, tests a fake.
protocol TakeoverTransport: Sendable {
    func stream(paneId: String, clientId: String) -> AsyncThrowingStream<TakeoverEvent, Error>
    func claim(paneId: String, clientId: String, force: Bool) async throws -> TakeoverClaim
    func input(paneId: String, lease: String, data: Data) async throws
    func release(paneId: String, lease: String) async throws
}

/// The real transport: the same client, token and pinning as every other call.
final class APITakeoverTransport: TakeoverTransport, @unchecked Sendable {
    private let api: APIClient
    init(api: APIClient) { self.api = api }

    func claim(paneId: String, clientId: String, force: Bool) async throws -> TakeoverClaim {
        try await api.send(TakeoverClaim.self, "POST", "agents/\(paneId)/takeover", body: TakeoverClaimRequest(clientId: clientId, force: force))
    }
    func input(paneId: String, lease: String, data: Data) async throws {
        try await api.raw("POST", "agents/\(paneId)/takeover/input", body: TakeoverInputRequest(lease: lease, data: data.base64EncodedString()))
    }
    func release(paneId: String, lease: String) async throws {
        try await api.raw("POST", "agents/\(paneId)/takeover/release", body: TakeoverReleaseRequest(lease: lease))
    }

    func stream(paneId: String, clientId: String) -> AsyncThrowingStream<TakeoverEvent, Error> {
        let api = self.api
        return AsyncThrowingStream { continuation in
            let task = Task.detached {
                let config = URLSessionConfiguration.default
                config.timeoutIntervalForRequest = .infinity
                config.timeoutIntervalForResource = .infinity
                config.requestCachePolicy = .reloadIgnoringLocalCacheData
                let session = api.isRemote ? APIClient.makeSession(fingerprint: api.fingerprint, pinned: true, configuration: config) : URLSession(configuration: config)
                defer { session.invalidateAndCancel() }
                do {
                    var req = api.request("GET", "agents/\(paneId)/takeover/stream", query: [URLQueryItem(name: "client", value: clientId)])
                    req.timeoutInterval = .infinity
                    req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    let (bytes, response) = try await session.bytes(for: req)
                    if let http = response as? HTTPURLResponse, http.statusCode != 200 {
                        var body = ""
                        for try await line in bytes.lines { body += line; if body.count > 1000 { break } }
                        throw APIClient.APIError.http(status: http.statusCode, body: body)
                    }
                    for try await line in bytes.lines {
                        guard line.hasPrefix("data:"), let data = line.dropFirst(5).trimmingCharacters(in: .whitespaces).data(using: .utf8) else { continue }
                        if let event = try? JSONDecoder().decode(TakeoverEvent.self, from: data) { continuation.yield(event) }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

/// One Session's real terminal as this window sees it: the screen the server streams, and, while this window holds the
/// writer lease, the keys it sends back. Looking and typing are separate: the stream needs no lease; `take()` claims the
/// one lease (a 409 means another window has it, `take(force: true)` takes it over), `release()` gives it back. Input is
/// bytes, sent in order, nothing interpreted (`TerminalKeys` encodes a key press; this only carries it).
@MainActor
@Observable
final class TakeoverSession {
    enum Phase: Equatable {
        case connecting
        case live
        /// The terminal can't be read any more (box paused, pane gone). The reason is the server's.
        case closed(String)
        /// Couldn't open it at all (no token, refused, older server).
        case failed(String)
    }

    let paneId: String
    let clientId: String
    private(set) var phase: Phase = .connecting
    /// `local` (a herdr pane) or `cloud` (tmux in the box).
    private(set) var runner = ""
    private(set) var cols = 0
    private(set) var rowCount = 0
    private(set) var cursor = TakeoverCursor(x: 0, y: 0, visible: false)
    private(set) var rows: [[AnsiRun]] = []
    private(set) var writer = TakeoverWriter(holder: nil, since: nil)
    /// The secret that comes with every input; nil when this window isn't in control.
    private(set) var lease: String?
    /// A line about what just happened (lost control, refused), shown quietly until the next action.
    private(set) var notice: String?
    private(set) var reconnecting = false
    private(set) var claiming = false
    /// Bumped on every frame, so a view can follow the screen without comparing rows.
    private(set) var frame = 0

    var controlling: Bool { lease != nil && writer.holder == clientId }
    var heldElsewhere: Bool { writer.holder != nil && writer.holder != clientId }

    @ObservationIgnored private let transport: TakeoverTransport
    @ObservationIgnored private var streamTask: Task<Void, Never>?
    @ObservationIgnored private var outbox = Data()
    @ObservationIgnored private var flushing = false
    @ObservationIgnored private var isPreview = false

    static let maxChunk = 32 * 1024

    init(paneId: String, transport: TakeoverTransport, clientId: String = UUID().uuidString) {
        self.paneId = paneId
        self.transport = transport
        self.clientId = clientId
    }

    /// Fixture state for snapshots: no server.
    init(preview paneId: String, phase: Phase = .live, runner: String = "cloud", lines: [String], cols: Int, cursor: TakeoverCursor, controlling: Bool,
         heldBy: String? = nil, notice: String? = nil) {
        self.paneId = paneId
        self.transport = NoTakeoverTransport()
        self.clientId = "me"
        self.isPreview = true
        self.phase = phase
        self.runner = runner
        self.notice = notice
        applyScreen(cols: cols, rows: lines.count, cursor: cursor, lines: lines)
        if controlling { lease = "lease"; writer = TakeoverWriter(holder: "me", since: Date().timeIntervalSince1970 * 1000 - 95_000) }
        else if let heldBy { writer = TakeoverWriter(holder: heldBy, since: Date().timeIntervalSince1970 * 1000 - 300_000) }
    }

    // MARK: Watching

    /// Opens the stream (and keeps it open, reconnecting with a short backoff) until `stop()`.
    func start() {
        guard streamTask == nil, !isPreview else { return }
        streamTask = Task { [weak self] in
            var delay = 0.5
            while !Task.isCancelled {
                guard let self else { return }
                var sawFrame = false
                do {
                    for try await event in self.transport.stream(paneId: self.paneId, clientId: self.clientId) {
                        sawFrame = true
                        self.reconnecting = false
                        self.apply(event)
                        if case .closed = self.phase { return }
                    }
                } catch let APIClient.APIError.http(status, body) where [401, 403, 404, 409].contains(status) {
                    self.phase = .failed(Self.reason(status: status, body: body))
                    return
                } catch {
                    if Task.isCancelled { return }
                }
                if Task.isCancelled { return }
                // The stream dropped: the server forgets a lease with its last viewer, so control is gone too.
                if self.lease != nil { self.lease = nil; self.notice = "The connection dropped, so control was released. Take over again to keep typing." }
                self.reconnecting = true
                delay = sawFrame ? 0.5 : min(delay * 2, 8)
                try? await Task.sleep(for: .seconds(delay))
            }
        }
    }

    /// Leaves: gives the lease back and closes the stream.
    func stop() {
        streamTask?.cancel()
        streamTask = nil
        outbox.removeAll()
        if let lease { let id = paneId; let t = transport; Task { try? await t.release(paneId: id, lease: lease) } }
        lease = nil
    }

    func apply(_ event: TakeoverEvent) {
        switch event {
        case let .hello(runner, writer):
            self.runner = runner
            self.writer = writer
            if writer.holder != clientId { lease = nil }
            if phase == .connecting { phase = .live }
        case let .screen(_, cols, rows, cursor, lines):
            if phase == .connecting { phase = .live }
            applyScreen(cols: cols, rows: rows, cursor: cursor, lines: lines)
        case let .writer(writer, reason):
            let wasMine = controlling
            self.writer = writer
            if writer.holder != clientId {
                lease = nil
                if wasMine { notice = reason == "forced" ? "Another window took control." : reason == "expired" ? "Control was released after a while with no typing." : nil }
            }
        case let .closed(reason):
            lease = nil
            phase = .closed(reason)
        }
    }

    private func applyScreen(cols: Int, rows: Int, cursor: TakeoverCursor, lines: [String]) {
        self.cols = cols
        self.rowCount = rows
        self.cursor = cursor
        self.rows = lines.map(AnsiLine.runs)
        frame &+= 1
    }

    // MARK: Driving

    /// Takes the writer lease. `force` takes it from another window.
    func take(force: Bool = false) async {
        guard !claiming, !controlling else { return }
        claiming = true
        notice = nil
        defer { claiming = false }
        do {
            let claim = try await transport.claim(paneId: paneId, clientId: clientId, force: force)
            lease = claim.lease
            writer = claim.writer
        } catch let APIClient.APIError.http(status, body) {
            notice = status == 409 ? "Another window is in control." : Self.reason(status: status, body: body)
        } catch {
            notice = "Couldn't take over: \(error.localizedDescription)"
        }
    }

    /// Gives control back; the terminal stays on screen, watched.
    func release() async {
        guard let held = lease else { return }
        lease = nil
        outbox.removeAll()
        writer = TakeoverWriter(holder: nil, since: nil)
        try? await transport.release(paneId: paneId, lease: held)
    }

    /// Bytes to the terminal, exactly as given and in order. Ignored while this window isn't in control.
    func send(_ bytes: [UInt8]) {
        guard controlling, !bytes.isEmpty else { return }
        outbox.append(contentsOf: bytes)
        guard !flushing else { return }
        flushing = true
        Task { await flush() }
    }

    private func flush() async {
        defer { flushing = false }
        while !outbox.isEmpty, let held = lease {
            let chunk = outbox.prefix(Self.maxChunk)
            outbox.removeFirst(chunk.count)
            do {
                try await transport.input(paneId: paneId, lease: held, data: Data(chunk))
            } catch let APIClient.APIError.http(status, body) {
                outbox.removeAll()
                if status == 403 || status == 409 { lease = nil; notice = "You are no longer in control." } else { notice = Self.reason(status: status, body: body) }
            } catch {
                outbox.removeAll()
                notice = "Typing failed: \(error.localizedDescription)"
            }
        }
    }

    static func reason(status: Int, body: String) -> String {
        if let data = body.data(using: .utf8), let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let e = obj["error"] as? String { return e }
        switch status {
        case 401: return "This server didn't accept the app's token. Pair this Mac with it again."
        case 403: return "The server refused this request."
        case 404: return "This server has no terminal take-over (it may be older than the app)."
        default: return "The server answered \(status)."
        }
    }
}

private struct NoTakeoverTransport: TakeoverTransport {
    func stream(paneId: String, clientId: String) -> AsyncThrowingStream<TakeoverEvent, Error> { AsyncThrowingStream { $0.finish() } }
    func claim(paneId: String, clientId: String, force: Bool) async throws -> TakeoverClaim { throw URLError(.cancelled) }
    func input(paneId: String, lease: String, data: Data) async throws {}
    func release(paneId: String, lease: String) async throws {}
}
