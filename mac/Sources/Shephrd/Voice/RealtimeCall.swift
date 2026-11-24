import Combine
import Foundation

// The shared realtime call engine (OpenAI Realtime over a WebSocket), compiled into the Mac app and the iPhone app.
// Platform-neutral: Foundation + AVFoundation only (AVAudioSession lives behind `#if os(iOS)` in RealtimeAudio.swift),
// and no app types: the UIs map `CallSession` (Wire.swift) into `RealtimeCallConfig` and the outcomes back.

/// What a call needs to connect. `clientSecret` is the short-lived `ek_…` the server minted for this call; it is
/// never logged, shown, or put in an error.
struct RealtimeCallConfig {
    let url: URL
    let clientSecret: String
    /// Hard cap; the call ends itself at this length (`CallSession.maxDurationSec`).
    let maxDuration: TimeInterval
}

/// What a tool run hands back: `output` goes to the model as `function_call_output`; `actionLabel`, when set,
/// lands on the rail as a `RealtimeActionItem`.
struct RealtimeToolOutcome {
    let output: String
    let actionLabel: String?
    let ok: Bool
}

/// One finished transcript line.
struct RealtimeLine: Identifiable, Equatable {
    let id: UUID
    let who: Who
    var text: String
    let at: Date
    enum Who { case user, agent }
}

/// A tool action taken on the call, for the rail ("On this call"). `id` is the function call's `call_id`.
struct RealtimeActionItem: Identifiable, Equatable {
    let id: String
    let label: String
    let ok: Bool
    let at: Date
}

/// One live call. Drive it with `start()`, `setMuted`, `sendText`, `end()`; render `phase`, `transcript`,
/// `liveUserText`, `liveAgentText`, `actions` and `elapsed`.
///
/// Hold (`hold()` / `resume()`, #115): a phone call, Siri or an alarm takes the audio. The mic and the playback stop
/// and nothing is sent, so the session sits idle (the server's VAD hears silence); the socket stays open and the timer
/// and the cap keep counting. `replaceAudio` swaps in a fresh audio engine (the media services were reset).
///
/// Reconnect (#115): with a `reconnectHandler` set, a socket that drops after the session was up doesn't end the call.
/// `isReconnecting` turns on, the handler mints a new config (the apps: `POST /api/calls/:id/resume`, a new secret
/// seeded with the transcript), and the engine reopens the transport with it, keeping its transcript and actions. One
/// try, then one retry after `reconnectBackoff`; an attempt that doesn't come up within `reconnectTimeout` counts as
/// failed. Both failed → the call fails with a plain line. Without a handler (the Mac), a drop fails the call as before.
///
/// Orb mapping for the UIs: connecting → `connecting`, listening/userSpeaking → `listening`, agentSpeaking →
/// `composing`, thinking/runningTool → `searching`, muted → `breathing`.
@MainActor
final class RealtimeCall: ObservableObject {
    enum Phase: Equatable {
        case idle, connecting, listening, userSpeaking, thinking, agentSpeaking
        case runningTool(String)
        case ended
        case failed(String)
    }

    /// Why the call ended; `rawValue` is `CallEndRequest.reason`.
    enum EndReason: String { case user, timeout, error }

    @Published private(set) var phase: Phase = .idle
    @Published private(set) var isMuted = false
    /// Finished lines, oldest first.
    @Published private(set) var transcript: [RealtimeLine] = []
    /// The "You, speaking" card while the user talks.
    @Published private(set) var liveUserText = ""
    /// The agent's current sentence.
    @Published private(set) var liveAgentText = ""
    /// Tool actions taken, for the rail.
    @Published private(set) var actions: [RealtimeActionItem] = []
    @Published private(set) var elapsed: TimeInterval = 0
    /// On hold (`hold()`): no mic, no playback, nothing sent; the session and the timer go on.
    @Published private(set) var isHeld = false
    /// The socket dropped and the call is reconnecting (`reconnectHandler`); `phase` is `.connecting` meanwhile.
    @Published private(set) var isReconnecting = false

