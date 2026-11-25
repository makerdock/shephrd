import AppKit
import SwiftUI

/// Design tokens from the Wonder file "Herdr Dashboard" (artboard "Agent Chat Section"). Dark only.
/// Every color, radius and font in the app comes from here.
enum Theme {
    // MARK: Surfaces
    static let page = Color(hex: 0x09090B)
    static let canvas = Color(hex: 0x111113)
    static let surface = Color(hex: 0x1A1A1D)
    static let raised = Color(hex: 0x26262A)
    static let chrome = Color(hex: 0x1D1D20)

    // MARK: Lines and translucent inks (white at increasing opacity)
    static let line = Color.white.opacity(0x14 / 255.0)
    static let lineFaint = Color.white.opacity(0x0D / 255.0)
    static let edge = Color.white.opacity(0x0F / 255.0)
    static let ink1 = Color.white.opacity(0x0D / 255.0)
    static let ink2 = Color.white.opacity(0x12 / 255.0)
    static let ink3 = Color.white.opacity(0x1A / 255.0)
    static let ink4 = Color.white.opacity(0x21 / 255.0)
    static let ink5 = Color.white.opacity(0x33 / 255.0)

    // MARK: Text
    static let text = Color(hex: 0x9D9DA1)
    static let textStrong = Color(hex: 0xECECEE)
    static let textFaint = Color(hex: 0x6C6C70)
    static let icon = Color(hex: 0x9A9AA0)
    static let iconFaint = Color(hex: 0x4A4A50)

    // MARK: Signals
    static let accent = Color(hex: 0x3B82F6)
    static let warning = Color(hex: 0xF59E0B)
    /// emerald-400, oklch(0.765 0.177 163).
    static let ok = Color(hex: 0x34D399)
    /// oklch(0.704 0.191 22.216): the "End and save" red.
    static let destructive = Color(hex: 0xFF6467)
    /// A merged PR (GitHub's merged purple).
    static let merged = Color(hex: 0xA371F7)

    // MARK: Radii
    static let radiusSm: CGFloat = 6
    static let radiusMd: CGFloat = 8
    static let radiusLg: CGFloat = 10
    static let radiusWindow: CGFloat = 12

    // MARK: Fonts
    static func font(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        .system(size: size, weight: weight)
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
