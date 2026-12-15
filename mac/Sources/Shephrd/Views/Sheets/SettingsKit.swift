import SwiftUI

/// The Settings design system (after T3 Code's settings: a sidebar of pages, each page a stack of titled sections, each
/// section one rounded card of fixed-anatomy rows). Every Settings page is built from these, so a page never picks its own
/// width, padding, row height or type:
///
/// - `SettingsMetrics`: the window, the page width and the rhythm (4-pt steps).
/// - `SettingsSection(title, footer)`: a small caption title, one card, hairlines between rows, an optional footer note.
/// - `SettingsRow(icon, title, subtitle) { trailing }`: a 44-pt minimum row, a 13-pt title, a 12-pt subtitle, the control
///   at the trailing edge. A long subtitle wraps; a long title truncates; the trailing control never shrinks.
///   `monoTitle` is for a title that is itself a value (a URL, a password): monospaced and selectable.
/// - `SettingsValue`: a trailing read-only value (monospaced for ids, truncating in the middle).
/// - `SettingsSkeleton(rows:)`: rows in the card while data loads, the same height as real rows, so nothing jumps.
/// - `SettingsNotice`: an inline warning or error under the sections, never a different layout.
///
/// Since the Aqua redesign (`design/redesign/mock/app.css`: `.sheet`, `.snav`, `.shead`, `.sec`, `.rows`) the anatomy is
/// paper and ink instead of cards: a page opens with `SettingsHeader` (a large title, one status sentence that never
/// wraps, the page's controls at the right), a section is a bold label over an ink rule and hairline rows, and a row is a
/// title, one muted line and its control. The controls are the kit's own, so they look the same in light and dark:
/// `SettingsSegmented` (a capsule picker, the selected segment ink), `SettingsMenuPicker` (a long list as a capsule menu),
/// `SettingsStepper`, `.toggleStyle(.settingsSwitch)` / `.settingsCheckbox`, `.textFieldStyle(.settingsField)`,
/// `.buttonStyle(.settings)` (outlined capsule; `.settingsPrimary` ink, `.settingsNeed` aqua for the one action that
/// answers something waiting on you, `.settingsGhost` quiet text for destructive "…" actions), `SettingsMoreMenu` (⋯),
/// `SettingsNote` (a quiet box; aqua when it needs you), `SettingsTag`, `SettingsDot`, `SettingsMeter`.
/// A `SettingsPage` makes the outlined capsule, the checkbox and the field the default styles of everything inside it.
enum SettingsMetrics {
    /// The Settings window: a 200-pt sidebar and a 640-pt page, the same on every page (no page resizes the window).
    /// Aqua redesign: the sidebar is 216 pt (the mock's `.snav`) and the page 704 pt, still one size for every page.
    static let sidebarWidth: CGFloat = 216
    static let paneWidth: CGFloat = 704
    static let windowHeight: CGFloat = 660
    /// Inside the page: 20 on every side, 24 between sections, 6 between a section's caption and its card.
    /// Aqua redesign: 32 on every side, 30 between sections; a section's label sits on its ink rule.
    static let inset: CGFloat = 32
    static let sectionGap: CGFloat = 30
    static let rowMinHeight: CGFloat = 56
    static let rowInsetX: CGFloat = 2
    static let iconTile: CGFloat = 26
}

private struct SettingsTitleKey: EnvironmentKey { static let defaultValue: String? = nil }

extension EnvironmentValues {
    /// The selected page's title, set by `SettingsShell`; `SettingsPage` draws it as the page's large heading. nil outside
    /// the shell (a pane rendered alone, onboarding), where no heading is drawn.
    var settingsTitle: String? {
        get { self[SettingsTitleKey.self] }
        set { self[SettingsTitleKey.self] = newValue }
    }
}

/// A page's status sentence: a strong lead ("5 of 12 set"), plain words, and the part that needs you in the accent colour.
enum SettingsStatusText {
    static func make(_ strong: String = "", _ plain: String = "", needs: String? = nil) -> Text {
        var t = Text(strong).fontWeight(.semibold)
        if !plain.isEmpty { t = t + Text((strong.isEmpty ? "" : " ") + plain) }
        if let needs, !needs.isEmpty {
            t = t + Text((strong.isEmpty && plain.isEmpty ? "" : " ") + needs).fontWeight(.semibold).foregroundColor(Theme.accent)
        }
        return t
    }
}

/// The page's head (`.shead`): a large tight title, one status sentence under it (a single line, truncated, never
/// wrapping), and the page's own controls at the trailing edge, on the sentence's line.
struct SettingsHeader<Controls: View>: View {
    var title: String?
    var status: Text?
    @ViewBuilder var controls: () -> Controls

