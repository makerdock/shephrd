import SwiftUI

// Shared with the iPhone app (mobile/project.yml compiles this file): when a chat transcript is showing its end, for the
// "jump to the newest message" button in both apps' chats. Plain SwiftUI, no AppKit or UIKit.

/// Whether the transcript is showing (about) its end, from two measured positions in the scroll view's own coordinate
/// space: the bottom marker's top edge, and the scroll view's height. Its full height, not less the composer: a jump to
/// the bottom (`scrollTo(anchor: .bottom)`) puts the marker at the full height, under the composer's inset (measured: 476
/// of 477, against 406 above the composer), and a hand scroll to the end puts it at or above 406. Not the scroll
/// geometry's offset and content size: with #18's lazy stack the content size is an estimate (rows not built yet are
/// guessed), measured ~300pt off at the very bottom. Not `onScrollVisibilityChange`
/// either: inside the pager's horizontal scroll view it never reported the marker as visible. A marker the lazy stack
/// has thrown away (scrolled far up) isn't at the bottom (`onDisappear`).
///
/// It also holds whether the chat **follows** new output down (`following`). That is the reader's intent, not where the
/// view happens to be: deciding it from the position at the moment a message lands (within 24pt) pulled a reader who had
/// just started scrolling up back down, over and over while a reply streamed in. So: any scroll up by hand pauses
/// following at once, even 10pt from the end; scrolling back down to within `followSlack` of the end, the ↓ button, or
/// sending a message resumes it. While paused nothing moves the offset; while following, growth is followed.
///
/// "By hand" is the scroll phase (`userScrolling`), or on the Mac a scroll-wheel event over the chat: not the offset
/// alone, which the lazy stack moves on its own as it re-estimates rows (measured: −538pt while the content grew 11k).
struct ScrollBottomState {
    static let space = "chatScroll"
    /// How close to the end a scroll back down has to come to follow again.
    static let followSlack: CGFloat = 60
    var height: CGFloat = 0
    var markerTop: CGFloat = 0
    var markerBuilt = true
    /// New output scrolls the chat to its end. Off from the first scroll up until the reader comes back to the end.
    var following = true
    /// The last scroll by hand was toward the end, so arriving near the end resumes following.
    var movedDown = false
    /// A finger or trackpad is on the scroll view, or it's still coasting from one.
    var userScrolling = false
    /// Scrolls by hand are being reported (`followsScrollBottom` on iOS 18 / macOS 15, or the Mac's wheel monitor).
    /// Without them, following falls back to the position alone.
    var tracksIntent = false
    /// The row a jump is on its way to ("Show in chat", a reply's quote): until it has arrived, rows arriving above send
    /// the chat to that row again instead of back to where it was (`ChatScroll.swift`).
    var jumping: String?
    /// A fold was just opened at the end: the marker is still about at the end for a moment, which must not resume
    /// following (`unfolded`, `foldSettled`).
    var unfolding = false
    /// The chat is jumping to the end by itself (the ↓ button, a send from further up) and the content is still settling
    /// under it: the offset and the lazy stack's extent move in separate steps, and that is not a jump away from the end
    /// (`jumped`). Ends when the jump has landed (`ChatScroll`), or at once when a hand takes the scroll view.
    var landing = false
    /// Within `slack` of the scroll view's bottom edge counts as the bottom.
    func atBottom(slack: CGFloat = 24) -> Bool { markerBuilt && markerTop <= height + slack }

    /// The bottom marker moved (or was built again): resume following when a scroll down has brought it near, or the
    /// chat is right at its end with nobody scrolling it (the keyboard's scroll to the end, a jump to it).
    mutating func markerMoved() {
        if unfolding { return }
        if !tracksIntent { following = atBottom(slack: Self.followSlack); return }
        // Never while a hand is on it: following turns the size anchor on, which moves the content under the reader's
        // scroll. It resumes when the gesture ends (`phaseChanged`).
        if !following && !userScrolling && (movedDown && atBottom(slack: Self.followSlack) || atBottom(slack: 1)) { following = true }
    }

    /// Whether the size anchor holds the end in view: following, and nobody scrolling. A scroll by hand always wins; the
    /// anchor engaging mid-gesture (following resumed near the end) moved the content against the reader's own scroll.
    var anchorsToEnd: Bool { following && !userScrolling }

    /// The reader scrolled by hand: up pauses following at once, down may resume it near the end.
    mutating func userScrolled(up: Bool) {
        tracksIntent = true
        jumping = nil
        unfolding = false
        landing = false
        if up {
            following = false
            movedDown = false
        } else {
            movedDown = true
            markerMoved()
        }
    }

    /// Resume following and scroll to the end: the ↓ button, or a message you sent.
    mutating func follow() {
        following = true
        movedDown = false
        jumping = nil
        unfolding = false
    }

