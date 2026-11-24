import Foundation

/// One voice call with a Workspace's agent, started from its standup card on the Overview (`CallView` renders it).
///
/// Live: `POST /api/calls` mints the call (`CallSession`, with a short-lived client secret), then a `RealtimeCall`
/// connects with it. The engine's tool calls go to `POST /api/calls/:id/tool` (an action the server took lands on the
/// rail with ✓), and when the call ends, for any reason, its transcript goes to `POST /api/calls/:id/end`, which posts
/// the summary into the Workspace agent chat. The 30-minute cap is the engine's (`CallSession.maxDurationSec`).
///
/// Demo (`api == nil`: the app's `--demo`, `--call-demo`, `--render-call`): a fixture session and
/// `RealtimeCall.demo()` (fake transport and audio), so the screen runs without a key, a mic or a server.
@MainActor
final class CallController: ObservableObject, Identifiable {
    enum Stage: Equatable {
        /// Waiting for `POST /api/calls`.
        case starting
        /// The call exists: `call` is set (it may still be connecting).
        case live
        /// `POST /api/calls` failed: a plain message (the no-key copy for `no-key`).
        case couldNotStart(String)
    }

    let id = UUID()
    let workspaceId: String
    let workspaceName: String

    @Published private(set) var stage: Stage = .starting
    @Published private(set) var session: CallSession?
    @Published private(set) var call: RealtimeCall?
    /// The end report: nil until `POST /end` answers (or always, in demo).
    @Published private(set) var endResult: CallEndResult?
    @Published private(set) var ending = false

    private let api: APIClient?
    /// Demo only: the rail to show (the app's own Needs-you items and the standup's PRs).
    private let demoRail: CallRail
    private let demoSpeed: Double
    private var started = false
    private var endPosted = false

    /// A live call through `api`.
    init(workspaceId: String, workspaceName: String, api: APIClient) {
        self.workspaceId = workspaceId
        self.workspaceName = workspaceName
        self.api = api
        self.demoRail = CallRail()
        self.demoSpeed = 1
    }

    /// A scripted call with no server: `RealtimeCall.demo()` on a fixture session.
    init(demoWorkspaceId workspaceId: String, workspaceName: String, rail: CallRail, speed: Double = 1) {
        self.workspaceId = workspaceId
        self.workspaceName = workspaceName
        self.api = nil
        self.demoRail = rail
        self.demoSpeed = speed
    }

    var isDemo: Bool { api == nil }

    /// What the call is still doing: true from `start()` until the engine has ended or failed.
    var isLive: Bool {
        switch stage {
        case .starting: return true
        case .couldNotStart: return false
        case .live:
            guard let call else { return true }
            switch call.phase {
            case .ended, .failed: return false
            default: return true
            }
        }
    }

    func start() {
        guard !started else { return }
        started = true
        guard let api else { startDemo(); return }
        Task { [weak self] in
            guard let self else { return }
            do {
                let session = try await api.startCall(workspaceId: workspaceId)
                // Hung up while the call was being minted: close it on the server and connect nothing.
                if case .couldNotStart = stage {
                    _ = try? await api.endCall(callId: session.id, CallEndRequest(transcript: [], reason: "user"))
                    return
                }
                guard let secret = session.clientSecret, !secret.isEmpty, let url = URL(string: session.url) else {
                    stage = .couldNotStart("The call couldn't start: the server didn't hand back a session.")
                    return
                }
                let call = RealtimeCall(config: RealtimeCallConfig(url: url, clientSecret: secret,
                                                                   maxDuration: TimeInterval(session.maxDurationSec)))
                let callId = session.id
                call.toolHandler = { name, arguments, toolCallId in
                    do {
                        let result = try await api.callTool(callId: callId, CallToolRequest(callId: toolCallId, name: name, arguments: arguments))
                        return Self.outcome(result)
                    } catch {
                        return RealtimeToolOutcome(output: "The tool couldn't run: the Shephrd server didn't answer.", actionLabel: nil, ok: false)
                    }
                }
                call.onEnded = { [weak self] reason in self?.postEnd(reason) }
                self.session = session
                self.call = call
                stage = .live
                call.start()
            } catch {
                stage = .couldNotStart(Self.startErrorMessage(error))
            }
        }
    }

    /// End button, and closing the window while the call is live.
    func hangUp() {
        switch stage {
        case .live: call?.end()
        case .starting: stage = .couldNotStart("Call cancelled.")
        case .couldNotStart: break
        }
    }