    var body: some View {
        // The controls sit on the title's line, so the status sentence has the page's whole width for its one line.
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .lastTextBaseline, spacing: 16) {
                if let title {
                    Text(title).font(Theme.font(40, .bold)).tracking(-2).foregroundStyle(Theme.textStrong)
                        .lineLimit(1).fixedSize().accessibilityAddTraits(.isHeader)
                }
                Spacer(minLength: 0)
                controls().fixedSize().layoutPriority(1)
            }
            if let status {
                status.font(Theme.font(15)).foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.tail)
                    .contentTransition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension SettingsHeader where Controls == EmptyView {
    init(title: String?, status: Text? = nil) { self.init(title: title, status: status) { EmptyView() } }
}

/// One page's body: a lead-in line, then the sections (the title is the shell's). Fills `paneWidth`; scrolls unless it is being
/// rendered off screen (a ScrollView renders blank there).
/// Aqua redesign: the page draws its own head (`SettingsHeader`: the shell's title from `\.settingsTitle`, `status`, and
/// `controls`); `lead`, when a page still has a longer explanation, is a quiet paragraph under it.
struct SettingsPage<Controls: View, Content: View>: View {
    @Environment(\.renderingSnapshot) private var rendering
    @Environment(\.settingsTitle) private var title
    var status: Text?
    var lead: String?
    var controls: () -> Controls
    var content: () -> Content

    init(status: Text? = nil, lead: String? = nil, @ViewBuilder controls: @escaping () -> Controls, @ViewBuilder content: @escaping () -> Content) {
        self.status = status
        self.lead = lead
        self.controls = controls
        self.content = content
    }

    var body: some View {
        Group {
            if rendering { page } else { ScrollView { page } }
        }
        .frame(width: SettingsMetrics.paneWidth)
        .buttonStyle(.settings)
        .toggleStyle(.settingsCheckbox)
        .textFieldStyle(.settingsField)
    }

    private var hasHeader: Bool { title != nil || status != nil || Controls.self != EmptyView.self }

    private var page: some View {
        VStack(alignment: .leading, spacing: SettingsMetrics.sectionGap) {
            if hasHeader || lead != nil {
                VStack(alignment: .leading, spacing: 12) {
                    if hasHeader { SettingsHeader(title: title, status: status, controls: controls) }
                    if let lead {
                        Text(lead).font(Theme.font(12.5)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, SettingsMetrics.inset).padding(.top, title == nil ? SettingsMetrics.inset : 26).padding(.bottom, SettingsMetrics.inset)
    }
}

extension SettingsPage where Controls == EmptyView {
    init(status: Text? = nil, lead: String? = nil, @ViewBuilder content: @escaping () -> Content) {
        self.init(status: status, lead: lead, controls: { EmptyView() }, content: content)
    }
}

/// A titled card of rows. `footer` is a quiet note under the card.
/// Aqua redesign (`.sec` + `.rows`): no card. The title is a bold label with an optional muted `detail` beside it (a
/// count, "per day") and an optional `trailing` control, over a 1.5-pt ink rule; the rows follow, each ending in a hairline.
struct SettingsSection<Trailing: View, Content: View>: View {
    var title: String?
    var detail: String?
    var footer: String?
    var trailing: () -> Trailing
    var content: () -> Content

    init(title: String? = nil, detail: String? = nil, footer: String? = nil,
         @ViewBuilder trailing: @escaping () -> Trailing, @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self.detail = detail
        self.footer = footer
        self.trailing = trailing
        self.content = content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let title {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(title).font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                        .lineLimit(2).accessibilityAddTraits(.isHeader)
                    if let detail {
                        Text(detail).font(Theme.font(13, .medium)).foregroundStyle(Theme.text).lineLimit(1)
                            .contentTransition(.numericText())
                    }
                    Spacer(minLength: 8)
                    trailing().fixedSize()
                }
                .padding(.bottom, 10)
                Rectangle().fill(Theme.ink).frame(height: 1.5)
            }
            // Every row draws a hairline on its top edge; the card is shifted up one point inside its clip so the first
            // row's is cut off, and no row has to know whether it is first.
            // Aqua redesign: a row draws its hairline on its bottom edge instead (the ink rule is the top), so nothing is
            // shifted or clipped any more.
            VStack(spacing: 0) { content() }
                .frame(maxWidth: .infinity, alignment: .leading)
            if let footer {
                Text(footer).font(Theme.font(12)).foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true).padding(.horizontal, 2).padding(.top, 10)
            }
        }
    }
}

extension SettingsSection where Trailing == EmptyView {
    init(title: String? = nil, detail: String? = nil, footer: String? = nil, @ViewBuilder content: @escaping () -> Content) {
        self.init(title: title, detail: detail, footer: footer, trailing: { EmptyView() }, content: content)
    }
}

/// icon tile · title / subtitle · trailing control.
/// Aqua redesign: no icon tile (`icon` is still accepted so callers read the same, and is not drawn); an optional status
/// `dot` leads the row instead, where the row has a state (set, waiting on you, off).
struct SettingsRow<Trailing: View>: View {
    var icon: String?
    var dot: SettingsDot.Kind?
    var title: String
    var subtitle: String?
    var tone: Color = Theme.textStrong
    /// The title is a value to read or copy (a URL, a password): monospaced, selectable, truncated in the middle.
    var monoTitle = false
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(alignment: .center, spacing: 14) {
            if let dot { SettingsDot(kind: dot) }
            VStack(alignment: .leading, spacing: 2) {
                if monoTitle {
                    Text(title).font(Theme.mono(13)).foregroundStyle(tone).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                } else {
                    Text(title).font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(tone).lineLimit(1).truncationMode(.tail)
                }
                if let subtitle {
                    Text(subtitle).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 12)
            trailing().fixedSize().layoutPriority(1)
        }
        .padding(.horizontal, SettingsMetrics.rowInsetX).padding(.vertical, 10)
        .frame(minHeight: SettingsMetrics.rowMinHeight)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
}

extension SettingsRow where Trailing == EmptyView {
    init(icon: String? = nil, dot: SettingsDot.Kind? = nil, title: String, subtitle: String? = nil, tone: Color = Theme.textStrong) {
        self.init(icon: icon, dot: dot, title: title, subtitle: subtitle, tone: tone) { EmptyView() }
    }
}

/// A free-form row with the kit's rhythm (padding, minimum height, bottom hairline), for a row whose anatomy is not
/// title / subtitle / control (a matrix line, a key with an inline editor).
struct SettingsRowFrame<Content: View>: View {
    var minHeight: CGFloat = SettingsMetrics.rowMinHeight
    @ViewBuilder var content: () -> Content

