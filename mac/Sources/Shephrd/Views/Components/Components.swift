import AppKit
import SwiftUI

// Small building blocks shared by every screen: status marks, pills, progress pips, buttons.

/// The design's "Running Mark": a faint ring with a quarter arc, spinning.
/// The spin is a Core Animation layer animation (`SpinnerLayerView`), which the render server runs on its own. A SwiftUI
/// `repeatForever` animation re-ran the window's whole layout and view-graph update every frame while any agent was
/// working: that was most of the app's main-thread time when nothing else was happening.
struct Spinner: View {
    var size: CGFloat = 12
    var color: Color = Theme.accent
    @Environment(\.renderingSnapshot) private var renderingSnapshot

    var body: some View {
        Group {
            if renderingSnapshot {
                // Off-screen renders (`ImageRenderer`) can't draw an AppKit view: the arc, standing still.
                ZStack {
                    Circle().stroke(color.opacity(0.25), lineWidth: size / 8)
                    Circle().trim(from: 0, to: 0.25)
                        .stroke(color, style: StrokeStyle(lineWidth: size / 8, lineCap: .round))
                }
                .frame(width: size - size / 8, height: size - size / 8)
            } else {
                SpinnerLayerView(size: size, color: NSColor(color))
            }
        }
        .frame(width: size, height: size)
    }
}

/// The spinning ring and arc as `CAShapeLayer`s, rotated by an endless `CABasicAnimation`.
private struct SpinnerLayerView: NSViewRepresentable {
    var size: CGFloat
    var color: NSColor

    final class View: NSView {
        let ring = CAShapeLayer(), arc = CAShapeLayer()
        override var isFlipped: Bool { true }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }

    func makeNSView(context: Context) -> View {
        let v = View()
        v.wantsLayer = true
        v.layer?.addSublayer(v.ring)
        v.layer?.addSublayer(v.arc)
        return v
    }

    func updateNSView(_ v: View, context: Context) {
        let line = size / 8
        let box = CGRect(x: 0, y: 0, width: size, height: size)
        let path = CGPath(ellipseIn: box.insetBy(dx: line, dy: line), transform: nil)
        for l in [v.ring, v.arc] {
            l.frame = box
            l.path = path
            l.fillColor = nil
            l.lineWidth = line
            l.lineCap = .round
        }
        v.ring.strokeColor = color.withAlphaComponent(0.25 * color.alphaComponent).cgColor
        v.arc.strokeColor = color.cgColor
        v.arc.strokeEnd = 0.25
        if v.arc.animation(forKey: "spin") == nil {
            let spin = CABasicAnimation(keyPath: "transform.rotation.z")
            spin.fromValue = 0
            spin.toValue = -2 * Double.pi
            spin.duration = 1
            spin.repeatCount = .infinity
            spin.isRemovedOnCompletion = false
            v.arc.add(spin, forKey: "spin")
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: View, context: Context) -> CGSize? {
        CGSize(width: size, height: size)
    }
}

/// What a Project's status mark shows, derived from its Orchestrator and plan.
enum ProjectMark {
    case running, needsYou, done, draft, idle
    /// `phase == handed-off`: it was sent something and hasn't finished a turn since.
    case handedOff
    /// `phase == ready-for-review`: finished with an open PR.
    case review

    /// The server's `phase` decides when present; older servers fall back to statuses.
    static func of(_ o: Orchestrator, plan: ProjectPlan?) -> ProjectMark {
        switch o.phase {
        case .needsYou?: return .needsYou
        case .working?: return .running
        case .handedOff?: return .handedOff
        case .readyForReview?: return .review
        case .idle?:
            if plan?.status == .draft { return .draft }
            if plan?.status == .done || o.status == .done || o.verdict?.verdict == .runDone { return .done }
            return .idle
        case .unknown?, nil: break
        }
        if o.needsYou || o.status == .blocked { return .needsYou }
        if plan?.status == .draft { return .draft }
        if o.status == .working || o.spawned.contains(where: { $0.status == .working }) { return .running }
        if plan?.status == .done || o.status == .done || o.verdict?.verdict == .runDone { return .done }
        return .idle
    }
}

/// A Project's mark as used in tabs (spinner/dot/check/circle).
struct ProjectMarkIcon: View {
    var mark: ProjectMark
    var size: CGFloat = 12

