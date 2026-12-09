import AppKit
import SwiftUI

// The Aqua redesign's page pieces (`design/redesign/mock/app.css`), shared by the Overview, Machines, Settings → Move,
// Setup / onboarding and Developer Tools: the huge page title with its status sentence (`.head`), capsule buttons
// (`.btn`), tags (`.tag`), hairline section heads (`.sec`), rows (`.rows`), status dots (`.dot`) and the segmented meter
// (`.meter`). Colour follows the one rule: aqua (`Theme.field`) only for what needs you, ink for everything else.

/// A page's head: the very large, tight title, a one-line status sentence under it, and one action at the top right.
struct FolioHead<Sentence: View, Action: View>: View {
    var title: String
    /// 72 on a full page (the mock's h1); smaller inside a narrow column.
    var size: CGFloat = 72
    @ViewBuilder var sentence: Sentence
    @ViewBuilder var action: Action

    var body: some View {
        HStack(alignment: .top, spacing: 16) {
            VStack(alignment: .leading, spacing: 14) {
                Text(title)
                    .font(Theme.font(size, .bold)).tracking(-0.055 * size)
                    .foregroundStyle(Theme.textStrong)
                    .lineLimit(1).minimumScaleFactor(0.5)
                    // Only a narrow page may shrink it, never a short one.
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, -4)
                    .accessibilityAddTraits(.isHeader)
                sentence
            }
            Spacer(minLength: 0)
            action.padding(.top, 6).layoutPriority(1)
        }
    }
}

/// The parts of a status sentence: what is (ink, semibold), what needs you (accent, semibold), and the rest (muted).
enum FolioSentence {
    static func strong(_ s: String) -> Text { Text(s).font(Theme.font(15, .semibold)).foregroundColor(Theme.textStrong) }
    static func need(_ s: String) -> Text { Text(s).font(Theme.font(15, .semibold)).foregroundColor(Theme.accent) }
    static func muted(_ s: String) -> Text { Text(s).font(Theme.font(15)).foregroundColor(Theme.text) }
}

/// A capsule button, 30 pt high. `outline` is the default secondary; `ink` is primary; `need` is the one button that
/// answers what waits on you (aqua); `onField` is the primary inside an aqua area; `ghost` is quiet text (destructive
/// and minor actions, underlined on hover).
struct FolioButtonStyle: ButtonStyle {
    enum Kind { case outline, ink, need, onField, ghost }
    var kind: Kind = .outline
    var height: CGFloat = 30

    func makeBody(configuration: Configuration) -> some View {
        FolioButtonBody(configuration: configuration, kind: kind, height: height)
    }
}

/// The body is a view of its own so it can read `isEnabled` and hover.
private struct FolioButtonBody: View {
    let configuration: ButtonStyle.Configuration
    var kind: FolioButtonStyle.Kind
    var height: CGFloat
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false

    var body: some View {
        let lit = hovering && enabled
        configuration.label
            .font(Theme.font(13, kind == .need || kind == .onField ? .semibold : .medium))
            .foregroundStyle(foreground(lit))
            .underline(kind == .ghost && lit)
            .lineLimit(1)
            .padding(.horizontal, kind == .ghost ? 8 : 13)
            .frame(height: height)
            .background(Capsule().fill(fill))
            .overlay(Capsule().inset(by: 0.5).stroke(border(lit), lineWidth: 1))
            .offset(y: lit && kind != .ghost ? -1 : 0)
            .opacity(enabled ? (configuration.isPressed ? 0.7 : 1) : 0.45)
            .contentShape(Capsule())
            .onHover { hovering = $0 }
            .motion(Motion.quick, value: hovering)
            .motion(Motion.quick, value: configuration.isPressed)
    }

    private var fill: Color {
        switch kind {
        case .outline, .ghost: .clear
        case .ink: Theme.ink
        case .need: Theme.field
        case .onField: Theme.onField
        }
    }