    var body: some View {
        content()
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, SettingsMetrics.rowInsetX).padding(.vertical, 10)
            .frame(minHeight: minHeight)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
}

/// A read-only trailing value.
struct SettingsValue: View {
    var text: String
    var mono = false
    var tone: Color = Theme.text

    var body: some View {
        Text(text).font(mono ? Theme.mono(12) : Theme.font(13)).foregroundStyle(tone)
            .lineLimit(1).truncationMode(.middle).frame(maxWidth: 260, alignment: .trailing).textSelection(.enabled)
    }
}

/// A status dot and a word: set / not set, signed in / out.
struct SettingsStatus: View {
    var text: String
    var ok: Bool?

    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(ok == true ? Theme.ok : ok == false ? Theme.warning : Theme.iconFaint).frame(width: 7, height: 7)
            Text(text).font(Theme.font(13)).foregroundStyle(Theme.text)
        }
        .motion(Motion.quick, value: ok)
    }
}

/// While a page's data loads: placeholder rows of the real row height inside the card, so the page is its final size
/// before the data arrives.
struct SettingsSkeleton: View {
    var rows = 3

    var body: some View {
        ForEach(0 ..< rows, id: \.self) { _ in
            SettingsRow(title: "Loading the setting", subtitle: nil) {
                Capsule().fill(Theme.ink2).frame(width: 90, height: 14)
            }
            .redacted(reason: .placeholder)
            .motionTransition(.opacity)
        }
    }
}

/// An inline message under the sections.
/// Aqua redesign: drawn as a quiet hairline box; an error keeps its warning mark (small, never a fill).
struct SettingsNotice: View {
    var text: String
    var isError = true

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: isError ? "exclamationmark.triangle.fill" : "info.circle.fill")
                .font(.system(size: 11)).foregroundStyle(isError ? Theme.warning : Theme.text)
            Text(text).font(Theme.font(13)).foregroundStyle(Theme.textStrong).fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .background(Theme.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
        .motionTransition(Motion.item)
    }
}

// MARK: Controls (Aqua redesign)

/// A quiet box for a note (`.note`): a hairline box on the sidebar ground with an optional action at the trailing edge.
/// `need` marks a note about something waiting on you: the aqua field, its button ink (`.settingsOnNeed`).
struct SettingsNote<Trailing: View>: View {
    var text: String
    var need = false
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            Text(text).font(Theme.font(13)).foregroundStyle(need ? Theme.onField : Theme.textStrong)
                .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            Spacer(minLength: 0)
            trailing().fixedSize().buttonStyle(need ? SettingsButtonStyle(kind: .onNeed) : SettingsButtonStyle())
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .background(need ? Theme.field : Theme.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(need ? Color.clear : Theme.line, lineWidth: 1))
        .motionTransition(Motion.item)
    }
}

