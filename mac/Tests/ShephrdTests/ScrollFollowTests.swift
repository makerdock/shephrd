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

    /// The wheel over a chat that fits moves nothing: asked again a moment later (`WheelScrollReporter`), it still follows.
    func testAWheelUpThatMovedNothingKeepsFollowing() {
        var s = atEnd()
        s.userScrolled(up: true)
        XCTAssertFalse(s.following)
        s.markerMoved()
        XCTAssertTrue(s.following)
        s.userScrolled(up: true)
        s.markerTop += 10
        s.markerMoved()
        XCTAssertFalse(s.following, "it did move")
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
        XCTAssertFalse(s.following, "not while the hand is still on it")
        s.phaseChanged(userScrolling: false)
        XCTAssertTrue(s.following)
    }

    /// The jitter: a hand scroll down toward the end over rows of mixed heights. The lazy stack builds rows as they come
    /// near, and each time moves the offset up (an extent change) or the marker. Following must not flip, and the size
    /// anchor (which moves the content) must stay off until the hand lifts and the reader is at the end.
    func testScrollingDownTowardTheEndNeverEngagesTheAnchorOrFlipsFollowing() {
        var s = atEnd()
        s.phaseChanged(userScrolling: true)
        s.scrolled(from: 15_000, to: 14_000)       // up, by hand: paused
        s.markerTop = 1_631
        s.markerMoved()
        XCTAssertFalse(s.following)
        var offset: CGFloat = 14_000
        var engaged = 0, flips = 0
        for step in 0..<40 {
            let wasFollowing = s.following
            // A hand step down 25pt; every third frame the lazy stack re-estimates: the offset goes back up, the extent moves.
            s.scrolled(from: offset, to: offset + 25)
            offset += 25
            if step % 3 == 0 {
                let re: CGFloat = step % 2 == 0 ? 120 : -90
                s.scrolled(from: offset, to: offset - 40, extentDelta: re)
                offset -= 40
            }
            s.markerTop = 1_631 - CGFloat(step + 1) * 25    // 1631 → 631: the end, within the last 40 steps
            s.markerMoved()
            if s.anchorsToEnd { engaged += 1 }
            if s.following != wasFollowing { flips += 1 }
        }
        s.markerTop = 640                            // at the end, hand still down
        s.markerMoved()
        XCTAssertEqual(engaged, 0, "the size anchor engaged mid-scroll")
        XCTAssertEqual(flips, 0, "following flipped mid-scroll")
        XCTAssertFalse(s.anchorsToEnd)
        s.phaseChanged(userScrolling: false)
        XCTAssertTrue(s.anchorsToEnd, "following resumes once the hand lifts at the end")
    }

    /// An offset move that comes with an extent change is the lazy stack's, even in the middle of a hand scroll.
    func testAnOffsetMoveWithAnExtentChangeIsNotAScrollUp() {
        var s = atEnd()
        s.phaseChanged(userScrolling: true)
        s.scrolled(from: 15_000, to: 14_700, extentDelta: 11_000)
        XCTAssertTrue(s.following)
    }

    /// On the phone a hand scroll has no second signal: a scroll up larger than the growth it coincides with still pauses.
    func testAScrollUpLargerThanTheGrowthPausesWhileStreaming() {
        var s = atEnd()
        s.phaseChanged(userScrolling: true)
        s.scrolled(from: 15_000, to: 14_940, extentDelta: 22)
        XCTAssertFalse(s.following)
    }

    /// A reply grew while a still finger held the chat at its end: lifting it lands on the new end.
    func testGrowthUnderAStillHandLandsOnRelease() {
        var s = atEnd()
        s.phaseChanged(userScrolling: true)
        s.markerTop = 931
        s.markerMoved()
        XCTAssertFalse(s.landsOnRelease, "not while the hand is on it")
        s.phaseChanged(userScrolling: false)
        XCTAssertTrue(s.landsOnRelease)
        s.markerTop = 680
        XCTAssertFalse(s.landsOnRelease, "about at the end: left where it is")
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
        // The chat's own jump to the end (a send from further up): the offset drops in a step of its own while the content
        // shrinks in another, and following must survive it (ChatScrollHangTests).
        var l = ScrollBottomState()
        l.landing = true
        XCTAssertFalse(l.jumped(from: 4_529, to: 836, extentDelta: -300), "landing is not a jump away")
        XCTAssertTrue(l.following)
        l.userScrolled(up: true)
        XCTAssertFalse(l.landing, "a hand ends the landing")
    }

    /// A hard flick down to the end bounces past it; the way back moves the offset up, and counted as scrolling up.
    func testTheWayBackFromABouncePastTheEndIsNotAScrollUp() {
        var s = atEnd()
        s.phaseChanged(userScrolling: true)
        s.scrolled(from: 15_040, to: 15_010, end: 15_000)
        s.scrolled(from: 15_010, to: 15_000, end: 15_000)
        XCTAssertTrue(s.following)
        s.scrolled(from: 15_005, to: 14_990, end: 15_000)
        XCTAssertFalse(s.following, "past the bounce it is a scroll up")
    }

    /// Opening a fold at the end: it grows downward, and the first points of its growth (or its animation) are still "at
    /// the end", which must not resume following.
    func testOpeningAFoldAtTheEndReadsFromItsHeader() {
        var s = atEnd()
        s.tracksIntent = true
        s.unfolded()
        XCTAssertFalse(s.following)
        s.markerMoved()
        XCTAssertFalse(s.following, "not resumed before it has its height")
        s.markerTop = 1_400
        s.markerMoved()
        s.foldSettled()
        XCTAssertFalse(s.following)
        s.markerTop = 631 // closed again
        s.markerMoved()
        XCTAssertTrue(s.following)
    }

    func testAFoldTooSmallToLeaveTheEndKeepsFollowing() {
        var s = atEnd()
        s.tracksIntent = true
        s.unfolded()
        s.foldSettled()
        XCTAssertTrue(s.following)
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

    /// A ↓ click right after a burst of pins was dropped with them: following, off the end, and no button.
    func testAStreakDoesNotSwallowAPinSomeoneAskedFor() {
        let pin = PinToEnd()
        var runs = 0
        func again() { pin.request { runs += 1; again() } }
        again()
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertEqual(runs, PinToEnd.maxStreak)
        pin.renew()
        pin.request { runs += 1 }
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertEqual(runs, PinToEnd.maxStreak + 1)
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
}
