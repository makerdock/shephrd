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
    /// The title's point size (Aqua redesign). 23 is the size it always had; the Session header passes
    /// `ProjectHeader.titleSize` and the idea page a larger one. From 30 pt up it is bold and tightly tracked, with a
    /// tight line height, like the mocks' `h1`.
    var titleSize: CGFloat
    var leading: Leading
    var actions: Actions

    init(title: String, help: String, titleMinWidth: CGFloat?, titleSize: CGFloat = 23,
         @ViewBuilder leading: () -> Leading, @ViewBuilder actions: () -> Actions) {
        self.title = title
        self.help = help
        self.titleMinWidth = titleMinWidth
        self.titleSize = titleSize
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
        let big = titleSize >= 30
        let text = Text(title)
            .font(Theme.font(titleSize, big ? .bold : .semibold)).foregroundStyle(Theme.textStrong)
            .tracking(big ? -0.045 * titleSize : 0)
            .lineSpacing(big ? -0.08 * titleSize : 0)
            .lineLimit(2).truncationMode(.tail)
            .fixedSize(horizontal: false, vertical: true)
            // A renamed Session or idea: the new title fades in rather than cutting.
            .contentTransition(.opacity)
            .motion(Motion.standard, value: title)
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
    init(title: String, help: String, titleMinWidth: CGFloat?, titleSize: CGFloat = 23, @ViewBuilder actions: () -> Actions) {
        self.init(title: title, help: help, titleMinWidth: titleMinWidth, titleSize: titleSize, leading: { EmptyView() }, actions: actions)
    }
}
