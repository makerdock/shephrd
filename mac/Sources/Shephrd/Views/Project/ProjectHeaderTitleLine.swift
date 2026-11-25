import SwiftUI

/// The header's first line: the title, up to two lines, and the actions on the right, top-aligned.
/// Its ideal width is `titleMinWidth` plus the actions, so `ViewThatFits` picks the full-label actions only when the
/// title keeps at least that much room.
struct ProjectHeaderTitleLine<Actions: View>: View {
    var title: String
    var help: String
    var titleMinWidth: CGFloat
    @ViewBuilder var actions: Actions

    var body: some View {
        HStack(alignment: .top, spacing: 16) {
            Text(title)
                .font(Theme.font(23, .semibold)).foregroundStyle(Theme.textStrong)
                .lineLimit(2).truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: true)
                .help(help)
                .frame(minWidth: titleMinWidth, idealWidth: titleMinWidth, maxWidth: .infinity, alignment: .leading)
                // Centre a one-line title on the buttons; a second line drops below them.
                .padding(.top, 1)
            actions
        }
    }
}
