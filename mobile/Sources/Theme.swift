import SwiftUI
import UIKit

/// The iPhone app's design tokens, from the stageshow redesign (`design/stageshow/mobile/README.md`, "Token sheet").
/// Evergreen-tinted surfaces, ivory text and one lime accent (the app mark's three colours). Status colours are kept
/// apart from the accent, so "selected" and "done" never look alike. Every colour has a light and a dark value.
///
/// Since the Aqua redesign (`design/redesign/DESIGN.md`, round 4) the values are the Aqua palette of the Mac app: paper
/// and ink, and one colour, the aqua `needs` field, which marks what needs you and nothing else. The app follows the
/// system's light or dark appearance.
enum Theme {
    // MARK: Fonts
    // Fixel Text for text and Geist Serif for titles, from the files in `mac/Resources/Fonts/` (`AppFonts`, shared with
    // the Mac app). Without the files both fall back to the system font.

    /// A fixed-size font, like `.system(size:weight:)`. Bold at 18pt and up is a title, set in Geist Serif.
    static func font(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        guard AppFonts.ready else { return .system(size: size, weight: weight) }
        if size >= 18 && weight == .bold { return .custom(AppFonts.display, fixedSize: size) }
        return .custom(AppFonts.text(weight), fixedSize: size)
    }

    /// A text style (`.footnote`, `.headline`, ...) that grows with Dynamic Type. A bold title style is set in Geist Serif.
    static func text(_ style: Font.TextStyle, _ weight: Font.Weight? = nil) -> Font {
        let w = weight ?? (style == .headline ? .semibold : .regular)
        guard AppFonts.ready else { return Font.system(style).weight(w) }
        let size = pointSize(style)
        if w == .bold && size >= 20 { return .custom(AppFonts.display, size: size, relativeTo: style) }
        return .custom(AppFonts.text(w), size: size, relativeTo: style)
    }

    /// The system's default (Large) size of each text style.
    private static func pointSize(_ style: Font.TextStyle) -> CGFloat {
        switch style {
        case .largeTitle: return 34
        case .title: return 28
        case .title2: return 22
        case .title3: return 20
        case .headline, .body: return 17
        case .callout: return 16
        case .subheadline: return 15
        case .footnote: return 13
        case .caption: return 12
        case .caption2: return 11
        default: return 17
        }
    }

    /// The navigation bar's titles: Geist Serif when large, Fixel Text when inline. Called once at launch.
    static func styleNavigationBar() {
        guard AppFonts.ready else { return }
        if let large = UIFont(name: AppFonts.display, size: 34) {
            UINavigationBar.appearance().largeTitleTextAttributes = [.font: UIFontMetrics(forTextStyle: .largeTitle).scaledFont(for: large)]
        }
        if let inline = UIFont(name: AppFonts.text(.semibold), size: 17) {
            UINavigationBar.appearance().titleTextAttributes = [.font: UIFontMetrics(forTextStyle: .headline).scaledFont(for: inline)]
        }
    }

    // Surfaces
    static let bg = Color(light: 0xFFFFFF, dark: 0x090C0D)
    static let chrome = Color(light: 0xF0F3F3, dark: 0x101516)
    static let surface1 = Color(light: 0xFFFFFF, dark: 0x101516)
    static let surface2 = Color(light: 0xF0F3F3, dark: 0x1B2324)
    static let surface3 = Color(light: 0xE2E8E8, dark: 0x252E2F)
    static let sheet = Color(light: 0xFFFFFF, dark: 0x131A1B)
    static let line = Color(light: 0x0A1112, dark: 0xF0F4F4, lightAlpha: 0.13, darkAlpha: 0.12)

    // Ink
    static let text = Color(light: 0x0A1112, dark: 0xF0F4F4)
    static let text2 = Color(light: 0x5F6A6B, dark: 0x94A0A1)
    static let text3 = Color(light: 0x6F7A7B, dark: 0x6F7B7C)

    // Accent (lime on dark, evergreen on light: lime fails contrast on ivory)
    // Aqua: the accent is ink. A primary button, a selected segment and your chat bubble are ink on paper; colour is
    // kept for `needs`.
    static let accent = Color(light: 0x0A1112, dark: 0xF0F4F4)
    static let onAccent = Color(light: 0xFFFFFF, dark: 0x090C0D)
    static let accentSoft = Color(light: 0x0A1112, dark: 0xF0F4F4, lightAlpha: 0.07, darkAlpha: 0.10)
    static let bubble = Color(light: 0x0A1112, dark: 0xF0F4F4)
    static let onBubble = Color(light: 0xFFFFFF, dark: 0x090C0D)
    /// Coloured text and links: deep aqua on paper, aqua on the dark page.
    static let link = Color(light: 0x1B7B80, dark: 0x85CED1)

    // Status
    /// Aqua Splash (Pantone 14-4812), the same in light and dark, as a FILL: a card, row, badge or button that waits
    /// on you. For text on the page use `needsText`.
    static let needs = Color(rgb: 0x85CED1)
    static let onNeeds = Color(rgb: 0x06181A)
    static let onNeedsMuted = Color(rgb: 0x173538)
    static let onNeedsLine = Color(rgb: 0x06181A, alpha: 0.24)
    /// "Needs you" as text or a small mark on the page (aqua fails contrast on white).
    static let needsText = Color(light: 0x1B7B80, dark: 0x85CED1)
    static let working = Color(light: 0x1F6FB2, dark: 0x6FB7F2)
    static let review = Color(light: 0x6E4BC4, dark: 0xB69CF5)
    static let done = Color(light: 0x0F8A5F, dark: 0x34D399)
    static let idle = Color(light: 0x7B8687, dark: 0x6F7B7C)
    static let destructive = Color(light: 0xD1343A, dark: 0xFF6467)
    /// Something is wrong or about to be (a cap nearly reached, a failed sync): amber, small. Not "needs you".
    static let warning = Color(light: 0xB45309, dark: 0xF59E0B)

    // Brand (fixed, from assets/logo/shephrd-icon.svg)
    // The Aqua logo: an ink tile, a white crook and an aqua flock. The names are the old palette's (evergreen tile,
    // ivory crook, lime flock), kept so views written against them pick up the new mark.
    static let evergreen = Color(rgb: 0x0A1112)
    static let ivory = Color(rgb: 0xFFFFFF)
    static let lime = Color(rgb: 0x85CED1)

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
        static let card: CGFloat = 18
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
/// Aqua: an ink capsule with paper text.
struct PrimaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Theme.text(.headline))
            .frame(maxWidth: .infinity, minHeight: 52)
            .foregroundStyle(enabled ? Theme.onAccent : Theme.text3)
            .background(enabled ? Theme.accent : Theme.surface3, in: Capsule())
            .opacity(configuration.isPressed ? 0.8 : 1)
            .animation(Motion.quick, value: configuration.isPressed)
    }
}

/// A 36pt capsule button in a card footer: filled (`accent`) or tinted (`accentSoft`).
struct CapsuleButtonStyle: ButtonStyle {
    var filled = true
    var height: CGFloat = 36
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Theme.text(.subheadline, .semibold))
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
