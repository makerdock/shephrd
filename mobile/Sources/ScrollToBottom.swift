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
                // Aqua: paper with an ink ring, no shadow (the composer's border family).
                .background(Theme.bg, in: Circle())
                .overlay(Circle().strokeBorder(Theme.text, lineWidth: 1.5))
                .overlay(alignment: .topTrailing) {
                    if newCount > 0 { CountBadge(count: newCount).offset(x: 6, y: -6) }
                }
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(newCount > 0 ? "Jump to the newest message, \(newCount) new" : "Jump to the newest message")
        .motionTransition(Motion.overlay)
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

/// The phone chat's `ScrollBottomState`, held so that only what the chat draws from is observed: whether it follows and
/// whether a hand is on it. The measured positions (the end marker, the viewport) are kept but redraw nothing, as in the
/// Mac's `ChatScroll`. As plain `@State` every measurement redrew the chat, and in a viewport shorter than a message
/// (the Supervisor's chat under the Needs-you deck) the lazy stack answered each redraw with another estimate of its
/// rows: the marker went 209 → 169 → 266 → 209 without end and the app froze on opening.
@MainActor @Observable final class PhoneChatScroll {
    @ObservationIgnored private var stored = ScrollBottomState()
    private var following = true
    private var userScrolling = false

    var state: ScrollBottomState {
        get {
            // Read so that a view using the state is redrawn by these two, and only by them.
            _ = (following, userScrolling)
            return stored
        }
        set {
            stored = newValue
            if following != newValue.following { following = newValue.following }
            if userScrolling != newValue.userScrolling { userScrolling = newValue.userScrolling }
        }
    }
}