    /// Runs a tool the model called (`POST /api/calls/:id/tool` in the apps). Nil → the model hears the tool is unavailable.
    var toolHandler: ((_ name: String, _ argumentsJSON: String, _ callId: String) async -> RealtimeToolOutcome)?
    var onEnded: ((_ reason: EndReason) -> Void)?
    /// The session is up (`session.created`): the call is connected. CallKit's `reportOutgoingCall(connectedAt:)`.
    var onSessionStarted: (() -> Void)?
    /// Mints the config for a new session of this call after the socket dropped (a fresh secret; the apps send the
    /// transcript so far). Nil from it = this attempt failed. Nil handler = a drop fails the call.
    var reconnectHandler: (() async -> RealtimeCallConfig?)?
    /// A reconnected session is up (not `onSessionStarted`: the call was already connected).
    var onReconnected: (() -> Void)?
    /// The wait before the one retry.
    var reconnectBackoff: TimeInterval = 2
    /// How long an attempt may take to bring the session up before it counts as failed.
    var reconnectTimeout: TimeInterval = 15
    /// One try plus one retry.
    static let maxReconnectAttempts = 2
    /// What the call says when it couldn't reconnect.
    static let reconnectFailedMessage = "The call dropped and couldn't reconnect. Call again when you're back online."

    /// Who turns the audio on. `.immediate` (the default): the audio starts when the session is up. `.external`
    /// (CallKit): it starts only once both the session is up and `audioSessionActivated()` was called. Set before `start()`.
    var audioActivation: RealtimeAudioActivation = .immediate

    /// The current session's config; a reconnect replaces it with the freshly minted one.
    private(set) var config: RealtimeCallConfig
    private let transport: RealtimeTransport
    /// Replaced by `replaceAudio` (a media-services reset).
    private var audio: RealtimeAudio
    private let clock: () -> Date

    private var startedAt: Date?
    private var timer: Timer?
    /// Bumped on every start/end so callbacks from an old connection are dropped.
    private var connection = 0
    private var micStarted = false
    /// The session came up at least once: from then on a dropped socket reconnects (with a handler).
    private var hasConnected = false
    private var reconnectAttempt = 0
    private var reconnectTask: Task<Void, Never>?
    /// `.external` only: the system activated the audio session (CallKit's `didActivate`) and hasn't taken it back.
    private(set) var audioSessionActive = false
    /// The scripted events of `RealtimeCall.demo()`; cancelled when the call ends.
    var demoScript: Task<Void, Never>?

    // Response bookkeeping.
    private var responseActive = false
    /// The agent audio item playing now (for `conversation.item.truncate`).
    private var audioItemId: String?
    /// Agent items whose transcript line is already in `transcript` (cut short by a barge-in).
    private var committedAgentItems: Set<String> = []
    /// The item `liveAgentText` belongs to.
    private var liveAgentItemId: String?
    private var runningTools: [String: String] = [:]   // call_id → name
    /// Tool outputs were sent; a `response.create` is owed once the model's current response is done.
    private var owesResponse = false

    init(config: RealtimeCallConfig,
         transport: RealtimeTransport = URLSessionRealtimeTransport(),
         audio: RealtimeAudio = EngineRealtimeAudio(),
         clock: @escaping () -> Date = Date.init) {
        self.config = config
        self.transport = transport
        self.audio = audio
        self.clock = clock
    }

    // MARK: Controls

    func start() {
        guard phase == .idle else { return }
        phase = .connecting
        startedAt = clock()
        elapsed = 0
        audio.onPlaybackIdle = { [weak self] in self?.playbackIdle() }
        openTransport()
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
            Self.onMain { self?.tick() }
        }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    /// Opens the socket for `config` as a new connection (callbacks from older ones are dropped).
    private func openTransport() {
        connection += 1
        let conn = connection
        transport.connect(
            url: config.url,
            bearer: config.clientSecret,
            onMessage: { [weak self] text in
                Self.onMain { self?.receive(text, connection: conn) }
            },
            onClose: { [weak self] reason in
                Self.onMain { self?.transportClosed(reason, connection: conn) }
            })
    }

