import AppKit
import SwiftUI

// The one owner of the Mac chat's scroll position. `ScrollBottomState` (Components/ScrollBottom.swift) says whether the
// chat follows its end; `move(for:)` below turns each thing that happens to the chat into at most one scroll; and
// `ChatScroll` runs it, a turn after layout, the newest replacing any still waiting. Nothing else calls `scrollTo`.
// Staying at the end while text streams in is not a move: the scroll view's bottom anchor does that
// (`followsScrollBottom`), and only while following.

/// What happened to the chat.
enum ChatScrollEvent: Equatable {
    /// It came on screen.
    case opened
    /// The ↓ button, or a message sent from this Mac. Not its echo, nor a turn sent from elsewhere: those only follow
    /// when you already do.
    case toNewest
    /// Following, with no hand on it any more: you scrolled back down to about the end.
    case rested
    /// "Show in chat", or a reply's quote.
    case show(row: String, animated: Bool)
    /// Rows arrived above the first one; what was being read before they did.
    case rowsAbove(ReadingPlace?)
}

/// One scroll the chat makes by itself.
enum ChatScrollMove: Equatable {
    case end(animated: Bool)
    /// A row to the middle.
    case row(String, animated: Bool)
    /// A row back to where it was: `anchor` is the vertical unit point for `scrollTo`.
    case keep(String, anchor: CGFloat)
}

/// The row on the reading line, near the top of the viewport, and where it was.
struct ReadingPlace: Equatable, Sendable {
    /// Just under the top: at the very top of a chat the first row (below the padding and the loader) is on it.
    static let line: CGFloat = 100

    var row: String
    /// The row's own time (`ChatItem.ts`), to find it again when rows joined above it renamed it.
    var ts: Double
    /// Its top edge in the viewport, and its height.
    var top: CGFloat
    var height: CGFloat
    /// The first row of the thread when this was measured.
    var first: String?

    /// The unit point `a` that puts the row's top back at `top`: `scrollTo` lines up the row's point at `a` with the
    /// viewport's, so `top + a * height == a * viewport`.
    func anchor(viewport: CGFloat) -> CGFloat {
        let room = viewport - height
        return abs(room) < 1 ? 0 : top / room
    }
}

extension ScrollBottomState {
    /// The bottom marker is not where the end puts it: below the viewport's edge, or above it (scrolled past the end,
    /// which a shrinking lazy estimate does and shows blank). The marker is the last point of the Mac chat's content.
    var offEnd: Bool { !markerBuilt || markerTop > height + 1 || markerTop < height - 5 }

    /// Close enough to glide there; from further up a lazy stack, blank rows would stream past.
    var nearEnd: Bool { markerBuilt && markerTop - height < height * 1.5 }

    /// Following, and no hand on the scroll view.
    var resting: Bool { anchorsToEnd }

    /// Every scroll the chat makes is decided here.
    mutating func move(for event: ChatScrollEvent) -> ChatScrollMove? {
        switch event {
        case .opened:
            // Landing on the end as it opens: rows measured on the way (a thread of tall and short rows, cards under the
            // last message) move the lazy stack's offset and extent in separate steps, which `jumped` would take for a
            // jump away and stop following, leaving the chat short of its end (the ↓ button showing, a viewport above it).
            landing = following
            return following ? .end(animated: false) : nil
        case .toNewest:
            // Already at the end: the bottom anchor takes the new row in, and a scroll on top of it only moves it off.
            let away = !following || offEnd
            follow()
            landing = away
            return away ? .end(animated: nearEnd) : nil
        case .rested:
            return resting && offEnd ? .end(animated: nearEnd) : nil
        case .show(let row, let animated):
            stopFollowing()
            jumping = row
            return .row(row, animated: animated)
        case .rowsAbove(let place):
            if following { return nil }
            // The window widened for the jump, or a page came in during it: the jump still wins.
            if let jumping { return .row(jumping, animated: false) }
            return place.map { .keep($0.row, anchor: $0.anchor(viewport: height)) }
        }
    }
}

/// Where the reader is, measured as rows cross the reading line. Rows arriving above move everything, and their layout
/// may be measured before or after the chat hears of them, so the last place of the thread as it was is kept too.
@MainActor
final class ReadingPlaces {
    private var current: ReadingPlace?
    private var before: ReadingPlace?

