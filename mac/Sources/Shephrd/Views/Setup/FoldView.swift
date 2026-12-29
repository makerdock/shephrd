import AppKit
import SwiftUI

/// One of the mark's three flock dots, as the setup screen shows it.
struct FoldDot: Equatable {
    enum Place: Equatable {
        /// Grazing out to the right, hollow.
        case out
        /// Being installed or signed in: at the crook's opening.
        case gate
        /// Under the crook, where the logo has it.
        case fold
    }
    var label: String
    var place: Place
}

/// Where everything stands, in the mark's own 128-unit artboard continued to the right. Pure, so it can be tested.
enum FlockLayout {
    static let width: CGFloat = 248
    static let height: CGFloat = 132
    static let dotRadius: CGFloat = 10
    static let dotY: CGFloat = 104

    /// The logo's own three places, then the gate, then the grass.
    static func x(_ i: Int, _ place: FoldDot.Place) -> CGFloat {
        switch place {
        case .fold: [52, 82, 112][i]
        case .gate: 146
        case .out: [172, 202, 232][i]
        }
    }

    /// The state of the flock: GitHub, the coding agent, and the work itself, which walks in on Continue.
    static func dots(for setup: SetupStatus?, entering: Bool) -> [FoldDot] {
        func place(_ kind: String) -> FoldDot.Place {
            let tools = setup?.tools.filter { $0.kind == kind } ?? []
            if tools.contains(where: \.ready) { return .fold }
            return tools.contains { $0.phase != nil } ? .gate : .out
        }
        return [FoldDot(label: "GitHub", place: place("github")), FoldDot(label: "Agent", place: place("harness")),
                FoldDot(label: "Work", place: entering ? .fold : .out)]
    }

    /// The whole flock in one place: under the crook it is the logo (the welcome screen), out on the grass it is the
    /// start of setup.
    static func dots(all place: FoldDot.Place) -> [FoldDot] {
        ["GitHub", "Agent", "Work"].map { FoldDot(label: $0, place: place) }
    }

    /// Two dots never stand on one spot: the second one at the gate waits a step behind.
    static func x(_ i: Int, in dots: [FoldDot]) -> CGFloat {
        let ahead = dots[i].place == .gate && dots[..<i].contains { $0.place == .gate }
        return ahead ? 174 : x(i, dots[i].place)
    }

    /// The crook alone, from the mark (its first subpath).
    static func crook(scale k: CGFloat) -> CGPath {
        let mark = ShephrdMark().path(in: CGRect(x: 0, y: 0, width: 128 * k, height: 128 * k))
        let crook = CGMutablePath()
        var done = false
        mark.cgPath.applyWithBlock { e in
            guard !done else { return }
            let p = e.pointee.points
            switch e.pointee.type {
            case .moveToPoint: crook.move(to: p[0])
            case .addLineToPoint: crook.addLine(to: p[0])
            case .addQuadCurveToPoint: crook.addQuadCurve(to: p[1], control: p[0])
            case .addCurveToPoint: crook.addCurve(to: p[2], control1: p[0], control2: p[1])
            case .closeSubpath: crook.closeSubpath(); done = true
            @unknown default: break
            }
        }
        return crook
    }
}

/// The setup screen's picture: the Shephrd mark with its flock still outside. A tool that becomes ready walks in under the
/// crook; with all three in, the picture is the logo. Waiting dots graze (a Core Animation drift, so an idle window costs
/// the app nothing, like `Spinner`); Reduce Motion stands them still and moves them without the walk.
///
/// Aqua redesign: ink on the tinted ground, in light and in dark. The layers' colours are resolved for the view's own
/// appearance (`FoldLayers.dark`), so the crook is never drawn in the other palette's ink.
struct FoldView: View {
    var dots: [FoldDot]
    /// The dot whose row the pointer is on: it hops once.
    var hovered: Int?
    /// The names under the dots. Off, the picture is the bare mark (the welcome screen); they fade in when it turns on.
    var showLabels = true
    var width: CGFloat = 380
    @Environment(\.renderingSnapshot) private var rendering
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var scheme

    private var k: CGFloat { width / FlockLayout.width }

