import AVFoundation
import Foundation
import Observation

/// One voice call with a Workspace's agent, from a standup card tap to its summary in the Workspace agent chat.
///
/// `start` asks for the mic, mints the call on the Mac (`POST /api/calls` over the pinned LAN link: the Mac holds the
/// OpenAI key, the phone only gets the call's short-lived client secret), then runs the shared engine (`RealtimeCall`,
/// mac/Sources/Shephrd/Voice). Tools the model calls run on the Mac (`POST /api/calls/:id/tool`); when the call ends,
/// however it ends, its transcript goes to `POST /api/calls/:id/end`, which posts the summary into the chat.
///
/// An audio interruption (a phone call, Siri, an alarm) or a media-services reset ends the call cleanly with reason
/// `error`. Locking the phone does not: `UIBackgroundModes: audio` (project.yml) keeps the call running.
@MainActor @Observable
final class CallController: Identifiable {
    enum Stage: Equatable {
        /// Asking for the mic and minting the call.
        case starting
        /// The engine is running (`call` is set).
        case live
        /// Over. `summaryPosted` is nil while `/end` is in flight, and in the demo (nothing is posted).
        case ended(summaryPosted: Bool?)
        /// It never started, or broke: one plain line.
        case failed(String)
    }

    /// What `POST /api/calls` answers `no-key` with, said plainly (no codes, no stack).
    static let noKeyMessage = "Calls need an OpenAI API key. A ChatGPT plan doesn't include API use: add a key from an OpenAI Platform account with prepaid credits."

    let workspaceId: String
    private(set) var workspaceName: String
    private(set) var stage: Stage = .starting
    private(set) var session: CallSession?
    /// The live engine; its own `@Published` state drives the screen (`CallScreen` observes it).
    private(set) var call: RealtimeCall?
    /// Why the call ended early, when it wasn't the user's End (an interruption): shown under "Call ended".
    private(set) var endNote: String?
    /// The demo call (`-callFixture`): no Mac, no key, no network.
    let isDemo: Bool

    @ObservationIgnored private var client: LanClient?
    @ObservationIgnored private var observers: [NSObjectProtocol] = []
    /// Set before ending the engine for an interruption, so `/end` hears `error` rather than `user`.
    @ObservationIgnored private var endReasonOverride: RealtimeCall.EndReason?
    @ObservationIgnored private var started = false

    init(workspaceId: String, workspaceName: String, client: LanClient?) {
        self.workspaceId = workspaceId
        self.workspaceName = workspaceName
        self.client = client
        isDemo = false
    }

    private init(demo session: CallSession) {
        workspaceId = session.workspaceId
        workspaceName = session.workspaceName
        self.session = session
        isDemo = true
    }

    // MARK: Start

    func start() async {
        guard !started else { return }
        started = true
        if isDemo { startDemo(); return }
        guard let client else { stage = .failed("Not connected to your Mac."); return }

        guard await Self.micAllowed() else {
            stage = .failed("Calls need the microphone. Turn it on in Settings → Shephrd → Microphone.")
            return
        }
        let session: CallSession
        do {
            session = try await client.startCall(workspaceId: workspaceId)
        } catch {
            stage = .failed(Self.message(for: error))
            return
        }
        guard stage == .starting else {
            // Hung up while minting: the Mac has a call open, so end it (nothing was said, so no summary).
            Task { _ = try? await client.endCall(session.id, CallEndRequest(transcript: [], reason: RealtimeCall.EndReason.user.rawValue)) }
            return
        }
        guard let secret = session.clientSecret, let url = URL(string: session.url) else {
            stage = .failed("The Mac couldn't start the call. Try again in a moment.")
            return
        }
        self.session = session
        workspaceName = session.workspaceName
        let call = RealtimeCall(config: RealtimeCallConfig(url: url, clientSecret: secret, maxDuration: TimeInterval(session.maxDurationSec)))
        let callId = session.id
        call.toolHandler = { name, arguments, toolCallId in
            await Self.runTool(client: client, callId: callId, request: CallToolRequest(callId: toolCallId, name: name, arguments: arguments))
        }
        run(call)
    }

    private func startDemo() {
        let call = RealtimeCall.demo()
        // The demo's `project_state` lands a ✓ on the rail, so a screenshot shows one.
        call.toolHandler = { _, _, _ in
            RealtimeToolOutcome(output: "1 card needs you: approve the share-links PR merge.", actionLabel: "Checked the Workspace's projects", ok: true)
        }
        run(call)
    }

    private func run(_ call: RealtimeCall) {
        call.onEnded = { [weak self] reason in self?.ended(reason) }
        self.call = call
        stage = .live
        observeAudioSession()
        call.start()
    }

