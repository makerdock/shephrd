import AppKit
import SwiftUI

// The Aqua redesign's shapes as the chat uses them (`design/redesign/mock/app.css`: `.ask`, `.note`, `.btn`, `.card`).
// Local to the chat, the side chat and the terminal: `Theme` holds the tokens, these are the few shapes built on them.

/// What a capsule button in the chat looks like.
enum ChatButtonKind {
    /// Ink fill, paper text: the primary action that is not "needs you".
    case ink
    /// A hairline capsule: a secondary action.
    case outline
    /// Text only, with a quiet ground on hover.
    case quiet
    /// On an aqua block: the one that answers (`onField` fill, aqua text).
    case onFieldPrimary
    /// On an aqua block: every other choice (`onFieldMuted` text, a faint ground on hover).
    case onFieldQuiet
    /// A destructive action, as an outlined capsule in the destructive colour.
    case destructive
}

/// A capsule button of the chat: one shape, six kinds, hover and press through `Motion.quick`.
struct ChatButtonStyle: ButtonStyle {
    var kind: ChatButtonKind = .outline
    var size: CGFloat = 13
    var horizontal: CGFloat = 14
    var vertical: CGFloat = 7

    func makeBody(configuration: Configuration) -> some View {
        Styled(configuration: configuration, kind: kind, size: size, horizontal: horizontal, vertical: vertical)
    }

    private struct Styled: View {
        var configuration: Configuration
        var kind: ChatButtonKind
        var size: CGFloat
        var horizontal: CGFloat
        var vertical: CGFloat
        @Environment(\.isEnabled) private var enabled
        @State private var hover = false

        private var foreground: Color {
            switch kind {
            case .ink: return Theme.onInk
            case .outline: return Theme.textStrong
            case .quiet: return hover ? Theme.textStrong : Theme.text
            case .onFieldPrimary: return Theme.field
            case .onFieldQuiet: return hover ? Theme.onField : Theme.onFieldMuted
            case .destructive: return Theme.destructive
            }
        }

        private var fill: Color {
            switch kind {
            case .ink: return Theme.ink
            case .outline, .destructive: return hover ? Theme.ink2 : .clear
            case .quiet: return hover ? Theme.ink2 : .clear
            case .onFieldPrimary: return Theme.onField
            case .onFieldQuiet: return hover ? Theme.onFieldLine : .clear
            }
        }

        private var border: Color {
            switch kind {
            case .outline: return hover ? Theme.ink : Theme.line
            case .destructive: return Theme.destructive.opacity(hover ? 0.9 : 0.45)
            default: return .clear
            }
        }

        var body: some View {
            configuration.label
                .font(Theme.font(size, kind == .ink || kind == .onFieldPrimary ? .semibold : .medium))
                .foregroundStyle(foreground)
                .lineLimit(1)
                .padding(.horizontal, horizontal)
                .padding(.vertical, vertical)
                .background(Capsule().fill(fill))
                .overlay(Capsule().strokeBorder(border, lineWidth: 1))
                .contentShape(Capsule())
                .opacity(enabled ? (configuration.isPressed ? 0.75 : 1) : 0.45)
                .scaleEffect(configuration.isPressed ? 0.97 : 1)
                .onHover { hover = $0 }
                .motion(Motion.quick, value: hover)
                .motion(Motion.quick, value: configuration.isPressed)
        }
    }
}

/// Whether the view sits on an aqua block (`askBlock`): text and controls inside read it to use the `onField` inks.
private struct OnFieldKey: EnvironmentKey { static let defaultValue = false }

extension EnvironmentValues {
    var onField: Bool {
        get { self[OnFieldKey.self] }
        set { self[OnFieldKey.self] = newValue }
    }
}

extension View {
    /// A card of the chat: paper, a hairline border, radius 18, no shadow.
    func chatCard(radius: CGFloat = Theme.radiusCard) -> some View {
        background(RoundedRectangle(cornerRadius: radius).fill(Theme.page))
            .overlay(RoundedRectangle(cornerRadius: radius).strokeBorder(Theme.line, lineWidth: 1))
    }

    /// A quiet strip of the chat (the "Sent to …" receipt, a code well): the sidebar's ground, radius 12, no border.
    func chatWell(radius: CGFloat = 12) -> some View {
        background(RoundedRectangle(cornerRadius: radius).fill(Theme.canvas))
    }

    /// Something that asks you to decide (the mocks' `.ask`): the aqua field, radius 18, with `onField` text inside.
    /// Its primary button is `ChatButtonStyle(kind: .onFieldPrimary)`, the others `.onFieldQuiet`.
    func askBlock(padding: CGFloat = 16) -> some View {
        self.padding(.horizontal, padding + 2).padding(.vertical, padding)
            .foregroundStyle(Theme.onField)
            .background(RoundedRectangle(cornerRadius: Theme.radiusCard).fill(Theme.field))
            .environment(\.onField, true)
    }
}

/// A fold's chevron: turns a quarter when it opens (`Motion.quick`), in place of swapping two glyphs.
struct FoldChevron: View {
    var open: Bool
    var size: CGFloat = 9
    var color: Color = Theme.text

    var body: some View {
        Image(systemName: "chevron.right").font(.system(size: size, weight: .semibold)).foregroundStyle(color)
            .rotationEffect(.degrees(open ? 90 : 0))
            .motion(Motion.quick, value: open)
    }
}

/// `withAnimation` for a fold or card of the chat opening and closing: `Motion.standard`, or the short fade when
/// Reduce Motion is on (a `withAnimation` can't read the environment, so the system setting is asked directly). It
/// animates the rows under the one that opens as well, which an `.animation(value:)` on the row alone would not.
@MainActor
func chatAnimate(_ animation: Animation = Motion.standard, _ change: () -> Void) {
    withAnimation(NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? Motion.reduced : animation, change)
}

/// The inks of something that asks you to decide, by where it sits: on an aqua block (`askBlock`, in a chat) they are the
/// `onField` set; on paper (the same view inside a Needs-you card) they are the page's. Read with
/// `@Environment(\.onField)` and `AskPalette(onField:)`.
struct AskPalette {
    var onField: Bool

    var strong: Color { onField ? Theme.onField : Theme.textStrong }
    var muted: Color { onField ? Theme.onFieldMuted : Theme.text }
    var line: Color { onField ? Theme.onFieldLine : Theme.line }
    /// A hovered option's ground.
    var hover: Color { onField ? Theme.onFieldLine : Theme.ink2 }
    /// The choice that answers (or a picked one): its fill and what sits on it.
    var primaryFill: Color { onField ? Theme.onField : Theme.ink }
    var onPrimary: Color { onField ? Theme.field : Theme.onInk }
    /// A code or screen well inside it.
    var well: Color { onField ? Theme.onFieldLine.opacity(0.5) : Theme.canvas }

    var primaryButton: ChatButtonKind { onField ? .onFieldPrimary : .ink }
    var quietButton: ChatButtonKind { onField ? .onFieldQuiet : .quiet }
}

/// The appearance the chat's off-screen `--render-*` snapshots draw in: dark, as they always were, or light with
/// `SHEPHRD_RENDER_APPEARANCE=light` in the environment (the same switch the other areas' snapshots read), so both
/// palettes can be checked.
enum ChatRenderAppearance {
    static var isLight: Bool { ProcessInfo.processInfo.environment["SHEPHRD_RENDER_APPEARANCE"] == "light" }
    static var scheme: ColorScheme { isLight ? .light : .dark }
    static var ns: NSAppearance? { NSAppearance(named: isLight ? .aqua : .darkAqua) }
}