    var body: some View {
        Group {
            if rendering { still } else { FoldLayers(dots: dots, hovered: hovered, showLabels: showLabels, scale: k, reduceMotion: reduceMotion, dark: scheme == .dark) }
        }
        .frame(width: width, height: FlockLayout.height * k + 26)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(dots.map { "\($0.label): \($0.place == .fold ? "in" : $0.place == .gate ? "on its way" : "waiting")" }.joined(separator: ", "))
    }

    /// Off-screen renders can't draw layers: the same picture, standing still.
    private var still: some View {
        ZStack(alignment: .topLeading) {
            Path(FlockLayout.crook(scale: k)).fill(Theme.textStrong)
            ForEach(Array(dots.enumerated()), id: \.offset) { i, d in
                let r = FlockLayout.dotRadius * k
                Circle().fill(d.place == .fold ? Theme.textStrong : d.place == .gate ? Theme.accent : .clear)
                    .overlay { if d.place == .out { Circle().strokeBorder(Theme.icon, lineWidth: 1.5) } }
                    .frame(width: r * 2, height: r * 2)
                    .position(x: FlockLayout.x(i, in: dots) * k, y: FlockLayout.dotY * k)
                Text(d.label).font(Theme.font(11.5, .medium)).foregroundStyle(d.place == .out ? Theme.text : Theme.textStrong)
                    .fixedSize()
                    .opacity(showLabels ? 1 : 0)
                    .position(x: FlockLayout.x(i, in: dots) * k, y: FlockLayout.dotY * k + r + 14)
            }
        }
    }
}

private struct FoldLayers: NSViewRepresentable {
    var dots: [FoldDot]
    var hovered: Int?
    var showLabels = true
    var scale: CGFloat
    var reduceMotion: Bool
    /// The view's appearance: the layers hold plain `CGColor`s, so `Theme`'s colours are resolved for it here, and
    /// again whenever it changes (which is what makes this update run).
    var dark = true

    final class View: NSView {
        /// A dot and its label: the group walks, the dot hops inside it.
        final class Sheep {
            let group = CALayer(), dot = CAShapeLayer(), label = CATextLayer()
            var place: FoldDot.Place?
            var x: CGFloat = 0
        }

