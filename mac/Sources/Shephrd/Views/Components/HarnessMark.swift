import SwiftUI

/// The small harness mark beside an agent's name: which harness (Claude Code, Codex, Devin, OpenCode, eve) a Session,
/// Project, Worker or the Workspace agent runs on. A tinted rounded square with the harness's official mark (Anthropic's
/// for Claude Code, OpenAI's for Codex, OpenCode's, Vercel's triangle for eve), and Shephrd's own glyph where no official
/// mark is available (a D for Devin) or the harness is unknown (a neutral >_ prompt, never a guessed logo). The tooltip
/// and accessibility label name the harness.
///
/// Geometry, tints and stroke widths come from `HarnessMarkData` (generated), which `assets/harness/render.mjs` writes
/// from `assets/harness/marks.json` along with the SVG masters `assets/harness/<id>.svg` and the PNG sheet: edit the
/// JSON and rerun it, never this file's data or the generated one. Pure SwiftUI (no AppKit, no Theme), because the iOS
/// app compiles this file too (`mobile/project.yml`).
struct HarnessMark: View {
    /// A harness id (`Orchestrator.harnessId`, `Agent.harnessId`, `WorkspaceAgentState.harness`); nil or unknown → neutral.
    var harness: String?
    /// The side, in points (12–14 beside a name).
    var size: CGFloat = 13

    var body: some View {
        let known = Harness(id: harness)
        let data = HarnessGlyph.data(known)
        let tint = HarnessMark.tint(known)
        let radius = size * HarnessGlyph.tileRadius / 16
        ZStack {
            RoundedRectangle(cornerRadius: radius, style: .continuous).fill(tint.opacity(0.16))
            RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(tint.opacity(0.38), lineWidth: max(0.5, size / 26))
            if data.fill {
                ForEach(Array(data.layers.enumerated()), id: \.offset) { i, layer in
                    HarnessGlyph(harness: known, layer: i).fill(tint.opacity(layer.opacity))
                }
            } else {
                HarnessGlyph(harness: known)
                    .stroke(tint, style: StrokeStyle(lineWidth: size * data.width / 16, lineCap: .round, lineJoin: .round))
            }
        }
        .frame(width: size, height: size)
        .help(Harness.label(harness))
        .accessibilityElement()
        .accessibilityLabel("Runs on \(Harness.label(harness))")
    }

    /// Per-harness tint (from `marks.json`), readable on light and dark surfaces. Codex has no colour of its own: it follows the text.
    static func tint(_ h: Harness?) -> Color {
        guard let rgb = HarnessGlyph.data(h).tint else { return .primary }
        return Color(red: Double((rgb >> 16) & 0xFF) / 255, green: Double((rgb >> 8) & 0xFF) / 255, blue: Double(rgb & 0xFF) / 255)
    }
}

/// The mark and the harness's name, as a header chip ("[mark] Claude Code").
struct HarnessChip: View {
    var harness: String?
    var size: CGFloat = 13
    var font: Font = .system(size: 12)

    var body: some View {
        HStack(spacing: 5) {
            HarnessMark(harness: harness, size: size).accessibilityHidden(true)
            Text(Harness.label(harness)).font(font)
        }
        .fixedSize()
        .help("Runs on \(Harness.label(harness))")
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Runs on \(Harness.label(harness))")
    }
}

/// A harness's mark as a path on a 16-unit artboard (`HarnessMarkData`, generated from `assets/harness/marks.json`),
/// scaled into the rect. Absolute `M L C Z` commands only: the generator already flattened the vendors' path data.
struct HarnessGlyph: Shape {
    var harness: Harness?
    /// Which of the mark's layers (an official mark may have a secondary shape); 0 is the mark itself.
    var layer: Int = 0

    /// The tile's corner radius on the artboard.
    static let tileRadius: CGFloat = 4.48

    static func data(_ h: Harness?) -> HarnessMarkData.Mark {
        HarnessMarkData.marks[h?.rawValue ?? "unknown"] ?? HarnessMarkData.marks["unknown"]!
    }

    /// Reads `M x y`, `L x y`, `C x1 y1 x2 y2 x y` and `Z` (a command glued to its first number, numbers split by spaces).
    static func parse(_ d: String) -> [(cmd: Character, v: [CGFloat])] {
        var out: [(cmd: Character, v: [CGFloat])] = []
        var cmd: Character?
        var nums: [CGFloat] = []
        func flush() { if let c = cmd { out.append((c, nums)) }; nums = [] }
        for token in d.split(separator: " ") {
            if let c = token.first, c.isLetter {
                flush()
                cmd = c
                if let n = Double(token.dropFirst()) { nums.append(CGFloat(n)) }
            } else if let n = Double(token) {
                nums.append(CGFloat(n))
            }
        }
        flush()
        return out
    }

    func path(in rect: CGRect) -> Path {
        let side = min(rect.width, rect.height)
        let k = side / 16
        let ox = rect.minX + (rect.width - side) / 2
        let oy = rect.minY + (rect.height - side) / 2
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: ox + x * k, y: oy + y * k) }
        var path = Path()
        for (cmd, v) in Self.parse(Self.data(harness).layers[layer].d) {
            switch cmd {
            case "M" where v.count >= 2: path.move(to: pt(v[0], v[1]))
            case "L" where v.count >= 2: path.addLine(to: pt(v[0], v[1]))
            case "C" where v.count >= 6: path.addCurve(to: pt(v[4], v[5]), control1: pt(v[0], v[1]), control2: pt(v[2], v[3]))
            case "Z": path.closeSubpath()
            default: break
            }
        }
        return path
    }
}