    /// Stop following without a scroll by hand: a jump up to a message ("Show in chat", a reply's quote).
    mutating func stopFollowing() {
        following = false
        movedDown = false
    }

    /// The reader opened a fold (a work block, reasoning) while following: they read it from its header, so it grows
    /// downward instead of pushing the line they clicked out at the top.
    mutating func unfolded() {
        guard following else { return }
        stopFollowing()
        unfolding = true
    }

    /// The opened fold has its height: still right at the end (it was small), so follow again.
    mutating func foldSettled() {
        guard unfolding else { return }
        unfolding = false
        markerMoved()
    }

    /// The scroll offset moved from `old` to `new`. It counts as the reader's only while they're scrolling
    /// (`userScrolling`) and the change of the scrollable extent can't explain it: while the reader scrolls down, the lazy
    /// stack builds rows and re-estimates the ones it hasn't, which moves the offset up by no more than the extent changes.
    /// That is not a scroll up (it paused following and flipped it on and off near the end). A move larger than the extent
    /// change is the reader's, also while a reply streams in. `end` is the furthest the view can scroll: the way back from
    /// a bounce past it goes up too, and is nobody scrolling up.
    mutating func scrolled(from old: CGFloat, to new: CGFloat, end: CGFloat = .infinity, extentDelta: CGFloat = 0) {
        tracksIntent = true
        let dy = min(new, end) - min(old, end)
        let byLayout = abs(extentDelta) > 0.5 && abs(dy) <= abs(extentDelta)
        if userScrolling, abs(dy) > 0.5, !byLayout { userScrolled(up: dy < 0) }
    }

    /// The offset moved from `old` to `new` while the scrollable extent (content less viewport) changed by `extentDelta`,
    /// with no hand on it: a jump away from the end (code scrolled it up: "Show in chat", a test, an accessibility
    /// scroll) stops following, so nothing pulls the reader back down. Told apart from the lazy stack re-estimating rows,
    /// which moves the offset by less than it changes the content (measured: −538pt while the content grew 11k), and from
    /// the viewport growing (the offset and the extent move together). Returns whether it stopped following.
    @discardableResult
    mutating func jumped(from old: CGFloat, to new: CGFloat, extentDelta: CGFloat) -> Bool {
        let up = old - new
        guard following, !userScrolling, !landing, up > Self.followSlack, up > abs(extentDelta) + Self.followSlack else { return false }
        stopFollowing()
        return true
    }

    /// The content or the viewport changed height (`old` → `new`): whether to scroll to the end again. While following
    /// and nobody is scrolling, yes. Nothing else keeps the end in view as the content grows: `scrollPosition(id:)` holds
    /// its row in place, which beats `defaultScrollAnchor(.bottom, for: .sizeChanges)` (measured on iOS 18: a reply
    /// streaming in grew the content 4241 → 4708pt while the offset stayed at 3540). And when the lazy stack's estimate
    /// of unbuilt rows shrinks under the offset, the offset is left past the end with no rows built there: the chat showed
    /// blank until a scroll by hand made it lay out again. Scrolling to the bottom marker builds the end and lands on it.
    func pinsToEnd(heightFrom old: CGFloat, to new: CGFloat) -> Bool {
        following && !userScrolling && abs(new - old) > 0.5
    }

    /// The scroll phase changed: whether a finger or trackpad is moving it. When that ends near the end after a scroll
    /// down, following resumes.
    mutating func phaseChanged(userScrolling now: Bool) {
        tracksIntent = true
        userScrolling = now
        if !now { markerMoved() }
    }

    /// The hand just lifted with the chat still following, but the content grew under it: no anchor and no pin held the
    /// end meanwhile, so scroll there now. Within `followSlack` the view is left where the reader put it.
    var landsOnRelease: Bool { anchorsToEnd && !atBottom(slack: Self.followSlack) }
}

extension View {
    /// On the chat's `ScrollView`: names its coordinate space and records its height.
    func measuresScrollViewport(_ state: Binding<ScrollBottomState>) -> some View {
        coordinateSpace(name: ScrollBottomState.space)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { state.wrappedValue.height = $0 }
    }