extension SettingsNote where Trailing == EmptyView {
    init(text: String, need: Bool = false) { self.init(text: text, need: need) { EmptyView() } }
}

/// A row's status dot (`.dot`): ink when it is fine, aqua ringed in ink when it waits on you, dashed when it can't be
/// told, faint when it is off or not set.
struct SettingsDot: View {
    enum Kind { case ok, need, unknown, off }
    var kind: Kind

    var body: some View {
        ZStack {
            switch kind {
            case .ok: Circle().fill(Theme.ink)
            case .need: Circle().fill(Theme.field).overlay(Circle().strokeBorder(Theme.ink, lineWidth: 1.5).padding(-1.5))
            case .unknown: Circle().strokeBorder(Theme.text, style: StrokeStyle(lineWidth: 1.5, dash: [2, 2]))
            case .off: Circle().fill(Theme.iconFaint)
            }
        }
        .frame(width: 8, height: 8)
        .motion(Motion.quick, value: kind)
        .accessibilityHidden(true)
    }
}

/// A small capsule label (`.tag`): quiet, ink, or aqua when it marks something waiting on you. `tone` colours a quiet
/// tag's word for a status (ok, warning, destructive): the word, never the fill.
struct SettingsTag: View {
    enum Kind { case plain, ink, need }
    var text: String
    var kind: Kind = .plain
    var mono = false
    var tone: Color?

    var body: some View {
        Text(text).font(mono ? Theme.mono(11, .medium) : Theme.font(11, .semibold)).lineLimit(1)
            .foregroundStyle(kind == .need ? Theme.onField : kind == .ink ? Theme.onInk : tone ?? Theme.textStrong)
            .padding(.horizontal, 8).frame(height: 20)
            .background(kind == .need ? Theme.field : kind == .ink ? Theme.ink : Theme.ink3, in: Capsule())
    }
}

/// A meter of equal segments (`.meter`): ink for what is set, hatched for what can't be told, the line colour for the rest.
struct SettingsMeter: View {
    var on: Int
    var unknown: Int
    var off: Int

    var body: some View {
        HStack(spacing: 3) {
            ForEach(0 ..< max(on + unknown + off, 1), id: \.self) { i in
                Group {
                    if i < on {
                        Capsule().fill(Theme.ink)
                    } else if i < on + unknown {
                        Capsule().fill(Theme.line).overlay(SettingsHatch().stroke(Theme.text, lineWidth: 1.5)).clipShape(Capsule())
                    } else {
                        Capsule().fill(Theme.line)
                    }
                }
                .frame(height: 8)
            }
        }
        .motion(value: on)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(on) set, \(unknown) can't tell, \(off) not set")
    }
}

/// Diagonal lines for a "can't tell" meter segment.
private struct SettingsHatch: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        var x = -rect.height
        while x < rect.width {
            p.move(to: CGPoint(x: x, y: rect.height))
            p.addLine(to: CGPoint(x: x + rect.height, y: 0))
            x += 5
        }
        return p
    }
}

/// A segmented capsule picker (`.pick`): the selected segment is ink and slides to the next one (`Motion.quick`). Put
/// "Off" first. For a handful of short options; a long list is a `SettingsMenuPicker`.
struct SettingsSegmented<Value: Hashable>: View {
    var label: String
    @Binding var selection: Value
    var options: [(value: Value, title: String)]
    @Namespace private var pill
    @Environment(\.isEnabled) private var enabled

    init(_ label: String, selection: Binding<Value>, options: [(value: Value, title: String)]) {
        self.label = label
        _selection = selection
        self.options = options
    }

