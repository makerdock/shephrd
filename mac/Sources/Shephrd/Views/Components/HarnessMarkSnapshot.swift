import AppKit
import SwiftUI

/// `--render-harness-marks <dir>`: the real `HarnessMark` view for every harness (and the neutral one), on a light and a
/// dark ground at 64, 13 and 12 pt, then exits. `harness-marks-swift.png`. No server, no fixtures.
@MainActor
enum HarnessMarkSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let ids: [String?] = ["claude", "codex", "devin", "opencode", "eve", nil]
        func band(_ scheme: ColorScheme, _ bg: Color) -> some View {
            VStack(alignment: .leading, spacing: 14) {
                ForEach([64.0, 13, 12], id: \.self) { size in
                    HStack(spacing: 40) {
                        ForEach(Array(ids.enumerated()), id: \.offset) { _, id in HarnessMark(harness: id, size: size) }
                    }
                }
            }
            .padding(24).frame(width: 620, alignment: .leading).background(bg).environment(\.colorScheme, scheme)
        }
        let view = VStack(spacing: 0) { band(.light, .white); band(.dark, Color(white: 0.09)) }
        let r = ImageRenderer(content: view)
        r.scale = 4
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
        try? png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("harness-marks-swift.png"))
        print("\(dir)/harness-marks-swift.png")
        exit(0)
    }
}
