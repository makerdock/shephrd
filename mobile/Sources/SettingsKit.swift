import SwiftUI

/// The Settings design system on the phone, the same anatomy as the Mac's `SettingsKit.swift` (after T3 Code's settings):
/// a scroll of groups, each group one rounded card of rows with hairlines between them, an optional caption above and a
/// quiet footer below. A row is an icon tile, a title with an optional one-line subtitle, and a trailing control, at least
/// 52 pt tall. Pages never choose their own spacing, row height or type, and every row draws from the first frame
/// (placeholders until its data arrives), so nothing moves when a load finishes.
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
                .padding(.horizontal, Theme.Space.margin).padding(.top, 8).padding(.bottom, 32)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Theme.sheet)
    }
}

struct SettingsGroup<Content: View>: View {
    var title: String?
    var footer: String?
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title {
                Text(title).font(.footnote.weight(.medium)).foregroundStyle(Theme.text3).textCase(.uppercase).padding(.horizontal, 4)
            }
            // Each row draws a hairline on its top edge; the card is shifted up a point inside its clip so the first
            // one is cut off and no row has to know whether it is first.
            VStack(spacing: 0) { content() }
                .padding(.top, -1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.surface1)
                .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.group, style: .continuous))
            if let footer {
                Text(footer).font(.footnote).foregroundStyle(Theme.text3).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 4)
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
                Text(title).font(.body).foregroundStyle(Theme.text).lineLimit(2)
                if let subtitle {
                    Text(subtitle).font(.footnote).foregroundStyle(Theme.text3).lineLimit(2)
                }
            }
            // The title and subtitle keep their words; a long trailing value or field gives way, never the label.
            .layoutPriority(2)
            Spacer(minLength: 8)
            trailing().layoutPriority(1)
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .frame(minHeight: SettingsMetrics.rowMinHeight)
        .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1 / UIScreen.main.scale) }
    }
}

struct SettingsIcon: View {
    let name: String

    var body: some View {
        Image(systemName: name).font(.system(size: 14, weight: .medium)).foregroundStyle(Theme.accent)
            .frame(width: SettingsMetrics.iconTile, height: SettingsMetrics.iconTile)
            .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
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
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Theme.text3)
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
        Text(text).font(.callout).foregroundStyle(tone ?? Theme.text2)
            .lineLimit(1).truncationMode(.middle).frame(maxWidth: 190, alignment: .trailing)
            .redacted(reason: loaded ? [] : .placeholder)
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
            Circle().fill(ok == true ? Palette.ok : ok == false ? Palette.warning : Theme.idle).frame(width: 8, height: 8)
            Text(text).font(.callout).foregroundStyle(Theme.text2)
        }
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
                Text(options.first { $0.1 == selection }?.0 ?? placeholder).font(.callout).lineLimit(1)
                Image(systemName: "chevron.up.chevron.down").font(.caption2.weight(.semibold))
            }
            .foregroundStyle(Theme.text2)
            .redacted(reason: selection == nil ? .placeholder : [])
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
            Text(format(value)).font(.callout.monospacedDigit()).foregroundStyle(Theme.text2).lineLimit(1).fixedSize()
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
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Palette.warning)
            Text(text).font(.footnote).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if let retry { Button("Retry", action: retry).font(.footnote.weight(.semibold)) }
        }
        .padding(14).frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.warning.opacity(0.12), in: RoundedRectangle(cornerRadius: Theme.Radius.group, style: .continuous))
    }
}
