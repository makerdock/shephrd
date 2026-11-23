import SwiftUI
import UIKit

/// The iPhone app's design tokens, from the stageshow redesign (`design/stageshow/mobile/README.md`, "Token sheet").
/// Evergreen-tinted surfaces, ivory text and one lime accent (the app mark's three colours). Status colours are kept
/// apart from the accent, so "selected" and "done" never look alike. Every colour has a light and a dark value.
enum Theme {
    // Surfaces
    static let bg = Color(light: 0xF6F4EC, dark: 0x0B1412)
    static let chrome = Color(light: 0xFBFAF5, dark: 0x0F1A17)
    static let surface1 = Color(light: 0xFFFFFF, dark: 0x14211E)
    static let surface2 = Color(light: 0xEEEBDF, dark: 0x1C2D29)
    static let surface3 = Color(light: 0xE2DED0, dark: 0x263A35)
    static let sheet = Color(light: 0xF6F4EC, dark: 0x121E1B)
    static let line = Color(light: 0x173F38, dark: 0xF4F1DE, lightAlpha: 0.11, darkAlpha: 0.09)

    // Ink
    static let text = Color(light: 0x14211E, dark: 0xF4F1DE)
    static let text2 = Color(light: 0x56635D, dark: 0xA8AFA4)
    static let text3 = Color(light: 0x8A938D, dark: 0x6F7B75)

    // Accent (lime on dark, evergreen on light: lime fails contrast on ivory)
    static let accent = Color(light: 0x173F38, dark: 0xC7E88B)
    static let onAccent = Color(light: 0xC7E88B, dark: 0x173F38)
    static let accentSoft = Color(light: 0x173F38, dark: 0xC7E88B, lightAlpha: 0.09, darkAlpha: 0.14)
    static let bubble = Color(light: 0x173F38, dark: 0x1F4A42)
    static let onBubble = Color(light: 0xF4F1DE, dark: 0xF4F1DE)

    // Status
    static let needs = Color(light: 0xA8650A, dark: 0xF5B544)
    static let onNeeds = Color(light: 0xFFFFFF, dark: 0x241703)
    static let working = Color(light: 0x1F6FB2, dark: 0x6FB7F2)
    static let review = Color(light: 0x6E4BC4, dark: 0xB69CF5)
    static let done = Color(light: 0x1D8456, dark: 0x5CCB97)
    static let idle = Color(light: 0x8A938E, dark: 0x7D8A84)
    static let destructive = Color(light: 0xC23B32, dark: 0xFF7B72)

    // Brand (fixed, from assets/logo/shephrd-icon.svg)
    static let evergreen = Color(rgb: 0x173F38)
    static let ivory = Color(rgb: 0xF4F1DE)
    static let lime = Color(rgb: 0xC7E88B)

    /// Spacing scale: 4 · 8 · 12 · 16 · 20 · 24 (plus 2 and 6 for tight pairs). Screen side margin is `margin`.
    enum Space {
        static let xxs: CGFloat = 2
        static let xs: CGFloat = 4
        static let s: CGFloat = 8
        static let m: CGFloat = 12
        static let l: CGFloat = 16
        static let xl: CGFloat = 20
        static let xxl: CGFloat = 24
        static let margin: CGFloat = 16
    }

    /// Corner radii (always `.continuous`).
    enum Radius {
        static let card: CGFloat = 16
        static let group: CGFloat = 14
        static let button: CGFloat = 14
        static let row: CGFloat = 12
        static let segmentTrack: CGFloat = 10
        static let segmentThumb: CGFloat = 8
        static let bubble: CGFloat = 20
        static let bubbleTail: CGFloat = 6
    }

    static let hairline: CGFloat = 0.5
}

/// The older names, kept so views (and branches) written against them pick up the new palette.
enum Palette {
    static let accent = Theme.accent
    static let ok = Theme.done
    static let warning = Theme.needs
    static let destructive = Theme.destructive
    static let merged = Theme.review
    static let working = Theme.working
}

