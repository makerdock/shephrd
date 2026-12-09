import AVKit
import SwiftUI

/// The full-screen call with a Workspace's agent (the Mac's "Workspace voice call", Wonder "Herdr Dashboard" → Agent
/// Chat Section, at phone size; there is no iPhone artboard). Presented by the Overview's standup card tap as a
/// `fullScreenCover`. Top to bottom: Chat · the Workspace's name and the call's timer · the orb · what the agent is
/// saying · the "You, speaking" card · a compact "On this call" list (this Workspace's Needs-you cards, its open PRs, and
/// each action the agent took, ✓ as it lands) · the controls: mute, End call (red pill), keyboard (a typed turn).
///
/// Chat opens the Workspace agent chat in a sheet over the call, so the call keeps going. The route button (top right,
/// `AVRoutePickerView`) picks the speaker, the receiver, AirPods or a headset. Mute and End go through
/// `CallController`, which sends them as CallKit actions so the lock screen and the Dynamic Island agree. When the call is over (or never
/// started: no key, no mic, no Mac), the screen says so in one plain line and offers Open chat / Done.
///
/// Hold and reconnect (#115): the header subtitle says "On hold" while the call is held (a phone call, Siri),
/// "Paused · tap to resume" when an interruption ended without the system's go-ahead (a button under the orb takes it
/// off hold), and "Reconnecting…" while a dropped socket reconnects.
struct CallScreen: View {
    let controller: CallController
    /// Closes the call screen and opens the Workspace agent chat in the app.
    var onOpenChat: () -> Void
    /// Closes the call screen.
    var onClose: () -> Void

    var body: some View {
        ZStack {
            Theme.bg.ignoresSafeArea()
            switch controller.stage {
            case .starting:
                CallStatusView(controller: controller, orb: .connecting, title: "Calling the Workspace agent…", detail: nil,
                               onOpenChat: onOpenChat, onClose: { controller.hangUp(); onClose() }, closeTitle: "Cancel")
                    .motionTransition(Motion.pageSwap)
            case .live:
                if let call = controller.call {
                    LiveCallView(controller: controller, call: call)
                        .motionTransition(Motion.pageSwap)
                }
            case .ended(let posted):
                CallStatusView(controller: controller, orb: nil, title: "Call ended", detail: Self.endedDetail(controller, posted: posted),
                               onOpenChat: onOpenChat, onClose: onClose, closeTitle: "Done")
                    .motionTransition(Motion.pageSwap)
            case .failed(let message):
                CallStatusView(controller: controller, orb: nil, title: "The call didn't start", detail: message,
                               onOpenChat: onOpenChat, onClose: onClose, closeTitle: "Close")
                    .motionTransition(Motion.pageSwap)
            }
        }
        // Aqua redesign: the call screen stays dark in both appearances (the app follows the system everywhere else);
        // on it `Theme` resolves to its dark values, so ink is the light one. Its stages swap with `Motion.pageSwap`.
        .motion(Motion.page, value: Self.stageKey(controller.stage))
        .preferredColorScheme(.dark)
        .task { await controller.start() }
        // The screen went away under a live call (a server switch rebuilt the home): don't leave the mic open.
        .onDisappear { controller.hangUp() }
    }

    /// The stage as a small number, for the stage swap's animation (`Stage` carries payloads).
    private static func stageKey(_ stage: CallController.Stage) -> Int {
        switch stage {
        case .starting: return 0
        case .live: return 1
        case .ended: return 2
        case .failed: return 3
        }
    }

    private static func endedDetail(_ c: CallController, posted: Bool?) -> String {
        let summary: String
        if c.isDemo {
            summary = "Demo call: nothing was posted."
        } else {
            switch posted {
            case nil: summary = "Posting the summary to the Workspace agent chat…"
            case true?: summary = "The summary is in the Workspace agent chat."
            case false?: summary = "No summary was posted."
            }
        }
        return [c.endNote, summary].compactMap { $0 }.joined(separator: "\n")
    }
}

/// Mm:ss (h:mm:ss past an hour).
func callClock(_ t: TimeInterval) -> String {
    let s = max(Int(t), 0)
    return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, (s / 60) % 60, s % 60) : String(format: "%02d:%02d", s / 60, s % 60)
}

// MARK: - Live

