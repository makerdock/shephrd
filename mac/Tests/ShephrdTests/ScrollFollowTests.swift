import XCTest
@testable import Shephrd

/// A chat follows a streaming reply down only while you're following it (`ScrollBottomState`, ScrollBottom.swift):
/// your first scroll up pauses it, even a few points from the end; scrolling back to the end, ↓ or sending resumes it.
final class ScrollFollowTests: XCTestCase {
    /// A transcript scrolled to its end: the marker sits on the scroll view's bottom edge.
    private func atEnd() -> ScrollBottomState {
        var s = ScrollBottomState()
        s.height = 632
        s.markerTop = 631
        return s
    }

    /// The bug: 10pt up is still inside the old 24pt "at the bottom" band, so the next message pulled you back down.
    func testASmallScrollUpByHandPausesFollowing() {
        var s = atEnd()
        s.phaseChanged(userScrolling: true)
        s.scrolled(from: 15_000, to: 14_990)
        XCTAssertFalse(s.following)
        XCTAssertTrue(s.atBottom(), "still within the old 24pt band: position alone would have kept following")
    }

    func testStreamingGrowthWhilePausedDoesNotResume() {
        var s = atEnd()
        s.phaseChanged(userScrolling: true)
        s.scrolled(from: 15_000, to: 14_700)
        s.markerTop = 931
        s.markerMoved()
        s.phaseChanged(userScrolling: false)
        // The reply grows below: the marker moves further down, the offset doesn't change.
        for top in stride(from: CGFloat(931), through: 2_000, by: 22) {
            s.markerTop = top
            s.markerMoved()
        }
        XCTAssertFalse(s.following)
    }

    /// The lazy stack moves the offset on its own as it re-estimates rows: that's not you scrolling.
    func testOffsetChangesNobodyMadeDoNotPause() {
        var s = atEnd()
        s.scrolled(from: 15_000, to: 14_462)
        s.scrolled(from: 14_462, to: 14_438)
        XCTAssertTrue(s.following)
    }

    func testScrollingBackDownNearTheEndResumes() {
        var s = atEnd()
        s.phaseChanged(userScrolling: true)
        s.scrolled(from: 15_000, to: 14_500)
        s.markerTop = 1_131
        s.markerMoved()
        XCTAssertFalse(s.following)
        // Back down to 40pt above the end (within followSlack, 60pt).
        s.scrolled(from: 14_500, to: 14_960)
        s.markerTop = 672
        s.markerMoved()
        XCTAssertTrue(s.following)
    }

    func testScrollingDownButStoppingShortStaysPaused() {
        var s = atEnd()
        s.phaseChanged(userScrolling: true)
        s.scrolled(from: 15_000, to: 14_000)
        s.markerTop = 1_631
        s.markerMoved()
        s.scrolled(from: 14_000, to: 14_500)
        s.markerTop = 1_131
        s.markerMoved()
        s.phaseChanged(userScrolling: false)
        XCTAssertFalse(s.following)
    }

    /// A trackpad scroll that ends near the end: the phase going idle re-checks with the marker's latest position.
    func testScrollEndingNearTheEndResumesWhenThePhaseEnds() {
        var s = atEnd()
        s.userScrolled(up: true)
        s.markerTop = 1_200
        s.markerMoved()
        s.userScrolled(up: false)
        s.markerTop = 1_000
        s.markerMoved()
        XCTAssertFalse(s.following)
        s.markerTop = 680
        s.phaseChanged(userScrolling: false)
        XCTAssertTrue(s.following)
    }

    /// A Mac mouse wheel reports no scroll phase: its events count as by hand (`userScrolled`) and pause too.
    func testWheelUpPausesAndTheJumpButtonResumes() {
        var s = atEnd()
        s.userScrolled(up: true)
        XCTAssertFalse(s.following)
        s.follow()
        XCTAssertTrue(s.following)
    }

    /// "Show in chat" or a reply's quote jumps up to a message: the reply streaming in mustn't pull you back.
    func testJumpingUpToAMessageStopsFollowing() {
        var s = atEnd()
        s.stopFollowing()
        s.markerBuilt = false
        s.markerMoved()
        XCTAssertFalse(s.following)
    }

    /// The phone's keyboard scrolls the chat to its end when you focus the composer: right at the end, follow again.
    func testLandingRightAtTheEndResumes() {
        var s = atEnd()
        s.userScrolled(up: true)
        s.markerTop = 900
        s.markerMoved()
        XCTAssertFalse(s.following)
        s.markerTop = 631
        s.markerMoved()
        XCTAssertTrue(s.following)
    }

    /// Before iOS 18 / macOS 15 nothing reports scrolls by hand: following is the position, as before the fix.
    func testWithoutScrollReportsFollowingIsThePosition() {
        var s = atEnd()
        s.markerTop = 900
        s.markerMoved()
        XCTAssertFalse(s.following)
        s.markerTop = 680
        s.markerMoved()
        XCTAssertTrue(s.following)
    }

    // MARK: Pinning to the end (`pinsToEnd`): the blank chat until a scroll

    /// The bug: following, the content grew (a reply streaming in, its finished copy, a reload) and nothing scrolled, so
    /// the offset stayed where it was: the reply grew out of sight, or the offset ended up past the rows the lazy stack
    /// had built and the chat showed blank until a scroll by hand.
    func testFollowingPinsToTheEndWhenTheContentGrows() {
        var s = atEnd()
        // As measured on iOS 18: 4241 → 4708pt of content in a 515pt viewport while a reply streamed in.
        XCTAssertTrue(s.pinsToEnd(heightFrom: 4241 - 515, to: 4708 - 515))
        s.phaseChanged(userScrolling: false)
        XCTAssertTrue(s.pinsToEnd(heightFrom: 4708, to: 4600), "re-estimated rows shrinking the content pin it too")
    }