    var body: some View {
        HStack(spacing: 2) {
            ForEach(options.indices, id: \.self) { i in
                let on = options[i].value == selection
                Button { selection = options[i].value } label: {
                    Text(options[i].title).font(Theme.font(13, .medium)).lineLimit(1)
                        .foregroundStyle(on ? Theme.onInk : Theme.text)
                        .padding(.horizontal, 11).frame(height: 24)
                        .background { if on { Capsule().fill(Theme.ink).matchedGeometryEffect(id: "selected", in: pill) } }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(3)
        .background(Theme.canvas, in: Capsule())
        .overlay(SettingsCapsuleEdge().strokeBorder(Theme.lineFaint, lineWidth: 1))
        .opacity(enabled ? 1 : 0.45)
        .motion(Motion.quick, value: selection)
        .fixedSize()
        .accessibilityElement(children: .contain)
        .accessibilityLabel(label)
    }
}

/// A picker with too many options for segments: an outlined capsule showing the current choice, opening a menu.
struct SettingsMenuPicker<Value: Hashable>: View {
    var label: String
    @Binding var selection: Value
    var options: [(value: Value, title: String)]
    @Environment(\.isEnabled) private var enabled

    init(_ label: String, selection: Binding<Value>, options: [(value: Value, title: String)]) {
        self.label = label
        _selection = selection
        self.options = options
    }

    var body: some View {
        Menu {
            ForEach(options.indices, id: \.self) { i in
                Button { selection = options[i].value } label: {
                    if options[i].value == selection { Label(options[i].title, systemImage: "checkmark") } else { Text(options[i].title) }
                }
            }
        } label: {
            HStack(spacing: 6) {
                Text(options.first { $0.value == selection }?.title ?? "Choose").font(Theme.font(13, .medium)).lineLimit(1)
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.text)
            }
            .foregroundStyle(Theme.textStrong)
            .padding(.horizontal, 13).frame(height: 30)
            .overlay(SettingsCapsuleEdge().strokeBorder(Theme.line, lineWidth: 1))
            .contentShape(Capsule())
        }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
        .opacity(enabled ? 1 : 0.45)
        .accessibilityLabel(label)
    }
}

/// The ⋯ menu at a row's trailing edge: where a row's rarer and destructive actions live.
struct SettingsMoreMenu<Items: View>: View {
    var label = "More"
    @ViewBuilder var items: () -> Items
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        Menu { items() } label: {
            Image(systemName: "ellipsis").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.textStrong)
                .frame(width: 38, height: 30)
                .overlay(SettingsCapsuleEdge().strokeBorder(Theme.line, lineWidth: 1))
                .contentShape(Capsule())
        }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
        .opacity(enabled ? 1 : 0.45)
        .accessibilityLabel(label)
    }
}

/// A stepper (`.step`): − value + in one outlined capsule, the value in mono, rolling when it changes.
struct SettingsStepper: View {
    var label: String
    @Binding var value: Int
    var range: ClosedRange<Int>
    @Environment(\.isEnabled) private var enabled

    init(_ label: String, value: Binding<Int>, in range: ClosedRange<Int>) {
        self.label = label
        _value = value
        self.range = range
    }

    var body: some View {
        HStack(spacing: 0) {
            side("minus", value > range.lowerBound) { value = max(range.lowerBound, value - 1) }
            Text("\(value)").font(Theme.mono(13, .semibold)).foregroundStyle(Theme.textStrong)
                .frame(minWidth: 38).contentTransition(.numericText())
            side("plus", value < range.upperBound) { value = min(range.upperBound, value + 1) }
        }
        .padding(.horizontal, 1)
        .frame(height: 30)
        .overlay(SettingsCapsuleEdge().strokeBorder(Theme.line, lineWidth: 1))
        .opacity(enabled ? 1 : 0.45)
        .motion(Motion.quick, value: value)
        .fixedSize()
        .accessibilityRepresentation { Stepper(label, value: $value, in: range) }
    }

    private func side(_ symbol: String, _ active: Bool, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HoverWrap { hovering in
                Image(systemName: symbol).font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(hovering && active ? Theme.textStrong : Theme.text)
                    .frame(width: 28, height: 28)
                    .background(hovering && active ? Theme.canvas : .clear, in: Circle())
                    .contentShape(Circle())
                    .animation(Motion.quick, value: hovering)
            }
        }
        .buttonStyle(.plain).disabled(!active).opacity(active ? 1 : 0.4)
    }
}

/// A switch (`.sw`): ink when on, and when off a mid grey that shows on paper and on the dark page alike.
/// The toggle's label is read out but not drawn (a row's title already says it, and `.labelsHidden()` does not reach
/// a custom style); `label: true` draws it before the switch.
struct SettingsSwitchStyle: ToggleStyle {
    var label = false

    func makeBody(configuration: Configuration) -> some View { SwitchBody(label: label, configuration: configuration) }

    private struct SwitchBody: View {
        var label: Bool
        let configuration: Configuration
        @Environment(\.isEnabled) private var enabled

        var body: some View {
            HStack(spacing: 8) {
                if label { configuration.label }
                Button { configuration.isOn.toggle() } label: {
                    Capsule().fill(configuration.isOn ? Theme.ink : Theme.text.opacity(0.5))
                        .frame(width: 38, height: 22)
                        .overlay(alignment: configuration.isOn ? .trailing : .leading) {
                            Circle().fill(Theme.onInk).frame(width: 18, height: 18).padding(2)
                        }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
            }
            .opacity(enabled ? 1 : 0.45)
            .motion(Motion.quick, value: configuration.isOn)
            .accessibilityRepresentation { Toggle(isOn: configuration.$isOn) { configuration.label } }
        }
    }
}

/// A checkbox (`.cb`): a rounded square, ink with a check when on.
struct SettingsCheckboxStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View { CheckboxBody(configuration: configuration) }

