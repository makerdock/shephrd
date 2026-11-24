@preconcurrency import AVFoundation
import Foundation

/// The audio under a `RealtimeCall`: the mic in, the agent's voice out. A protocol so tests and UI previews can
/// inject `FakeRealtimeAudio`. All audio on the wire is PCM16, 24 kHz, mono, little-endian.
@MainActor
protocol RealtimeAudio: AnyObject {
    /// Starts the mic and the speaker. `onMicChunk` gets PCM16 24 kHz mono chunks (~100 ms each), on any thread, in order.
    func start(onMicChunk: @escaping (Data) -> Void) throws
    /// Queues PCM16 24 kHz mono audio from the agent.
    func play(_ pcm16: Data)
    /// A new agent audio item starts: `stopPlayback()` measures what was heard from here on.
    func beginItem()
    /// Stops the agent at once (barge-in), drops queued audio, and returns how many ms of the current item were heard.
    func stopPlayback() -> Int
    /// True while agent audio is queued or playing.
    var isPlaying: Bool { get }
    /// Called (main actor) when queued agent audio has finished playing.
    var onPlaybackIdle: (() -> Void)? { get set }
    /// Stops the mic and the speaker for good.
    func stop()
}

/// Who turns the audio session on under a call.
///
/// - `immediate`: the audio starts as soon as the session is up (the Mac, and the iPhone without CallKit). On iOS
///   `EngineRealtimeAudio` activates (and later deactivates) the `AVAudioSession` itself.
/// - `external`: the system activates the session (CallKit's `provider(_:didActivate:)`). `RealtimeCall` waits for
///   `audioSessionActivated()` before it starts the audio, and `EngineRealtimeAudio` sets the category but never
///   calls `setActive`.
enum RealtimeAudioActivation: Equatable {
    case immediate, external
}

enum RealtimeAudioError: Error, LocalizedError {
    case noMicrophone
    case unsupportedFormat

    var errorDescription: String? {
        switch self {
        case .noMicrophone: return "The microphone isn't available."
        case .unsupportedFormat: return "The microphone's audio format isn't supported."
        }
    }
}

/// The real audio: `AVAudioEngine` with voice processing on (echo cancellation, so the Mac's speakers don't feed
/// the agent its own voice), an `AVAudioConverter` from the mic's format to PCM16 24 kHz mono, and an
/// `AVAudioPlayerNode` for the agent. Under `swift run` (no usage strings) the mic is unavailable and `start` throws.
///
/// On iOS, `activation` says who activates the `AVAudioSession`: the engine itself (`.immediate`, the default), or
/// CallKit (`.external`: configure the category with `configureSession()` before the `CXStartCallAction`, then call
/// `start` from `provider(_:didActivate:)` and `stop` by `didDeactivate`). The Mac ignores it.
@MainActor
final class EngineRealtimeAudio: RealtimeAudio {
    nonisolated static let sampleRate: Double = 24_000