    func testScrolledUpToReadNothingPins() {
        var s = atEnd()
        s.phaseChanged(userScrolling: true)
        s.scrolled(from: 15_000, to: 14_700)
        s.markerTop = 931 // 300pt up: the end is below the edge
        s.markerMoved()
        s.phaseChanged(userScrolling: false)
        XCTAssertFalse(s.following)
        XCTAssertFalse(s.pinsToEnd(heightFrom: 15_000, to: 15_400), "what you scrolled up to read must not move")
    }

    func testMidScrollNothingPins() {
        var s = atEnd()
        s.phaseChanged(userScrolling: true)
        XCTAssertTrue(s.following)
        XCTAssertFalse(s.pinsToEnd(heightFrom: 15_000, to: 15_400), "a finger on the chat wins")
    }

    func testAnUnchangedHeightDoesNotPin() {
        XCTAssertFalse(atEnd().pinsToEnd(heightFrom: 15_000, to: 15_000.2))
    }

    /// #312: code scrolling the chat up (no hand on it) stops following, so no pin or bottom anchor pulls it back; the
    /// lazy stack re-estimating rows and the viewport growing do not.
    func testAJumpAwayStopsFollowingButReestimatesAndResizesDoNot() {
        var s = atEnd()
        XCTAssertTrue(s.jumped(from: 6_000, to: 0, extentDelta: 400), "scrolled to the top in code")
        XCTAssertFalse(s.following)
        XCTAssertFalse(s.pinsToEnd(heightFrom: 6_000, to: 6_400), "and growth no longer pins")

        var r = atEnd()
        XCTAssertFalse(r.jumped(from: 15_000, to: 14_462, extentDelta: 11_000), "rows re-estimated (measured: −538 while +11k)")
        XCTAssertTrue(r.following)

        var v = atEnd()
        XCTAssertFalse(v.jumped(from: 6_000, to: 5_700, extentDelta: -300), "the viewport grew 300pt")
        XCTAssertFalse(v.jumped(from: 6_000, to: 5_980, extentDelta: 0), "a nudge within the slack")
        XCTAssertTrue(v.following)

        var h = atEnd()
        h.userScrolling = true
        XCTAssertFalse(h.jumped(from: 6_000, to: 0, extentDelta: 0), "a hand scroll is userScrolled's to judge")
    }
}

@MainActor
final class PinToEndTests: XCTestCase {
    /// A pin that keeps asking for another (a self-made loop) is cut off, and runs off the calling pass.
    func testARunawayPinStopsAndNeverRunsInline() {
        let pin = PinToEnd()
        var runs = 0
        func again() { pin.request { runs += 1; again() } }
        again()
        XCTAssertEqual(runs, 0, "never inline")
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertEqual(runs, PinToEnd.maxStreak)
    }

    /// A pin queued before the reader scrolls away never runs, and the next request after it does.
    func testACancelledPinNeverRuns() {
        let pin = PinToEnd()
        var runs = 0
        pin.request { runs += 1 }
        pin.cancel()
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertEqual(runs, 0)
        pin.request { runs += 1 }
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertEqual(runs, 1)
    }

    // MARK: - Writes that change nothing, and the lazy/tail boundary

    /// `bottom` is one @State: `Binding.update` must not write (and so re-evaluate the transcript) when nothing changed.
    func testUpdateWritesOnlyWhenSomethingChanged() {
        var stored = atEnd()
        var writes = 0
        let binding = Binding(get: { stored }, set: { stored = $0; writes += 1 })
        binding.update { $0.markerTop = 631; $0.markerBuilt = true }
        XCTAssertEqual(writes, 0)
        binding.update { $0.markerTop = 700 }
        XCTAssertEqual(writes, 1)
        XCTAssertEqual(stored.markerTop, 700)
    }

    func testTailBoundaryStartsAtTailRows() {
        XCTAssertEqual(ChatTail.split(count: 100, previous: nil), 100 - ChatWindow.tailRows)
        XCTAssertEqual(ChatTail.split(count: 5, previous: nil), 0)
    }

    /// A new row does not move the boundary: the oldest tail row stays where it is until a whole page has gathered.
    func testBoundaryHoldsWhileTheTailGrowsByAPage() {
        var split = ChatTail.split(count: 100, previous: nil)
        let start = split
        for count in 101...(100 + ChatTail.page) {
            split = ChatTail.split(count: count, previous: split)
            XCTAssertEqual(split, start, "moved at \(count)")
        }
        // One more row than a page: it moves, back to the minimum tail.
        split = ChatTail.split(count: 101 + ChatTail.page, previous: split)
        XCTAssertEqual(split, 101 + ChatTail.page - ChatWindow.tailRows)
    }

    func testBoundaryNeverMovesWhilePaused() {
        let start = ChatTail.split(count: 100, previous: nil)
        let split = ChatTail.split(count: 160, previous: start, following: false)
        XCTAssertEqual(split, start)
    }

    func testTailNeverShorterThanTailRows() {
        // Items shrank (rows folded) so the old boundary leaves too few rows: back to the minimum tail.
        XCTAssertEqual(ChatTail.split(count: 50, previous: 45), 50 - ChatWindow.tailRows)
        XCTAssertEqual(ChatTail.split(count: 50, previous: 45, following: false), 50 - ChatWindow.tailRows)
    }
}
