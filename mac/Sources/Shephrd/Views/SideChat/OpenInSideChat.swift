import SwiftUI

// "Open in side chat" wherever a Session or Worker appears (todo rows, the Agents & Workers panel, the tab strip, the
// Subagents sheet, Session chips in chat). Every entry calls `AppStore.openInSideChat(paneId:)`, which mounts the pane
// and asks `RootView` to open the panel, so the two steps never drift apart.

/// The context-menu item.
struct OpenInSideChatMenuItem: View {
    @Environment(AppStore.self) private var store
    var paneId: String
    /// Runs first, e.g. closing the sheet the row is in.
    var before: (() -> Void)? = nil

    var body: some View {
        Button {
            before?()
            store.openInSideChat(paneId: paneId)
        } label: {
            Label("Open in side chat", systemImage: OpenInSideChatButton.symbol)
        }
    }
}

/// The hover icon button, for rows that already show icon buttons on hover.
struct OpenInSideChatButton: View {
    static let symbol = "sidebar.right"
    @Environment(AppStore.self) private var store
    var paneId: String

    var body: some View {
        Button { store.openInSideChat(paneId: paneId) } label: {
            Image(systemName: Self.symbol).font(.system(size: 12)).foregroundStyle(Theme.icon)
        }
        .buttonStyle(.plain)
        .help("Open in side chat")
        .accessibilityLabel("Open in side chat")
    }
}
