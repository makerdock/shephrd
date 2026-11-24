import SwiftUI
import ThinkingOrbs

/// The call screen's orb: Thinking Orbs (MIT, github.com/yogesharc/thinking-orbs, iOS 17+), the same package and the
/// same five-state mapping as the Mac's `OrbView` (mac/Sources/Shephrd/Views/Voice/OrbView.swift), drawn in the
/// phone's ivory ink. `OrbState` is the app's own enum (Wire.swift), not Thinking Orbs'.
struct CallOrb: View {
    var state: OrbState
    var size: CGFloat = 170

    private var look: (state: ThinkingOrbs.OrbState, variant: OrbVariant, speed: Double) {
        switch state {
        case .listening: (.using, .record, 1)
        case .composing: (.reasoning, .default, 1)
        case .searching: (.searching, .default, 1)
        case .connecting: (.working, .gyro, 1)
        case .breathing: (.idle, .blink, 0.5)
        }
    }

    var body: some View {
        let look = look
        Orb(state: look.state, variant: look.variant, size: size, speed: look.speed, label: Self.label(state))
            .foregroundStyle(Theme.text)
            // A state change swaps the engine; a short cross-fade hides the cut between two dot layouts.
            .id(state)
            .transition(.opacity)
            .animation(.easeInOut(duration: 0.25), value: state)
            .frame(width: size, height: size)
    }

    static func label(_ state: OrbState) -> String {
        switch state {
        case .listening: "Listening"
        case .composing: "Agent is speaking"
        case .searching: "Checking the code"
        case .connecting: "Joining the call"
        case .breathing: "Paused, mic muted"
        }
    }

    /// The engine's phase as an orb: connecting → connecting, listening/userSpeaking → listening, agentSpeaking →
    /// composing, thinking/runningTool → searching, muted → breathing.
    static func state(_ phase: RealtimeCall.Phase, muted: Bool) -> OrbState {
        switch phase {
        case .idle, .connecting: return .connecting
        case .ended, .failed: return .breathing
        default: break
        }
        if muted { return .breathing }
        switch phase {
        case .agentSpeaking: return .composing
        case .thinking, .runningTool: return .searching
        default: return .listening
        }
    }
}
