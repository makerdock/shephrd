import SwiftUI

/// The Settings design system on the phone, the same anatomy as the Mac's `SettingsKit.swift` (after T3 Code's settings):
/// a scroll of groups, each group one rounded card of rows with hairlines between them, an optional caption above and a
/// quiet footer below. A row is an icon tile, a title with an optional one-line subtitle, and a trailing control, at least
/// 52 pt tall. Pages never choose their own spacing, row height or type, and every row draws from the first frame
/// (placeholders until its data arrives), so nothing moves when a load finishes.
///
/// Aqua redesign (the Mac mock's settings panes): a page is a large title with a one-line status sentence
/// (`SettingsLede`), then groups of hairline rows on the page: no card behind a group, no tile behind an icon. A titled
/// group has a bold head over an ink rule. Switches are ink (`InkToggleStyle`), menus are outlined capsules, a notice is
/// a quiet tinted note, and the primary action is an ink capsule (`InkCapsuleButtonStyle`).
enum SettingsMetrics {
    static let rowMinHeight: CGFloat = 52
    static let iconTile: CGFloat = 30
    static let groupGap: CGFloat = 24
}

struct SettingsScroll<Content: View>: View {
    @ViewBuilder var content: () -> Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: SettingsMetrics.groupGap) { content() }
                .padding(.horizontal, Theme.Space.margin + 4).padding(.top, 8).padding(.bottom, 32)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Theme.sheet)
        .toggleStyle(InkToggleStyle())
        .tint(Theme.accent)
    }
}

struct SettingsGroup<Content: View>: View {
    var title: String?
    var footer: String?
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title {
                // Aqua: a bold section head over an ink rule (the mock's settings `h2`), not a small caps caption.
                Text(title).font(Theme.font(20, .bold)).tracking(-0.2).foregroundStyle(Theme.text)
                    .accessibilityAddTraits(.isHeader)
                Rectangle().fill(Theme.text).frame(height: 1.5)
            }
            // Each row draws a hairline on its top edge; the card is shifted up a point inside its clip so the first
            // one is cut off and no row has to know whether it is first.
            // Aqua: there is no card any more (rows sit on the page), the clip is a plain rectangle, and the group
            // closes with one hairline under its last row.
            VStack(spacing: 0) { content() }
                .padding(.top, -1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .clipShape(Rectangle())
                .padding(.top, title == nil ? 0 : -8)
                .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1 / UIScreen.main.scale) }
            if let footer {
                Text(footer).font(Theme.text(.footnote)).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
                    .contentTransition(.opacity)
            }
        }
    }
}

/// icon tile · title / subtitle · trailing.
struct SettingsRow<Trailing: View>: View {
    var icon: String?
    var title: String
    var subtitle: String?
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 12) {
            if let icon { SettingsIcon(name: icon) }
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(Theme.text(.callout, .semibold)).foregroundStyle(Theme.text).lineLimit(2)
                if let subtitle {
                    Text(subtitle).font(Theme.text(.footnote)).foregroundStyle(Theme.text2).lineLimit(2)
                        .contentTransition(.opacity)
                }
            }
            // The title and subtitle keep their words; a long trailing value or field gives way, never the label.
            .layoutPriority(2)
            Spacer(minLength: 8)
            trailing().layoutPriority(1)
        }
        .padding(.horizontal, 2).padding(.vertical, 8)
        .frame(minHeight: SettingsMetrics.rowMinHeight)
        .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1 / UIScreen.main.scale) }
    }
}

struct SettingsIcon: View {
    let name: String

    var body: some View {
        // Aqua: a plain glyph, no tile behind it.
        Image(systemName: name).font(Theme.font(15, .medium)).foregroundStyle(Theme.text2)
            .frame(width: 24, height: SettingsMetrics.iconTile)
    }
}

/// A row that opens a page; its subtitle summarises the page's current values (a placeholder until `loaded`).
struct SettingsNavRow<Destination: View>: View {
    let icon: String
    let title: String
    let subtitle: String?
    let loaded: Bool
    @ViewBuilder var destination: () -> Destination

    var body: some View {
        NavigationLink(destination: destination) {
            SettingsRow(icon: icon, title: title, subtitle: subtitle ?? "Placeholder summary of the setting") {
                Image(systemName: "chevron.right").font(Theme.text(.footnote, .semibold)).foregroundStyle(Theme.text3)
            }
            .redacted(reason: loaded ? [] : .placeholder)
        }
        .buttonStyle(.plain)
        .disabled(!loaded)
    }
}

/// A trailing read-only value; long ones truncate in the middle.
struct SettingsValue: View {
    let text: String
    var loaded = true
    var tone: Color?

    init(_ text: String, loaded: Bool = true, tone: Color? = nil) {
        self.text = text
        self.loaded = loaded
        self.tone = tone
    }

    var body: some View {
        Text(text).font(Theme.text(.callout)).foregroundStyle(tone ?? Theme.text2)
            .lineLimit(1).truncationMode(.middle).frame(maxWidth: 190, alignment: .trailing)
            .redacted(reason: loaded ? [] : .placeholder)
            .contentTransition(.opacity)
            .motion(Motion.quick, value: text)
    }
}

struct SettingsStatus: View {
    let text: String
    let ok: Bool?

