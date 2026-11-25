import SwiftUI

/// The header's first line: the title, up to two lines, and the actions on the right, top-aligned.
/// Its ideal width is `titleMinWidth` plus the actions, so `ViewThatFits` picks the full-label actions only when the
/// title keeps at least that much room.
///
/// Shared with the Workspace header (`WorkspaceHeader`), which puts the Workspace's logo in `leading` and passes a nil
/// `titleMinWidth`: the name's own one-line width, so the buttons fold to icons before the name is squeezed.
struct ProjectHeaderTitleLine<Leading: View, Actions: View>: View {
    var title: String
    var help: String
    /// The title's minimum (and ideal) width; nil: its own one-line width.
    var titleMinWidth: CGFloat?
    var leading: Leading
    var actions: Actions

    init(title: String, help: String, titleMinWidth: CGFloat?,
         @ViewBuilder leading: () -> Leading, @ViewBuilder actions: () -> Actions) {
        self.title = title
        self.help = help
        self.titleMinWidth = titleMinWidth
        self.leading = leading()
        self.actions = actions()
    }

    var body: some View {
        HStack(alignment: .top, spacing: 16) {
            HStack(alignment: .top, spacing: 12) {
                leading
                titleText
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            actions
        }
    }

    @ViewBuilder private var titleText: some View {
        let text = Text(title)
            .font(Theme.font(23, .semibold)).foregroundStyle(Theme.textStrong)
            .lineLimit(2).truncationMode(.tail)
            .fixedSize(horizontal: false, vertical: true)
            .help(help)
        if let titleMinWidth {
            text
                .frame(minWidth: titleMinWidth, idealWidth: titleMinWidth, maxWidth: .infinity, alignment: .leading)
                // Centre a one-line title on the buttons; a second line drops below them.
                .padding(.top, 1)
        } else {
            // Centre a one-line title on the buttons; a second line drops below them.
            text.padding(.top, 1)
        }
    }
}

extension ProjectHeaderTitleLine where Leading == EmptyView {
    /// The Session/Project header's line: no logo before the title.
    init(title: String, help: String, titleMinWidth: CGFloat?, @ViewBuilder actions: () -> Actions) {
        self.init(title: title, help: help, titleMinWidth: titleMinWidth, leading: { EmptyView() }, actions: actions)
    }
}
