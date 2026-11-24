import AVFoundation
import CallKit
import Foundation
import Observation
import UIKit

/// One voice call with a Workspace's agent, from a standup card tap to its summary in the Workspace agent chat.
///
/// `start` asks for the mic, mints the call on the Mac (`POST /api/calls` over the pinned LAN link: the Mac holds the
/// OpenAI key, the phone only gets the call's short-lived client secret), then runs the shared engine (`RealtimeCall`,
/// mac/Sources/Shephrd/Voice). Tools the model calls run on the Mac (`POST /api/calls/:id/tool`); when the call ends,
/// however it ends, its transcript goes to `POST /api/calls/:id/end`, which posts the summary into the chat.
///
/// CallKit (`CallKitBridge`): the call is a system call (the green pill, the Dynamic Island, the lock-screen call UI,
/// Recents). Mute and End, from the app's buttons as from the system's, go through CallKit actions, which the bridge
/// performs by calling back in here, so the UIs agree and the end runs once. The system activates the audio session,
/// so the engine runs in `.external` activation mode and starts on `didActivate`. A call that ends on its own (the
/// server, the 30-min cap, an error) is reported to CallKit as ended. If CallKit refuses for a reason other than
/// another call being up, the call runs in the app as before (no system UI).
///
/// Audio routing (`CallAudioRouter`): speaker by default (`EngineRealtimeAudio.preferSpeakerOverReceiver`), Bluetooth
/// over HFP, the route button on the call screen, and the proximity sensor on only while the output is the built-in
/// receiver (off on every exit path). A route change (AirPods out → the receiver) keeps the call going.
///
/// An audio interruption (Siri, an alarm, another app) or a media-services reset ends the call cleanly with reason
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
    /// Whether this call goes through CallKit. Real calls do; the demo only with `-callFixture callkit`. Turns off when
    /// CallKit refuses the call for a reason other than another call being up (the call then runs in the app).
    private(set) var usesCallKit: Bool

    @ObservationIgnored private var client: LanClient?
    @ObservationIgnored private var observers: [NSObjectProtocol] = []
    /// Set before ending the engine for an interruption, so `/end` hears `error` rather than `user`.
    @ObservationIgnored private var endReasonOverride: RealtimeCall.EndReason?
    @ObservationIgnored private var started = false
    /// CallKit's `didActivate` came (possibly while the call was still being minted) and no `didDeactivate` since.
    @ObservationIgnored private var audioActivated = false
    /// An End was asked of CallKit and hasn't been performed yet: a second tap (or the screen closing) waits for it.
    @ObservationIgnored private var endRequested = false
    @ObservationIgnored private let router = CallAudioRouter()

    /// What the call is about (a Needs-you card's title, from the notification's "Call about this"): the call opens there.
    @ObservationIgnored private var topic: String?

    init(workspaceId: String, workspaceName: String, client: LanClient?, topic: String? = nil) {
        self.workspaceId = workspaceId
        self.workspaceName = workspaceName
        self.client = client
        self.topic = topic
        isDemo = false
        usesCallKit = true
    }

    private init(demo session: CallSession, callKit: Bool) {
        workspaceId = session.workspaceId
        workspaceName = session.workspaceName
        self.session = session
        isDemo = true
        usesCallKit = callKit
    }

    private var bridge: CallKitBridge { CallKitBridge.shared }

    // MARK: Start

    func start() async {
        guard !started else { return }
        started = true
        if isDemo {
            if usesCallKit {
                guard await startCallKit(), stage == .starting else { return }
            }
            startDemo()
            return
        }
        guard let client else { stage = .failed("Not connected to your Mac."); return }

        guard await Self.micAllowed() else {
            stage = .failed("Calls need the microphone. Turn it on in Settings → Shephrd → Microphone.")
            return
        }
        // The system call UI shows "Calling…" while the Mac mints the call.
        guard await startCallKit(), stage == .starting else { return }
        let session: CallSession
        do {
            session = try await client.startCall(workspaceId: workspaceId, topic: topic)
        } catch {
            failBeforeLive(Self.message(for: error))
            return
        }
        guard stage == .starting else {
            // Hung up while minting: the Mac has a call open, so end it (nothing was said, so no summary).
            Task { _ = try? await client.endCall(session.id, CallEndRequest(transcript: [], reason: RealtimeCall.EndReason.user.rawValue)) }
            return
        }
        guard let secret = session.clientSecret, let url = URL(string: session.url) else {
            failBeforeLive("The Mac couldn't start the call. Try again in a moment.")
            return
        }
        self.session = session
        workspaceName = session.workspaceName
        let activation: RealtimeAudioActivation = usesCallKit ? .external : .immediate
        let call = RealtimeCall(config: RealtimeCallConfig(url: url, clientSecret: secret, maxDuration: TimeInterval(session.maxDurationSec)),
                                audio: EngineRealtimeAudio(activation: activation))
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
        if usesCallKit {
            call.audioActivation = .external
            call.onSessionStarted = { [weak self] in
                guard let self, self.usesCallKit else { return }
                self.bridge.reportConnected()
            }
        }
        self.call = call
        stage = .live
        observeAudioSession()
        router.start()
        call.start()
        if usesCallKit {
            bridge.reportConnecting()
            // CallKit may have activated the audio session while the call was being minted.
            if audioActivated { call.audioSessionActivated() }
        }
    }

    // MARK: CallKit

    /// Configures the audio category, then asks CallKit for the call (`CXStartCallAction`, handle "Shephrd · <name>").
    /// False when the call can't go on (the stage says why). When CallKit refuses for any reason but another call,
    /// the call goes on without it.
    private func startCallKit() async -> Bool {
        guard usesCallKit else { return true }
        // The category before the start action: CallKit activates the session with it. Never `setActive` here.
        try? EngineRealtimeAudio.configureSession()
        attachCallKit()
        do {
            try await bridge.requestStart(workspaceId: workspaceId, workspaceName: workspaceName)
            return true
        } catch {
            bridge.clearHandlers()
            if let code = (error as? CXErrorCodeRequestTransactionError)?.code,
               code == .maximumCallGroupsReached || code == .callUUIDAlreadyExists {
                stage = .failed("End your other call first, then try again.")
                return false
            }
            usesCallKit = false
            return true
        }
    }

    /// The bridge's handlers: every CallKit action, from the app's buttons or the system's UI, lands here.
    private func attachCallKit() {
        bridge.onStart = { [weak self] in self?.stage == .starting }
        bridge.onSetMuted = { [weak self] muted in self?.call?.setMuted(muted) }
        bridge.onEnd = { [weak self] in self?.endNow() }
        // Hold and resume arrive in #115: nil keeps the call unholdable and fails the action.
        bridge.onSetHeld = nil
        bridge.onActivate = { [weak self] in
            guard let self else { return }
            self.audioActivated = true
            self.call?.audioSessionActivated()
            self.router.update()
        }
        bridge.onDeactivate = { [weak self] in
            guard let self else { return }
            self.audioActivated = false
            self.call?.audioSessionDeactivated()
        }
        bridge.onReset = { [weak self] in
            guard let self else { return }
            self.endReasonOverride = .error
            self.endNote = "The call ended: the phone's calling service restarted."
            self.endNow()
        }
    }

    /// The mint (or the Mac) failed before the call went live: one plain line, and CallKit hears it failed.
    private func failBeforeLive(_ message: String) {
        stage = .failed(message)
        if usesCallKit { bridge.reportEnded(.failed) }
    }

    // MARK: Controls

    /// The End button (and leaving the screen while live). With CallKit it asks for a `CXEndCallAction`, which the
    /// bridge performs by calling `endNow()`; without (or if the request fails), it ends at once.
    func hangUp() {
        guard stage == .live || stage == .starting else { return }
        guard usesCallKit, bridge.callUUID != nil else { endNow(); return }
        guard !endRequested else { return }
        endRequested = true
        Task { [weak self] in
            let asked = await CallKitBridge.shared.requestEnd()
            guard let self else { return }
            self.endRequested = false
            if !asked { self.endNow() }
        }
    }

    /// The mute button. With CallKit it asks for a `CXSetMutedCallAction`, so the lock screen's mute agrees.
    func setMuted(_ muted: Bool) {
        guard let call else { return }
        guard usesCallKit, bridge.callUUID != nil else { call.setMuted(muted); return }
        Task { [weak self] in
            let asked = await CallKitBridge.shared.requestMute(muted)
            if !asked { self?.call?.setMuted(muted) }
        }
    }

    /// Ends the call now (CallKit's end action, or the End button without CallKit). Idempotent.
    private func endNow() {
        switch stage {
        case .live: call?.end()
        case .starting:
            stage = .ended(summaryPosted: false)   // never connected: nothing to post
            if usesCallKit { bridge.reportEnded(.remoteEnded); bridge.clearHandlers() }
        default: break
        }
    }

    // MARK: Ending

    private func ended(_ reason: RealtimeCall.EndReason) {
        removeObservers()
        router.stop()
        let reason = endReasonOverride ?? reason
        if usesCallKit {
            // A no-op when the end came through CallKit (`CXEndCallAction`): the bridge already forgot the call.
            bridge.reportEnded(reason == .error ? .failed : .remoteEnded)
            bridge.clearHandlers()
        }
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
            // Today's spend cap: the server's own plain sentence (how much, and how to raise it).
            case "budget": return refused.error.message
            default: return "The Mac couldn't start the call. Try again in a moment."
            }
        }
        if case LanClient.Failure.unauthorized = error { return LanClient.Failure.unauthorized.errorDescription ?? "" }
        return "Couldn't reach your Mac. Check that the phone is on the same Wi-Fi."
    }

    // MARK: Demo

    /// `-callFixture`: the call screen on a scripted call (`RealtimeCall.demo()`) and a fixture session, no key or Mac.
    /// `callKit` (`-callFixture callkit`): the same call through CallKit (the system call UI, mute and end through
    /// CallKit actions, the fake audio started on `didActivate`), for device QA.
    static func demo(callKit: Bool = false) -> CallController {
        let now = Date().timeIntervalSince1970 * 1000
        let session = CallSession(
            id: "call_fixture", workspaceId: "ws_fixture", workspaceName: "capacitr-app", provider: "openai",
            model: "gpt-realtime-2.1", voice: "marin", clientSecret: nil, expiresAt: now + 60_000,
            url: "wss://example.invalid/v1/realtime", startedAt: now, maxDurationSec: 1800,
            rail: CallRail(
                needsYou: [CallRailItem(id: "att_1", title: "Approve the Share links PR merge", detail: "Share links · PR #412")],
                prs: [StandupPr(url: "https://github.com/example/app/pull/412", number: 412, state: "open", checks: "passing"),
                      StandupPr(url: "https://github.com/example/app/pull/409", number: 409, state: "draft", checks: "pending")]))
        return CallController(demo: session, callKit: callKit)
    }

    /// `-callFixture noKey`: the screen a `no-key` answer leaves.
    static func noKeyFixture() -> CallController {
        let c = demo()
        c.started = true
        c.stage = .failed(noKeyMessage)
        return c
    }
}

/// The call's audio route on the iPhone: the proximity sensor is on only while the output is the built-in receiver
/// (the phone at your ear), and off on the speaker, a headset or AirPods, and on every exit path (`stop`). A route
/// change (AirPods out → the receiver, the route picker, a headset in) only updates it: the call keeps going (the
/// engine rebuilds itself on `AVAudioEngineConfigurationChange`).
@MainActor
final class CallAudioRouter {
    private var observer: NSObjectProtocol?

    func start() {
        guard observer == nil else { return }
        observer = NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.update() }
        }
        update()
    }

    /// Whether the current output is the built-in receiver.
    static var onReceiver: Bool {
        AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .builtInReceiver }
    }

    func update() {
        guard observer != nil else { return }
        UIDevice.current.isProximityMonitoringEnabled = Self.onReceiver
    }

    func stop() {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        UIDevice.current.isProximityMonitoringEnabled = false
    }
}
