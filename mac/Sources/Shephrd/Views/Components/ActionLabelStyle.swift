import SwiftUI

/// Icon and title, or the icon alone when compact (the title stays the accessibility label).
/// Shared by the Session/Project header (`ProjectHeaderActions`) and the Workspace header (`WorkspaceHeaderActions`).
struct ActionLabelStyle: LabelStyle {
    var compact: Bool

    func makeBody(configuration: Configuration) -> some View {
        if compact {
            configuration.icon.font(.system(size: 13))
        } else {
            TitleAndIconLabelStyle().makeBody(configuration: configuration).lineLimit(1)
        }
    }
}