private struct LiveCallView: View {
    let controller: CallController
    @ObservedObject var call: RealtimeCall
    @State private var chatOpen = false
    @State private var typing = false
    @State private var draft = ""
    @FocusState private var fieldFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            CallHeader(name: controller.workspaceName, elapsed: call.elapsed, phase: phaseLabel, onChat: { chatOpen = true })
            Spacer(minLength: 8)
            CallOrb(state: orb, size: 160)
            if controller.needsTapToResume {
                Button { controller.tapToResume() } label: {
                    Label("Paused · tap to resume", systemImage: "play.fill")
                        .font(Theme.text(.subheadline, .semibold))
                        .foregroundStyle(Theme.text)
                        .padding(.horizontal, 16).padding(.vertical, 8)
                        .background(Theme.surface2, in: Capsule())
                }
                .buttonStyle(.plain)
                .padding(.top, 12)
            }
            // The caption names whose line is below it (always the agent's); the call's phase is in the header.
            Text("Workspace agent".uppercased())
                .font(Theme.text(.caption, .semibold)).tracking(1.2).foregroundStyle(Theme.text3)
                .padding(.top, 18)
                .accessibilityHidden(true)
            agentLine.padding(.top, 8)
            if !call.liveUserText.isEmpty || call.phase == .userSpeaking {
                YouSpeakingCard(text: call.liveUserText).padding(.top, 14).transition(.opacity)
            }
            Spacer(minLength: 12)
            OnThisCallList(rail: controller.session?.rail, actions: call.actions)
            if typing { typeRow.padding(.top, 10) }
            controls.padding(.top, 14).padding(.bottom, 8)
        }
        .padding(.horizontal, Theme.Space.margin)
        .motion(value: call.liveUserText.isEmpty)
        .motion(value: typing)
        .sheet(isPresented: $chatOpen) {
            NavigationStack {
                ChatView(workspaceId: controller.workspaceId)
                    .navigationTitle(controller.workspaceName)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) { Button("Back to call") { chatOpen = false } }
                    }
            }
        }
    }

    /// Held reads as muted (breathing); reconnecting is `.connecting` in the engine, so the orb shows connecting.
    private var orb: OrbState { CallOrb.state(call.phase, muted: call.isMuted || call.isHeld) }

    /// The call's phase, in the header subtitle ("Workspace agent · 00:14 · Listening").
    private var phaseLabel: String {
        if call.isReconnecting { return "Reconnecting…" }
        if controller.needsTapToResume { return "Paused · tap to resume" }
        if call.isHeld { return "On hold" }
        if call.isMuted { return "Muted" }
        switch call.phase {
        case .connecting, .idle: return "Joining"
        case .agentSpeaking: return "Speaking"
        case .userSpeaking: return "Listening"
        case .thinking: return "Thinking"
        case .runningTool: return "Checking"
        default: return "Listening"
        }
    }

    /// The agent's current sentence, else its last finished one.
    @ViewBuilder private var agentLine: some View {
        let live = call.liveAgentText.trimmingCharacters(in: .whitespacesAndNewlines)
        let text = live.isEmpty ? (call.transcript.last { $0.who == .agent }?.text ?? "") : live
        Text(text.isEmpty ? " " : text)
            .font(Theme.text(.title3, .semibold)).foregroundStyle(Theme.text)
            .multilineTextAlignment(.center)
            .lineLimit(5)
            .minimumScaleFactor(0.8)
            .frame(maxWidth: .infinity)
            .animation(nil, value: text)
            .accessibilityLabel(text.isEmpty ? "" : "Agent: \(text)")
    }

    private var typeRow: some View {
        HStack(spacing: 8) {
            TextField("Type to the agent", text: $draft, axis: .vertical)
                .lineLimit(1...4)
                .focused($fieldFocused)
                .submitLabel(.send)
                .onSubmit(send)
                .padding(.horizontal, 14).padding(.vertical, 10)
                .card(radius: Theme.Radius.bubble, fill: Theme.surface2)
            Button(action: send) {
                Image(systemName: "arrow.up").font(Theme.font(15, .bold))
                    .foregroundStyle(Theme.onAccent)
                    .frame(width: 36, height: 36)
                    .background(Theme.accent, in: Circle())
            }
            .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityLabel("Send")
        }
    }

    private func send() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        call.sendText(text)
        draft = ""
    }

    private var controls: some View {
        HStack(spacing: 18) {
            CallRoundButton(systemImage: call.isMuted ? "mic.slash.fill" : "mic.fill", on: call.isMuted,
                            label: call.isMuted ? "Unmute" : "Mute") { controller.setMuted(!call.isMuted) }
            Button { controller.hangUp() } label: {
                Label("End call", systemImage: "phone.down.fill")
                    .font(Theme.text(.headline))
                    // White on the hang-up red: this screen is always dark, and the red is the theme's `destructive`.
                    .foregroundStyle(.white)
                    .padding(.horizontal, 26)
                    .frame(height: 52)
                    .background(Theme.destructive, in: Capsule())
            }
            .buttonStyle(.plain)
            CallRoundButton(systemImage: "keyboard", on: typing, label: typing ? "Hide keyboard" : "Type instead") {
                typing.toggle()
                fieldFocused = typing
            }
        }
        .frame(maxWidth: .infinity)
    }
}