    func record(_ place: ReadingPlace) {
        if let current, current.first != place.first { before = current }
        current = place
    }

    /// The place from before `first` became the thread's first row.
    func place(before first: String?) -> ReadingPlace? { current?.first == first ? before : current }
}

@MainActor @Observable
final class ChatScroll {
    // Observed, and written only when they change. The measured positions behind them move with every scrolled frame: held
    // in the view's own state they re-evaluated the whole transcript each time.
    private(set) var following = true
    private(set) var resting = true
    /// The ↓ button: you are up in the thread, not just opening a fold at its end.
    private(set) var showsJump = false

    @ObservationIgnored private(set) var state = ScrollBottomState()
    @ObservationIgnored let places = ReadingPlaces()
    @ObservationIgnored let folds = ChatFolds()
    @ObservationIgnored var proxy: ScrollViewProxy?
    @ObservationIgnored private let pin = PinToEnd()
    @ObservationIgnored private var queued: ChatScrollMove?
    /// What a move still has to do once it has landed; a newer move cancels it.
    @ObservationIgnored private var settling: Task<Void, Never>?

    /// What `scrollTo` jumps to: the 1 pt marker after everything in the thread.
    static let endId = "chat-bottom"
    private static let glide = 0.32

    init() {
        folds.onOpen = { [weak self] in self?.foldOpened() }
    }

    /// For the shared modifiers, which read and write `ScrollBottomState`.
    var binding: Binding<ScrollBottomState> {
        Binding(get: { self.state }, set: { new in self.change { $0 = new } })
    }

    func send(_ event: ChatScrollEvent) {
        guard let move = change({ $0.move(for: event) }) else { return }
        queued = move
        // Only landing again by itself can loop. Anything else dropped for a streak would leave the chat following and off
        // its end, with no ↓ to get there.
        if event != .rested { pin.renew() }
        // Off the layout pass, and never in a loop of its own making (`PinToEnd`).
        pin.request { [weak self] in self?.run() }
    }

    @discardableResult
    private func change<T>(_ body: (inout ScrollBottomState) -> T) -> T {
        let result = body(&state)
        if following != state.following { following = state.following }
        if resting != state.resting { resting = state.resting }
        let jump = !state.following && !state.unfolding
        if showsJump != jump { showsJump = jump }
        return result
    }

    private func run() {
        guard let proxy, let move = queued else { return }
        queued = nil
        settling?.cancel()
        settling = nil
        switch move {
        case .end(let animated):
            guard state.resting else { change { $0.landing = false }; return }
            scrollToEnd(proxy, animated: animated)
            // Rows measured since can move the end: land again while the marker is off it, after the glide is over.
            settling = Task { [weak self] in
                for _ in 0..<3 {
                    try? await Task.sleep(for: .milliseconds(400))
                    guard !Task.isCancelled, let self, self.state.resting, self.state.offEnd else { break }
                    self.scrollToEnd(proxy, animated: false)
                }
                if !Task.isCancelled { self?.change { $0.landing = false } }
            }
        case .row(let id, let animated):
            change { $0.landing = false }
            guard state.jumping == id else { return }
            if animated { withAnimation { proxy.scrollTo(id, anchor: .center) } } else { proxy.scrollTo(id, anchor: .center) }
            settling = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(500))
                guard !Task.isCancelled else { return }
                self?.change { $0.jumping = nil }
            }
        case .keep(let id, let anchor):
            change { $0.landing = false }
            guard !state.following else { return }
            proxy.scrollTo(id, anchor: UnitPoint(x: 0.5, y: anchor))
        }
    }

    private func scrollToEnd(_ proxy: ScrollViewProxy, animated: Bool) {
        if animated, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            withAnimation(.easeOut(duration: Self.glide)) { proxy.scrollTo(Self.endId, anchor: .bottom) }
        } else {
            proxy.scrollTo(Self.endId, anchor: .bottom)
        }
    }

    private func foldOpened() {
        change { $0.unfolded() }
        guard state.unfolding else { return }
        Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(600))
            self?.change { $0.foldSettled() }
        }
    }
}

