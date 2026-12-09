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
enum SettingsMetrics {
    /// The Settings window: a 200-pt sidebar and a 640-pt page, the same on every page (no page resizes the window).
    static let sidebarWidth: CGFloat = 200
    static let paneWidth: CGFloat = 640
    static let windowHeight: CGFloat = 600
    /// Inside the page: 20 on every side, 24 between sections, 6 between a section's caption and its card.
    static let inset: CGFloat = 20
    static let sectionGap: CGFloat = 24
    static let rowMinHeight: CGFloat = 44
    static let rowInsetX: CGFloat = 14
    static let iconTile: CGFloat = 26
}

/// One page's body: a lead-in line, then the sections (the title is the shell's). Fills `paneWidth`; scrolls unless it is being
/// rendered off screen (a ScrollView renders blank there).
struct SettingsPage<Content: View>: View {
    @Environment(\.renderingSnapshot) private var rendering
    var lead: String?
    @ViewBuilder var content: () -> Content

    var body: some View {
        Group {
            if rendering { page } else { ScrollView { page } }
        }
        .frame(width: SettingsMetrics.paneWidth)
    }

    private var page: some View {
        VStack(alignment: .leading, spacing: SettingsMetrics.sectionGap) {
            if let lead {
                Text(lead).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true)
            }
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(SettingsMetrics.inset)
    }
}

/// A titled card of rows. `footer` is a quiet note under the card.
struct SettingsSection<Content: View>: View {
    var title: String?
    var footer: String?
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let title {
                Text(title).font(Theme.font(11.5, .medium)).foregroundStyle(Theme.textFaint)
                    .textCase(.uppercase).tracking(0.4).lineLimit(2).padding(.horizontal, 2)
            }
            // Every row draws a hairline on its top edge; the card is shifted up one point inside its clip so the first
            // row's is cut off, and no row has to know whether it is first.
            VStack(spacing: 0) { content() }
                .padding(.top, -1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.surface)
                .clipShape(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
            if let footer {
                Text(footer).font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                    .fixedSize(horizontal: false, vertical: true).padding(.horizontal, 2)
            }
        }
    }
}

/// icon tile · title / subtitle · trailing control.
struct SettingsRow<Trailing: View>: View {
    var icon: String?
    var title: String
    var subtitle: String?
    var tone: Color = Theme.textStrong
    /// The title is a value to read or copy (a URL, a password): monospaced, selectable, truncated in the middle.
    var monoTitle = false
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            if let icon {
                Image(systemName: icon)
                    .font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.icon)
                    .frame(width: SettingsMetrics.iconTile, height: SettingsMetrics.iconTile)
                    .background(Theme.ink2, in: RoundedRectangle(cornerRadius: Theme.radiusSm, style: .continuous))
            }
            VStack(alignment: .leading, spacing: 2) {
                if monoTitle {
                    Text(title).font(Theme.mono(13)).foregroundStyle(tone).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                } else {
                    Text(title).font(Theme.font(13, .medium)).foregroundStyle(tone).lineLimit(1).truncationMode(.tail)
                }
                if let subtitle {
                    Text(subtitle).font(Theme.font(12)).foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 12)
            trailing().fixedSize().layoutPriority(1)
        }
        .padding(.horizontal, SettingsMetrics.rowInsetX).padding(.vertical, 8)
        .frame(minHeight: SettingsMetrics.rowMinHeight)
        .overlay(alignment: .top) { Rectangle().fill(Theme.lineFaint).frame(height: 1) }
    }
}

extension SettingsRow where Trailing == EmptyView {
    init(icon: String? = nil, title: String, subtitle: String? = nil, tone: Color = Theme.textStrong) {
        self.init(icon: icon, title: title, subtitle: subtitle, tone: tone) { EmptyView() }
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
    }
}

/// While a page's data loads: placeholder rows of the real row height inside the card, so the page is its final size
/// before the data arrives.
struct SettingsSkeleton: View {
    var rows = 3

    var body: some View {
        ForEach(0 ..< rows, id: \.self) { _ in
            SettingsRow(title: "Loading the setting", subtitle: nil) {
                RoundedRectangle(cornerRadius: 4).fill(Theme.ink2).frame(width: 90, height: 14)
            }
            .redacted(reason: .placeholder)
        }
    }
}