    /// Muted: the mic's audio is dropped (the socket stays open) and any half-heard input is cleared.
    func setMuted(_ muted: Bool) {
        guard muted != isMuted else { return }
        isMuted = muted
        if muted, isLive {
            liveUserText = ""
            send(RealtimeEvents.clearInput())
            if phase == .userSpeaking { phase = .listening }
        }
    }

    /// A typed user turn (the keyboard button). Interrupts the agent if it is talking.
    func sendText(_ text: String) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, isLive else { return }
        interruptAgent()
        if responseActive { send(RealtimeEvents.responseCancel()); responseActive = false }
        transcript.append(RealtimeLine(id: UUID(), who: .user, text: text, at: clock()))
        send(RealtimeEvents.userText(text))
        send(RealtimeEvents.responseCreate())
        responseActive = true
        if runningTools.isEmpty { phase = .thinking }
    }

    func end() { finish(.user) }

    // MARK: Hold

    /// Puts the call on hold (CallKit's hold, an audio interruption): stops the mic and the playback, and sends
    /// nothing, so the session sits idle. The socket stays open; the timer and the cap keep counting. Idempotent.
    func hold() {
        guard phase != .idle, !isOver, !isHeld else { return }
        isHeld = true
        // Drop the agent's queued audio (the user can't hear it now). Its transcript still lands as its line.
        if audio.isPlaying || audioItemId != nil { _ = audio.stopPlayback() }
        audioItemId = nil
        if micStarted {
            audio.stop()
            micStarted = false
        }
        liveUserText = ""
        if runningTools.isEmpty, phase == .userSpeaking || phase == .agentSpeaking { phase = .listening }
    }

    /// Takes the call off hold: the audio starts again (with `.external` activation, once the system activates the
    /// session: CallKit's `didActivate` after an un-hold). False when the audio couldn't start: the call stays held
    /// (the screen offers "tap to resume").
    @discardableResult
    func resume() -> Bool {
        guard isHeld, !isOver else { return false }
        isHeld = false
        guard isLive else { return true }   // still connecting: the audio starts when the session is up
        do {
            try startAudio()
            return true
        } catch {
            isHeld = true
            return false
        }
    }

    /// Swaps in a fresh audio engine (the media services were reset, so the old one is dead) and starts it unless
    /// the call is held. The transcript, the socket and the timer are untouched.
    func replaceAudio(_ newAudio: RealtimeAudio) {
        guard !isOver else { return }
        audio.onPlaybackIdle = nil
        audio.stop()
        micStarted = false
        audioItemId = nil
        audio = newAudio
        audio.onPlaybackIdle = { [weak self] in self?.playbackIdle() }
        if phase == .agentSpeaking, !responseActive, runningTools.isEmpty { phase = .listening }
        if isLive { startMic() }
    }

    // MARK: Timer

    /// Updates `elapsed`; ends the call at `config.maxDuration`. The 1 s timer calls it; tests call it with a fake clock.
    func tick() {
        guard isLive || phase == .connecting, let startedAt else { return }
        elapsed = clock().timeIntervalSince(startedAt)
        if elapsed >= config.maxDuration { finish(.timeout) }
    }

    // MARK: Events

    private var isLive: Bool {
        switch phase {
        case .idle, .connecting, .ended, .failed: return false
        default: return true
        }
    }

    private var isOver: Bool {
        switch phase {
        case .ended, .failed: return true
        default: return false
        }
    }

    private func receive(_ text: String, connection conn: Int) {
        guard conn == connection, !isOver, let (type, body) = RealtimeEvents.decode(text) else { return }
        switch type {
        case "session.created", "session.updated":
            guard phase == .connecting else { return }
            phase = .listening
            if isReconnecting {
                isReconnecting = false
                reconnectAttempt = 0
                reconnectTask?.cancel()
                reconnectTask = nil
                onReconnected?()
            } else {
                hasConnected = true
                onSessionStarted?()
            }
            startMic()

        case "input_audio_buffer.speech_started":
            guard isLive, !isMuted, !isHeld else { return }
            interruptAgent()
            liveUserText = ""
            if runningTools.isEmpty { phase = .userSpeaking }

        case "input_audio_buffer.speech_stopped":
            guard isLive, runningTools.isEmpty else { return }
            if phase == .userSpeaking { phase = .thinking }

        case "conversation.item.input_audio_transcription.delta":
            if let delta = body["delta"] as? String { liveUserText += delta }

        case "conversation.item.input_audio_transcription.completed":
            let said = ((body["transcript"] as? String) ?? liveUserText).trimmingCharacters(in: .whitespacesAndNewlines)
            liveUserText = ""
            if !said.isEmpty { insertUserLine(said) }

        case "response.created":
            responseActive = true
            if isLive, runningTools.isEmpty, phase != .agentSpeaking { phase = .thinking }

        case "response.output_audio.delta":
            // On hold the agent's audio is dropped (its transcript still arrives).
            guard isLive, !isHeld, let b64 = body["delta"] as? String, let pcm = Data(base64Encoded: b64) else { return }
            let itemId = body["item_id"] as? String
            if itemId != audioItemId {
                audioItemId = itemId
                audio.beginItem()
            }
            audio.play(pcm)
            if runningTools.isEmpty { phase = .agentSpeaking }

        case "response.output_audio_transcript.delta":
            guard let delta = body["delta"] as? String else { return }
            let itemId = body["item_id"] as? String
            if let itemId, committedAgentItems.contains(itemId) { return }
            if itemId != liveAgentItemId { commitLiveAgent(); liveAgentItemId = itemId }
            liveAgentText += delta

        case "response.output_audio_transcript.done":
            let itemId = body["item_id"] as? String
            if let itemId, committedAgentItems.contains(itemId) { return }
            let said = ((body["transcript"] as? String) ?? liveAgentText).trimmingCharacters(in: .whitespacesAndNewlines)
            liveAgentText = ""
            liveAgentItemId = nil
            if let itemId { committedAgentItems.insert(itemId) }
            if !said.isEmpty { transcript.append(RealtimeLine(id: UUID(), who: .agent, text: said, at: clock())) }

        case "response.function_call_arguments.done":
            guard let callId = body["call_id"] as? String, let name = body["name"] as? String else { return }
            runTool(callId: callId, name: name, arguments: (body["arguments"] as? String) ?? "{}")

        case "response.done":
            responseActive = false
            settleResponse()
            if isLive, runningTools.isEmpty, !owesResponse, !audio.isPlaying,
               phase == .thinking || phase == .agentSpeaking {
                phase = .listening
            }

        case "error":
            // Most errors are about one request (e.g. cancelling a response that already finished) and the call goes
            // on. Before the session is up, an error means the call can't start.
            if phase == .connecting {
                let message = ((body["error"] as? [String: Any])?["message"] as? String) ?? "The call couldn't start."
                fail(Self.scrub(message))
            }

        default:
            break   // Unknown or uninteresting events are ignored.
        }
    }

    /// The user started talking (or typed) while the agent was speaking: stop playback and tell the model how much
    /// of its audio was heard, so its memory of the conversation matches the user's.
    private func interruptAgent() {
        guard audio.isPlaying || audioItemId != nil else { return }
        let wasPlaying = audio.isPlaying
        let heardMs = audio.stopPlayback()
        if wasPlaying, let itemId = audioItemId {
            send(RealtimeEvents.truncate(itemId: itemId, audioEndMs: heardMs))
            // Keep what the agent got out as its line; ignore the rest of that item's transcript.
            committedAgentItems.insert(itemId)
            if liveAgentItemId == itemId || liveAgentItemId == nil { commitLiveAgent() }
        }
        audioItemId = nil
    }

    private func commitLiveAgent() {
        let said = liveAgentText.trimmingCharacters(in: .whitespacesAndNewlines)
        if let id = liveAgentItemId { committedAgentItems.insert(id) }
        liveAgentText = ""
        liveAgentItemId = nil
        if !said.isEmpty { transcript.append(RealtimeLine(id: UUID(), who: .agent, text: said, at: clock())) }
    }

    /// The user's transcription can arrive after the agent's reply has started. Appending is still right: the
    /// agent line being spoken isn't in `transcript` until its transcript is done, so the user's line lands first.
    private func insertUserLine(_ text: String) {
        transcript.append(RealtimeLine(id: UUID(), who: .user, text: text, at: clock()))
    }

    private func runTool(callId: String, name: String, arguments: String) {
        guard runningTools[callId] == nil else { return }
        runningTools[callId] = name
        phase = .runningTool(name)
        let conn = connection
        let handler = toolHandler
        Task { @MainActor [weak self] in
            let outcome: RealtimeToolOutcome
            if let handler {
                outcome = await handler(name, arguments, callId)
            } else {
                outcome = RealtimeToolOutcome(output: "That tool isn't available on this call.", actionLabel: nil, ok: false)
            }
            self?.toolFinished(callId: callId, outcome: outcome, connection: conn)
        }
    }

    private func toolFinished(callId: String, outcome: RealtimeToolOutcome, connection conn: Int) {
        guard conn == connection, !isOver else { return }
        runningTools[callId] = nil
        if let label = outcome.actionLabel {
            actions.append(RealtimeActionItem(id: callId, label: label, ok: outcome.ok, at: clock()))
        }
        send(RealtimeEvents.functionOutput(callId: callId, output: outcome.output))
        owesResponse = true
        settleResponse()
        if let next = runningTools.values.first {
            phase = .runningTool(next)
        } else if phase != .agentSpeaking {
            phase = .thinking
        }
    }

    /// Asks the model to go on after tool outputs, once no tool is running and its last response is done
    /// (a `response.create` during an active response is rejected).
    private func settleResponse() {
        guard owesResponse, runningTools.isEmpty, !responseActive, isLive else { return }
        owesResponse = false
        send(RealtimeEvents.responseCreate())
        responseActive = true
    }

    private func playbackIdle() {
        guard isLive else { return }
        if phase == .agentSpeaking, !responseActive, runningTools.isEmpty { phase = .listening }
    }

    // MARK: Mic

    /// `.external`: the system activated the audio session (CallKit's `provider(_:didActivate:)`). Starts the audio
    /// now if the session is already up, else when it comes up.
    func audioSessionActivated() {
        audioSessionActive = true
        guard isLive else { return }
        startMic()
    }

    /// `.external`: the system took the audio session back (`provider(_:didDeactivate:)`): stop the audio, keep the
    /// call. A later `audioSessionActivated()` starts it again.
    func audioSessionDeactivated() {
        audioSessionActive = false
        guard micStarted else { return }
        audio.stop()
        micStarted = false
    }

    private func startMic() {
        do {
            try startAudio()
        } catch {
            fail((error as? LocalizedError)?.errorDescription ?? "The microphone isn't available.")
        }
    }

    /// Starts the mic and the speaker, unless already on, held, or (`.external`) the system hasn't activated the
    /// session. The mic tap isn't tied to a connection: a reconnect keeps the audio running, and `micChunk` drops
    /// chunks while the call isn't live.
    private func startAudio() throws {
        guard !micStarted, !isHeld else { return }
        guard audioActivation == .immediate || audioSessionActive else { return }
        try audio.start(onMicChunk: { [weak self] chunk in
            Self.onMain { self?.micChunk(chunk) }
        })
        micStarted = true
    }

    private func micChunk(_ chunk: Data) {
        guard isLive, !isHeld, !isMuted, !chunk.isEmpty else { return }
        send(RealtimeEvents.appendAudio(chunk))
    }

    // MARK: Ending

    private func transportClosed(_ reason: String?, connection conn: Int) {
        guard conn == connection, !isOver else { return }
        if isReconnecting { reconnectAttemptFailed(); return }
        if hasConnected, reconnectHandler != nil { beginReconnect(); return }
        fail(reason ?? "The call ended.")
    }

    // MARK: Reconnect

    /// The socket dropped mid-call: keep everything said and done, stop the agent's audio (the mic keeps running,
    /// its chunks are dropped until the new session is up), and try to reconnect.
    private func beginReconnect() {
        isReconnecting = true
        reconnectAttempt = 0
        dropConnection()
        attemptReconnect(after: 0)
    }

    /// Forgets the dead connection: its callbacks are dropped, half-said lines are kept, in-flight responses and tool
    /// runs are gone with it (the new session hears what was done from the server's record).
    private func dropConnection() {
        connection += 1
        transport.close()
        commitLiveAgent()
        let heard = liveUserText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !heard.isEmpty { transcript.append(RealtimeLine(id: UUID(), who: .user, text: heard, at: clock())) }
        liveUserText = ""
        if audio.isPlaying || audioItemId != nil { _ = audio.stopPlayback() }
        audioItemId = nil
        runningTools = [:]
        responseActive = false
        owesResponse = false
        phase = .connecting
    }

    private func attemptReconnect(after delay: TimeInterval) {
        reconnectAttempt += 1
        let attempt = reconnectAttempt
        let timeout = reconnectTimeout
        reconnectTask?.cancel()
        reconnectTask = Task { @MainActor [weak self] in
            if delay > 0 { try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) }
            guard let self, !Task.isCancelled, self.isReconnecting, !self.isOver, attempt == self.reconnectAttempt else { return }
            guard let handler = self.reconnectHandler, let config = await handler() else {
                guard !Task.isCancelled, attempt == self.reconnectAttempt else { return }
                self.reconnectAttemptFailed()
                return
            }
            guard !Task.isCancelled, self.isReconnecting, !self.isOver, attempt == self.reconnectAttempt else { return }
            self.config = config
            self.openTransport()
            let conn = self.connection
            try? await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
            guard !Task.isCancelled, conn == self.connection, self.isReconnecting, self.phase == .connecting else { return }
            self.reconnectAttemptFailed()
        }
    }

    /// An attempt failed (no config, the new socket dropped, or it timed out): retry once, then give up.
    private func reconnectAttemptFailed() {
        guard isReconnecting, !isOver else { return }
        connection += 1
        transport.close()
        if reconnectAttempt < Self.maxReconnectAttempts {
            attemptReconnect(after: reconnectBackoff)
        } else {
            fail(Self.reconnectFailedMessage)
        }
    }

    private func fail(_ message: String) {
        guard !isOver else { return }
        teardown()
        phase = .failed(message)
        onEnded?(.error)
    }

    private func finish(_ reason: EndReason) {
        guard !isOver else { return }
        teardown()
        phase = .ended
        onEnded?(reason)
    }

    private func teardown() {
        connection += 1
        reconnectTask?.cancel()
        reconnectTask = nil
        isReconnecting = false
        demoScript?.cancel()
        demoScript = nil
        timer?.invalidate()
        timer = nil
        if let startedAt { elapsed = min(clock().timeIntervalSince(startedAt), max(config.maxDuration, 0)) }
        commitLiveAgent()
        let heard = liveUserText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !heard.isEmpty { transcript.append(RealtimeLine(id: UUID(), who: .user, text: heard, at: clock())) }
        liveUserText = ""
        audio.onPlaybackIdle = nil
        audio.stop()
        micStarted = false
        transport.close()
        runningTools = [:]
        responseActive = false
        owesResponse = false
    }

    private func send(_ event: [String: Any]) {
        guard let text = RealtimeEvents.encode(event) else { return }
        transport.send(text)
    }

    /// Keeps anything that looks like a key out of text shown to the user.
    static func scrub(_ message: String) -> String {
        message.replacingOccurrences(of: #"(ek|sk)_[A-Za-z0-9_\-]+"#, with: "[redacted]", options: .regularExpression)
    }

    /// Runs `body` on the main actor: at once when already on the main thread (fakes and tests), otherwise queued
    /// in order on the main queue.
    nonisolated static func onMain(_ body: @escaping @MainActor () -> Void) {
        if Thread.isMainThread {
            MainActor.assumeIsolated { body() }
        } else {
            DispatchQueue.main.async { MainActor.assumeIsolated { body() } }
        }
    }
}
