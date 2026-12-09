import AppKit
import SwiftUI
import ThinkingOrbs

/// The voice orb, drawn by Thinking Orbs (MIT, github.com/yogesharc/thinking-orbs). It replaces the hand-drawn Canvas orb.
///
/// The app keeps its own five voice states (design "Voice orb states"), because they say what is happening on the call.
/// Each one maps to the Thinking Orbs state whose motion reads the same:
/// - listening (you are talking) → Using · Record: a dim/bright pulse. It also swells a little with the mic level.
/// - composing (the agent is speaking) → Reasoning: a lit walker hopping across the dots, like a train of thought.
/// - searching (checking the code, waiting for the next question) → Searching: a lens hopping across the face.
/// - connecting (joining the call) → Working · Gyro: a ring of light sweeping a wobbling sphere.
/// - breathing (paused, mic muted) → Idle · Blink at half speed: a slow spin that blinks.
///
/// Thinking Orbs tunes its dot count and size per point size, so one orb reads the same at 130pt and at 170pt.
/// Speed is part of its clock key, so it is fixed per state rather than driven by the mic level (that would make it jump).
struct OrbView: View {
    var state: OrbState
    var level: Double = 0
    var size: CGFloat = 160

    private var look: (state: ThinkingOrbs.OrbState, variant: OrbVariant, speed: Double) {
        switch state {
        case .listening: (.using, .record, 1)
        case .composing: (.reasoning, .default, 1)
        case .searching: (.searching, .default, 1)
        case .connecting: (.working, .gyro, 1)
        case .breathing: (.idle, .blink, 0.5)
        }
    }

    /// How much the orb swells with your voice while listening: at most 8%.
    private var swell: CGFloat { state == .listening ? 1 + 0.08 * CGFloat(min(max(level, 0), 1)) : 1 }

    var body: some View {
        let look = look
        Orb(state: look.state, variant: look.variant, size: size, speed: look.speed, label: label)
            // Aqua redesign: the orb is ink (dark dots on paper, light dots on the dark page), never aqua: it is not
            // something waiting on you.
            .foregroundStyle(Theme.ink)
            .scaleEffect(swell)
            .motion(Motion.quick, value: swell)
            // A state change swaps the engine; a short cross-fade hides the cut between two dot layouts.
            .id(state)
            .transition(.opacity)
            .motion(Motion.standard, value: state)
            .frame(width: size, height: size)
    }

    private var label: String {
        switch state {
        case .listening: "Listening"
        case .composing: "Agent is speaking"
        case .searching: "Checking the code"
        case .connecting: "Joining the call"
        case .breathing: "Paused, mic muted"
        }
    }
}

/// The design's "Voice orb states" panel: every voice state side by side, with its Thinking Orbs look. Used by `--orbs`
/// (a gallery window for checking the mapping) and handy in previews.
struct OrbStatesPanel: View {
    var size: CGFloat = 96

    var body: some View {
        HStack(spacing: 14) {
            ForEach(OrbState.allCases, id: \.self) { s in
                VStack(spacing: 10) {
                    OrbView(state: s, size: size)
                        .frame(maxWidth: .infinity, minHeight: size + 40)
                    Text(title(s)).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                    Text("state=\"\(s.rawValue)\"").font(Theme.mono(11)).foregroundStyle(Theme.textFaint)
                }
                .padding(.vertical, 22)
                .frame(maxWidth: .infinity)
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard).strokeBorder(Theme.line))
            }
        }
    }

    private func title(_ s: OrbState) -> String {
        switch s {
        case .listening: "You are talking"
        case .composing: "Agent is speaking"
        case .searching: "Checking the code"
        case .connecting: "Joining the call"
        case .breathing: "Paused, mic muted"
        }
    }
}

/// Renders `OrbStatesPanel` off screen with `ImageRenderer`, for verifying the orbs without opening a window or capturing
/// the screen. Writes `orbs-1.png` … `orbs-3.png`, about 0.4 s apart so the motion is visible, then exits.
@MainActor
enum OrbSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        var ok = true
        for i in 1...3 {
            let view = OrbStatesPanel(size: 110).padding(28).frame(width: 900, height: 280).background(Theme.page)
                .environment(\.colorScheme, SnapshotScheme.current)
            let r = ImageRenderer(content: view)
            r.scale = 2
            if let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
               let png = rep.representation(using: .png, properties: [:]) {
                try? png.write(to: url.appendingPathComponent("orbs-\(i).png"))
                print(url.appendingPathComponent("orbs-\(i).png").path)
            } else {
                ok = false
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.4))
        }
        exit(ok ? 0 : 1)
    }
}
