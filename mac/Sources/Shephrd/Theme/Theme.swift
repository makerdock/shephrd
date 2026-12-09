import AppKit
import SwiftUI

/// Design tokens from the Wonder file "Herdr Dashboard" (artboard "Agent Chat Section"). Dark only.
/// Every color, radius and font in the app comes from here.
///
/// Since the Aqua redesign (`design/redesign/DESIGN.md`, round 4) the values are the Aqua palette and every colour has
/// a light and a dark value (`Color(light:dark:)`); the window follows `Appearance` (System / Light / Dark). One rule
/// for colour: the aqua `field` marks what needs you and nothing else. Everything else is paper and ink.
enum Theme {
    // MARK: Surfaces
    /// Paper: the page behind content.
    static let page = Color(light: 0xFFFFFF, dark: 0x090C0D)
    /// The window behind the floating panels, and the sidebar's ground.
    static let canvas = Color(light: 0xF0F3F3, dark: 0x101516)
    static let surface = Color(light: 0xFFFFFF, dark: 0x090C0D)
    static let raised = Color(light: 0xE2E8E8, dark: 0x1B2324)
    static let chrome = Color(light: 0xF0F3F3, dark: 0x101516)
    /// A sheet or the ⌘K palette: paper in light, one step up from the page in dark so it reads as raised.
    static let sheet = Color(light: 0xFFFFFF, dark: 0x131A1B)

    // MARK: Lines and translucent inks (white at increasing opacity)
    // In light mode the same steps are the ink colour at matching opacities.
    static let line = Color(light: 0xDDE3E3, dark: 0x252E2F)
    static let lineFaint = Color(light: 0x0A1112, dark: 0xFFFFFF, lightAlpha: 0.06, darkAlpha: 0x0D / 255.0)
    static let edge = Color(light: 0x0A1112, dark: 0xFFFFFF, lightAlpha: 0.08, darkAlpha: 0x0F / 255.0)
    static let ink1 = Color(light: 0x0A1112, dark: 0xFFFFFF, lightAlpha: 0.04, darkAlpha: 0x0D / 255.0)
    static let ink2 = Color(light: 0x0A1112, dark: 0xFFFFFF, lightAlpha: 0.06, darkAlpha: 0x12 / 255.0)
    static let ink3 = Color(light: 0x0A1112, dark: 0xFFFFFF, lightAlpha: 0.09, darkAlpha: 0x1A / 255.0)
    static let ink4 = Color(light: 0x0A1112, dark: 0xFFFFFF, lightAlpha: 0.12, darkAlpha: 0x21 / 255.0)
    static let ink5 = Color(light: 0x0A1112, dark: 0xFFFFFF, lightAlpha: 0.20, darkAlpha: 0x33 / 255.0)

    // MARK: Text
    static let text = Color(light: 0x5F6A6B, dark: 0x94A0A1)
    static let textStrong = Color(light: 0x0A1112, dark: 0xF0F4F4)
    static let textFaint = Color(light: 0x6F7A7B, dark: 0x6F7B7C)
    static let icon = Color(light: 0x5F6A6B, dark: 0x94A0A1)
    static let iconFaint = Color(light: 0xC9D2D2, dark: 0x465152)
    /// Ink as a fill (the selected sidebar row, the selected tab, your chat bubble, the send button) and what sits on it.
    static let ink = Color(light: 0x0A1112, dark: 0xF0F4F4)
    static let onInk = Color(light: 0xFFFFFF, dark: 0x090C0D)

    // MARK: Needs you (the one colour)
    /// Aqua Splash (Pantone 14-4812), the same in light and dark: the "Needs you" column, a card or row that waits on
    /// you, the count badge, the one button that answers. Never decoration.
    static let field = Color(hex: 0x85CED1)
    /// Text and marks on `field`.
    static let onField = Color(hex: 0x06181A)
    static let onFieldMuted = Color(hex: 0x173538)
    static let onFieldLine = Color(hex: 0x06181A, opacity: 0.24)