    var body: some View {
        switch mark {
        case .running: Spinner(size: size)
        case .needsYou: Circle().fill(Theme.warning).frame(width: 7, height: 7).frame(width: size, height: size)
        case .done:
            ZStack {
                Circle().fill(Theme.ink4)
                Image(systemName: "checkmark").font(.system(size: size * 0.5, weight: .bold)).foregroundStyle(Theme.textStrong)
            }.frame(width: size, height: size)
        case .draft:
            Circle().strokeBorder(Theme.text, style: StrokeStyle(lineWidth: 1.2, dash: [2, 2])).frame(width: size, height: size)
        case .idle:
            Circle().strokeBorder(Theme.text, lineWidth: 1.2).frame(width: size, height: size)
        case .handedOff:
            Image(systemName: "arrow.right.circle").font(.system(size: size * 0.95)).foregroundStyle(Theme.accent).frame(width: size, height: size)
        case .review:
            Image(systemName: "arrow.triangle.pull").font(.system(size: size * 0.85, weight: .medium)).foregroundStyle(Theme.ok).frame(width: size, height: size)
        }
    }
}

/// The 7 pt dot used in lists (Projects panel, sidebar).
struct StatusDot: View {
    var mark: ProjectMark
    var body: some View {
        switch mark {
        case .running: Circle().fill(Theme.accent).frame(width: 7, height: 7)
        case .needsYou: Circle().fill(Theme.warning).frame(width: 7, height: 7)
        case .done, .idle: Circle().fill(Theme.textFaint).frame(width: 7, height: 7)
        case .draft: Circle().strokeBorder(Theme.text, style: StrokeStyle(lineWidth: 1, dash: [1.5, 1.5])).frame(width: 8, height: 8)
        case .handedOff: Circle().strokeBorder(Theme.accent, lineWidth: 1.5).frame(width: 8, height: 8)
        case .review: Circle().fill(Theme.ok).frame(width: 7, height: 7)
        }
    }
}

/// Small rounded label: "Workspace agent", "Running", tag pills.
struct Pill<Leading: View>: View {
    var text: String
    var fill: Color = Theme.ink3
    var color: Color = Theme.textStrong
    var size: CGFloat = 12
    var dashed = false
    @ViewBuilder var leading: Leading

    var body: some View {
        HStack(spacing: 5) {
            leading
            Text(text).font(Theme.font(size, .medium)).foregroundStyle(color).lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(Capsule().fill(fill))
        .overlay {
            if dashed { Capsule().strokeBorder(Theme.ink5, style: StrokeStyle(lineWidth: 1, dash: [3, 2])) }
        }
    }
}

extension Pill where Leading == EmptyView {
    init(text: String, fill: Color = Theme.ink3, color: Color = Theme.textStrong, size: CGFloat = 12, dashed: Bool = false) {
        self.init(text: text, fill: fill, color: color, size: size, dashed: dashed) { EmptyView() }
    }
}

/// A row of equal segments, one per item: answered questions, wave todos.
struct Pips: View {
    var colors: [Color]
    var height: CGFloat = 4
    var spacing: CGFloat = 2

    var body: some View {
        HStack(spacing: spacing) {
            ForEach(Array(colors.enumerated()), id: \.offset) { _, c in
                Capsule().fill(c).frame(height: height).frame(maxWidth: .infinity)
            }
        }
    }
}

/// A thin progress bar (Todos wave rows).
struct ThinProgress: View {
    var value: Double
    var fill: Color = Theme.text
    var width: CGFloat = 64

    var body: some View {
        ZStack(alignment: .leading) {
            Capsule().fill(Theme.ink3)
            Capsule().fill(fill).frame(width: max(0, min(1, value)) * width)
        }
        .frame(width: width, height: 3)
    }
}

/// Quiet button: label on an `ink2` fill that brightens on hover.
struct QuietButtonStyle: ButtonStyle {
    var fill: Color = Theme.ink2
    var foreground: Color = Theme.textStrong
    var size: CGFloat = 13
    var horizontal: CGFloat = 12
    var vertical: CGFloat = 6
    var radius: CGFloat = Theme.radiusSm

    func makeBody(configuration: Configuration) -> some View {
        HoverWrap { hovering in
            configuration.label
                .font(Theme.font(size, .medium))
                .foregroundStyle(foreground)
                .padding(.horizontal, horizontal)
                .padding(.vertical, vertical)
                .background(RoundedRectangle(cornerRadius: radius).fill(hovering ? fill.opacity(1.6) : fill))
                .overlay(RoundedRectangle(cornerRadius: radius).fill(Color.white.opacity(hovering ? 0.04 : 0)))
                .opacity(configuration.isPressed ? 0.7 : 1)
                .contentShape(Rectangle())
        }
    }
}

/// Primary white button ("Start project").
struct PrimaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Theme.font(13, .semibold))
            .foregroundStyle(Theme.page)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.textStrong))
            .opacity(configuration.isPressed ? 0.75 : 1)
    }
}

