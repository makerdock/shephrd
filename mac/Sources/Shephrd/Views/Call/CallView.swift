import SwiftUI

/// The calling screen (design "Herdr Dashboard" → Agent Chat Section: "Workspace voice call", "Project voice panel",
/// orb states), opened by clicking a standup card on the Overview. Left: the title with a live timer, the orb
/// (`OrbView`, its state from the call's phase), the agent's current line, the "You, speaking" card, and the controls
/// (mute, End call, keyboard for a typed turn). Right: the "On this call" rail: the Workspace's Needs-you items, its
/// open PRs, and each action the agent took, with ✓ as it lands. No "Question n of m" bar (calls aren't interviews).
struct CallView: View {
    @ObservedObject var controller: CallController
    var onClose: () -> Void = {}

    static let size = CGSize(width: 1080, height: 700)

    var body: some View {
        HStack(spacing: 0) {
            Group {
                if let call = controller.call {
                    CallMainColumn(controller: controller, call: call, onClose: onClose)
                } else {
                    CallStartColumn(controller: controller, onClose: onClose)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            // Aqua redesign: the call follows the window's appearance (paper and ink, the orb in ink) instead of a
            // dark stage: it is built from the same tokens as every page, and its rail is a detail column on the
            // sidebar's ground. The call starting swaps the joining screen for the call (`Motion.pageSwap`).
            .background(Theme.page)
            .motion(Motion.page, value: controller.call == nil)
            Rectangle().fill(Theme.line).frame(width: 1)
            Group {
                if let call = controller.call {
                    CallRailView(rail: controller.session?.rail ?? CallRail(), call: call)
                } else {
                    CallRailView(rail: controller.session?.rail ?? CallRail(), call: nil)
                }
            }
            .frame(width: 320)
            .frame(maxHeight: .infinity)
            .background(Theme.canvas)
        }
        .frame(minWidth: 900, idealWidth: Self.size.width, minHeight: 600, idealHeight: Self.size.height)
    }
}

// MARK: Header

/// "● lumen-app  Workspace agent" over "In a voice call · 06:12".
private struct CallHeader: View {
    var name: String
    var live: Bool
    var detail: String
    var onClose: (() -> Void)?

    var body: some View {
        // Aqua redesign: the Workspace's name as a page title (bold, tight) with the "Workspace agent" tag, and the
        // call's state as its status sentence; the live dot stays small and red.
        HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .center, spacing: 10) {
                    Text(name).font(Theme.font(34, .bold)).tracking(-1.5).foregroundStyle(Theme.textStrong).lineLimit(1)
                    PageTag(text: "Workspace agent")
                }
                HStack(spacing: 8) {
                    Circle().fill(live ? Theme.destructive : Theme.iconFaint).frame(width: 8, height: 8)
                    Text(detail).font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong).monospacedDigit()
                        .contentTransition(.numericText())
                }
                .motion(Motion.standard, value: live)
            }
            Spacer(minLength: 0)
            if let onClose {
                Button(action: onClose) {
                    Image(systemName: "xmark").font(.system(size: 11, weight: .semibold))
                }
                .buttonStyle(PageCapsuleStyle(horizontal: 0)).help("Close").accessibilityLabel("Close")
                .motionTransition(.opacity)
            }
        }
        .padding(.horizontal, 40)
        .padding(.top, 30)
    }
}

// MARK: Before the call exists

