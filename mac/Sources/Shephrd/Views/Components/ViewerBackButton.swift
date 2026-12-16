import SwiftUI

/// What ⌘[ does in a full-size viewer. The artifact viewer's page has its own history, so ⌘[ steps back through it
/// first and closes the viewer only at the first page (Safari's rule); a viewer with no history just closes.
enum ViewerBackAction: Equatable {
    case pageBack, close

    static func forCommandBracket(canGoBack: Bool) -> ViewerBackAction { canGoBack ? .pageBack : .close }
}

/// The leading "‹ Back" of the PR and artifact viewers, where a trailing "Done" used to be. Put it in an
/// `HStack(alignment: .firstTextBaseline)` with the title, so its label shares the title's baseline.
/// Esc and ⌘[ are bound by the viewer's own hidden shortcut buttons (they need its guards), not here.
struct ViewerBackButton: View {
    var help = "Back (Esc)"
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 3) {
                Image(systemName: "chevron.left").font(.system(size: 12, weight: .semibold))
                Text("Back").font(Theme.font(13, .medium))
            }
            .foregroundStyle(hover ? Theme.textStrong : Theme.text)
            .padding(.leading, 5).padding(.trailing, 8).padding(.vertical, 3)
            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(hover ? Theme.ink2 : .clear))
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .padding(.leading, -5)  // the chevron's own edge, not its hover pill, sits on the content gutter
        .fixedSize()
        .help(help)
        .accessibilityLabel("Back")
    }
}