/// Plain hit area with a hover highlight, for list rows.
struct RowButtonStyle: ButtonStyle {
    var selected = false
    var radius: CGFloat = Theme.radiusSm
    func makeBody(configuration: Configuration) -> some View {
        HoverWrap { hovering in
            configuration.label
                .contentShape(Rectangle())
                .background(RoundedRectangle(cornerRadius: radius).fill(selected ? Theme.ink2 : (hovering ? Theme.ink1 : .clear)))
                .opacity(configuration.isPressed ? 0.8 : 1)
        }
    }
}

/// Gives its content a hover flag.
struct HoverWrap<Content: View>: View {
    @ViewBuilder var content: (Bool) -> Content
    @State private var hovering = false
    var body: some View {
        content(hovering).onHover { hovering = $0 }
    }
}

/// The lucide "bot" glyph the design uses for agents (SF Symbols has no robot on macOS 14).
struct BotIcon: View {
    var size: CGFloat = 14
    var color: Color = Theme.textStrong

    var body: some View {
        Canvas { ctx, sz in
            let s = sz.width / 24
            var p = Path()
            p.move(to: CGPoint(x: 12 * s, y: 8 * s)); p.addLine(to: CGPoint(x: 12 * s, y: 4 * s)); p.addLine(to: CGPoint(x: 8 * s, y: 4 * s))
            p.addRoundedRect(in: CGRect(x: 4 * s, y: 8 * s, width: 16 * s, height: 12 * s), cornerSize: CGSize(width: 2 * s, height: 2 * s))
            p.move(to: CGPoint(x: 2 * s, y: 14 * s)); p.addLine(to: CGPoint(x: 4 * s, y: 14 * s))
            p.move(to: CGPoint(x: 20 * s, y: 14 * s)); p.addLine(to: CGPoint(x: 22 * s, y: 14 * s))
            p.move(to: CGPoint(x: 15 * s, y: 13 * s)); p.addLine(to: CGPoint(x: 15 * s, y: 15 * s))
            p.move(to: CGPoint(x: 9 * s, y: 13 * s)); p.addLine(to: CGPoint(x: 9 * s, y: 15 * s))
            ctx.stroke(p, with: .color(color), style: StrokeStyle(lineWidth: 2 * s, lineCap: .round, lineJoin: .round))
        }
        .frame(width: size, height: size)
    }
}

// MARK: - Formatting

enum Fmt {
    static func ago(_ ms: Double?) -> String {
        guard let ms else { return "" }
        let s = max(0, Date().timeIntervalSince1970 - ms / 1000)
        if s < 60 { return "just now" }
        if s < 3600 { return "\(Int(s / 60))m ago" }
        if s < 86400 { return "\(Int(s / 3600))h ago" }
        return "\(Int(s / 86400))d ago"
    }

    /// "just now", "5 minutes ago", "2 days ago".
    static func agoLong(_ ms: Double?) -> String {
        guard let ms, ms > 0 else { return "" }
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .full
        return f.localizedString(for: Date(timeIntervalSince1970: ms / 1000), relativeTo: Date())
    }

    /// "18m", "2h": how long since `ms`.
    static func duration(since ms: Double?) -> String {
        guard let ms else { return "" }
        let s = max(0, Date().timeIntervalSince1970 - ms / 1000)
        if s < 3600 { return "\(max(1, Int(s / 60)))m" }
        return "\(Int(s / 3600))h"
    }

    /// "14s", "2m 14s", "1h 3m".
    static func span(_ seconds: Double) -> String {
        let s = Int(seconds.rounded())
        if s < 60 { return "\(s)s" }
        if s < 3600 { return "\(s / 60)m \(s % 60)s" }
        return "\(s / 3600)h \(s % 3600 / 60)m"
    }

    static func clock(_ ms: Double) -> String {
        let f = DateFormatter()
        f.dateFormat = "HH:mm"
        return f.string(from: Date(timeIntervalSince1970: ms / 1000))
    }

    /// "06:12" elapsed.
    static func elapsed(since ms: Double, now: Date = Date()) -> String {
        let s = max(0, Int(now.timeIntervalSince1970 - ms / 1000))
        return String(format: "%02d:%02d", s / 60, s % 60)
    }

    static func plural(_ n: Int, _ one: String, _ many: String? = nil) -> String {
        "\(n) \(n == 1 ? one : (many ?? one + "s"))"
    }

    /// "a, b and c".
    static func list(_ items: [String]) -> String {
        guard items.count > 1 else { return items.first ?? "" }
        return items.dropLast().joined(separator: ", ") + " and " + items.last!
    }
}