    nonisolated let activation: RealtimeAudioActivation

    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let playFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: EngineRealtimeAudio.sampleRate, channels: 1, interleaved: false)!
    private var started = false

    // Playback accounting, in frames at 24 kHz. A generation bump (stopPlayback) makes late completions no-ops:
    // `AVAudioPlayerNode.stop()` fires the completion of every flushed buffer.
    private var generation = 0
    private var scheduledFrames: Int64 = 0
    private var playedFrames: Int64 = 0
    private var itemStartFrames: Int64 = 0
    private var pendingBuffers = 0

    var onPlaybackIdle: (() -> Void)?
    var isPlaying: Bool { pendingBuffers > 0 }

    #if os(iOS)
    /// The mic tap's chunk handler, kept so a route change can rebuild the tap (`engineConfigurationChanged`).
    private var onMicChunk: ((Data) -> Void)?
    private var configObserver: NSObjectProtocol?
    #endif

    /// Nonisolated so it can be `RealtimeCall.init`'s default argument; it only builds the (idle) engine.
    nonisolated init(activation: RealtimeAudioActivation = .immediate) {
        self.activation = activation
    }

    #if os(iOS)
    /// The call's audio session category: play and record, voice chat (the system's echo cancellation and gain),
    /// Bluetooth headsets over HFP (A2DP has no mic). No `.defaultToSpeaker`: the speaker default is an override
    /// (`preferSpeakerOverReceiver`), so a route change (AirPods out) falls back to the receiver, as on a phone call.
    /// Doesn't activate the session; with CallKit, call it before the `CXStartCallAction`.
    static func configureSession() throws {
        try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP])
    }

    /// Speaker by default (calls start from the Overview, so you're looking at the screen): when the session's output
    /// is the built-in receiver (no headset, no AirPods), override it to the speaker. A later route change clears
    /// the override; the route picker on the call screen switches freely.
    static func preferSpeakerOverReceiver() {
        let session = AVAudioSession.sharedInstance()
        guard session.currentRoute.outputs.contains(where: { $0.portType == .builtInReceiver }) else { return }
        try? session.overrideOutputAudioPort(.speaker)
    }
    #endif

    func start(onMicChunk: @escaping (Data) -> Void) throws {
        guard !started else { return }
        #if os(iOS)
        try Self.configureSession()
        if activation == .immediate {
            try AVAudioSession.sharedInstance().setActive(true)
        }
        Self.preferSpeakerOverReceiver()
        self.onMicChunk = onMicChunk
        #endif
        let input = engine.inputNode
        // Before the engine starts: echo cancellation and the platform's voice processing.
        try input.setVoiceProcessingEnabled(true)
        let inFormat = input.outputFormat(forBus: 0)
        guard inFormat.sampleRate > 0, inFormat.channelCount > 0 else { throw RealtimeAudioError.noMicrophone }
        guard let tap = Self.makeTap(from: inFormat, onChunk: onMicChunk) else { throw RealtimeAudioError.unsupportedFormat }
        // ~100 ms of input per tap callback.
        input.installTap(onBus: 0, bufferSize: AVAudioFrameCount(inFormat.sampleRate / 10), format: inFormat, block: tap)

        // Attached once: CallKit can deactivate and reactivate the session (hold), which stops and restarts us.
        if player.engine == nil { engine.attach(player) }
        engine.connect(player, to: engine.mainMixerNode, format: playFormat)
        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            throw error
        }
        player.play()
        started = true
        #if os(iOS)
        // A route change (AirPods in or out, the route picker) can reconfigure the hardware, which stops the engine.
        // Rebuild and go on rather than leave a call that can't hear or speak.
        configObserver = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.engineConfigurationChanged() }
        }
        #endif
    }

    #if os(iOS)
    /// The hardware changed under the engine (iOS only; the Mac keeps its old behaviour): drop what was queued (it
    /// was flushed), reinstall the mic tap in the new input format, and restart.
    private func engineConfigurationChanged() {
        guard started, let onMicChunk else { return }
        let hadAudio = pendingBuffers > 0
        generation += 1
        playedFrames = scheduledFrames
        itemStartFrames = scheduledFrames
        pendingBuffers = 0
        let input = engine.inputNode
        input.removeTap(onBus: 0)
        let inFormat = input.outputFormat(forBus: 0)
        guard inFormat.sampleRate > 0, inFormat.channelCount > 0,
              let tap = Self.makeTap(from: inFormat, onChunk: onMicChunk) else { return }
        input.installTap(onBus: 0, bufferSize: AVAudioFrameCount(inFormat.sampleRate / 10), format: inFormat, block: tap)
        engine.connect(player, to: engine.mainMixerNode, format: playFormat)
        engine.prepare()
        if !engine.isRunning { try? engine.start() }
        player.play()
        if hadAudio { onPlaybackIdle?() }
    }
    #endif

    /// The mic tap, built outside the main actor: it runs on the audio thread.
    nonisolated private static func makeTap(from inFormat: AVAudioFormat, onChunk: @escaping (Data) -> Void) -> AVAudioNodeTapBlock? {
        guard let outFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: sampleRate, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: inFormat, to: outFormat) else { return nil }
        // Voice processing can report several input channels; fold them into one.
        converter.downmix = true
        return { buffer, _ in
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * sampleRate / inFormat.sampleRate) + 32
            guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: capacity) else { return }
            var fed = false
            var error: NSError?
            let status = converter.convert(to: out, error: &error) { _, inputStatus in
                if fed { inputStatus.pointee = .noDataNow; return nil }
                fed = true
                inputStatus.pointee = .haveData
                return buffer
            }
            guard status != .error, out.frameLength > 0, let samples = out.int16ChannelData else { return }
            onChunk(Data(bytes: samples[0], count: Int(out.frameLength) * MemoryLayout<Int16>.size))
        }
    }

    func play(_ pcm16: Data) {
        guard started else { return }
        let frames = pcm16.count / MemoryLayout<Int16>.size
        guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: AVAudioFrameCount(frames)),
              let out = buffer.floatChannelData?[0] else { return }
        buffer.frameLength = AVAudioFrameCount(frames)
        pcm16.withUnsafeBytes { raw in
            let src = raw.bindMemory(to: Int16.self)
            for i in 0..<frames { out[i] = Float(Int16(littleEndian: src[i])) / 32768 }
        }
        let gen = generation
        scheduledFrames += Int64(frames)
        pendingBuffers += 1
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated { self?.finished(frames: Int64(frames), generation: gen) }
            }
        }
        if !player.isPlaying { player.play() }
    }

    private func finished(frames: Int64, generation gen: Int) {
        guard gen == generation else { return }
        playedFrames += frames
        pendingBuffers = max(0, pendingBuffers - 1)
        if pendingBuffers == 0 { onPlaybackIdle?() }
    }

    func beginItem() {
        itemStartFrames = scheduledFrames
    }

    func stopPlayback() -> Int {
        generation += 1
        let heard = max(0, playedFrames - itemStartFrames)
        player.stop()
        // Everything queued was dropped: count it as gone so the next item starts clean.
        playedFrames = scheduledFrames
        itemStartFrames = scheduledFrames
        pendingBuffers = 0
        if started { player.play() }
        return Int(heard * 1000 / Int64(Self.sampleRate))
    }

    func stop() {
        guard started else { return }
        started = false
        generation += 1
        pendingBuffers = 0
        engine.inputNode.removeTap(onBus: 0)
        player.stop()
        engine.stop()
        #if os(iOS)
        if let configObserver { NotificationCenter.default.removeObserver(configObserver) }
        configObserver = nil
        onMicChunk = nil
        // With CallKit the system deactivates the session when the call ends.
        if activation == .immediate {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        #endif
    }
}
