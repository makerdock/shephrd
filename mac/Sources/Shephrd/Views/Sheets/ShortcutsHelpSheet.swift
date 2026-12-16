import SwiftUI

/// Help ▸ Keyboard Shortcuts (⌘/): every Mac shortcut, read from `ShortcutCatalog` so the list can't drift from the menu.
/// `ShortcutsHelp.sections` only groups the catalog's actions; a test checks that each Mac action is in exactly one group.
enum ShortcutsHelp {
    struct Section: Identifiable {
        let title: String
        let actions: [ShortcutAction]
        var id: String { title }
    }

    static let sections: [Section] = [
        Section(title: "Navigate", actions: [.jumpTo, .previousWorkspace, .nextWorkspace, .previousTab, .nextTab]),
        Section(title: "While typing in the composer",
                actions: [.previousWorkspaceTyping, .nextWorkspaceTyping, .previousTabTyping, .nextTabTyping]),
        Section(title: "Panels", actions: [.toggleSidebar, .toggleSideChat, .toggleDetails, .needsYou, .showWorkspaces, .showIdeas,
                                           .previousSidebarTab, .nextSidebarTab]),
        Section(title: "Chat", actions: [.send, .attachScreenshot]),
        Section(title: "Windows and tabs", actions: [.newWindow, .closeTab, .terminal]),
        Section(title: "App", actions: [.bookTime, .playbook, .machines, .settings, .devTools, .showShortcuts]),
    ]
}

struct ShortcutsHelpSheet: View {
    @Environment(\.dismiss) private var dismiss
    /// An off-screen render (`ImageRenderer`) draws no scroll view: the list is shown whole, at its own height.
    @Environment(\.renderingSnapshot) private var renderingSnapshot

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Keyboard Shortcuts").font(Theme.font(17, .semibold)).foregroundStyle(Theme.textStrong)
            maybeScrolled {
                VStack(alignment: .leading, spacing: 18) {
                    ForEach(ShortcutsHelp.sections) { section in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(section.title).font(Theme.font(12, .semibold)).foregroundStyle(Theme.text)
                            ForEach(section.actions, id: \.self) { action in
                                let shortcut = ShortcutCatalog.for(action)
                                HStack {
                                    Text(shortcut.title).font(Theme.font(13)).foregroundStyle(Theme.textStrong)
                                    Spacer(minLength: 12)
                                    Keycaps(label: shortcut.label)
                                }
                                .accessibilityElement(children: .combine)
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack {
                Spacer()
                Button("Done") { dismiss() }.buttonStyle(.settingsPrimary).keyboardShortcut(.cancelAction)
            }
        }
        .padding(24)
        .frame(width: 440, height: renderingSnapshot ? nil : 560)
        .settingsSheet()
    }
}

extension ShortcutsHelpSheet {
    @ViewBuilder
    fileprivate func maybeScrolled<C: View>(@ViewBuilder _ content: () -> C) -> some View {
        if renderingSnapshot { content() } else { ScrollView { content() } }
    }
}

/// "⇧⌘2" drawn as one cap per key.
private struct Keycaps: View {
    var label: String
    var body: some View {
        HStack(spacing: 3) {
            ForEach(Array(label.enumerated()), id: \.offset) { _, ch in
                Text(String(ch))
                    .font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong)
                    .frame(minWidth: 20, minHeight: 20)
                    .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(Theme.surface))
                    .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
            }
        }
    }
}
