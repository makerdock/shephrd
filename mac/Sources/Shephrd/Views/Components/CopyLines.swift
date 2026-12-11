import SwiftUI

// Copying a log view as plain text (`DevText.copy`): Developer Tools' tabs and the scheduler run log.

/// "Copy all": every line the view shows now (in Developer Tools: after the tab's filter and search, and past the newest
/// `DevStyle.window` the list draws), as plain text. Says "Copied" for a moment.
struct CopyAllButton: View {
    let count: Int
    /// Only Developer Tools passes one (⇧⌘C): two of these in one window would fight over the keys.
    var shortcut: KeyboardShortcut?
    let lines: () -> [String]
    @State private var copied = false

    var body: some View {
        Button(copied ? "Copied" : "Copy all") {
            DevText.copy(lines())
            copied = true
            Task {
                try? await Task.sleep(for: .seconds(1.4))
                copied = false
            }
        }
        .buttonStyle(FolioButtonStyle(kind: .ghost, height: 22))
        .keyboardShortcut(shortcut)
        .disabled(count == 0)
        .help("Copy all \(count) \(count == 1 ? "line" : "lines") shown" + (shortcut == nil ? "" : " (⇧⌘C)"))
        .motion(Motion.quick, value: copied)
    }
}

/// A row's right-click menu: that line, or everything shown.
struct CopyLineMenu: ViewModifier {
    let line: () -> String
    let all: () -> [String]

    func body(content: Content) -> some View {
        content.contextMenu {
            Button("Copy line") { DevText.copy([line()]) }
            Button("Copy all lines") { DevText.copy(all()) }
        }
    }
}
