import AppKit
import SwiftUI

// Small building blocks shared by every screen: status marks, pills, progress pips, buttons.

/// The design's "Running Mark": a faint ring with a quarter arc, spinning.
/// The spin is a Core Animation layer animation (`SpinnerLayerView`), which the render server runs on its own. A SwiftUI
/// `repeatForever` animation re-ran the window's whole layout and view-graph update every frame while any agent was
/// working: that was most of the app's main-thread time when nothing else was happening.
///
/// Aqua redesign: the default colour is ink, not the accent. Working is not "needs you", so it is not aqua.
/// On an ink fill (a selected row or tab) pass `Theme.onInk`.
struct Spinner: View {
    var size: CGFloat = 12
    var color: Color = Theme.textStrong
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
/// Aqua redesign: only `needsYou` is aqua (`NeedsDot`); everything else is ink or muted. `tint` is the colour of the
/// ink marks, so a selected (ink) tab or row can pass `Theme.onInk`.
struct ProjectMarkIcon: View {
    var mark: ProjectMark
    var size: CGFloat = 12
    var tint: Color = Theme.textStrong

    var body: some View {
        switch mark {
        case .running: Spinner(size: size, color: tint)
        case .needsYou: NeedsDot(size: 7, ring: tint).frame(width: size, height: size)
        case .done:
            ZStack {
                Circle().fill(tint.opacity(0.16))
                Image(systemName: "checkmark").font(.system(size: size * 0.5, weight: .bold)).foregroundStyle(tint)
            }.frame(width: size, height: size)
        case .draft:
            Circle().strokeBorder(tint.opacity(0.6), style: StrokeStyle(lineWidth: 1.2, dash: [2, 2])).frame(width: size, height: size)
        case .idle:
            Circle().strokeBorder(tint.opacity(0.6), lineWidth: 1.2).frame(width: size, height: size)
        case .handedOff:
            Image(systemName: "arrow.right.circle").font(.system(size: size * 0.95)).foregroundStyle(tint.opacity(0.7)).frame(width: size, height: size)
        case .review:
            Image(systemName: "arrow.triangle.pull").font(.system(size: size * 0.85, weight: .medium)).foregroundStyle(Theme.ok).frame(width: size, height: size)
        }
    }
}

/// The aqua dot for something that waits on you (the mock's `.dot.need`): the `field` fill inside a thin ring, so it
/// reads on paper, on the tinted sidebar and on an ink fill alike. `ring` is the ring's colour (`Theme.onInk` on an
/// ink fill, `.clear` for none).
struct NeedsDot: View {
    var size: CGFloat = 7
    var ring: Color = Theme.ink

    var body: some View {
        Circle().fill(Theme.field)
            .frame(width: size, height: size)
            .overlay(Circle().strokeBorder(ring, lineWidth: 1).padding(-2))
            .accessibilityHidden(true)
    }
}

/// The 7 pt dot used in lists (Projects panel, sidebar).
/// Aqua redesign (the mock's `.dot`): working is ink, needs you is the aqua `NeedsDot`, done and idle are dim.
struct StatusDot: View {
    var mark: ProjectMark
    var body: some View {
        switch mark {
        case .running: Circle().fill(Theme.ink).frame(width: 7, height: 7)
        case .needsYou: NeedsDot(size: 7)
        case .done, .idle: Circle().fill(Theme.iconFaint).frame(width: 7, height: 7)
        case .draft: Circle().strokeBorder(Theme.text, style: StrokeStyle(lineWidth: 1, dash: [1.5, 1.5])).frame(width: 8, height: 8)
        case .handedOff: Circle().strokeBorder(Theme.text, lineWidth: 1.5).frame(width: 8, height: 8)
        case .review: Circle().fill(Theme.ok).frame(width: 7, height: 7)
        }
    }
}

/// Small rounded label: "Workspace agent", "Running", tag pills.
/// Aqua redesign (the mock's `.tag`): a capsule. For a "needs you" tag pass `fill: Theme.field, color: Theme.onField`;
/// for a selected or primary one `fill: Theme.ink, color: Theme.onInk`.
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
///
/// Aqua redesign (the mock's `.btn`): a capsule. What `fill` is decides the look, so every call site keeps working:
/// `Theme.field` is the one button that answers something waiting on you (aqua, `onField` text); `Theme.ink` (or the
/// old `Theme.accent` fill) is a primary button (ink, `onInk` text); `.clear` is a ghost (no outline, a tint under the
/// pointer); anything else is the secondary button, an outlined capsule (the `ink3`…`ink5` tints stay under the
/// outline, since some call sites use them to say "on"). The outline goes ink and the button lifts 1 pt on hover;
/// pressed it dims; disabled it is at 45%. `radius` is kept for source compatibility and no longer used: every
/// button is a capsule.
struct QuietButtonStyle: ButtonStyle {
    var fill: Color = Theme.ink2
    var foreground: Color = Theme.textStrong
    var size: CGFloat = 13
    var horizontal: CGFloat = 12
    var vertical: CGFloat = 6
    var radius: CGFloat = Theme.radiusSm