extension Color {
    init(rgb: UInt32, alpha: Double = 1) {
        self.init(.sRGB,
                  red: Double((rgb >> 16) & 0xFF) / 255,
                  green: Double((rgb >> 8) & 0xFF) / 255,
                  blue: Double(rgb & 0xFF) / 255,
                  opacity: alpha)
    }

    /// One colour for light mode and one for dark, resolved by the trait collection.
    init(light: UInt32, dark: UInt32, lightAlpha: CGFloat = 1, darkAlpha: CGFloat = 1) {
        self.init(UIColor { traits in
            traits.userInterfaceStyle == .dark ? UIColor(rgb: dark, alpha: darkAlpha) : UIColor(rgb: light, alpha: lightAlpha)
        })
    }
}

extension UIColor {
    convenience init(rgb: UInt32, alpha: CGFloat = 1) {
        self.init(red: CGFloat((rgb >> 16) & 0xFF) / 255,
                  green: CGFloat((rgb >> 8) & 0xFF) / 255,
                  blue: CGFloat(rgb & 0xFF) / 255,
                  alpha: alpha)
    }
}

// MARK: - Shared pieces

/// A 0.5pt `line` stroke inside a rounded rectangle: the edge of every card and group.
struct CardBackground: ViewModifier {
    var radius: CGFloat = Theme.Radius.card
    var fill: Color = Theme.surface1
    func body(content: Content) -> some View {
        content
            .background(fill, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
    }
}

extension View {
    func card(radius: CGFloat = Theme.Radius.card, fill: Color = Theme.surface1) -> some View {
        modifier(CardBackground(radius: radius, fill: fill))
    }
}

/// The 52pt full-width primary button (lime on dark, evergreen on light).
struct PrimaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.headline)
            .frame(maxWidth: .infinity, minHeight: 52)
            .foregroundStyle(enabled ? Theme.onAccent : Theme.text3)
            .background(enabled ? Theme.accent : Theme.surface3, in: RoundedRectangle(cornerRadius: Theme.Radius.button, style: .continuous))
            .opacity(configuration.isPressed ? 0.8 : 1)
    }
}

/// A 36pt capsule button in a card footer: filled (`accent`) or tinted (`accentSoft`).
struct CapsuleButtonStyle: ButtonStyle {
    var filled = true
    var height: CGFloat = 36
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .padding(.horizontal, filled ? 16 : 12)
            .frame(minHeight: height)
            .foregroundStyle(filled ? Theme.onAccent : Theme.accent)
            .background(filled ? Theme.accent : Theme.accentSoft, in: Capsule())
            .opacity(configuration.isPressed ? 0.8 : 1)
    }
}

/// The app mark on its evergreen tile, as on the app icon: an ivory crook and lime flock.
struct AppMarkTile: View {
    var size: CGFloat = 20
    var body: some View {
        ZStack {
            Theme.evergreen
            // The mark sits inside the icon's 768-unit artboard (128 × 6) at (128, 152) of 1024.
            ShephrdMark().fill(Theme.ivory)
                .frame(width: size * 0.75, height: size * 0.75)
            ShephrdMarkFlock().fill(Theme.lime)
                .frame(width: size * 0.75, height: size * 0.75)
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.23, style: .continuous))
        .accessibilityHidden(true)
    }
}

/// Just the three flock dots of `ShephrdMark`, at the same geometry, so they can take the lime fill.
struct ShephrdMarkFlock: Shape {
    func path(in rect: CGRect) -> Path {
        let side = min(rect.width, rect.height)
        let k = side / 128
        let ox = rect.minX + (rect.width - side) / 2
        let oy = rect.minY + (rect.height - side) / 2
        var path = Path()
        for cx in [52, 82, 112] as [CGFloat] {
            let c = CGPoint(x: ox + cx * k, y: oy + 104 * k)
            path.addEllipse(in: CGRect(x: c.x - 10 * k, y: c.y - 10 * k, width: 20 * k, height: 20 * k))
        }
        return path
    }
}