/// Chat on its own row, then the Workspace's name over "Workspace agent · 03:12 · Listening" with a red live dot.
private struct CallHeader: View {
    let name: String
    let elapsed: TimeInterval
    /// The call's phase ("Listening", "Speaking", "Muted"…).
    let phase: String
    var onChat: () -> Void

    var body: some View {
        // Chat on its own row, so the title and subtitle get the full width and never run under the button. The
        // subtitle shrinks a little on a narrow phone, then truncates.
        VStack(spacing: 10) {
            HStack {
                chatButton
                Spacer()
                CallRouteButton()
                    .frame(width: 34, height: 34)
                    .background(Theme.surface2, in: Circle())
                    .overlay(Circle().strokeBorder(Theme.line, lineWidth: Theme.hairline))
            }
            VStack(spacing: 3) {
                Text(name).font(Theme.text(.headline)).foregroundStyle(Theme.text).lineLimit(1)
                HStack(spacing: 6) {
                    Circle().fill(Theme.destructive).frame(width: 7, height: 7)
                    Text("Workspace agent · \(callClock(elapsed)) · \(phase)").font(Theme.text(.caption).monospacedDigit()).foregroundStyle(Theme.text2)
                        .lineLimit(1).minimumScaleFactor(0.75).truncationMode(.tail)
                }
            }
            .frame(maxWidth: .infinity)
            .accessibilityElement(children: .combine)
        }
        .padding(.top, 8)
    }

    private var chatButton: some View {
        Button(action: onChat) {
            Label("Chat", systemImage: "bubble.left.and.bubble.right")
                .font(Theme.text(.subheadline, .semibold))
        }
        .buttonStyle(CapsuleButtonStyle(filled: false, height: 34))
        .fixedSize()
        .accessibilityHint("Opens the Workspace agent chat; the call keeps going")
    }
}

/// The audio route picker (speaker, receiver, AirPods, a headset): the system's `AVRoutePickerView`, in the call's ink.
private struct CallRouteButton: UIViewRepresentable {
    func makeUIView(context: Context) -> AVRoutePickerView {
        let picker = AVRoutePickerView()
        picker.tintColor = UIColor(Theme.text)
        picker.activeTintColor = UIColor(Theme.accent)
        picker.prioritizesVideoDevices = false
        picker.accessibilityLabel = "Audio route"
        return picker
    }

    func updateUIView(_ uiView: AVRoutePickerView, context: Context) {}
}

/// What the mic is hearing, live: "You, speaking".
private struct YouSpeakingCard: View {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Image(systemName: "waveform").font(Theme.text(.caption, .semibold)).foregroundStyle(Theme.accent)
                Text("You, speaking").font(Theme.text(.caption, .semibold)).foregroundStyle(Theme.text2)
            }
            Text(text.isEmpty ? "…" : text).font(Theme.text(.subheadline)).foregroundStyle(Theme.text)
                .lineLimit(3).frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(12)
        .card(radius: Theme.Radius.group)
        .accessibilityElement(children: .combine)
    }
}

/// The compact "On this call" list: Needs-you cards (amber), open PRs (pills), then each action taken (✓ or ✗).
private struct OnThisCallList: View {
    let rail: CallRail?
    let actions: [RealtimeActionItem]