/// While `POST /api/calls` is in flight, and when it failed (the no-key message, a provider error).
private struct CallStartColumn: View {
    @ObservedObject var controller: CallController
    var onClose: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            CallHeader(name: controller.workspaceName, live: controller.stage == .starting,
                       detail: controller.stage == .starting ? "Starting a voice call…" : "Call not started",
                       onClose: controller.stage == .starting ? nil : onClose)
            Spacer(minLength: 0)
            switch controller.stage {
            case .couldNotStart(let message):
                VStack(spacing: 16) {
                    // (Aqua redesign: the glyph in an outlined circle, no tinted disc; Close is an outlined capsule.)
                    Image(systemName: "phone.down").font(.system(size: 20)).foregroundStyle(Theme.warning)
                        .frame(width: 52, height: 52).overlay(Circle().strokeBorder(Theme.line))
                    Text(message).font(Theme.font(16)).foregroundStyle(Theme.textStrong).multilineTextAlignment(.center)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true).frame(maxWidth: 460)
                    Button("Close", action: onClose).buttonStyle(PageCapsuleStyle(height: 34, horizontal: 16))
                        .keyboardShortcut(.cancelAction)
                }
                .motionTransition(Motion.pageSwap)
            default:
                VStack(spacing: 18) {
                    OrbView(state: .connecting, size: 170)
                    Text("JOINING THE CALL").font(Theme.font(11.5, .medium)).tracking(1.2).foregroundStyle(Theme.text)
                }
                .motionTransition(Motion.pageSwap)
            }
            Spacer(minLength: 0)
            CallControls(muted: false, enabled: false, showKeyboard: false,
                         onMute: {}, onEnd: { controller.hangUp(); onClose() }, onKeyboard: {})
                .opacity(controller.stage == .starting ? 1 : 0)
                .padding(.bottom, 30)
        }
        // Starting → could not start.
        .motion(Motion.page, value: controller.stage == .starting)
    }
}

// MARK: The call

private struct CallMainColumn: View {
    @ObservedObject var controller: CallController
    @ObservedObject var call: RealtimeCall
    var onClose: () -> Void
    @State private var typing = false
    @State private var typed = ""
    @FocusState private var typedFocus: Bool

