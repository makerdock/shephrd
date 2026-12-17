import SwiftUI

/// The Overview's "Inbox" tab: every Needs-you card on a full-bleed aqua sheet that covers the page and the project bar.
/// It is not a page: the Supervisor or Standup page stays laid out underneath (`OverviewPage.segment` is never `.inbox`
/// once running), and dismissing the sheet is "back to the previous tab".
///
/// `InboxModalState` is owned by `inboxModalHost()` (ProjectsHome and the fixture screen) so the sheet can sit above the
/// bottom bar; `OverviewPage` opens it from the third capsule and shows Inbox as selected while it is up.
@MainActor @Observable final class InboxModalState {
    /// The sheet is in the tree (opening, open, or leaving).
    private(set) var isOpen = false
    /// It has started to leave: the switch's thumb is already back on the previous tab.
    var closing = false

    func open() {
        guard !isOpen else { return }
        closing = false
        isOpen = true
    }

    func finishClose() {
        isOpen = false
        closing = false
    }
}

extension View {
    /// Hosts the Inbox sheet over this view (and everything it contains), and shares its state through the environment.
    func inboxModalHost() -> some View { modifier(InboxModalHost()) }
}

private struct InboxModalHost: ViewModifier {
    @State private var state = InboxModalState()

    func body(content: Content) -> some View {
        // The environment goes on after the overlay: the sheet needs the state too.
        content
            .overlay { if state.isOpen { InboxModal() } }
            .environment(state)
    }
}

extension MobileStore {
    /// The cards on the Overview's Needs-you band and in the Inbox sheet: the Supervisor's own first, then every
    /// project's (newest project first), then the idea checklist's. One list so the two can never disagree.
    var overviewNeedsYou: [AttentionItem] {
        supervisorCards + InboxView.groups(self, only: nil).flatMap(\.items) + ideaCards
    }
}

/// The sheet's numbers, apart from the views so they read (and test) as plain functions.
enum InboxSheetPhysics {
    /// Pulled over a quarter of the height, thrown toward the bottom, or heading past a third of it.
    static func shouldDismiss(pull: CGFloat, predictedEnd: CGFloat, velocity: CGFloat, height: CGFloat) -> Bool {
        if velocity < -300 { return false }
        return pull > height * 0.25 || predictedEnd > height * 0.35 || velocity > 800
    }

    /// A drag that starts a pull: the card is at its top and the first movement is mostly vertical and downward.
    /// Anything else belongs to the card's scroll, the deck's paging or a media strip.
    static func engages(atTop: Bool, dx: CGFloat, dy: CGFloat) -> Bool {
        atTop && dy > 0 && abs(dy) > abs(dx) * 1.5
    }

    /// Upward past the rest position the sheet gives like a scroll view's edge: `limit` is the most it can travel.
    static func rubber(_ distance: CGFloat, limit: CGFloat) -> CGFloat {
        (1 - 1 / (distance * 0.55 / limit + 1)) * limit
    }

    /// How long the sheet takes to cover `distance` at `velocity` (pt/s): fast throws are quick, slow ones never drag.
    static func duration(distance: CGFloat, velocity: CGFloat) -> Double {
        min(0.38, max(0.18, Double(distance / max(velocity, 1200))))
    }
}

/// The sheet's vertical position and top corners, animatable so the live (presented) offset can be read every frame:
/// grabbing the sheet while it is still opening or closing starts the drag where it is, not where it was headed.
private struct SheetPosition: ViewModifier, Animatable {
    var y: CGFloat
    let live: LiveOffset

    var animatableData: CGFloat {
        get { y }
        set { y = newValue }
    }

    func body(content: Content) -> some View {
        live.y = y
        return content
            .clipShape(UnevenRoundedRectangle(topLeadingRadius: Self.radius(y), bottomLeadingRadius: 0, bottomTrailingRadius: 0,
                                              topTrailingRadius: Self.radius(y), style: .continuous))
            .offset(y: y)
    }

