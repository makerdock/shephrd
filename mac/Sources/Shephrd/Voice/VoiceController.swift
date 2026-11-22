import AVFoundation
import Foundation
import Observation
import Speech

/// Runs the audio side of voice mode for one alignment interview:
/// reads each new question aloud with `AVSpeechSynthesizer`, then listens with `SFSpeechRecognizer` + `AVAudioEngine`
/// and hands the final transcript to `onAnswer` after ~1.6 s of silence.
///
/// Orb mapping (design "Voice orb states"): the agent speaking → `composing`; the mic hearing you → `listening`;
/// waiting on the agent's next question → `searching`; starting → `connecting`; paused → `breathing`.
@Observable
@MainActor
final class VoiceController: NSObject {
    private(set) var orb: OrbState = .connecting
    /// What the recognizer has heard so far for the current question.
    private(set) var transcript = ""
    /// Why the mic can't be used, in plain words; nil when it can.
    private(set) var micProblem: String?
    /// 0...1, smoothed input level, drives the listening orb.
    private(set) var level: Double = 0

    /// Demo mode never touches audio: the orb is simulated.
    var simulated = false
    var onAnswer: ((String) -> Void)?

    @ObservationIgnored private let synth = AVSpeechSynthesizer()
    @ObservationIgnored private let engine = AVAudioEngine()
    @ObservationIgnored private var recognizer = SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    @ObservationIgnored private var request: SFSpeechAudioBufferRecognitionRequest?
    @ObservationIgnored private var task: SFSpeechRecognitionTask?
    @ObservationIgnored private var silenceTimer: Timer?
    @ObservationIgnored private var spokenQuestionId: String?
    @ObservationIgnored private var paused = false

    override init() {
        super.init()
        synth.delegate = self
    }

    /// Call whenever the alignment changes. Speaks a new current question, then listens for the answer.
    func update(questionId: String?, text: String?, status: AlignmentStatus?) {
        if status == .paused {
            if !paused { paused = true; stopAll() }
            orb = .breathing
            return
        }
        if paused { paused = false; spokenQuestionId = nil }
        guard let questionId, let text else {
            // No question yet: connecting while the interview starts, searching once one was answered.
            stopListening()
            orb = spokenQuestionId == nil ? .connecting : .searching
            return
        }
        guard questionId != spokenQuestionId else { return }
        spokenQuestionId = questionId
        stopListening()
        transcript = ""
        speak(text)
    }

    /// The user answered (chip or typed): stop listening and wait for the next question.
    func answered() {
        stopListening()
        orb = .searching
    }

    func stopAll() {
        synth.stopSpeaking(at: .immediate)
        stopListening()
    }

    // MARK: Speaking

    private func speak(_ text: String) {
        orb = .composing
        if simulated {
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 2_500_000_000)
                if self.orb == .composing { self.orb = .listening }
            }
            return
        }
        let u = AVSpeechUtterance(string: text)
        u.rate = AVSpeechUtteranceDefaultSpeechRate
        synth.speak(u)
    }

    // MARK: Listening

    private func startListening() {
        guard !simulated, !paused else { orb = paused ? .breathing : .listening; return }
        // Without the usage strings (e.g. `swift run` outside the .app bundle) macOS would kill the process.
        guard Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") != nil,
              Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") != nil else {
            micProblem = "Run the bundled app (make app) to answer out loud. Tap an option or type instead."
            orb = .listening
            return
        }
        SFSpeechRecognizer.requestAuthorization { status in
            Task { @MainActor in
                guard status == .authorized else {
                    self.micProblem = "Speech recognition is off for Shephrd in System Settings › Privacy."
                    self.orb = .listening
                    return
                }
                self.beginRecognition()
            }
        }
    }

    private func beginRecognition() {
        guard let recognizer, recognizer.isAvailable else {
            micProblem = "Speech recognition isn't available right now."
            orb = .listening
            return
        }
        micProblem = nil
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        self.request = request
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        input.removeTap(onBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            request.append(buffer)
            let level = Self.rms(buffer)
            Task { @MainActor in
                guard let self else { return }
                self.level = self.level * 0.7 + level * 0.3
            }
        }
        do {
            engine.prepare()
            try engine.start()
        } catch {
            micProblem = "Couldn't open the microphone: \(error.localizedDescription)"
            orb = .listening
            return
        }
        orb = .listening
        task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            Task { @MainActor in
                guard let self else { return }
                if let result {
                    self.transcript = result.bestTranscription.formattedString
                    self.armSilenceTimer()
                    if result.isFinal { self.finish() }
                } else if error != nil {
                    self.stopListening()
                }
            }
        }
    }

    private func armSilenceTimer() {
        silenceTimer?.invalidate()
        silenceTimer = Timer.scheduledTimer(withTimeInterval: 1.6, repeats: false) { [weak self] _ in
            Task { @MainActor in self?.finish() }
        }
    }

    private func finish() {
        let text = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        stopListening()
        guard !text.isEmpty else { return }
        orb = .searching
        onAnswer?(text)
    }

    private func stopListening() {
        silenceTimer?.invalidate()
        silenceTimer = nil
        if engine.isRunning {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
        }
        request?.endAudio()
        task?.cancel()
        request = nil
        task = nil
        level = 0
    }

    nonisolated private static func rms(_ buffer: AVAudioPCMBuffer) -> Double {
        guard let data = buffer.floatChannelData?[0] else { return 0 }
        let n = Int(buffer.frameLength)
        guard n > 0 else { return 0 }
        var sum: Float = 0
        for i in 0..<n { sum += data[i] * data[i] }
        return min(1, Double(sqrt(sum / Float(n))) * 8)
    }
}

extension VoiceController: AVSpeechSynthesizerDelegate {
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in self.startListening() }
    }
}