/// An inline message under the sections.
struct SettingsNotice: View {
    var text: String
    var isError = true

    var body: some View {
        Label { Text(text).fixedSize(horizontal: false, vertical: true) } icon: {
            Image(systemName: isError ? "exclamationmark.triangle.fill" : "info.circle.fill")
        }
        .font(Theme.font(12)).foregroundStyle(isError ? Theme.warning : Theme.text).textSelection(.enabled)
    }
}

/// One Settings page: where it sits in the sidebar.
enum SettingsGroup: String, CaseIterable {
    case general = "General", connections = "Connections", agents = "Agents", data = "Data"

    var tabs: [SettingsTab] {
        switch self {
        case .general: [.general, .setup, .updates]
        case .connections: [.phone, .apps, .instabox, .keys, .artifactHost]
        case .agents: [.orchestrator, .agentTools, .skills, .supervisor, .prodwatch]
        case .data: [.move]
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
        case .agentTools: "Agent tools"
        case .skills: "Skills"
        case .supervisor: "Supervisor"
        case .prodwatch: "Prod watch"
        case .move: "Move"
        }
    }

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
        case .agentTools: "puzzlepiece.extension"
        case .skills: "sparkles"
        case .supervisor: "eye"
        case .prodwatch: "waveform.path.ecg"
        case .move: "arrow.left.arrow.right"
        }
    }
}

/// The sidebar: groups of pages, the selected one filled. No motion: it is switched often and the page just replaces the page.
struct SettingsSidebar: View {
    @Binding var selection: SettingsTab

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                ForEach(SettingsGroup.allCases, id: \.self) { group in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(group.rawValue).font(Theme.font(11, .medium)).foregroundStyle(Theme.textFaint)
                            .textCase(.uppercase).tracking(0.4).padding(.horizontal, 10).padding(.bottom, 4)
                        ForEach(group.tabs, id: \.self) { tab in
                            Button { selection = tab } label: {
                                HStack(spacing: 9) {
                                    Image(systemName: tab.symbol).font(.system(size: 12.5)).frame(width: 18)
                                        .foregroundStyle(selection == tab ? Theme.textStrong : Theme.icon)
                                    Text(tab.title).font(Theme.font(13, selection == tab ? .medium : .regular))
                                        .foregroundStyle(selection == tab ? Theme.textStrong : Theme.text)
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, 10).frame(height: 30).contentShape(Rectangle())
                                .background(selection == tab ? Theme.ink3 : .clear, in: RoundedRectangle(cornerRadius: Theme.radiusMd, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(selection == tab ? .isSelected : [])
                        }
                    }
                }
            }
            .padding(12)
        }
        .frame(width: SettingsMetrics.sidebarWidth)
        .background(Theme.chrome)
        .overlay(alignment: .trailing) { Rectangle().fill(Theme.line).frame(width: 1) }
    }
}

/// The Settings window's content: the sidebar, and on the right a fixed title bar over the selected page. The window is one
/// size for every page (`SettingsMetrics`), so choosing a page never resizes it.
struct SettingsShell<Page: View>: View {
    @Binding var selection: SettingsTab
    @ViewBuilder var page: (SettingsTab) -> Page

    var body: some View {
        HStack(spacing: 0) {
            SettingsSidebar(selection: $selection)
            VStack(spacing: 0) {
                HStack {
                    Text(selection.title).font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                    Spacer()
                }
                .padding(.horizontal, SettingsMetrics.inset).frame(height: 48)
                .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
                // The page is laid over an empty frame of the pane's size: a page taller than the window is clipped (or
                // scrolls), and never pushes the title bar out of the window.
                Color.clear.frame(width: SettingsMetrics.paneWidth).frame(maxHeight: .infinity)
                    .overlay(alignment: .top) { page(selection).id(selection) }
                    .clipped()
            }
            .frame(width: SettingsMetrics.paneWidth)
        }
        .frame(width: SettingsMetrics.sidebarWidth + SettingsMetrics.paneWidth, height: SettingsMetrics.windowHeight)
        .background(Theme.canvas)
    }
}

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