    // MARK: Controls

    /// The End button (and leaving the screen while live).
    func hangUp() {
        switch stage {
        case .live: call?.end()
        case .starting: stage = .ended(summaryPosted: false)   // never connected: nothing to post
        default: break
        }
    }

    // MARK: Ending

    private func ended(_ reason: RealtimeCall.EndReason) {
        removeObservers()
        let reason = endReasonOverride ?? reason
        let failure: String? = {
            if case .failed(let message) = call?.phase { return message }
            return nil
        }()
        if endNote == nil, let failure { endNote = failure }
        stage = .ended(summaryPosted: nil)
        guard !isDemo, let client, let session, let call else { return }
        let transcript = call.transcript.map {
            CallTranscriptLine(who: $0.who == .user ? "user" : "agent", text: $0.text, at: ($0.at.timeIntervalSince1970 * 1000).rounded())
        }
        let body = CallEndRequest(transcript: transcript, reason: reason.rawValue)
        Task { [weak self] in
            let posted = (try? await client.endCall(session.id, body))?.summaryPosted ?? false
            self?.stage = .ended(summaryPosted: posted)
        }
    }

    // MARK: Audio session

    /// Another app took the audio (a phone call, Siri) or the media services restarted: end the call cleanly, with
    /// reason `error`, rather than leave a call that can't hear or speak.
    private func observeAudioSession() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            guard raw.flatMap(AVAudioSession.InterruptionType.init(rawValue:)) == .began else { return }
            MainActor.assumeIsolated { self?.interrupt("The call ended: another app took the audio.") }
        })
        observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.interrupt("The call ended: the phone's audio restarted.") }
        })
    }

    private func interrupt(_ note: String) {
        guard stage == .live, !isDemo else { return }
        endReasonOverride = .error
        endNote = note
        call?.end()
    }

    private func removeObservers() {
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
    }

    // MARK: Helpers

    /// One tool run on the Mac. A failed request still answers the model (it must get a `function_call_output`).
    private nonisolated static func runTool(client: LanClient, callId: String, request: CallToolRequest) async -> RealtimeToolOutcome {
        do {
            let result = try await client.callTool(callId, request)
            return RealtimeToolOutcome(output: result.output, actionLabel: result.action?.label, ok: result.action?.status != "failed")
        } catch {
            return RealtimeToolOutcome(output: "That didn't run: the phone couldn't reach the Mac.", actionLabel: nil, ok: false)
        }
    }

    private static func micAllowed() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return true
        case .denied: return false
        default: return await AVAudioApplication.requestRecordPermission()
        }
    }

    /// One plain line for a failed `POST /api/calls`: never a code, a status or a stack.
    static func message(for error: Error) -> String {
        if let refused = error as? LanClient.CallRefused {
            switch refused.error.error {
            case "no-key": return noKeyMessage
            case "provider-error": return "OpenAI couldn't start the call. Try again in a moment."
            case "not-found": return "That project isn't open on your Mac any more."
            default: return "The Mac couldn't start the call. Try again in a moment."
            }
        }
        if case LanClient.Failure.unauthorized = error { return LanClient.Failure.unauthorized.errorDescription ?? "" }
        return "Couldn't reach your Mac. Check that the phone is on the same Wi-Fi."
    }

    // MARK: Demo

    /// `-callFixture`: the call screen on a scripted call (`RealtimeCall.demo()`) and a fixture session, no key or Mac.
    static func demo() -> CallController {
        let now = Date().timeIntervalSince1970 * 1000
        let session = CallSession(
            id: "call_fixture", workspaceId: "ws_fixture", workspaceName: "capacitr-app", provider: "openai",
            model: "gpt-realtime-2.1", voice: "marin", clientSecret: nil, expiresAt: now + 60_000,
            url: "wss://example.invalid/v1/realtime", startedAt: now, maxDurationSec: 1800,
            rail: CallRail(
                needsYou: [CallRailItem(id: "att_1", title: "Approve the Share links PR merge", detail: "Share links · PR #412")],
                prs: [StandupPr(url: "https://github.com/example/app/pull/412", number: 412, state: "open", checks: "passing"),
                      StandupPr(url: "https://github.com/example/app/pull/409", number: 409, state: "draft", checks: "pending")]))
        return CallController(demo: session)
    }

    /// `-callFixture noKey`: the screen a `no-key` answer leaves.
    static func noKeyFixture() -> CallController {
        let c = demo()
        c.started = true
        c.stage = .failed(noKeyMessage)
        return c
    }
}