@MainActor
extension View {
    /// On each row: reports the one on the reading line (`ReadingPlace`). `gap` is the space between rows, which counts as
    /// the row below it.
    func reportsReadingPlace(to places: ReadingPlaces, row: String, ts: Double, first: String?, gap: CGFloat) -> some View {
        onGeometryChange(for: RowSpot?.self) { geometry in
            let frame = geometry.frame(in: .named(ScrollBottomState.space))
            guard frame.minY - gap <= ReadingPlace.line, frame.maxY > ReadingPlace.line else { return nil }
            return RowSpot(top: frame.minY, height: frame.height)
        } action: { spot in
            guard let spot else { return }
            places.record(ReadingPlace(row: row, ts: ts, top: spot.top, height: spot.height, first: first))
        }
    }
}

private struct RowSpot: Equatable, Sendable {
    var top: CGFloat
    var height: CGFloat
}

extension ChatItem {
    /// The row a reading place is in now. A run of tool calls or reports is named after its first message, so earlier ones
    /// joining it above rename it: then it is the last row that starts no later.
    static func row(at place: ReadingPlace, in items: [ChatItem]) -> String? {
        if items.contains(where: { $0.id == place.row }) { return place.row }
        return items.last { $0.ts <= place.ts }?.id
    }

    static func lastWork(_ items: [ChatItem]) -> String? {
        items.last { if case .work = $0 { return true } else { return false } }?.id
    }

    /// The work block the agent is in, which is drawn open: the newest one of the turn that is running. One above your
    /// newest message (or a report, a reminder) belongs to a turn that is over, and so does `finished`, the newest block
    /// when the agent last stopped: without them a send sprang the last turn's block open until the first new tool call.
    /// A message still waiting for its echo ends nothing: the agent may not have read it yet. `finished` counts only once
    /// something follows the block: a turn's first tool call can arrive before the status says it is working, and that
    /// block would then stay shut for as long as it runs.
    static func openWork(_ items: [ChatItem], working: Bool, finished: String? = nil) -> String? {
        guard working else { return nil }
        for item in items.reversed() {
            switch item {
            case .work(let block): return block.id == finished && items.last?.id != block.id ? nil : block.id
            case .text(let m) where m.role == .user && !m.isLocal: return nil
            case .chip: return nil
            // Another agent's message starts a turn, as yours does; one this agent sent is part of its turn.
            case .relays(_, let entries) where entries.contains(where: { if case .received = $0 { return true } else { return false } }): return nil
            default: continue
            }
        }
        return nil
    }
}

extension ChatMessage {
    /// Yours, shown before the server has it (`AppStore.send`).
    var isLocal: Bool { id.hasPrefix("local-") }
}

/// What a "Show in chat" does next. It is asked for before the chat is on screen, or its message is loaded, so it waits
/// in `AppStore.chatFocus` until it can be done, once.
enum ChatFocusStep: Equatable {
    /// The chat has not been read yet.
    case wait
    /// Its message is further back than the loaded pages.
    case loadOlder
    /// Scroll to it (or to the nearest message, when it is not in the transcript).
    case show
    /// Too far back.
    case giveUp

    /// Older pages one request loads at most.
    static let maxPages = 20

    static func next(_ focus: ChatFocus, in messages: [ChatMessage], loaded: Bool, hasOlder: Bool, pages: Int) -> ChatFocusStep {
        guard let oldest = messages.first(where: { !$0.isLocal }) else { return .wait }
        if let id = focus.messageId, messages.contains(where: { $0.id == id }) { return .show }
        guard loaded else { return .wait }
        guard hasOlder, focus.at < oldest.ts else { return .show }
        return pages < maxPages ? .loadOlder : .giveUp
    }
}

/// The ↓ button's count.
enum ChatUnread {
    /// What to remember when the reader leaves the end. Not a message still waiting for its echo: its id goes with it.
    static func mark(_ messages: [ChatMessage]) -> String? { messages.last { !$0.isLocal }?.id }

    /// The agent's messages after `mark`: those with something to read, not each tool call.
    static func count(_ messages: [ChatMessage], after mark: String?) -> Int {
        guard let mark, let i = messages.lastIndex(where: { $0.id == mark }) else { return 0 }
        return messages[(i + 1)...].filter {
            ($0.role == .assistant || $0.role == .unknown)
                && ($0.decision != nil || !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }.count
    }
}