    private func foreground(_ lit: Bool) -> Color {
        switch kind {
        case .outline: Theme.textStrong
        case .ink: Theme.onInk
        case .need: Theme.onField
        case .onField: Theme.field
        case .ghost: lit ? Theme.textStrong : Theme.text
        }
    }

    private func border(_ lit: Bool) -> Color {
        kind == .outline ? (lit ? Theme.ink : Theme.line) : .clear
    }
}

/// A small capsule label, 20 pt high: grey by default, aqua when it counts what needs you, ink for a selected state.
/// `tone` colours only the words (a status colour, used small).
struct FolioTag: View {
    enum Kind { case plain, need, ink }
    var text: String
    var kind: Kind = .plain
    var tone: Color?

    init(_ text: String, kind: Kind = .plain, tone: Color? = nil) {
        self.text = text
        self.kind = kind
        self.tone = tone
    }

    var body: some View {
        Text(text)
            .font(Theme.font(11, .semibold))
            .foregroundStyle(tone ?? (kind == .need ? Theme.onField : kind == .ink ? Theme.onInk : Theme.textStrong))
            .lineLimit(1)
            .padding(.horizontal, 8)
            .frame(height: 20)
            .background(Capsule().fill(kind == .need ? Theme.field : kind == .ink ? Theme.ink : Theme.ink3))
            .fixedSize()
    }
}

/// The 8 pt status dot: ink when fine, aqua with an ink ring when it waits on you, dim when idle, dashed when off.
/// `tone` fills it with a status colour instead (a warning, a failure).
struct FolioDot: View {
    enum Kind { case ok, need, idle, off }
    var kind: Kind = .ok
    var tone: Color?

    var body: some View {
        Group {
            switch kind {
            case .ok: Circle().fill(tone ?? Theme.ink)
            case .need: Circle().fill(Theme.field).overlay(Circle().strokeBorder(Theme.ink, lineWidth: 1.5).padding(-1.5))
            case .idle: Circle().fill(tone ?? Theme.iconFaint)
            case .off: Circle().strokeBorder(tone ?? Theme.text, style: StrokeStyle(lineWidth: 1.5, dash: [2, 2]))
            }
        }
        .frame(width: 8, height: 8)
        .accessibilityHidden(true)
    }
}

/// A section's head: its name, a quiet note beside it, something at the far end, over a 1.5 pt ink rule.
struct FolioSectionHead<End: View>: View {
    var title: String
    var note: String?
    @ViewBuilder var end: End

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title).font(Theme.font(20, .bold)).tracking(-0.3).foregroundStyle(Theme.textStrong)
                .lineLimit(1).layoutPriority(1)
                .accessibilityAddTraits(.isHeader)
            if let note {
                Text(note).font(Theme.font(13, .medium)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
            }
            Spacer(minLength: 8)
            end
        }
        .padding(.bottom, 11)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.ink).frame(height: 1.5) }
    }
}

extension FolioSectionHead where End == EmptyView {
    init(title: String, note: String? = nil) {
        self.init(title: title, note: note) { EmptyView() }
    }
}

/// One row of a section: a dot, what it is, and its actions at the end, over a hairline.
struct FolioRow<Lead: View, Detail: View, End: View>: View {
    @ViewBuilder var lead: Lead
    @ViewBuilder var detail: Detail
    @ViewBuilder var end: End

    var body: some View {
        HStack(alignment: .center, spacing: 14) {
            lead
            detail.frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: 6) { end }.buttonStyle(FolioButtonStyle()).fixedSize()
        }
        .padding(.vertical, 12).padding(.horizontal, 2)
        .frame(minHeight: 56)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
}

