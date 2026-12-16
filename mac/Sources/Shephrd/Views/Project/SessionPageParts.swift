import SwiftUI

// Small pieces of the Aqua redesign shared by the Session page, the idea page and the call screens (the mock's `.ck`,
// `.btn`, `.go`, `.alt`, `.tag`, `.det h3` and `.thin` rules in design/redesign/mock/app.css). They live here, not in
// Theme or Components, because those files belong to other parts of the redesign.

/// The mock's round check (`.ck`): an empty ring for something not started, a dashed ring while it runs (`running`, or
/// `working`: a spinning ink arc for something a live agent is doing right now, standing still under Reduce Motion),
/// an ink disc with a check when done, and the aqua fill with an ink border for the one thing that waits on the user.
/// State changes cross-fade and settle (`Motion.standard`).
struct RoundCheck: View {
    enum Mark: Equatable { case open, running, working, done, needsYou, declined, failed, blocked }

    var mark: Mark
    var size: CGFloat = 16
    /// Drawn on the aqua field (a checklist step that needs you): ink and muted come from the field's own tokens.
    var onField = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var ink: Color { onField ? Theme.onField : Theme.ink }
    private var paper: Color { onField ? Theme.field : Theme.onInk }
    private var muted: Color { onField ? Theme.onFieldMuted : Theme.text }

    var body: some View {
        // The outer stack keeps the old and the new glyph on top of each other while one fades into the other.
        ZStack { glyph }
            .frame(width: size, height: size)
            .motion(Motion.standard, value: mark)
    }

    private var glyph: some View {
        ZStack {
            switch mark {
            case .done:
                Circle().fill(ink)
                Image(systemName: "checkmark").font(.system(size: size * 0.5, weight: .heavy)).foregroundStyle(paper)
            case .running:
                Circle().strokeBorder(muted, style: StrokeStyle(lineWidth: 1.5, dash: [2.6, 2.6]))
            case .working:
                if reduceMotion {
                    Circle().strokeBorder(ink.opacity(0.25), lineWidth: 1.5)
                    Circle().trim(from: 0, to: 0.3)
                        .stroke(ink, style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                        .padding(0.75)
                } else {
                    // Ink, as the Workspace list's `TodoCheck.working`: aqua is kept for what waits on the user.
                    Spinner(size: size, color: ink)
                }
            case .needsYou:
                // On the field itself the mark is a solid ink disc (`.check li.need .ck`).
                Circle().fill(onField ? Theme.onField : Theme.field)
                Circle().strokeBorder(ink, lineWidth: 1.5)
            case .declined:
                Circle().strokeBorder(muted, lineWidth: 1.5)
                Image(systemName: "minus").font(.system(size: size * 0.5, weight: .heavy)).foregroundStyle(muted)
            case .failed:
                Circle().strokeBorder(Theme.destructive, lineWidth: 1.5)
                Image(systemName: "xmark").font(.system(size: size * 0.45, weight: .heavy)).foregroundStyle(Theme.destructive)
            case .blocked:
                Circle().strokeBorder(Theme.warning, lineWidth: 1.5)
                Circle().fill(Theme.warning).frame(width: size * 0.38, height: size * 0.38)
            case .open:
                Circle().strokeBorder(muted, lineWidth: 1.5)
            }
        }
        .frame(width: size, height: size)
        .motionTransition(.opacity.combined(with: .scale(scale: 0.7)))
        .id(mark)
    }
}

/// The mock's capsule buttons. `outline` is `.btn` (a hairline capsule, the secondary button), `ink` is `.btn.pri`,
/// `need` is `.btn.need` (the aqua fill, the one button that answers), `onField` is `.go` inside an aqua block (ink
/// fill, aqua text), `quiet` is `.alt` (text alone, a ground on hover), `quietOnField` is `.alt` inside an aqua block,
/// and `destructive` an outlined capsule in the destructive colour. Hover lifts it a point; a disabled one is dimmed.
struct PageCapsuleStyle: ButtonStyle {
    enum Kind { case outline, ink, need, onField, quiet, quietOnField, destructive }

    var kind: Kind = .outline
    var height: CGFloat = 30
    var horizontal: CGFloat = 13
    var size: CGFloat = 13

    func makeBody(configuration: Configuration) -> some View {
        Capsule_(kind: kind, height: height, horizontal: horizontal, size: size, configuration: configuration)
    }

    /// The body, as a view so it can read `isEnabled` and keep its hover flag.
    private struct Capsule_: View {
        var kind: Kind
        var height: CGFloat
        var horizontal: CGFloat
        var size: CGFloat
        var configuration: Configuration
        @Environment(\.isEnabled) private var enabled
        @State private var hovering = false