    /// On the transcript's bottom marker: records where it is.
    func marksScrollBottom(_ state: Binding<ScrollBottomState>) -> some View {
        onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(ScrollBottomState.space)).minY } action: {
            state.wrappedValue.markerTop = $0
            state.wrappedValue.markerBuilt = true
            state.wrappedValue.markerMoved()
        }
        // Built again (a lazy stack rebuilds it while the chat loads) at a position it already reported: `onGeometryChange`
        // doesn't fire for an unchanged value, so say so here.
        .onAppear { state.wrappedValue.markerBuilt = true; state.wrappedValue.markerMoved() }
        .onDisappear { state.wrappedValue.markerBuilt = false; state.wrappedValue.markerMoved() }
    }

    /// On the chat's `ScrollView`: keeps `following` from scrolls by hand (the scroll phase and offset,
    /// `ScrollBottomState.scrolled`), and while following keeps the end in view as the content grows (a streaming reply,
    /// a new row) with a bottom anchor for size changes. Paused, there is no anchor: growth below leaves what you're
    /// reading where it is. Before iOS 18 / macOS 15 there is no scroll phase or geometry to read: following is then the
    /// position alone (`markerMoved`).
    ///
    /// `toEnd` scrolls to the bottom marker (`ScrollViewProxy.scrollTo(marker, anchor: .bottom)`, not animated): called
    /// while following whenever the content or the viewport changes height (`ScrollBottomState.pinsToEnd`).
    ///
    /// Nil: the caller makes every jump itself (the Mac chat, `ChatScroll`), and while following only the bottom anchor keeps
    /// the end in view: no pin from the scroll geometry, which fought the anchor over the offset (measured: the offset
    /// flipping between the two).
    func followsScrollBottom(_ state: Binding<ScrollBottomState>, toEnd: (() -> Void)? = nil) -> some View {
        modifier(FollowsScrollBottom(state: state, toEnd: toEnd))
    }
}

private struct FollowsScrollBottom: ViewModifier {
    @Binding var state: ScrollBottomState
    var toEnd: (() -> Void)?
    @State private var pin = PinToEnd()

    func body(content: Content) -> some View {
        if #available(iOS 18, macOS 15, *) {
            content
                .defaultScrollAnchor(state.anchorsToEnd ? .bottom : nil, for: .sizeChanges)
                .onScrollPhaseChange { _, phase in
                    state.phaseChanged(userScrolling: phase == .interacting || phase == .decelerating || phase == .tracking)
                    if state.userScrolling { pin.cancel() }
                    if let toEnd, state.landsOnRelease {
                        pin.request { [state = $state] in if state.wrappedValue.landsOnRelease { toEnd() } }
                    }
                }
                // Offset and extent in one reading, so a jump away can be told from content growing under it.
                .onScrollGeometryChange(for: ScrollSpot.self) { ScrollSpot(offset: $0.contentOffset.y, extent: $0.contentSize.height - $0.containerSize.height, bottomInset: $0.contentInsets.bottom) } action: { old, new in
                    state.scrolled(from: old.offset, to: new.offset, end: max(old.end, new.end), extentDelta: new.extent - old.extent)
                    guard let toEnd else {
                        state.jumped(from: old.offset, to: new.offset, extentDelta: new.extent - old.extent)
                        return
                    }
                    if state.jumped(from: old.offset, to: new.offset, extentDelta: new.extent - old.extent) || !state.following {
                        pin.cancel()
                        return
                    }
                    // A streamed reply growing, its finished copy replacing it, a reload, rows re-measured: back to the end.
                    if state.pinsToEnd(heightFrom: old.extent, to: new.extent) {
                        // Checked again when it runs: a scroll up (or away) since then cancels it.
                        pin.request { [state = $state] in if state.wrappedValue.following && !state.wrappedValue.userScrolling { toEnd() } }
                    }
                }
        } else {
            content
        }
    }
}

/// Where the scroll view is: its offset and how far it can scroll (content height less the viewport).
struct ScrollSpot: Equatable {
    var offset: CGFloat
    var extent: CGFloat
    var bottomInset: CGFloat = 0
    /// The furthest offset that is not a bounce: the extent, and the room an inset (the phone's composer) adds below.
    var end: CGFloat { extent + bottomInset }
}

/// Runs the scroll to the end off the layout pass, once per turn, and gives up after a few in a row. Called inline from
/// the scroll geometry's action, `scrollTo` made the lazy stack re-estimate its rows, which changed the content size,
/// which called it again in the same pass: the app never came back (`SideChatMountTests` hung on "focus Needs you",
/// which resizes the chat). A pin that lands changes nothing, so a streak means a self-made loop; it ends the streak.
@MainActor
final class PinToEnd {
    static let maxStreak = 4
    private var scheduled = false
    private var streak = 0
    /// Bumped by `cancel`: a pin queued before it doesn't run.
    private var generation = 0

    /// Drop a queued pin: the reader scrolled away (by hand or a jump) before it ran.
    func cancel() {
        generation += 1
        scheduled = false
    }

    /// The next pin is wanted for a reason of its own (a click, a send, a page that arrived), not asked for by the last
    /// one: earlier pins don't count against it.
    func renew() { streak = 0 }

    func request(_ toEnd: @escaping () -> Void) {
        guard !scheduled, streak < Self.maxStreak else { return }
        scheduled = true
        streak += 1
        let queued = generation
        DispatchQueue.main.async { [self] in
            guard queued == generation else { return }
            scheduled = false
            toEnd()
            // A quiet moment (no further size change asked for a pin) ends the streak.
            let seen = streak
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [self] in if streak == seen { streak = 0 } }
        }
    }
}