/// A row's two lines: the name, and one quiet line under it.
struct FolioRowText: View {
    var title: String
    var detail: String?
    var mono = false
    var tone: Color = Theme.text

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(mono ? Theme.mono(13, .semibold) : Theme.font(14, .semibold)).tracking(mono ? 0 : -0.14)
                .foregroundStyle(Theme.textStrong).lineLimit(1)
            if let detail, !detail.isEmpty {
                Text(detail).font(Theme.font(12)).foregroundStyle(tone).lineLimit(1).truncationMode(.tail)
            }
        }
    }
}

/// The segmented meter: `segments` capsules, as many inked as `fraction` covers. It fills from empty when it appears
/// (not off screen), and steps when the value changes. `tone` replaces ink (rarely: a status colour is a word or a
/// dot, not a bar).
struct FolioMeter: View {
    var fraction: Double
    var segments = 10
    var tone: Color?
    @Environment(\.renderingSnapshot) private var rendering
    @State private var appeared = false

    var body: some View {
        let target = Int((max(0, min(1, fraction)) * Double(segments)).rounded())
        let filled = appeared || rendering ? target : 0
        HStack(spacing: 3) {
            ForEach(0..<segments, id: \.self) { i in
                Capsule().fill(i < filled ? (tone ?? Theme.ink) : Theme.line).frame(height: 8).frame(maxWidth: .infinity)
            }
        }
        .motion(Motion.page, value: filled)
        .onAppear { appeared = true }
        .accessibilityElement()
        .accessibilityLabel("Used")
        .accessibilityValue("\(Int((max(0, min(1, fraction)) * 100).rounded())) percent")
    }
}

/// What stands in for a card or a row while its content loads: quiet bars, standing still (an idle window draws nothing).
struct FolioSkeleton: View {
    var lines = 3

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(0..<lines, id: \.self) { i in
                Capsule().fill(Theme.ink3).frame(height: i == 0 ? 14 : 10)
                    .frame(maxWidth: i == 0 ? 140 : (i % 2 == 0 ? 220 : .infinity), alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityHidden(true)
    }
}

/// The hairline card of the redesign (`.up`): no fill, a `line` border, radius 18. `lifted` (hover) inks the border
/// and raises it 2 pt.
private struct FolioCardModifier: ViewModifier {
    var lifted: Bool

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous)
        content
            .background(shape.fill(Theme.page))
            .overlay(shape.strokeBorder(lifted ? Theme.ink : Theme.line))
            .contentShape(shape)
            .offset(y: lifted ? -2 : 0)
            .motion(Motion.standard, value: lifted)
    }
}

extension View {
    /// A plain text field drawn the redesign's way: a hairline box, radius 10, 32 pt high. Use with `.textFieldStyle(.plain)`.
    func folioField() -> some View {
        self.textFieldStyle(.plain)
            .foregroundStyle(Theme.textStrong)
            .padding(.horizontal, 11).frame(height: 32)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).fill(Theme.page))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).strokeBorder(Theme.line))
    }

    /// The redesign's hairline card around this content (which brings its own padding).
    func folioCard(lifted: Bool = false) -> some View { modifier(FolioCardModifier(lifted: lifted)) }
}

/// The appearance an off-screen `--render-*` snapshot draws in: dark, as the renders always were, or light with
/// `SHEPHRD_RENDER_APPEARANCE=light` in the environment (to check both palettes).
enum RenderAppearance {
    static var isLight: Bool { ProcessInfo.processInfo.environment["SHEPHRD_RENDER_APPEARANCE"] == "light" }
    static var scheme: ColorScheme { isLight ? .light : .dark }
    static var ns: NSAppearance? { NSAppearance(named: isLight ? .aqua : .darkAqua) }
    /// A render's width: `standard`, or `SHEPHRD_RENDER_WIDTH` (to look at a narrow or a wide page).
    static func width(_ standard: CGFloat) -> CGFloat {
        ProcessInfo.processInfo.environment["SHEPHRD_RENDER_WIDTH"].flatMap(Double.init).map { CGFloat($0) } ?? standard
    }
}
