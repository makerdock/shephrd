import CoreText
import SwiftUI

/// The app's two typefaces, bundled as files (`mac/Resources/Fonts/`, both SIL OFL): Fixel Text (MacPaw) for text and
/// Geist Serif (Vercel) for titles. Shared by the Mac and iPhone apps; each app's `Theme` builds its fonts from the
/// names here. If the files are missing, `ready` is false and `Theme` falls back to the system font.
enum AppFonts {
    /// Geist Serif ships in one weight.
    static let display = "GeistSerif-Regular"

    /// True once the bundled files are registered with Core Text. Read it before the first font is made (`Theme` does).
    static let ready: Bool = register()

    /// The Fixel Text face for a weight. The files cover regular, medium, semibold and bold; lighter weights use
    /// regular and heavier ones use bold.
    static func text(_ weight: Font.Weight) -> String {
        switch weight {
        case .medium: return "FixelText-Medium"
        case .semibold: return "FixelText-SemiBold"
        case .bold, .heavy, .black: return "FixelText-Bold"
        default: return "FixelText-Regular"
        }
    }

    /// The font files: in the app bundle (flat on iPhone, under `Fonts/` in the Mac bundle `scripts/bundle.sh` makes), or
    /// beside the sources when the Mac app runs unbundled (`swift run`, `swift test`).
    private static var files: [URL] {
        var found = Bundle.main.urls(forResourcesWithExtension: "ttf", subdirectory: nil) ?? []
        found += Bundle.main.urls(forResourcesWithExtension: "ttf", subdirectory: "Fonts") ?? []
        if found.isEmpty {
            let dev = URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
                .appendingPathComponent("Resources/Fonts")
            found = (try? FileManager.default.contentsOfDirectory(at: dev, includingPropertiesForKeys: nil))?
                .filter { $0.pathExtension == "ttf" } ?? []
        }
        return found
    }

    private static func register() -> Bool {
        for url in files { CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil) }
        return has(display) && has("FixelText-Regular")
    }

    private static func has(_ name: String) -> Bool {
        let font = CTFontCreateWithName(name as CFString, 12, nil)
        return (CTFontCopyPostScriptName(font) as String) == name
    }
}
