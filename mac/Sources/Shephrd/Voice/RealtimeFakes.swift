import Foundation

// Fakes for `RealtimeCall`, in the app target (not only tests) so the Mac and iPhone call screens can run a
// preview or screenshot call with no key and no audio: `RealtimeCall.demo()`.

/// A socket that talks to nobody: records what the call sent and lets a test (or the demo script) push server events.
final class FakeRealtimeTransport: RealtimeTransport {
    private(set) var connectedURL: URL?
    private(set) var connectCount = 0
    private(set) var closed = false
    /// Every frame the call sent, as JSON text.
    private(set) var sentText: [String] = []
    private var onMessage: ((String) -> Void)?
    private var onClose: ((String?) -> Void)?

    /// Whether the bearer was non-empty; the fake never keeps the secret itself.
    private(set) var hadBearer = false

    init() {}

    func connect(url: URL, bearer: String, onMessage: @escaping (String) -> Void, onClose: @escaping (String?) -> Void) {
        connectedURL = url
        connectCount += 1
        hadBearer = !bearer.isEmpty
        closed = false
        self.onMessage = onMessage
        self.onClose = onClose
    }

    func send(_ text: String) {
        guard !closed else { return }
        sentText.append(text)
    }

    func close() {
        closed = true
        onMessage = nil
        onClose = nil
    }

    /// What the call sent, decoded.
    var sent: [[String: Any]] { sentText.compactMap { RealtimeEvents.decode($0)?.body } }
    var sentTypes: [String] { sentText.compactMap { RealtimeEvents.decode($0)?.type } }

    /// Delivers one server event to the call (synchronously when called on the main thread).
    func receive(_ event: [String: Any]) {
        guard let text = RealtimeEvents.encode(event) else { return }
        onMessage?(text)
    }

    /// The server dropped the socket.
    func drop(_ reason: String? = "The call's connection dropped.") {
        let close = onClose
        onMessage = nil
        onClose = nil
        close?(reason)
    }
}

/// Audio that makes no sound: records what was played, lets a test feed mic chunks and finish playback.
@MainActor
final class FakeRealtimeAudio: RealtimeAudio {
    private(set) var started = false
    private(set) var stopped = false
    private(set) var played: [Data] = []
    private(set) var stopPlaybackCount = 0
    /// How many times `start` / `stop` ran (hold and resume stop and start the audio).
    private(set) var startCount = 0
    private(set) var stopCount = 0
    /// True between a `start` and a `stop`.
    var isRunning: Bool { onMicChunk != nil }
    /// What `stopPlayback()` reports as heard.
    var heardMs = 0
    /// Thrown by `start` when set (a missing mic).
    var startError: Error?
    /// When set, queued audio finishes on its own this long after the last chunk (the demo uses it).
    var autoFinishAfter: TimeInterval?

    private var onMicChunk: ((Data) -> Void)?
    private var playing = false
    private var finishToken = 0

    var onPlaybackIdle: (() -> Void)?
    var isPlaying: Bool { playing }

    nonisolated init() {}

    func start(onMicChunk: @escaping (Data) -> Void) throws {
        if let startError { throw startError }
        started = true
        startCount += 1
        self.onMicChunk = onMicChunk
    }

    func play(_ pcm16: Data) {
        played.append(pcm16)
        playing = true
        if let delay = autoFinishAfter {
            finishToken += 1
            let token = finishToken
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
                guard let self, token == self.finishToken else { return }
                self.finishPlayback()
            }
        }
    }

    func beginItem() {}

    func stopPlayback() -> Int {
        stopPlaybackCount += 1
        finishToken += 1
        playing = false
        return heardMs
    }

    func stop() {
        stopped = true
        stopCount += 1
        playing = false
        onMicChunk = nil
    }

    /// The mic heard something (PCM16 24 kHz mono).
    func emitMic(_ chunk: Data) { onMicChunk?(chunk) }

    /// Everything queued has played.
    func finishPlayback() {
        guard playing else { return }
        playing = false
        onPlaybackIdle?()
    }
}

extension RealtimeCall {
    /// A scripted call for previews and screenshots: no key, no network, no sound. It connects, the agent greets,
    /// the user asks what's blocked, the agent runs `project_state` and answers, then it waits. Tool calls go through
    /// `toolHandler` like a real call (a canned outcome when none is set).
    static func demo(maxDuration: TimeInterval = 1800, speed: Double = 1) -> RealtimeCall {
        let transport = FakeRealtimeTransport()
        let audio = FakeRealtimeAudio()
        audio.autoFinishAfter = 1.2 / speed
        let call = RealtimeCall(
            config: RealtimeCallConfig(url: URL(string: "wss://example.invalid/v1/realtime")!, clientSecret: "demo", maxDuration: maxDuration),
            transport: transport,
            audio: audio)
        call.toolHandler = { _, _, _ in
            RealtimeToolOutcome(output: "1 card needs you: approve the share-links PR merge.", actionLabel: nil, ok: true)
        }
        call.demoScript = Task { @MainActor [weak call] in
            @MainActor func wait(_ s: Double) async -> Bool {
                try? await Task.sleep(nanoseconds: UInt64(s / speed * 1_000_000_000))
                guard let call, !Task.isCancelled else { return false }
                if case .failed = call.phase { return false }
                return call.phase != .ended
            }
            @MainActor func say(_ item: String, _ words: [String]) async -> Bool {
                transport.receive(["type": "response.created"])
                let tone = Data(repeating: 0, count: 4800)
                for w in words {
                    transport.receive(["type": "response.output_audio.delta", "item_id": item, "delta": tone.base64EncodedString()])
                    transport.receive(["type": "response.output_audio_transcript.delta", "item_id": item, "delta": w + " "])
                    guard await wait(0.18) else { return false }
                }
                transport.receive(["type": "response.output_audio_transcript.done", "item_id": item])
                transport.receive(["type": "response.done"])
                return true
            }
            // Wait for start().
            while let call, call.phase == .idle { guard await wait(0.1) else { return } }
            guard await wait(0.6) else { return }
            transport.receive(["type": "session.created"])
            guard await wait(0.4) else { return }
            guard await say("demo_a1", "Hi. Three projects are moving and one thing needs you. What do you want to look at?".split(separator: " ").map(String.init)) else { return }
            guard await wait(2) else { return }
            transport.receive(["type": "input_audio_buffer.speech_started"])
            for w in ["What's", "blocked", "right", "now?"] {
                transport.receive(["type": "conversation.item.input_audio_transcription.delta", "delta": w + " "])
                guard await wait(0.25) else { return }
            }
            transport.receive(["type": "input_audio_buffer.speech_stopped"])
            transport.receive(["type": "conversation.item.input_audio_transcription.completed", "transcript": "What's blocked right now?"])
            transport.receive(["type": "response.created"])
            transport.receive(["type": "response.function_call_arguments.done", "call_id": "demo_call_1", "name": "project_state", "arguments": "{}"])
            guard await wait(1.2) else { return }
            transport.receive(["type": "response.done"])
            guard await wait(0.6) else { return }
            _ = await say("demo_a2", "Share links is waiting on you to approve its PR merge. Everything else is running.".split(separator: " ").map(String.init))
        }
        return call
    }
}