        let crook = CAShapeLayer()
        var flock: [Sheep] = []
        var hovered: Int?
        var still: Bool?
        var labelled: Bool?
        override var isFlipped: Bool { true }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            for s in flock { s.label.contentsScale = window?.backingScaleFactor ?? 2 }
        }
    }

    func makeNSView(context: Context) -> View {
        let v = View()
        v.wantsLayer = true
        v.layer?.masksToBounds = false
        v.layer?.addSublayer(v.crook)
        return v
    }

    func updateNSView(_ v: View, context: Context) {
        let k = scale, r = FlockLayout.dotRadius * k
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        // `Theme`'s colours are dynamic; a layer wants one value. Resolve them for this view's light or dark.
        var ink = NSColor.clear, muted = NSColor.clear, gate = NSColor.clear, outline = NSColor.clear
        (NSAppearance(named: dark ? .darkAqua : .aqua) ?? v.effectiveAppearance).performAsCurrentDrawingAppearance {
            func fixed(_ c: Color) -> NSColor { NSColor(cgColor: NSColor(c).cgColor) ?? NSColor(c) }
            ink = fixed(Theme.textStrong)
            muted = fixed(Theme.text)
            gate = fixed(Theme.accent)
            outline = fixed(Theme.icon)
        }
        v.crook.path = FlockLayout.crook(scale: k)
        v.crook.fillColor = ink.cgColor
        while v.flock.count < dots.count {
            let s = View.Sheep()
            s.group.addSublayer(s.dot)
            s.group.addSublayer(s.label)
            s.label.alignmentMode = .center
            s.label.contentsScale = v.window?.backingScaleFactor ?? 2
            v.layer?.addSublayer(s.group)
            v.flock.append(s)
        }
        for (i, d) in dots.enumerated() {
            let s = v.flock[i]
            let x = FlockLayout.x(i, in: dots) * k
            s.dot.path = CGPath(ellipseIn: CGRect(x: -r, y: -r, width: r * 2, height: r * 2), transform: nil)
            s.label.frame = CGRect(x: -40, y: r + 6, width: 80, height: 16)
            let strong = d.place == .out ? muted : ink
            s.label.string = NSAttributedString(string: d.label, attributes: [
                .font: NSFont.systemFont(ofSize: 11.5, weight: .medium), .foregroundColor: strong,
            ])
            let fill = d.place == .fold ? ink : d.place == .gate ? gate : NSColor.clear
            s.dot.fillColor = fill.cgColor
            s.dot.strokeColor = d.place == .out ? outline.cgColor : NSColor.clear.cgColor
            s.dot.lineWidth = 1.5
            s.group.position = CGPoint(x: x, y: FlockLayout.dotY * k)
            let moved = s.place != nil && abs(s.x - x) > 0.5
            if moved, !reduceMotion { walk(s, from: s.x, to: x) }
            if s.place != d.place || v.still != reduceMotion { graze(s, d.place, index: i) }
            s.place = d.place
            s.x = x
            // The names fade in or out with `showLabels` (the first pass just sets them).
            let opacity: Float = showLabels ? 1 : 0
            if let was = v.labelled, was != showLabels {
                let a = CABasicAnimation(keyPath: "opacity")
                a.fromValue = s.label.presentation()?.opacity ?? (was ? 1 : 0)
                a.toValue = opacity
                a.duration = reduceMotion ? 0.12 : 0.5
                s.label.add(a, forKey: "label")
            }
            s.label.opacity = opacity
        }
        v.labelled = showLabels
        v.still = reduceMotion
        if hovered != v.hovered {
            v.hovered = hovered
            if let h = hovered, v.flock.indices.contains(h), !reduceMotion { hop(v.flock[h].dot, count: 1, height: r * 0.55, duration: 0.34) }
        }
    }

    /// From where it stood to its new place, in little hops.
    private func walk(_ s: View.Sheep, from: CGFloat, to: CGFloat) {
        let steps = max(2, Int((abs(to - from) / (FlockLayout.dotRadius * scale * 2.2)).rounded()))
        let duration = min(1.3, 0.24 * Double(steps))
        let a = CABasicAnimation(keyPath: "position.x")
        a.fromValue = s.group.presentation()?.position.x ?? from
        a.toValue = to
        a.duration = duration
        a.timingFunction = CAMediaTimingFunction(controlPoints: 0.3, 0, 0.2, 1)
        s.group.add(a, forKey: "walk")
        hop(s.dot, count: steps, height: FlockLayout.dotRadius * scale * 0.7, duration: duration)
    }

    private func hop(_ dot: CALayer, count: Int, height: CGFloat, duration: Double) {
        let a = CAKeyframeAnimation(keyPath: "transform.translation.y")
        a.values = (0..<count).flatMap { _ in [0, -height] } + [0]
        a.timingFunctions = (0..<count).flatMap { _ in [CAMediaTimingFunction(name: .easeOut), CAMediaTimingFunction(name: .easeIn)] }
        a.duration = duration
        dot.add(a, forKey: "hop")
    }

    /// The idle state: out on the grass a dot drifts a little and back; at the gate it breathes; under the crook it rests.
    private func graze(_ s: View.Sheep, _ place: FoldDot.Place, index: Int) {
        s.dot.removeAnimation(forKey: "graze")
        guard !reduceMotion, place != .fold else { return }
        let a: CAAnimation
        if place == .out {
            let k = CAKeyframeAnimation(keyPath: "transform.translation.x")
            k.values = [0, 5, 5, -4, -4, 0]
            k.keyTimes = [0, 0.18, 0.46, 0.64, 0.9, 1]
            k.duration = 7 + Double(index) * 1.7
            a = k
        } else {
            let k = CABasicAnimation(keyPath: "opacity")
            k.fromValue = 1
            k.toValue = 0.55
            k.duration = 0.9
            k.autoreverses = true
            a = k
        }
        a.repeatCount = .infinity
        a.isRemovedOnCompletion = false
        s.dot.add(a, forKey: "graze")
    }
}
