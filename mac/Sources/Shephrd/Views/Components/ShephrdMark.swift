import SwiftUI

/// The Shephrd logo mark as a vector `Shape`: a shepherd's crook sheltering three flock dots (one overseer, many agents).
/// Same geometry as `assets/logo/shephrd-mark.svg` (a 128×128 artboard), so it stays crisp at any size and takes any
/// foreground style, like a template image. Pure SwiftUI (no AppKit), because the iOS app compiles this file too
/// (`mobile/project.yml`).
struct ShephrdMark: Shape {
    func path(in rect: CGRect) -> Path {
        // Fit the 128-unit artboard into `rect`, centred, keeping the aspect ratio.
        let side = min(rect.width, rect.height)
        let k = side / 128
        let ox = rect.minX + (rect.width - side) / 2
        let oy = rect.minY + (rect.height - side) / 2
        // The SVG wraps the mark in `translate(0 4)`.
        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: ox + x * k, y: oy + (y + 4) * k) }

        var path = Path()
        // The crook.
        path.move(to: p(8, 104))
        path.addLine(to: p(8, 58))
        path.addCurve(to: p(64, 8), control1: p(8, 26), control2: p(30, 8))
        path.addCurve(to: p(120, 64), control1: p(96, 8), control2: p(120, 32))
        path.addLine(to: p(120, 72))
        path.addLine(to: p(96, 72))
        path.addLine(to: p(96, 64))
        path.addCurve(to: p(64, 32), control1: p(96, 45), control2: p(83, 32))
        path.addCurve(to: p(32, 60), control1: p(44, 32), control2: p(32, 42))
        path.addLine(to: p(32, 104))
        path.closeSubpath()
        // The flock.
        for cx in [52, 82, 112] as [CGFloat] {
            let c = p(cx, 100)
            path.addEllipse(in: CGRect(x: c.x - 10 * k, y: c.y - 10 * k, width: 20 * k, height: 20 * k))
        }
        return path
    }
}