    /// Square at rest (edge to edge), rounding as it leaves.
    static func radius(_ y: CGFloat) -> CGFloat { min(28, max(0, y) * 0.5) }
}

/// Not observed: written from the animation's frames, read when a drag starts.
private final class LiveOffset { var y: CGFloat = 0 }

struct InboxModal: View {
    @Environment(MobileStore.self) private var store
    @Environment(InboxModalState.self) private var modal
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var position = DeckPosition()
    /// The sheet's offset below its resting place; `hidden` until it has appeared.
    @State private var y: CGFloat = 0
    @State private var appeared = false
    @State private var fade = 0.0
    /// A pull is under the finger: scrolling inside is switched off so the card does not bounce along with the sheet.
    @State private var pulling = false
    /// The pull's gate, decided once at the start of a drag: `nil` before, then yes or no for that whole drag.
    @State private var gate: Bool?
    @State private var startY: CGFloat = 0
    @State private var slop: CGFloat = 0
    /// Bumped whenever a drag takes hold, so a leave animation that was caught does not finish the close.
    @State private var token = 0
    @State private var headerHeight: CGFloat = 0
    @State private var live = LiveOffset()

    var body: some View {
        let items = store.overviewNeedsYou
        // Read inside the safe area (a reader that ignores it reports no insets), then drawn over all of the screen.
        GeometryReader { geo in
            let top = geo.safeAreaInsets.top
            let bottom = geo.safeAreaInsets.bottom
            let height = geo.size.height + top + bottom
            let hiddenY = height
            let shownY = appeared ? y : (reduceMotion ? 0 : hiddenY)
            let progress = 1 - min(1, max(0, shownY / max(height, 1)))
            ZStack(alignment: .top) {
                // What is behind darkens as the sheet comes up and lightens as it goes.
                Color.black.opacity(0.32 * progress * (reduceMotion ? fade : 1))
                    .accessibilityHidden(true)
                sheet(items, top: top, bottom: bottom, height: height)
                    .modifier(SheetPosition(y: shownY, live: live))
                    .opacity(reduceMotion ? fade : 1)
                    // The bottom edge stays covered when a pull gives upward.
                    .overlay(alignment: .bottom) { fill(items).frame(height: 80).offset(y: 80).opacity(shownY < 0 ? 1 : 0) }
                    .simultaneousGesture(drag(items, height: height))
            }
            .frame(width: geo.size.width, height: height, alignment: .top)
            .offset(y: -top)
        }
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape) { dismiss(velocity: 0) }
        .onAppear { present() }
    }

    private func fill(_ items: [AttentionItem]) -> some View { (items.isEmpty ? Theme.sheet : Theme.needs) }

    // MARK: Sheet

    private func sheet(_ items: [AttentionItem], top: CGFloat, bottom: CGFloat, height: CGFloat) -> some View {
        let aqua = !items.isEmpty
        // What the deck may take: the page less the grabber, the header and the home indicator.
        let deckHeight = max(160, height - top - 17 - headerHeight - max(bottom, 12) - 4)
        return VStack(spacing: 0) {
            Color.clear.frame(height: top)
            Capsule().fill((aqua ? Theme.onNeeds : Theme.text3).opacity(0.35)).frame(width: 36, height: 5)
                .padding(.top, 6).padding(.bottom, 6)
                .accessibilityHidden(true)
            if aqua {
                NeedsField(count: items.count, compact: true) {
                    HStack(spacing: 10) {
                        if items.count > 1 { DeckPager(items: items, position: position) }
                        closeButton(aqua: true)
                    }
                } content: { EmptyView() }
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { headerHeight = $0 }
            } else {
                // Nothing waits: no aqua (it means "needs you"), a paper sheet with the same way out.
                HStack {
                    Text("Inbox").font(.title2.weight(.bold)).tracking(-0.4).foregroundStyle(Theme.text)
                    Spacer()
                    closeButton(aqua: false)
                }
                .padding(.horizontal, Theme.Space.margin)
            }
            if aqua {
                NeedsYouDeck(items: items, showsProject: true, onGo: { _ in dismiss(velocity: 0) },
                             position: position, maxHeight: deckHeight, fillsHeight: true)
                    .padding(.horizontal, Theme.Space.margin)
                    .padding(.bottom, max(bottom, 12))
                    .scrollDisabled(pulling)
            } else {
                Spacer(minLength: 0)
                Label("Nothing needs you right now.", systemImage: "checkmark.circle")
                    .font(.subheadline).foregroundStyle(Theme.text2)
                Spacer(minLength: 0)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background { fill(items) }
    }

    private func closeButton(aqua: Bool) -> some View {
        Button { dismiss(velocity: 0) } label: {
            Image(systemName: "xmark").font(.footnote.weight(.bold))
                .foregroundStyle(aqua ? Theme.onNeeds : Theme.text)
                .frame(width: 30, height: 30)
                .overlay(Circle().strokeBorder(aqua ? Theme.onNeedsLine : Theme.line, lineWidth: 1))
                .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .buttonStyle(PressFadeButtonStyle())
        .accessibilityLabel("Close the Inbox")
    }

    // MARK: Present and dismiss

    private func present() {
        guard !appeared else { return }
        y = 0
        if reduceMotion {
            appeared = true
            withAnimation(Motion.reduced) { fade = 1 }
        } else {
            // First frame below the screen, then up: `appeared` flips the offset from hidden to `y` inside the animation.
            withAnimation(Motion.page) { appeared = true }
        }
    }

    /// Leave: the thumb goes back to the previous tab at once, the sheet follows at the speed it was thrown.
    private func dismiss(velocity: CGFloat) {
        guard !modal.closing else { return }
        withAnimation(Motion.page) { modal.closing = true }
        token += 1
        let mine = token
        // `closing` flips the switch's selection through the Overview's own animation.
        if reduceMotion {
            withAnimation(Motion.reduced, completionCriteria: .logicallyComplete) { fade = 0 } completion: {
                if mine == token { modal.finishClose() }
            }
        } else {
            let anim = Motion.ease(InboxSheetPhysics.duration(distance: 900 - y, velocity: velocity))
            withAnimation(anim, completionCriteria: .logicallyComplete) {
                y = 1200
            } completion: {
                if mine == token { modal.finishClose() }
            }
        }
    }

    private func snapBack() {
        withAnimation(.spring(duration: 0.38, bounce: 0.18)) { y = 0 }
    }

    // MARK: Drag

    /// Simultaneous with the scroll views inside: it only recognises after 8 pt, and decides at once whether this
    /// touch is a pull (then the scrolling inside is switched off) or belongs to the card, the deck or a media strip.
    private func drag(_ items: [AttentionItem], height: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 8, coordinateSpace: .global)
            .onChanged { value in
                if gate == nil {
                    // A sheet caught mid-animation is taken wherever it is; a resting one only by a pull from the top.
                    let moving = abs(live.y) > 2
                    let engages = moving || InboxSheetPhysics.engages(atTop: position.atTop || items.isEmpty,
                                                                      dx: value.translation.width, dy: value.translation.height)
                    gate = moving || (engages && !modal.closing)
                    guard gate == true else { return }
                    token += 1
                    if modal.closing { withAnimation(Motion.page) { modal.closing = false } }
                    startY = live.y
                    slop = value.translation.height
                    pulling = true
                }
                guard gate == true else { return }
                let d = value.translation.height - slop
                var t = Transaction(); t.disablesAnimations = true
                withTransaction(t) {
                    let raw = startY + d
                    y = raw >= 0 ? raw : -InboxSheetPhysics.rubber(-raw, limit: 36)
                }
            }
            .onEnded { value in
                defer { gate = nil; pulling = false }
                guard gate == true else { return }
                let vy = value.velocity.height
                if InboxSheetPhysics.shouldDismiss(pull: y, predictedEnd: y + (value.predictedEndTranslation.height - value.translation.height),
                                                   velocity: vy, height: height) {
                    dismiss(velocity: vy)
                } else {
                    snapBack()
                }
            }
    }
}