    private struct CheckboxBody: View {
        let configuration: Configuration
        @Environment(\.isEnabled) private var enabled

        var body: some View {
            Button { configuration.isOn.toggle() } label: {
                HStack(spacing: 8) {
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .fill(configuration.isOn ? Theme.ink : .clear)
                        .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(configuration.isOn ? Theme.ink : Theme.text, lineWidth: 1.5))
                        .overlay {
                            if configuration.isOn {
                                Image(systemName: "checkmark").font(.system(size: 10, weight: .bold)).foregroundStyle(Theme.onInk)
                                    .transition(.opacity.combined(with: .scale(scale: 0.6)))
                            }
                        }
                        .frame(width: 18, height: 18)
                    configuration.label.font(Theme.font(13)).foregroundStyle(Theme.textStrong)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .opacity(enabled ? 1 : 0.45)
            .motion(Motion.quick, value: configuration.isOn)
            .accessibilityRepresentation { Toggle(isOn: configuration.$isOn) { configuration.label } }
        }
    }
}

extension ToggleStyle where Self == SettingsSwitchStyle {
    static var settingsSwitch: SettingsSwitchStyle { SettingsSwitchStyle() }
}

extension ToggleStyle where Self == SettingsCheckboxStyle {
    static var settingsCheckbox: SettingsCheckboxStyle { SettingsCheckboxStyle() }
}

/// A text field (`.inp`): a hairline rounded box, the value in mono (or the system face for a name or a sentence).
struct SettingsFieldStyle: TextFieldStyle {
    var mono = true

    func _body(configuration: TextField<Self._Label>) -> some View {
        configuration
            .textFieldStyle(.plain)
            .font(mono ? Theme.mono(13) : Theme.font(13))
            .foregroundStyle(Theme.textStrong)
            .padding(.horizontal, 10).frame(height: 32)
            .background(Theme.sheet, in: RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
    }
}

extension TextFieldStyle where Self == SettingsFieldStyle {
    static var settingsField: SettingsFieldStyle { SettingsFieldStyle() }
    /// The same box with the value in the system face (a name, a sentence).
    static var settingsTextField: SettingsFieldStyle { SettingsFieldStyle(mono: false) }
}

/// The kit's buttons (`.btn`): capsules, 30 pt high. `outline` is the default; `primary` is ink; `need` is the aqua
/// button that answers something waiting on you; `onNeed` is the ink button inside an aqua note; `ghost` is quiet text
/// (destructive actions, their label ending in "…").
struct SettingsButtonStyle: ButtonStyle {
    enum Kind { case outline, primary, need, onNeed, ghost }
    var kind: Kind = .outline

    func makeBody(configuration: Configuration) -> some View { ButtonBody(kind: kind, configuration: configuration) }

    private struct ButtonBody: View {
        var kind: Kind
        let configuration: Configuration
        @Environment(\.isEnabled) private var enabled
        @State private var hovering = false

        var body: some View {
            configuration.label
                .font(Theme.font(13, kind == .outline || kind == .ghost ? .medium : .semibold))
                .lineLimit(1)
                .foregroundStyle(foreground)
                .underline(kind == .ghost && hovering && enabled)
                .padding(.horizontal, kind == .ghost ? 8 : 13).frame(height: 30)
                .background(fill, in: Capsule())
                .overlay(SettingsCapsuleEdge().strokeBorder(border, lineWidth: 1))
                .contentShape(Capsule())
                .opacity(!enabled ? 0.45 : configuration.isPressed ? 0.7 : 1)
                .onHover { hovering = $0 }
                .animation(Motion.quick, value: hovering)
                .animation(Motion.quick, value: configuration.isPressed)
        }

        private var foreground: Color {
            switch kind {
            case .outline: Theme.textStrong
            case .primary: Theme.onInk
            case .need: Theme.onField
            case .onNeed: Theme.field
            case .ghost: hovering && enabled ? Theme.textStrong : Theme.text
            }
        }

        private var fill: Color {
            switch kind {
            case .outline, .ghost: .clear
            case .primary: Theme.ink
            case .need: Theme.field
            case .onNeed: Theme.onField
            }
        }

