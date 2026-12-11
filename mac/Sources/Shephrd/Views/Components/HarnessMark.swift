import SwiftUI

/// The small harness mark beside an agent's name: which harness (Claude Code, Codex, Devin, OpenCode, eve) a Session,
/// Project, Worker or the Workspace agent runs on. A tinted rounded square with a stroked glyph: a spark for Claude Code,
/// C for Codex, D for Devin, </> for OpenCode, a solid triangle for eve, and a neutral >_ prompt for an unknown or unlisted harness
/// (never a guessed logo). These are Shephrd's own glyphs, not the vendors' logos. The tooltip and accessibility label
/// name the harness.
///
/// Same geometry and colours as the SVG masters `assets/harness/<id>.svg` (a 16-unit artboard), which
/// `assets/harness/render.mjs` writes from one definition along with the PNG sheet: change a glyph there and here
/// together. Strokes, not text, so it looks the same at any size and on both platforms. Pure SwiftUI (no AppKit, no
/// Theme), because the iOS app compiles this file too (`mobile/project.yml`).
struct HarnessMark: View {
    /// A harness id (`Orchestrator.harnessId`, `Agent.harnessId`, `WorkspaceAgentState.harness`); nil or unknown → neutral.
    var harness: String?
    /// The side, in points (12–14 beside a name).
    var size: CGFloat = 13

    var body: some View {
        let known = Harness(id: harness)
        let tint = HarnessMark.tint(known)
        let radius = size * HarnessGlyph.tileRadius / 16
        ZStack {
            RoundedRectangle(cornerRadius: radius, style: .continuous).fill(tint.opacity(0.16))
            RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(tint.opacity(0.38), lineWidth: max(0.5, size / 26))
            if HarnessGlyph.isFilled(known) {
                // Solid, like a system glyph; the round-joined hairline softens its corners at 12-13 pt.
                HarnessGlyph(harness: known).fill(tint)
            }
            HarnessGlyph(harness: known)
                .stroke(tint, style: StrokeStyle(lineWidth: size * HarnessGlyph.width(known) / 16, lineCap: .round, lineJoin: .round))
        }
        .frame(width: size, height: size)
        .help(Harness.label(harness))
        .accessibilityElement()
        .accessibilityLabel("Runs on \(Harness.label(harness))")
    }

    /// Per-harness tint, readable on light and dark surfaces. Codex has no colour of its own: it follows the text.
    static func tint(_ h: Harness?) -> Color {
        switch h {
        case .claude: return Color(red: 0xD9 / 255, green: 0x77 / 255, blue: 0x57 / 255)
        case .codex: return .primary
        case .devin: return Color(red: 0x2E / 255, green: 0x9E / 255, blue: 0x8F / 255)
        case .opencode: return Color(red: 0x5B / 255, green: 0x6C / 255, blue: 0xD9 / 255)
        case .eve: return Color(red: 0x9B / 255, green: 0x6B / 255, blue: 0xDF / 255)
        case nil: return Color(red: 0x8A / 255, green: 0x8F / 255, blue: 0x98 / 255)
        }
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

/// A harness's glyph as polylines on a 16-unit artboard (`assets/harness/render.mjs` `MARKS`), scaled into the rect.
struct HarnessGlyph: Shape {
    var harness: Harness?

    /// The tile's corner radius on the artboard.
    static let tileRadius: CGFloat = 4.48

    /// The stroke width on the artboard.
    static func width(_ h: Harness?) -> CGFloat {
        switch h {
        case .claude: return 1.84
        case .codex: return 1.7
        case .opencode: return 1.4
        case .devin, nil: return 1.6
        case .eve: return 1.0
        }
    }

    /// Whether the glyph is a solid shape (filled as well as stroked): eve's triangle.
    static func isFilled(_ h: Harness?) -> Bool { h == .eve }

    /// Points along a circle; degrees grow clockwise on screen (y down), as in render.mjs.
    static func arc(_ cx: CGFloat, _ cy: CGFloat, _ r: CGFloat, _ a0: CGFloat, _ a1: CGFloat, steps: Int = 28) -> [CGPoint] {
        (0...steps).map { i in
            let a = (a0 + (a1 - a0) * CGFloat(i) / CGFloat(steps)) * .pi / 180
            return CGPoint(x: cx + r * cos(a), y: cy + r * sin(a))
        }
    }

    static func polylines(_ h: Harness?) -> [[CGPoint]] {
        let p = { (x: CGFloat, y: CGFloat) in CGPoint(x: x, y: y) }
        switch h {
        case .claude:
            // A spark: three strokes through the centre (six rays).
            let degrees: [CGFloat] = [90, 30, -30]
            return degrees.map { d -> [CGPoint] in
                let a = d * .pi / 180
                let dx = cos(a) * 4.6, dy = sin(a) * 4.6
                return [p(8 - dx, 8 - dy), p(8 + dx, 8 + dy)]
            }
        case .codex:
            // C: a circle open on the right.
            return [arc(8, 8, 4, -40, -320)]
        case .devin:
            // D: a stem, then a half circle.
            let bowl: [CGPoint] = Array(arc(8, 8, 4, -90, 90).dropFirst())
            return [[p(5.5, 12), p(5.5, 4), p(8, 4)] + bowl + [p(5.5, 12)]]
        case .opencode:
            // </>
            return [[p(5.2, 5), p(2.8, 8), p(5.2, 11)], [p(10.8, 5), p(13.2, 8), p(10.8, 11)], [p(9, 4.5), p(7, 11.5)]]
        case .eve:
            // ▲: a solid up-pointing triangle, drawn here (no vendor artwork). Nudged 0.2 down so it sits optically
            // centred: a triangle's weight is in its base.
            return [[p(8, 4.7), p(11.5, 11.7), p(4.5, 11.7), p(8, 4.7)]]
        case nil:
            // >_ : the neutral prompt.
            return [[p(4.5, 4.5), p(8, 8), p(4.5, 11.5)], [p(9, 11.5), p(12, 11.5)]]
        }
    }

    func path(in rect: CGRect) -> Path {
        let side = min(rect.width, rect.height)
        let k = side / 16
        let ox = rect.minX + (rect.width - side) / 2
        let oy = rect.minY + (rect.height - side) / 2
        var path = Path()
        for line in Self.polylines(harness) {
            guard let first = line.first else { continue }
            path.move(to: CGPoint(x: ox + first.x * k, y: oy + first.y * k))
            for q in line.dropFirst() { path.addLine(to: CGPoint(x: ox + q.x * k, y: oy + q.y * k)) }
        }
        return path
    }
}
