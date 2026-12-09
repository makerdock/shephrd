import Foundation
import Observation

/// What a terminal needs from the server (`/api/terminals`); the app uses `APITerminalTransport`, tests a fake.
protocol TerminalTransport {
    func list(workspaceId: String?) async throws -> [TerminalInfo]
    func create(workspaceId: String?) async throws -> TerminalInfo
    func stream(id: String, since: Int) -> AsyncThrowingStream<TerminalEvent, Error>
    func run(id: String, command: String) async throws
    func interrupt(id: String) async throws
    func close(id: String) async throws
}

/// The real transport: the same client, token and pinning as every other call, so a wrong or missing token fails the
/// way it does everywhere (the server's own `{error}` text, a 401 on a remote server).
final class APITerminalTransport: TerminalTransport, @unchecked Sendable {
    private let api: APIClient
    init(api: APIClient) { self.api = api }

    func list(workspaceId: String?) async throws -> [TerminalInfo] {
        try await api.send([TerminalInfo].self, "GET", "terminals", query: workspaceId.map { [URLQueryItem(name: "workspaceId", value: $0)] } ?? [])
    }
    func create(workspaceId: String?) async throws -> TerminalInfo {
        try await api.send(TerminalInfo.self, "POST", "terminals", body: TerminalCreateRequest(cwd: nil, workspaceId: workspaceId))
    }
    func run(id: String, command: String) async throws { try await api.raw("POST", "terminals/\(id)/run", body: TerminalRunRequest(command: command)) }
    func interrupt(id: String) async throws { try await api.raw("POST", "terminals/\(id)/interrupt") }
    func close(id: String) async throws { try await api.raw("DELETE", "terminals/\(id)") }