        private var border: Color {
            kind == .outline ? (hovering && enabled ? Theme.ink : Theme.line) : .clear
        }
    }
}

extension ButtonStyle where Self == SettingsButtonStyle {
    static var settings: SettingsButtonStyle { SettingsButtonStyle() }
    static var settingsPrimary: SettingsButtonStyle { SettingsButtonStyle(kind: .primary) }
    static var settingsNeed: SettingsButtonStyle { SettingsButtonStyle(kind: .need) }
    static var settingsOnNeed: SettingsButtonStyle { SettingsButtonStyle(kind: .onNeed) }
    static var settingsGhost: SettingsButtonStyle { SettingsButtonStyle(kind: .ghost) }
}

/// A sheet's ground (Aqua redesign): `Theme.sheet` at radius 22 with a hairline edge, the kit's control styles as the
/// defaults inside it, and the window's appearance. Every sheet in this folder ends in `.settingsSheet()`.
private struct SettingsSheetModifier: ViewModifier {
    func body(content: Content) -> some View {
        content
            .buttonStyle(.settings)
            .toggleStyle(.settingsCheckbox)
            .textFieldStyle(.settingsTextField)
            .background(Theme.sheet)
            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSheet, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSheet, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
            .presentationBackground(.clear)
            .appAppearance()
    }
}

extension View {
    func settingsSheet() -> some View { modifier(SettingsSheetModifier()) }
}

/// A sheet's title line: a bold tight title and one muted sentence under it.
struct SheetHeading: View {
    var title: String
    var subtitle: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(Theme.font(22, .bold)).tracking(-0.7).foregroundStyle(Theme.textStrong)
                .fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
            if let subtitle {
                Text(subtitle).font(Theme.font(13)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// What in Settings waits on you, per page: the sidebar's aqua count badges. A page reports its own count when its data
/// loads (a key that is not set and blocks work, a skill update to review); nothing is fetched for the badge alone.
@MainActor @Observable
final class SettingsBadges {
    static let shared = SettingsBadges()
    private(set) var counts: [SettingsTab: Int] = [:]

    func set(_ tab: SettingsTab, _ count: Int) {
        if counts[tab, default: 0] != count { counts[tab] = count }
    }
}

/// One Settings page: where it sits in the sidebar.
/// Aqua redesign: three groups, as the mock's `.snav` ("This Mac", "Server", "Agents"); every page is still listed.
enum SettingsGroup: String, CaseIterable {
    case thisMac = "This Mac", server = "Server", agents = "Agents"

    var tabs: [SettingsTab] {
        switch self {
        case .thisMac: [.general, .updates, .phone]
        case .server: [.setup, .keys, .apps, .instabox, .artifactHost, .move]
        case .agents: [.orchestrator, .automations, .supervisor, .prodwatch, .agentTools, .skills, .memory]
        }
    }
}

extension SettingsTab {
    var title: String {
        switch self {
        case .general: "General"
        case .setup: "Setup"
        case .updates: "Updates"
        case .phone: "Phone"
        case .apps: "Apps"
        case .instabox: "Instabox"
        case .keys: "Keys"
        case .artifactHost: "Artifact host"
        case .orchestrator: "Orchestrator"
        case .memory: "Memory"
        case .agentTools: "Agent tools"
        case .skills: "Skills"
        case .supervisor: "Supervisor"
        case .prodwatch: "Prod watch"
        case .automations: "Automations"
        case .move: "Move"
        }
    }

    /// Whether the page draws its own head (`SettingsPage`). Setup and Move keep their own bodies, so the shell draws
    /// the title above them.
    var drawsOwnHeader: Bool { self != .setup && self != .move }

    var symbol: String {
        switch self {
        case .general: "gearshape"
        case .setup: "checklist"
        case .updates: "arrow.down.circle"
        case .phone: "iphone"
        case .apps: "square.grid.2x2"
        case .instabox: "shippingbox"
        case .keys: "key"
        case .artifactHost: "globe"
        case .orchestrator: "cpu"
        case .memory: "brain"
        case .agentTools: "puzzlepiece.extension"
        case .skills: "sparkles"
        case .supervisor: "eye"
        case .prodwatch: "waveform.path.ecg"
        case .automations: "clock.arrow.2.circlepath"
        case .move: "arrow.left.arrow.right"
        }
    }
}

/// The sidebar: groups of pages, the selected one filled. No motion: it is switched often and the page just replaces the page.
/// Aqua redesign (`.snav`): a "Settings" heading, group labels, text rows with no symbols; the selected row is ink and
/// its fill slides to the next row (`Motion.quick`); a row shows an aqua count badge only while something on that page
/// waits on you (`badges`). Settings is a real macOS Settings window, closed by the system's close button, so the
/// mock's "Done" capsule is not drawn.
struct SettingsSidebar: View {
    @Binding var selection: SettingsTab
    var badges: [SettingsTab: Int] = [:]
    @Namespace private var pill

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                Text("Settings").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                    .padding(.horizontal, 10).padding(.top, 4).padding(.bottom, 4)
                ForEach(SettingsGroup.allCases, id: \.self) { group in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(group.rawValue).font(Theme.font(11, .semibold)).foregroundStyle(Theme.text)
                            .padding(.horizontal, 10).padding(.top, 14).padding(.bottom, 4)
                            .accessibilityAddTraits(.isHeader)
                        ForEach(group.tabs, id: \.self) { tab in row(tab) }
                    }
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 20)
        }
        .frame(width: SettingsMetrics.sidebarWidth)
        .background(Theme.canvas)
        .motion(Motion.quick, value: selection)
        .motion(Motion.quick, value: badges)
    }