    init(_ text: String, ok: Bool?) {
        self.text = text
        self.ok = ok
    }

    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(ok == true ? Theme.done : ok == false ? Theme.needsText : Theme.idle).frame(width: 8, height: 8)
            Text(text).font(Theme.text(.callout)).foregroundStyle(Theme.text2).contentTransition(.opacity)
        }
        .motion(Motion.quick, value: text)
    }
}

/// A trailing pop-up menu showing the current pick.
struct SettingsMenu<T: Hashable>: View {
    let options: [(String, T)]
    let selection: T?
    let placeholder: String
    let onPick: (T) -> Void

    var body: some View {
        Menu {
            ForEach(options, id: \.1) { label, value in
                Button { onPick(value) } label: {
                    if value == selection { Label(label, systemImage: "checkmark") } else { Text(label) }
                }
            }
        } label: {
            HStack(spacing: 6) {
                Text(options.first { $0.1 == selection }?.0 ?? placeholder).font(Theme.text(.callout)).lineLimit(1)
                Image(systemName: "chevron.up.chevron.down").font(Theme.text(.caption2, .semibold))
            }
            // Aqua: an outlined capsule (the mock's `.btn`).
            .foregroundStyle(Theme.text)
            .padding(.horizontal, 12).frame(minHeight: 32)
            .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))
            .contentShape(Capsule())
            .redacted(reason: selection == nil ? .placeholder : [])
            .contentTransition(.opacity)
            .motion(Motion.quick, value: selection)
        }
        .disabled(selection == nil)
    }
}

struct SettingsStepper<V: Strideable>: View {
    let value: V
    let range: ClosedRange<V>
    let step: V.Stride
    let format: (V) -> String
    let onChange: (V) -> Void

    var body: some View {
        HStack(spacing: 10) {
            Text(format(value)).font(Theme.text(.callout).monospacedDigit()).foregroundStyle(Theme.text).lineLimit(1).fixedSize()
                .contentTransition(.numericText())
                .motion(Motion.quick, value: format(value))
            Stepper("", value: Binding(get: { value }, set: onChange), in: range, step: step).labelsHidden()
        }
    }
}

/// An error or notice under the title, with Retry when the load failed.
struct SettingsBanner: View {
    let text: String
    let retry: (() -> Void)?

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Theme.destructive)
            Text(text).font(Theme.text(.footnote)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if let retry { Button("Retry", action: retry).buttonStyle(CapsuleButtonStyle(filled: true, height: 30)) }
        }
        // Aqua: a quiet note on the tinted ground (the mock's `.note`), no amber wash.
        .padding(14).frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .motionTransition(Motion.item)
    }
}

// MARK: - Aqua pieces

/// The one-line status sentence under a page's large title ("Claude Code for new agents. Workspace agent on eve."):
/// what the page's settings are right now. `needs`, when there is one, is the part that waits on you, in the needs
/// colour. While a change is being saved it ends with "Saving…".
struct SettingsLede: View {
    let text: String
    var needs: String? = nil
    var saving = false
    var loaded = true

    var body: some View {
        (Text(text).foregroundStyle(Theme.text)
            + Text(needs.map { " " + $0 } ?? "").foregroundStyle(Theme.needsText)
            + Text(saving ? " Saving…" : "").foregroundStyle(Theme.text3))
            .font(Theme.text(.callout))
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .redacted(reason: loaded ? [] : .placeholder)
            .contentTransition(.opacity)
            .motion(Motion.quick, value: saving)
            .motion(value: text)
            .motion(value: needs)
    }
}

/// A switch in the Aqua language: ink when on (paper knob), `surface3` when off. The system switch's knob is always
/// white, which vanishes on the near-white ink of the dark appearance.
struct InkToggleStyle: ToggleStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 12) {
            configuration.label
            Spacer(minLength: 8)
            Button {
                withAnimation(Motion.quick) { configuration.isOn.toggle() }
            } label: {
                Capsule().fill(configuration.isOn ? Theme.accent : Theme.surface3)
                    .frame(width: 50, height: 30)
                    .overlay(alignment: configuration.isOn ? .trailing : .leading) {
                        Circle().fill(configuration.isOn ? Theme.onAccent : Theme.bg).padding(3)
                    }
                    .opacity(enabled ? 1 : 0.45)
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityHidden(true)
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isToggle)
        .accessibilityValue(configuration.isOn ? "On" : "Off")
        .accessibilityAction { configuration.isOn.toggle() }
    }
}

/// The full-width primary action as an ink capsule, 52 pt tall (Pair). Disabled it is `surface3` with `text3` words.
struct InkCapsuleButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Theme.text(.headline))
            .frame(maxWidth: .infinity, minHeight: 52)
            .foregroundStyle(enabled ? Theme.onAccent : Theme.text3)
            .background(enabled ? Theme.accent : Theme.surface3, in: Capsule())
            .opacity(configuration.isPressed ? 0.8 : 1)
            .animation(Motion.quick, value: configuration.isPressed)
            .motion(Motion.quick, value: enabled)
    }
}

/// A `List` page in the Settings language: the sheet ground, flat rows (give rows `.listRowBackground(Color.clear)`),
/// bold section heads, ink switches and ink links.
private struct SettingsListStyle: ViewModifier {
    func body(content: Content) -> some View {
        content
            .scrollContentBackground(.hidden)
            .background(Theme.sheet)
            .headerProminence(.increased)
            .toggleStyle(InkToggleStyle())
            .tint(Theme.accent)
    }
}

extension View {
    func settingsList() -> some View { modifier(SettingsListStyle()) }
}