    func stream(id: String, since: Int) -> AsyncThrowingStream<TerminalEvent, Error> {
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
                    var req = api.request("GET", "terminals/\(id)/stream", query: [URLQueryItem(name: "since", value: String(since))])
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
                        if let event = try? JSONDecoder().decode(TerminalEvent.self, from: data) { continuation.yield(event) }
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

/// One shell as a Terminal tab sees it: the scrollback, the folder, whether a command runs, and the command history.
///
/// A command runner over a persistent shell on the server (cwd and exports persist between commands), not a terminal
/// emulator. It is a Workspace tab (`AppStore.terminalOrder`): leaving the app keeps the shell on the server, and the tab
/// comes back from `GET /terminals?workspaceId=` and replays what the server kept.
/// History lives here, in memory, for this tab only: it is never written anywhere, and a command typed with a
/// leading space is not remembered (a shell's `ignorespace`), so a pasted secret can be kept out of it.
@MainActor
@Observable
final class TerminalSession {
    enum Phase: Equatable {
        case connecting
        case ready
        /// The shell is gone (it exited, was closed, or the server forgot it). A new one can be started.
        case closed(String)
        /// Couldn't reach or use the terminal at all (no token, refused, older server), with the reason to show.
        case failed(String)
    }

    /// How the scrollback changed, for the text view that draws it without re-laying-out everything per chunk.
    enum Change: Equatable { case append(String), reset(String) }

    static let maxChars = 600_000
    static let maxLine = 4000
    static let maxHistory = 500

    private(set) var phase: Phase = .connecting
    private(set) var cwd = ""
    private(set) var home = ""
    private(set) var running = false
    private(set) var lastExit: Int?
    /// Set while the stream is down and being retried.
    private(set) var reconnecting: String?
    /// The scrollback, for Copy output.
    private(set) var output = ""
    var input = ""
    private(set) var history: [String] = []

    @ObservationIgnored var onChange: ((Change) -> Void)?
    @ObservationIgnored private let transport: TerminalTransport
    /// The Workspace this is a tab of: its shell starts in that Workspace's root.
    @ObservationIgnored let workspaceId: String?
    @ObservationIgnored private var id: String?
    @ObservationIgnored private var lastSeq = 0
    @ObservationIgnored private var streamTask: Task<Void, Never>?
    /// The tab was closed (`end()`): a shell that is still being made is closed when it arrives.
    @ObservationIgnored private var ended = false
    @ObservationIgnored private var cursor: Int?
    @ObservationIgnored private var draft = ""
    @ObservationIgnored private var lineLength = 0
    @ObservationIgnored private var lineCut = false

    init(transport: TerminalTransport, workspaceId: String? = nil) {
        self.transport = transport
        self.workspaceId = workspaceId
    }

    /// The server's id of this shell, once attached.
    var shellId: String? { id }

    /// Fixture state for snapshots: no server.
    init(preview: Phase = .ready, cwd: String, home: String, output: String, running: Bool = false, input: String = "") {
        self.transport = NoTransport()
        self.workspaceId = nil
        self.phase = preview
        self.cwd = cwd
        self.home = home
        self.running = running
        self.input = input
        append(output)
    }

    // MARK: Opening

    /// What one `open` call does. A tab only ever talks to its own shell: `open()` with no arguments (the tab's page
    /// coming back on screen) reconnects to the shell this session already has and never looks for another one.
    enum OpenAction: Equatable {
        /// Take this shell (a tab found on the server).
        case attach(TerminalInfo)
        /// Listen to the shell this session already has again, from the last chunk it saw.
        case reconnect(String)
        /// Start a new shell in the Workspace's root.
        case create
        /// Nothing to do: the tab was closed, it is already listening, its shell is gone, or it has no shell yet
        /// (whoever made the tab opens it: `AppStore.openTerminal` / `loadTerminals`).
        case none
    }

    /// Which shell an `open` call goes to. `own`: the shell this session has; `streaming`: it is listening to it;
    /// `closed`: that shell is gone; `ended`: the tab was closed.
    static func openAction(own: String?, attaching shell: TerminalInfo?, startNew: Bool, streaming: Bool, closed: Bool, ended: Bool) -> OpenAction {
        if ended { return .none }
        if let shell { return own == shell.id && streaming ? .none : .attach(shell) }
        if startNew { return .create }
        guard let own, !streaming, !closed else { return .none }
        return .reconnect(own)
    }

    /// Attaches to `shell` (a tab found on the server) and replays what it kept. `startNew`: a new shell in the
    /// Workspace's root (the + menu). With neither (the tab's page is shown again): reconnects to this tab's own shell,
    /// and does nothing when it has none yet. It never picks another shell of the Workspace: that one is another tab's.
    func open(attaching shell: TerminalInfo? = nil, startNew: Bool = false) async {
        var closed = false
        if case .closed = phase { closed = true }
        switch Self.openAction(own: id, attaching: shell, startNew: startNew, streaming: streamTask != nil, closed: closed, ended: ended) {
        case .none:
            return
        case .attach(let shell):
            phase = .connecting
            attach(shell)
        case .reconnect(let own):
            // Still `ready` while the stream comes back: the scrollback stays, `reconnecting` says so if it can't.
            if phase != .ready { phase = .connecting }
            connect(own)
        case .create:
            phase = .connecting
            do {
                let info = try await transport.create(workspaceId: workspaceId)
                // The tab was closed while the shell was being made: end it, or it stays on the server with no tab.
                if ended { try? await transport.close(id: info.id); return }
                attach(info)
            } catch {
                if !ended { phase = .failed(Self.message(error)) }
            }
        }
    }

    /// "Try again" after a failure: the shell this tab has, else a new one (its first one never started).
    func retry() async {
        stop()
        await open(startNew: id == nil)
    }

    /// Closes this shell (its processes end) and starts a fresh one.
    func newShell() async {
        streamTask?.cancel()
        if let id { try? await transport.close(id: id) }
        id = nil
        clear()
        lastSeq = 0
        running = false
        lastExit = nil
        await open(startNew: true)
    }

    /// The tab was closed: ends the shell on the server.
    func end() async {
        ended = true
        stop()
        if let id { try? await transport.close(id: id) }
        id = nil
    }

    /// The tab went away from the screen: stop listening. The shell stays on the server, so coming back reconnects.
    func stop() {
        streamTask?.cancel()
        streamTask = nil
    }

    private func attach(_ info: TerminalInfo) {
        // Another shell: its chunks count from their own start, and the old shell's scrollback is not its history.
        if id != info.id {
            lastSeq = 0
            if !output.isEmpty { clear() }
        }
        id = info.id
        cwd = info.cwd
        home = info.home
        running = info.running
        lastExit = info.exit
        connect(info.id)
    }

    private func connect(_ id: String) {
        streamTask?.cancel()
        streamTask = Task { [weak self] in
            var backoff = 0.5
            while !Task.isCancelled {
                guard let self else { return }
                do {
                    for try await event in self.transport.stream(id: id, since: self.lastSeq) {
                        self.reconnecting = nil
                        backoff = 0.5
                        self.apply(event)
                    }
                    if case .closed = self.phase { return }
                    self.reconnecting = "The connection closed."
                } catch {
                    if Task.isCancelled { return }
                    if case APIClient.APIError.http(let status, _) = error {
                        if status == 404 || status == 410 { self.phase = .closed("This shell is gone. Start a new one."); return }
                        if status == 401 || status == 403 { self.phase = .failed(Self.message(error)); return }
                    }
                    self.reconnecting = Self.message(error)
                }
                try? await Task.sleep(for: .seconds(backoff))
                backoff = min(backoff * 2, 8)
            }
        }
    }

    func apply(_ event: TerminalEvent) {
        switch event {
        case .hello(let info, let truncated):
            cwd = info.cwd
            home = info.home
            running = info.running
            lastExit = info.exit
            if phase != .ready { phase = .ready }
            if truncated { append("[earlier output is no longer kept on the server]\n") }
        case .output(let seq, let text):
            guard seq > lastSeq else { return }
            lastSeq = seq
            append(text)
        case .state(let isRunning, let dir, let exit, _):
            running = isRunning
            cwd = dir
            if !isRunning { lastExit = exit }
        case .closed(let reason):
            running = false
            phase = .closed(reason.prefix(1).uppercased() + reason.dropFirst())
        }
    }

    // MARK: Running

    /// Return: run what is typed. `clear` is the app's own (it empties the scrollback, the shell never sees it).
    func submit() async {
        let command = input.trimmingCharacters(in: .newlines)
        guard !command.trimmingCharacters(in: .whitespaces).isEmpty, phase == .ready, !running, let id else { return }
        input = ""
        cursor = nil
        if command.trimmingCharacters(in: .whitespaces) == "clear" { clear(); return }
        remember(command)
        echo(command)
        running = true
        do {
            try await transport.run(id: id, command: command)
        } catch {
            running = false
            append("[\(Self.message(error))]\n")
        }
    }

    /// Ctrl-C: stops the running command; with nothing running it drops what is typed, like a shell.
    func interrupt() async {
        guard running, let id else {
            input = ""
            cursor = nil
            return
        }
        do { try await transport.interrupt(id: id) } catch { append("[\(Self.message(error))]\n") }
    }

    func clear() {
        output = ""
        lineLength = 0
        lineCut = false
        onChange?(.reset(""))
    }

    // MARK: History (memory only)

    private func remember(_ command: String) {
        guard !command.hasPrefix(" "), history.last != command else { return }
        history.append(command)
        if history.count > Self.maxHistory { history.removeFirst(history.count - Self.maxHistory) }
    }

    /// ↑
    func previousCommand() {
        guard !history.isEmpty else { return }
        if let c = cursor { cursor = max(0, c - 1) } else { draft = input; cursor = history.count - 1 }
        input = history[cursor!]
    }

    /// ↓
    func nextCommand() {
        guard let c = cursor else { return }
        if c + 1 < history.count { cursor = c + 1; input = history[c + 1] } else { cursor = nil; input = draft }
    }

    // MARK: Prompt and scrollback

    /// `~/work/shephrd`, or `…/a/b/c` for a deep path: what the prompt line shows.
    static func abbreviate(_ cwd: String, home: String, keep: Int = 3) -> String {
        var path = cwd
        if !home.isEmpty, cwd == home { return "~" }
        if !home.isEmpty, cwd.hasPrefix(home + "/") { path = "~" + cwd.dropFirst(home.count) }
        let parts = path.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        let shown = path.hasPrefix("~") ? Array(parts.dropFirst()) : parts
        guard shown.count > keep else { return path.isEmpty ? "/" : path }
        return "…/" + shown.suffix(keep).joined(separator: "/")
    }

    var prompt: String { Self.abbreviate(cwd, home: home) }

    private func echo(_ command: String) {
        if !output.isEmpty, !output.hasSuffix("\n") { append("\n") }
        append("\(prompt) $ \(command)\n")
    }

    /// Adds text, keeping every line within `maxLine` (a minified file is one line of megabytes) and the scrollback within `maxChars`.
    func append(_ text: String) {
        guard !text.isEmpty else { return }
        var out = ""
        for (i, part) in text.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
            if i > 0 { out += "\n"; lineLength = 0; lineCut = false }
            if lineCut { continue }
            let room = Self.maxLine - lineLength
            if part.count > room {
                out += part.prefix(room) + "… [line cut]"
                lineLength = Self.maxLine
                lineCut = true
            } else {
                out += part
                lineLength += part.count
            }
        }
        output += out
        if output.utf8.count > Self.maxChars {
            let drop = output.index(output.startIndex, offsetBy: max(0, output.count - Self.maxChars / 2))
            let cut = output[drop...].firstIndex(of: "\n").map { output.index(after: $0) } ?? drop
            output = "[earlier output dropped]\n" + output[cut...]
            onChange?(.reset(output))
        } else {
            onChange?(.append(out))
        }
    }

    static func message(_ error: Error) -> String {
        if let api = error as? APIClient.APIError, case .http(let status, let body) = api {
            if status == 401 { return "This server didn't accept the app's token. Pair this Mac with it again." }
            return APIClient.APIError.plainMessage(status: status, body: body)
        }
        return error.localizedDescription
    }
}

private struct NoTransport: TerminalTransport {
    func list(workspaceId: String?) async throws -> [TerminalInfo] { [] }
    func create(workspaceId: String?) async throws -> TerminalInfo { throw URLError(.cannotConnectToHost) }
    func stream(id: String, since: Int) -> AsyncThrowingStream<TerminalEvent, Error> { AsyncThrowingStream { $0.finish() } }
    func run(id: String, command: String) async throws {}
    func interrupt(id: String) async throws {}
    func close(id: String) async throws {}
}