    private func row(_ tab: SettingsTab) -> some View {
        let on = selection == tab
        let count = badges[tab, default: 0]
        return Button { selection = tab } label: {
            HoverWrap { hovering in
                HStack(spacing: 8) {
                    Text(tab.title).font(Theme.font(13.5, .medium)).foregroundStyle(on ? Theme.onInk : Theme.textStrong)
                    Spacer(minLength: 0)
                    if count > 0 {
                        Text("\(count)").font(Theme.font(11, .bold)).foregroundStyle(Theme.onField)
                            .contentTransition(.numericText())
                            .frame(minWidth: 20, minHeight: 20).background(Theme.field, in: Capsule())
                            .motionTransition(Motion.overlay)
                            .accessibilityLabel("\(count) need you")
                    }
                }
                .padding(.horizontal, 10).frame(height: 32).contentShape(Rectangle())
                .background {
                    if on {
                        RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).fill(Theme.ink)
                            .matchedGeometryEffect(id: "selected", in: pill)
                    } else if hovering {
                        RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).fill(Theme.ink2)
                    }
                }
                .animation(Motion.quick, value: hovering)
            }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// The Settings window's content: the sidebar, and on the right a fixed title bar over the selected page. The window is one
/// size for every page (`SettingsMetrics`), so choosing a page never resizes it.
/// Aqua redesign: no fixed title bar. The page draws its own large head and scrolls with it (the mock's `.sbody`); the
/// shell hands it the title (`\.settingsTitle`) and swaps pages with `Motion.pageSwap`.
struct SettingsShell<Page: View>: View {
    @Binding var selection: SettingsTab
    var badges: [SettingsTab: Int] = [:]
    @ViewBuilder var page: (SettingsTab) -> Page

    var body: some View {
        HStack(spacing: 0) {
            SettingsSidebar(selection: $selection, badges: badges)
            VStack(spacing: 0) {
                // The page is laid over an empty frame of the pane's size: a page taller than the window is clipped (or
                // scrolls), and never pushes the title bar out of the window.
                Color.clear.frame(width: SettingsMetrics.paneWidth).frame(maxHeight: .infinity)
                    .overlay(alignment: .top) {
                        VStack(spacing: 0) {
                            if !selection.drawsOwnHeader {
                                SettingsHeader(title: selection.title)
                                    .padding(.horizontal, SettingsMetrics.inset).padding(.top, 26).padding(.bottom, 4)
                            }
                            page(selection).environment(\.settingsTitle, selection.drawsOwnHeader ? selection.title : nil)
                        }
                        .id(selection)
                        .motionTransition(Motion.pageSwap)
                    }
                    .clipped()
                    .motion(Motion.page, value: selection)
            }
            .frame(width: SettingsMetrics.paneWidth)
            .background(Theme.sheet)
        }
        .frame(width: SettingsMetrics.sidebarWidth + SettingsMetrics.paneWidth, height: SettingsMetrics.windowHeight)
        .background(Theme.canvas)
    }
}

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

/// The appearance an off-screen render in this folder draws in: dark (as the renders always were), or light when the
/// command line also has `--light`, so both appearances of a page can be checked from the same fixtures.
@MainActor
enum SnapshotLook {
    static var light: Bool { CommandLine.arguments.contains("--light") }
    static var scheme: ColorScheme { light ? .light : .dark }
    static var appearance: NSAppearance? { NSAppearance(named: light ? .aqua : .darkAqua) }
}

/// A capsule's outline. `Capsule().strokeBorder` draws a stray tick at each end of a 1 pt rule, so the kit strokes a
/// rounded rectangle whose radius is clamped to half its height instead.
struct SettingsCapsuleEdge: InsettableShape {
    var inset: CGFloat = 0

    func path(in rect: CGRect) -> Path {
        let r = rect.insetBy(dx: inset, dy: inset)
        return Path(roundedRect: r, cornerRadius: min(r.width, r.height) / 2, style: .circular)
    }

    func inset(by amount: CGFloat) -> SettingsCapsuleEdge { SettingsCapsuleEdge(inset: inset + amount) }
}