    func makeBody(configuration: Configuration) -> some View {
        let look = self.look
        return CapsuleButtonBody(configuration: configuration, look: look, foreground: foreground,
                                 font: Theme.font(size, look == .needs ? .semibold : .medium),
                                 horizontal: horizontal, vertical: vertical, tint: fill)
    }

    private var look: CapsuleButtonBody.Look {
        if fill == Theme.field { return .needs }
        if fill == Theme.ink || fill == Theme.textStrong || fill == Theme.accent { return .primary }
        if fill == .clear { return .ghost }
        return .outlined(tinted: !(fill == Theme.ink1 || fill == Theme.ink2))
    }
}

/// Primary white button ("Start project").
/// Aqua redesign (the mock's `.btn.pri`): an ink capsule with paper text.
struct PrimaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        CapsuleButtonBody(configuration: configuration, look: .primary, foreground: Theme.onInk, font: Theme.font(13, .semibold),
                          horizontal: 14, vertical: 7, tint: Theme.ink)
    }
}

/// The capsule every button style here draws: fill, outline, hover lift and press feedback (`Motion.quick`), dimmed
/// while disabled. Its own view so it can hold the hover state and read `isEnabled`.
private struct CapsuleButtonBody: View {
    enum Look: Equatable {
        /// Aqua: answers something that waits on you.
        case needs
        /// Ink fill, paper text.
        case primary
        /// A hairline capsule; `tinted` keeps the caller's fill under it.
        case outlined(tinted: Bool)
        /// No outline; a tint under the pointer.
        case ghost
    }

    let configuration: ButtonStyleConfiguration
    var look: Look
    var foreground: Color
    var font: Font
    var horizontal: CGFloat
    var vertical: CGFloat
    var tint: Color
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false

    var body: some View {
        let hot = hovering && enabled
        configuration.label
            .font(font)
            .foregroundStyle(text)
            .padding(.horizontal, horizontal)
            .padding(.vertical, vertical)
            .background(Capsule().fill(ground(hot)))
            .overlay(Capsule().strokeBorder(outline(hot), lineWidth: 1))
            .contentShape(Capsule())
            .offset(y: hot && look != .ghost && !configuration.isPressed ? -1 : 0)
            .opacity(enabled ? (configuration.isPressed ? 0.7 : 1) : 0.45)
            .onHover { hovering = $0 }
            .motion(Motion.quick, value: hot)
            .motion(Motion.quick, value: configuration.isPressed)
    }

    /// A caller's white on an outline would not read in light, and a filled look has its own text colour.
    private var text: Color {
        switch look {
        case .needs: return Theme.onField
        case .primary: return Theme.onInk
        case .outlined, .ghost: return foreground == .white ? Theme.textStrong : foreground
        }
    }

    private func ground(_ hot: Bool) -> Color {
        switch look {
        case .needs: return Theme.field
        case .primary: return Theme.ink
        case .outlined(let tinted): return tinted ? tint : .clear
        case .ghost: return hot ? Theme.raised : .clear
        }
    }

    private func outline(_ hot: Bool) -> Color {
        switch look {
        case .needs, .primary, .ghost: return .clear
        case .outlined: return hot ? Theme.ink : Theme.line
        }
    }
}

/// Plain hit area with a hover highlight, for list rows.
/// Aqua redesign (the mock's `.row`): radius 10 by default, and the hover tint fades (`Motion.quick`). `selected`
/// here is the quiet `raised` tint, because the label keeps its own text colours; the sidebar's rows draw the ink
/// selection themselves (`SidebarRowStyle` in `Views/Sidebar/SidebarRowStyle.swift`, which also slides it between rows).
struct RowButtonStyle: ButtonStyle {
    var selected = false
    var radius: CGFloat = Theme.radiusLg
    func makeBody(configuration: Configuration) -> some View {
        HoverWrap { hovering in
            configuration.label
                .contentShape(Rectangle())
                .background(RoundedRectangle(cornerRadius: radius, style: .continuous).fill(selected ? Theme.raised : (hovering ? Theme.ink2 : .clear)))
                .opacity(configuration.isPressed ? 0.8 : 1)
                .motion(Motion.quick, value: hovering)
                .motion(Motion.quick, value: selected)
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

/// Content that sits on an ink fill (a selected tab, the palette's selected row): it resolves the theme in the other
/// appearance. Ink is the page colour of the other appearance, so every `Theme` colour inside (strong and muted text,
/// lines, marks, the badges other views draw) reads on it without each view knowing it is selected.
private struct OnInk: ViewModifier {
    @Environment(\.colorScheme) private var scheme
    var active: Bool

    func body(content: Content) -> some View {
        content.environment(\.colorScheme, active ? (scheme == .dark ? .light : .dark) : scheme)
    }
}

extension View {
    /// Draw this content for an ink ground while `active` (see `OnInk`). The fill itself is the caller's (`Theme.ink`,
    /// applied outside this modifier, or it would flip too).
    func onInk(_ active: Bool = true) -> some View { modifier(OnInk(active: active)) }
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