    private var live: Bool {
        switch call.phase {
        case .ended, .failed: return false
        default: return true
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            CallHeader(name: controller.workspaceName, live: live, detail: detail, onClose: live ? nil : onClose)
            Spacer(minLength: 12)
            VStack(spacing: 22) {
                OrbView(state: CallController.orbState(call.phase, muted: call.isMuted), size: 170)
                VStack(spacing: 12) {
                    Text(caption).font(Theme.font(11.5, .medium)).tracking(1.2).foregroundStyle(Theme.text)
                        .contentTransition(.opacity)
                    if !agentLine.isEmpty {
                        // The agent's line is set like a page title: bold and tight. (It is streamed text, so it
                        // is not animated word by word.)
                        Text(agentLine).font(Theme.font(28, .bold)).tracking(-0.9).foregroundStyle(Theme.textStrong)
                            .multilineTextAlignment(.center).lineLimit(4)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: 620)
                            .motionTransition(.opacity)
                    }
                }
                if !call.liveUserText.isEmpty {
                    YouSpeakingCard(text: call.liveUserText)
                }
                if case .failed(let message) = call.phase {
                    Text(message).font(Theme.font(13)).foregroundStyle(Theme.warning).multilineTextAlignment(.center)
                        .frame(maxWidth: 480)
                        .motionTransition(Motion.item)
                }
                if !live { endNote.motionTransition(Motion.item) }
            }
            .padding(.horizontal, 40)
            .motion(Motion.standard, value: call.liveUserText.isEmpty)
            // The call's phase changing (joining → listening → thinking → speaking → ended): the caption cross-fades,
            // the first line and the end note settle in.
            .motion(Motion.standard, value: caption)
            .motion(Motion.standard, value: agentLine.isEmpty)
            .motion(Motion.standard, value: live)
            Spacer(minLength: 12)
            if typing && live { typedTurn.padding(.bottom, 14).motionTransition(Motion.item) }
            if live {
                CallControls(muted: call.isMuted, enabled: true, showKeyboard: typing,
                             onMute: { call.setMuted(!call.isMuted) },
                             onEnd: { controller.hangUp() },
                             onKeyboard: { withAnimation(Motion.standard) { typing.toggle() }; typedFocus = typing })
                    .padding(.bottom, 30)
                    .motionTransition(.opacity)
            } else {
                Button("Close", action: onClose).buttonStyle(PageCapsuleStyle(height: 34, horizontal: 16))
                    .keyboardShortcut(.cancelAction)
                    .padding(.bottom, 34)
                    .motionTransition(.opacity)
            }
        }
        .motion(Motion.standard, value: live)
    }

    /// The call's phase lives here: "In a voice call · 06:12 · Listening", then "Call ended · 04:12".
    private var detail: String {
        let time = CallController.clock(call.elapsed)
        if !live { return "Call ended · \(time)" }
        if call.phase == .connecting { return "Connecting… · \(time)" }
        return "In a voice call · \(time) · \(phaseLabel)"
    }

    /// What the call is doing now, for the header: "Listening", "You're talking", "Checking project state"…
    private var phaseLabel: String {
        if call.isMuted { return "Muted" }
        switch call.phase {
        case .idle, .connecting: return "Joining"
        case .listening: return "Listening"
        case .userSpeaking: return "You're talking"
        case .thinking: return "Thinking"
        case .agentSpeaking: return "Agent speaking"
        case .runningTool(let name): return "Checking \(name.replacingOccurrences(of: "_", with: " "))"
        case .ended, .failed: return "Ended"
        }
    }

    /// Who said the headline under it: always the agent. With no line yet, what the call is doing (joining).
    private var caption: String {
        if !agentLine.isEmpty { return "WORKSPACE AGENT" }
        if !live { return "CALL ENDED" }
        return call.phase == .connecting || call.phase == .idle ? "JOINING THE CALL" : phaseLabel.uppercased()
    }

    /// The agent's sentence being spoken, else the last thing it said.
    private var agentLine: String {
        if !call.liveAgentText.isEmpty { return call.liveAgentText.trimmingCharacters(in: .whitespaces) }
        return call.transcript.last(where: { $0.who == .agent })?.text ?? ""
    }

    @ViewBuilder private var endNote: some View {
        let text: String = {
            if controller.isDemo { return "Demo call: nothing was sent." }
            if controller.ending { return "Posting the summary to the Workspace agent chat…" }
            if let r = controller.endResult { return r.summaryPosted ? "Summary posted to the Workspace agent chat." : "The call ended; no summary was posted." }
            return "The call ended."
        }()
        Text(text).font(Theme.font(13)).foregroundStyle(Theme.text)
            .contentTransition(.opacity)
    }

    /// (Aqua redesign: the mock's `.field`, a capsule with an ink border and the round ink send button.)
    private var typedTurn: some View {
        HStack(spacing: 8) {
            TextField("Type to the agent", text: $typed)
                .textFieldStyle(.plain)
                .font(Theme.font(14))
                .foregroundStyle(Theme.textStrong)
                .focused($typedFocus)
                .onSubmit(sendTyped)
            Button(action: sendTyped) {
                Image(systemName: "arrow.up").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.onInk)
                    .frame(width: 30, height: 30).background(Circle().fill(typed.isEmpty ? Theme.iconFaint : Theme.ink))
            }
            .buttonStyle(.plain).disabled(typed.trimmingCharacters(in: .whitespaces).isEmpty)
            .help("Send").accessibilityLabel("Send")
            .motion(Motion.quick, value: typed.isEmpty)
        }
        .padding(.leading, 18).padding(.trailing, 7)
        .frame(height: 44)
        .overlay(Capsule().strokeBorder(Theme.ink, lineWidth: 1.5))
        .frame(maxWidth: 520)
    }

    private func sendTyped() {
        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        call.sendText(text)
        typed = ""
    }
}

/// "You, speaking": what the user is saying, live.
private struct YouSpeakingCard: View {
    var text: String

    var body: some View {
        // Aqua redesign: your own words are ink with paper text, like your chat bubble.
        VStack(alignment: .leading, spacing: 6) {
            Text("You, speaking").font(Theme.font(12, .semibold)).foregroundStyle(Theme.onInk.opacity(0.72))
            Text(text.trimmingCharacters(in: .whitespaces) + "…").font(Theme.font(15)).foregroundStyle(Theme.onInk)
                .lineLimit(4).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 18).padding(.vertical, 14)
        .frame(maxWidth: 520)
        .background(RoundedRectangle(cornerRadius: Theme.radiusCard).fill(Theme.ink))
        .motionTransition(Motion.item)
    }
}

/// Mute · End call (red pill) · keyboard.
private struct CallControls: View {
    var muted: Bool
    var enabled: Bool
    var showKeyboard: Bool
    var onMute: () -> Void
    var onEnd: () -> Void
    var onKeyboard: () -> Void