    // MARK: Signals
    /// Coloured text and links: deep aqua on paper, aqua on the dark page. For a filled control use `field`/`onField`
    /// (needs you) or `ink`/`onInk` (everything else); white text on `accent` fails contrast in dark.
    static let accent = Color(light: 0x1B7B80, dark: 0x85CED1)
    /// What sits on an `accent` fill.
    static let onAccent = Color(light: 0xFFFFFF, dark: 0x06181A)
    static let warning = Color(light: 0xB45309, dark: 0xF59E0B)
    /// emerald-400, oklch(0.765 0.177 163).
    static let ok = Color(light: 0x0F8A5F, dark: 0x34D399)
    /// oklch(0.704 0.191 22.216): the "End and save" red.
    static let destructive = Color(light: 0xD1343A, dark: 0xFF6467)
    /// A merged PR (GitHub's merged purple).
    static let merged = Color(light: 0x8250DF, dark: 0xA371F7)

    // MARK: Radii
    static let radiusSm: CGFloat = 6
    static let radiusMd: CGFloat = 8
    static let radiusLg: CGFloat = 10
    static let radiusWindow: CGFloat = 12
    /// The Aqua set's larger shapes: a card (18), a sheet or the palette (22). Buttons and badges are capsules.
    static let radiusCard: CGFloat = 18
    static let radiusSheet: CGFloat = 22

    // MARK: Fonts
    // Fixel Text for text and Geist Serif for titles, from the files in `mac/Resources/Fonts/` (`AppFonts`). Without
    // the files both fall back to the system font.

    /// Bold at 20pt and up is a title, set in Geist Serif. Everything else is Fixel Text.
    static func font(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        guard AppFonts.ready else { return .system(size: size, weight: weight) }
        if size >= 20 && weight == .bold { return .custom(AppFonts.display, fixedSize: size) }
        return .custom(AppFonts.text(weight), fixedSize: size)
    }

    /// A system text style (`.caption`, `.callout`, ...) at its macOS size, in Fixel Text.
    static func text(_ style: Font.TextStyle, _ weight: Font.Weight? = nil) -> Font {
        let size: CGFloat
        switch style {
        case .largeTitle: size = 26
        case .title: size = 22
        case .title2: size = 17
        case .title3: size = 15
        case .headline, .body: size = 13
        case .callout: size = 12
        case .subheadline: size = 11
        case .footnote, .caption, .caption2: size = 10
        default: size = 13
        }
        return font(size, weight ?? (style == .headline ? .bold : .regular))
    }

    /// The same faces for AppKit text (the chat's `NSTextView`, text measuring).
    static func nsFont(_ size: CGFloat, _ weight: NSFont.Weight = .regular) -> NSFont {
        let w: Font.Weight = weight.rawValue >= NSFont.Weight.bold.rawValue ? .bold : weight.rawValue >= NSFont.Weight.semibold.rawValue ? .semibold : weight.rawValue >= NSFont.Weight.medium.rawValue ? .medium : .regular
        guard AppFonts.ready, let f = NSFont(name: AppFonts.text(w), size: size) else { return .systemFont(ofSize: size, weight: weight) }
        return f
    }

    /// JetBrains Mono when installed, otherwise the system monospaced face (SF Mono).
    static func mono(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        if hasJetBrainsMono { return .custom("JetBrains Mono", size: size).weight(weight) }
        return .system(size: size, weight: weight, design: .monospaced)
    }

    private static let hasJetBrainsMono = NSFont(name: "JetBrains Mono", size: 12) != nil

    // MARK: Layout
    static let sidebarWidth: CGFloat = 232
    static let rightPanelWidth: CGFloat = 340
    static let tabStripHeight: CGFloat = 42
    /// The floating shell (`RootView`, `Views/Shell/ShellChrome.swift`): the gap around each inset panel.
    static let panelInset: CGFloat = 8
    /// Room the hidden title bar's traffic lights take at the window's top-left, when nothing else holds them.
    static let trafficLightsWidth: CGFloat = 78
    /// The window-edge strip that peeks the collapsed sidebar in.
    static let peekHotZone: CGFloat = 6
}

extension Color {
    /// One colour for light mode and one for dark, resolved by the view's appearance.
    init(light: UInt32, dark: UInt32, lightAlpha: CGFloat = 1, darkAlpha: CGFloat = 1) {
        self.init(nsColor: NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let hex = isDark ? dark : light
            return NSColor(
                srgbRed: CGFloat((hex >> 16) & 0xFF) / 255,
                green: CGFloat((hex >> 8) & 0xFF) / 255,
                blue: CGFloat(hex & 0xFF) / 255,
                alpha: isDark ? darkAlpha : lightAlpha
            )
        })
    }

    init(hex: UInt32, opacity: Double = 1) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255,
            opacity: opacity
        )
    }
}
