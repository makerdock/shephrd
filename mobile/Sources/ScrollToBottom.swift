import SwiftUI

/// The chat's "jump to the newest message" control: a round ↓ floating over the bottom of the transcript (so above the
/// composer), shown only while you've scrolled up, with a count of the messages that arrived since you did.
struct JumpToBottomButton: View {
    /// Messages that came in while scrolled up; 0 hides the badge.
    let newCount: Int
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "arrow.down")
                .font(.system(size: 16, weight: .bold))
                .foregroundStyle(Theme.text)
                .frame(width: 40, height: 40)
                .background(Theme.surface3, in: Circle())
                .overlay(Circle().strokeBorder(Theme.line, lineWidth: Theme.hairline))
                .shadow(color: .black.opacity(0.3), radius: 6, y: 2)
                .overlay(alignment: .topTrailing) {
                    if newCount > 0 { CountBadge(count: newCount).offset(x: 6, y: -6) }
                }
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(newCount > 0 ? "Jump to the newest message, \(newCount) new" : "Jump to the newest message")
        .transition(.scale(scale: 0.6).combined(with: .opacity))
    }
}

// `ScrollBottomState` and its modifiers (when the transcript is at its end) are shared with the Mac's chat:
// mac/Sources/Shephrd/Views/Components/ScrollBottom.swift.

extension EnvironmentValues {
    /// The chat's page is the one on screen (`ProjectsView`'s pager sets it per page; true everywhere else). A chat whose
    /// page becomes current again goes to its newest message (ChatView.swift).
    @Entry var chatPageIsCurrent = true
    /// Counts taps on the bar tile of the project already on screen (`ProjectsHome`); 0 everywhere else. Each change
    /// sends the chat to its newest message, like re-tapping the current tab in an iOS app (ChatView.swift).
    @Entry var chatRetap = 0
}