    var body: some View {
        HStack(spacing: 14) {
            round(muted ? "mic.slash.fill" : "mic.fill", active: muted, help: muted ? "Unmute" : "Mute", action: onMute)
                .disabled(!enabled)
            // Aqua redesign: the red pill with white text is now the primary ink capsule; status colours stay small,
            // so only the hang-up glyph is destructive.
            Button(action: onEnd) {
                HStack(spacing: 8) {
                    Image(systemName: "phone.down.fill").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.destructive)
                    Text("End call")
                }
            }
            .buttonStyle(PageCapsuleStyle(kind: .ink, height: 44, horizontal: 24, size: 15))
            .help("End the call")
            .accessibilityLabel("End call")
            round("keyboard", active: showKeyboard, help: showKeyboard ? "Hide the keyboard" : "Type instead", action: onKeyboard)
                .disabled(!enabled)
        }
        .opacity(enabled ? 1 : 0.85)
    }

    private func round(_ symbol: String, active: Bool, help: String, action: @escaping () -> Void) -> some View {
        // (Aqua redesign: `CircleButton`, the outlined circle voice mode uses; ink while it is on.)
        CircleButton(system: symbol, help: help, active: active, action: action)
    }
}

// MARK: Rail

/// "On this call": Needs-you items, open PRs, then each action taken with ✓ (✗ when it failed), newest last.
private struct CallRailView: View {
    @Environment(\.renderingSnapshot) private var snapshot
    var rail: CallRail
    var call: RealtimeCall?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // (Aqua redesign: the rail is a detail column; its sections carry `DetailHead`s, so this is its title.)
            Text("On this call").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                .padding(.horizontal, 22).padding(.top, 30).padding(.bottom, 18)
            // ImageRenderer can't draw an NSScrollView: the snapshot draws the rail whole.
            if snapshot { content } else { ScrollView { content }.scrollIndicators(.automatic) }
        }
        // Top-aligned, level with the call header (the design's rail), never centred in the column.
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 22) {
            section("Needs you", count: rail.needsYou.count) {
                if rail.needsYou.isEmpty { empty("Nothing is waiting on you.") }
                ForEach(rail.needsYou) { item in
                    // (Aqua redesign: the needs-you mark is the aqua round check, not a warning glyph.)
                    HStack(alignment: .top, spacing: 10) {
                        RoundCheck(mark: .needsYou, size: 15).padding(.top, 1)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.title).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(2)
                            if let d = item.detail, !d.isEmpty {
                                Text(d).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(2)
                            }
                        }
                    }
                }
            }
            section("Open PRs", count: rail.prs.count) {
                if rail.prs.isEmpty { empty("No open pull requests.") }
                ForEach(rail.prs, id: \.url) { pr in
                    HStack(spacing: 8) {
                        StandupPRChip(pr: pr)
                        Text(prDetail(pr)).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
                    }
                }
            }
            section("Actions taken", count: call?.actions.count ?? 0) {
                let actions = call?.actions ?? []
                if actions.isEmpty { empty("What the agent does on this call shows here.") }
                ForEach(actions) { a in
                    HStack(alignment: .top, spacing: 10) {
                        RoundCheck(mark: a.ok ? .done : .failed, size: 15).padding(.top, 1)
                        Text(a.label).font(Theme.font(13.5)).foregroundStyle(Theme.textStrong).lineLimit(3)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                        Text(Fmt.clock(a.at.timeIntervalSince1970 * 1000)).font(Theme.mono(11)).foregroundStyle(Theme.text)
                    }
                    .motionTransition(Motion.item)
                }
            }
            .motion(Motion.standard, value: call?.actions.count ?? 0)
        }
        .padding(.horizontal, 22)
        .padding(.bottom, 24)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func prDetail(_ pr: StandupPr) -> String {
        [pr.state == "draft" ? "Draft" : nil, pr.checks.map { "checks \($0)" }].compactMap { $0 }.joined(separator: " · ")
    }

    private func empty(_ text: String) -> some View {
        Text(text).font(Theme.font(12.5)).foregroundStyle(Theme.text)
    }

    /// (Aqua redesign: a `DetailHead`, bold over an ink rule with the count at the right, not an uppercase caption.)
    private func section<C: View>(_ title: String, count: Int, @ViewBuilder _ body: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            DetailHead(title: title, note: count > 0 ? "\(count)" : nil)
            body()
        }
    }
}