    /// The screen for a call that couldn't start, without asking the server (`--render-call`'s no-key frame).
    func showStartError(_ message: String) {
        started = true
        stage = .couldNotStart(message)
    }

    private func startDemo() {
        let now = Date().timeIntervalSince1970 * 1000
        let session = CallSession(id: "call_demo0001", workspaceId: workspaceId, workspaceName: workspaceName,
                                  provider: "openai", model: "gpt-realtime-2.1", voice: "marin", clientSecret: nil,
                                  expiresAt: now + 60_000, url: "wss://example.invalid/v1/realtime", startedAt: now,
                                  maxDurationSec: 1800, rail: demoRail)
        let call = RealtimeCall.demo(maxDuration: TimeInterval(session.maxDurationSec), speed: demoSpeed)
        // The scripted `project_state` lands on the rail, as a server action would.
        call.toolHandler = { _, _, _ in
            RealtimeToolOutcome(output: "1 card needs you: approve the share-links PR merge.",
                                actionLabel: "Checked what's blocked", ok: true)
        }
        call.onEnded = { [weak self] reason in self?.postEnd(reason) }
        self.session = session
        self.call = call
        stage = .live
        call.start()
    }

    /// `POST /api/calls/:id/end` with the transcript, once per call.
    private func postEnd(_ reason: RealtimeCall.EndReason) {
        guard !endPosted, let call, let session else { return }
        endPosted = true
        guard let api else { return }
        let body = CallEndRequest(transcript: Self.transcript(call.transcript), reason: reason.rawValue)
        ending = true
        Task { [weak self] in
            let result = try? await api.endCall(callId: session.id, body)
            self?.endResult = result
            self?.ending = false
        }
    }

    // MARK: Mapping (pure; `CallControllerTests`)

    /// A tool's result for the engine: a `failed` action is not ok; any action's label goes on the rail.
    nonisolated static func outcome(_ result: CallToolResult) -> RealtimeToolOutcome {
        RealtimeToolOutcome(output: result.output, actionLabel: result.action?.label, ok: result.action?.status != "failed")
    }

    nonisolated static func transcript(_ lines: [RealtimeLine]) -> [CallTranscriptLine] {
        lines.map { CallTranscriptLine(who: $0.who == .user ? "user" : "agent", text: $0.text, at: ($0.at.timeIntervalSince1970 * 1000).rounded()) }
    }

    /// A server without the call routes (an older Shephrd) answers 404.
    static let callsMissingMessage = "Calls aren't available on this Shephrd server yet. Update Shephrd, then try again."

    static let noKeyMessage = "Calls need an OpenAI API key. A ChatGPT plan doesn't include API use: add a key from an OpenAI Platform account with prepaid credits."

    /// One plain sentence for a failed `POST /api/calls`: the no-key copy, the server's `CallError.message` (a `budget`
    /// refusal's "Today's call budget is used up…" shows as is), or a generic line. Never a status code, a body dump or anything that looks like a key.
    static func startErrorMessage(_ error: Error) -> String {
        if case APIClient.APIError.http(_, let body) = error,
           let data = body.data(using: .utf8),
           let callError = try? JSONDecoder().decode(CallError.self, from: data) {
            if callError.error == "no-key" { return noKeyMessage }
            let message = RealtimeCall.scrub(callError.message).trimmingCharacters(in: .whitespacesAndNewlines)
            if !message.isEmpty { return message }
        }
        // The server answered without the call routes: it's an older Shephrd (calls aren't deployed there yet).
        if case APIClient.APIError.http(404, _) = error { return callsMissingMessage }
        if error is URLError { return "The call couldn't start: the Shephrd server isn't answering." }
        return "The call couldn't start. Try again in a moment."
    }

    /// The orb for a call's phase: connecting → `connecting`, listening/userSpeaking → `listening`, agentSpeaking →
    /// `composing`, thinking/runningTool → `searching`, muted → `breathing` (contract.md "Orb mapping").
    nonisolated static func orbState(_ phase: RealtimeCall.Phase, muted: Bool) -> OrbState {
        switch phase {
        case .idle, .connecting: return .connecting
        case .ended, .failed: return .breathing
        default: break
        }
        if muted { return .breathing }
        switch phase {
        case .listening, .userSpeaking: return .listening
        case .agentSpeaking: return .composing
        default: return .searching
        }
    }

    /// "06:12", or "1:02:05" past an hour.
    nonisolated static func clock(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds))
        if s >= 3600 { return String(format: "%d:%02d:%02d", s / 3600, s % 3600 / 60, s % 60) }
        return String(format: "%02d:%02d", s / 60, s % 60)
    }
}