        var body: some View {
            let lit = hovering && enabled
            configuration.label
                .font(Theme.font(size, weight))
                .foregroundStyle(foreground(lit))
                .lineLimit(1)
                .padding(.horizontal, horizontal)
                .frame(minWidth: height, minHeight: height, maxHeight: height)
                .background(Capsule().fill(fill(lit)))
                .overlay(Capsule().strokeBorder(border(lit), lineWidth: 1))
                .contentShape(Capsule())
                .offset(y: lit && kind != .quiet && kind != .quietOnField ? -1 : 0)
                .opacity(enabled ? (configuration.isPressed ? 0.7 : 1) : 0.45)
                .onHover { hovering = $0 }
                .motion(Motion.quick, value: lit)
                .motion(Motion.quick, value: configuration.isPressed)
                .motion(Motion.standard, value: enabled)
        }

        private var weight: Font.Weight {
            switch kind {
            case .need, .onField, .ink: return .semibold
            default: return .medium
            }
        }

        private func foreground(_ lit: Bool) -> Color {
            switch kind {
            case .outline: return enabled ? Theme.textStrong : Theme.text
            case .ink: return Theme.onInk
            case .need: return Theme.onField
            case .onField: return Theme.field
            case .quiet: return lit ? Theme.textStrong : Theme.text
            case .quietOnField: return lit ? Theme.onField : Theme.onFieldMuted
            case .destructive: return Theme.destructive
            }
        }

        private func fill(_ lit: Bool) -> Color {
            switch kind {
            case .outline, .destructive: return .clear
            case .ink: return Theme.ink
            case .need: return Theme.field
            case .onField: return Theme.onField
            case .quiet: return lit ? Theme.canvas : .clear
            case .quietOnField: return lit ? Theme.onFieldLine : .clear
            }
        }

        private func border(_ lit: Bool) -> Color {
            switch kind {
            case .outline: return lit ? Theme.ink : Theme.line
            case .destructive: return lit ? Theme.destructive : Theme.line
            default: return .clear
            }
        }
    }
}

/// The mock's `.tag`: a 20 pt capsule with a short word ("Done", "Waiting on Brand"). `ink` is the "Needs you" tag
/// on an aqua block; `need` is the aqua tag on paper (the needs-you part of a status line).
struct PageTag: View {
    enum Kind { case plain, ink, need, onField }

    var text: String
    var kind: Kind = .plain

    var body: some View {
        Text(text)
            .font(Theme.font(11, .semibold))
            .foregroundStyle(foreground)
            .lineLimit(1)
            .contentTransition(.numericText())
            .padding(.horizontal, 8)
            .frame(height: 20)
            .background(Capsule().fill(fill))
            .fixedSize()
    }

    private var foreground: Color {
        switch kind {
        case .plain: return Theme.textStrong
        case .ink: return Theme.onInk
        case .need: return Theme.onField
        case .onField: return Theme.field
        }
    }

    private var fill: Color {
        switch kind {
        case .plain: return Theme.raised
        case .ink: return Theme.ink
        case .need: return Theme.field
        case .onField: return Theme.onField
        }
    }
}

/// A detail-column section head (`.det h3`): the title in bold over a 1.5 pt ink rule, a quiet note at the right
/// ("4 of 6", "1 open"), and anything else trailing (a small button).
struct DetailHead<Trailing: View>: View {
    var title: String
    var note: String?
    @ViewBuilder var trailing: Trailing

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(title).font(Theme.font(16, .bold)).tracking(-0.3).foregroundStyle(Theme.textStrong).fixedSize()
                Spacer(minLength: 8)
                if let note {
                    Text(note).font(Theme.font(12, .medium)).foregroundStyle(Theme.text).monospacedDigit()
                        .lineLimit(1).truncationMode(.middle)
                        .contentTransition(.numericText())
                }
                trailing
            }
        }
    }
}

extension DetailHead where Trailing == EmptyView {
    init(title: String, note: String? = nil) {
        self.init(title: title, note: note) { EmptyView() }
    }
}

/// A hairline between rows (`border-bottom: 1px solid var(--line)`).
struct Hairline: View {
    var color: Color = Theme.line
    var body: some View { Rectangle().fill(color).frame(height: 1) }
}

/// The mock's `.thin` bar and the wave bars: a track with an ink fill that grows with `Motion.standard`.
struct InkProgress: View {
    /// 0...1.
    var value: Double
    var height: CGFloat = 4
    var fill: Color = Theme.ink
    var track: Color = Theme.line

    var body: some View {
        let v = max(0, min(1, value))
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(track)
                Capsule().fill(fill).frame(width: geo.size.width * v)
            }
        }
        .frame(height: height)
        .motion(Motion.standard, value: v)
        .accessibilityHidden(true)
    }
}

/// The appearance an off-screen `--render-*` snapshot draws in: dark as before, or light with
/// `SHEPHRD_SNAPSHOT_SCHEME=light` in the environment (the Aqua redesign is checked in both).
enum SnapshotScheme {
    static var current: ColorScheme {
        ProcessInfo.processInfo.environment["SHEPHRD_SNAPSHOT_SCHEME"]?.lowercased() == "light" ? .light : .dark
    }
}