    var body: some View {
        let needs = rail?.needsYou ?? []
        let prs = (rail?.prs ?? []).filter { $0.number != nil }
        if !needs.isEmpty || !prs.isEmpty || !actions.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Text("ON THIS CALL").font(Theme.text(.caption2, .semibold)).foregroundStyle(Theme.text3).tracking(0.5)
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(needs) { item in
                            row(icon: "exclamationmark.circle.fill", tint: Theme.needsText, title: item.title, detail: item.detail)
                        }
                        if !prs.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(prs, id: \.url) { pr in
                                        if let n = pr.number { PRPill(number: n, state: ProjectStandupCard.prState(pr.state)) }
                                    }
                                }
                            }
                        }
                        ForEach(actions) { a in
                            row(icon: a.ok ? "checkmark.circle.fill" : "xmark.circle.fill", tint: a.ok ? Theme.done : Theme.destructive,
                                title: a.label, detail: nil)
                                .motionTransition(Motion.item)
                        }
                    }
                    .motion(value: actions.count)
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(maxHeight: 150)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card(radius: Theme.Radius.group)
        }
    }

    private func row(icon: String, tint: Color, title: String, detail: String?) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: icon).font(Theme.text(.footnote)).foregroundStyle(tint)
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(Theme.text(.footnote)).foregroundStyle(Theme.text).lineLimit(2)
                if let detail { Text(detail).font(Theme.text(.caption)).foregroundStyle(Theme.text3).lineLimit(1) }
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }
}

/// A 52pt round control (mute, keyboard); `on` fills it ivory.
private struct CallRoundButton: View {
    let systemImage: String
    let on: Bool
    let label: String
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(Theme.font(19, .semibold))
                .foregroundStyle(on ? Theme.bg : Theme.text)
                .frame(width: 52, height: 52)
                .background(on ? Theme.text : Theme.surface2, in: Circle())
                .overlay(Circle().strokeBorder(Theme.line, lineWidth: Theme.hairline))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

// MARK: - Starting / ended / failed

/// Everything but the live call: an orb while starting, else a phone glyph; a title, one plain line, and the buttons.
private struct CallStatusView: View {
    let controller: CallController
    let orb: OrbState?
    let title: String
    let detail: String?
    var onOpenChat: () -> Void
    var onClose: () -> Void
    var closeTitle: String

    var body: some View {
        VStack(spacing: 16) {
            Text(controller.workspaceName).font(Theme.text(.headline)).foregroundStyle(Theme.text2).padding(.top, 8)
            Spacer()
            if let orb {
                CallOrb(state: orb, size: 160)
            } else {
                Image(systemName: "phone.down.circle")
                    .font(Theme.font(64, .light)).foregroundStyle(Theme.text3)
                    .accessibilityHidden(true)
            }
            Text(title).font(Theme.text(.title3, .semibold)).foregroundStyle(Theme.text).multilineTextAlignment(.center)
            if case .ended = controller.stage, let call = controller.call, call.elapsed > 0 {
                Text(callClock(call.elapsed)).font(Theme.text(.subheadline).monospacedDigit()).foregroundStyle(Theme.text3)
            }
            if let detail {
                Text(detail).font(Theme.text(.subheadline)).foregroundStyle(Theme.text2)
                    .multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 8)
            }
            Spacer()
            VStack(spacing: 10) {
                Button(action: onOpenChat) { Label("Open chat", systemImage: "bubble.left.and.bubble.right") }
                    .buttonStyle(PrimaryButtonStyle())
                Button(closeTitle, action: onClose)
                    .font(Theme.text(.headline)).foregroundStyle(Theme.text2)
                    .frame(maxWidth: .infinity, minHeight: 44)
            }
            .padding(.bottom, 8)
        }
        .padding(.horizontal, Theme.Space.xxl)
    }
}

#if DEBUG
/// `-callFixture`: the call screen on `CallController.demo()` (a scripted call, fixture rail), no key, no Mac, no
/// CallKit. For simulator screenshots. `-callFixture noKey` shows the no-key screen instead; `-callFixture callkit`
/// runs the same demo through CallKit (the system call UI, CallKit mute and end, the fake audio on `didActivate`),
/// for device QA.
struct CallFixtureScreen: View {
    @State private var controller: CallController = {
        switch CallFixtureScreen.pick {
        case "noKey": return CallController.noKeyFixture()
        case "callkit": return CallController.demo(callKit: true)
        default: return CallController.demo()
        }
    }()

    /// The word after `-callFixture`, if any.
    static var pick: String? {
        let args = ProcessInfo.processInfo.arguments
        return args.firstIndex(of: "-callFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil }
    }

    var body: some View {
        CallScreen(controller: controller, onOpenChat: {}, onClose: {})
    }
}
#endif
