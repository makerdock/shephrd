import XCTest
@testable import Shephrd

/// Take over (Models/Takeover.swift, AnsiLine.swift, TerminalKeys.swift, Store/TakeoverSession.swift): the wire, what a row
/// can draw, the bytes a key press sends, and the writer rules. No server: a fake transport.
@MainActor
final class TakeoverTests: XCTestCase {
    final class Fake: TakeoverTransport, @unchecked Sendable {
        var claimResult: Result<TakeoverClaim, Error> = .success(TakeoverClaim(lease: "L1", writer: TakeoverWriter(holder: "me", since: 1)))
        var inputs: [Data] = []
        var releases: [String] = []
        var inputError: Error?
        var events: [TakeoverEvent] = []

        func stream(paneId: String, clientId: String) -> AsyncThrowingStream<TakeoverEvent, Error> {
            let events = self.events
            return AsyncThrowingStream { c in for e in events { c.yield(e) } }
        }
        func claim(paneId: String, clientId: String, force: Bool) async throws -> TakeoverClaim { try claimResult.get() }
        func input(paneId: String, lease: String, data: Data) async throws { if let inputError { throw inputError }; inputs.append(data) }
        func release(paneId: String, lease: String) async throws { releases.append(lease) }
    }

    private func session(_ fake: Fake = Fake()) -> TakeoverSession { TakeoverSession(paneId: "p1", transport: fake, clientId: "me") }

    // MARK: wire

    func testEventsDecodeFromTheServersJSON() throws {
        func event(_ json: String) throws -> TakeoverEvent { try JSONDecoder().decode(TakeoverEvent.self, from: Data(json.utf8)) }
        XCTAssertEqual(try event(#"{"type":"hello","paneId":"p1","runner":"cloud","writer":{"holder":null,"since":null}}"#), .hello(runner: "cloud", writer: TakeoverWriter(holder: nil, since: nil)))
        XCTAssertEqual(try event(#"{"type":"screen","seq":3,"cols":10,"rows":2,"cursor":{"x":1,"y":0,"visible":true},"lines":["a","b"]}"#),
                       .screen(seq: 3, cols: 10, rows: 2, cursor: TakeoverCursor(x: 1, y: 0, visible: true), lines: ["a", "b"]))
        XCTAssertEqual(try event(#"{"type":"writer","writer":{"holder":"A","since":5},"reason":"forced"}"#), .writer(TakeoverWriter(holder: "A", since: 5), reason: "forced"))
        XCTAssertEqual(try event(#"{"type":"closed","reason":"box paused"}"#), .closed(reason: "box paused"))
        XCTAssertThrowsError(try event(#"{"type":"nope"}"#))
    }

    // MARK: what a row can draw

    func testRowsKeepTextAndStyleAndNothingElse() {
        let runs = AnsiLine.runs("\u{1B}[1;31mred\u{1B}[0m ok\u{1B}]0;title\u{7}\u{1B}[2J\u{1B}[10;10Hx\u{7}\u{8}y\u{1B}[3")
        XCTAssertEqual(runs.map(\.text), ["red", " ok", "xy"].prefix(3).map { $0 })
        XCTAssertEqual(runs[0].style.fg, .indexed(1))
        XCTAssertTrue(runs[0].style.bold)
        XCTAssertEqual(runs[1].style, AnsiStyle())
    }

    func testColoursAre16_256AndTrueColour() {
        let r = AnsiLine.runs("\u{1B}[38;5;209ma\u{1B}[48;2;1;2;3mb\u{1B}[91mc\u{1B}[39;49md")
        XCTAssertEqual(r[0].style.fg, .indexed(209))
        XCTAssertEqual(r[1].style.bg, .rgb(1, 2, 3))
        XCTAssertEqual(r[2].style.fg, .indexed(9))
        XCTAssertNil(r[3].style.fg)
        XCTAssertNil(r[3].style.bg)
    }

    func testTheCursorIsAReversedCellEvenPastTheEnd() {
        let r = AnsiLine.withCursor(AnsiLine.runs("abc"), at: 1)
        XCTAssertEqual(r.map(\.text), ["a", "b", "c"])
        XCTAssertTrue(r[1].style.reverse)
        let past = AnsiLine.withCursor(AnsiLine.runs("ab"), at: 4)
        XCTAssertEqual(past.map(\.text).joined(), "ab   ")
        XCTAssertTrue(past.last!.style.reverse)
        XCTAssertEqual(AnsiLine.withCursor([], at: 0).map(\.text), [" "])
    }

    // MARK: keys

    private func press(_ code: UInt16, _ chars: String = "", _ plain: String? = nil, shift: Bool = false, control: Bool = false, option: Bool = false, command: Bool = false) -> [UInt8]? {
        TerminalKeys.bytes(for: .init(keyCode: code, characters: chars, charactersIgnoringModifiers: plain ?? chars, shift: shift, control: control, option: option, command: command))
    }

    func testKeysAreTheBytesATerminalSends() {
        XCTAssertEqual(press(36, "\r"), [0x0D])
        XCTAssertEqual(press(53), [0x1B])
        XCTAssertEqual(press(48, "\t"), [0x09])
        XCTAssertEqual(press(48, "\t", shift: true), Array("\u{1B}[Z".utf8))
        XCTAssertEqual(press(51), [0x7F])
        XCTAssertEqual(press(126), Array("\u{1B}[A".utf8))
        XCTAssertEqual(press(125), Array("\u{1B}[B".utf8))
        XCTAssertEqual(press(124), Array("\u{1B}[C".utf8))
        XCTAssertEqual(press(123), Array("\u{1B}[D".utf8))
        XCTAssertEqual(press(123, option: true), Array("\u{1B}[1;3D".utf8))
        XCTAssertEqual(press(117), Array("\u{1B}[3~".utf8))
        XCTAssertEqual(press(8, "\u{3}", "c", control: true), [0x03])
        XCTAssertEqual(press(2, "\u{4}", "d", control: true), [0x04])
        XCTAssertEqual(press(49, " ", " ", control: true), [0x00])
        XCTAssertEqual(press(11, "∫", "b", option: true), [0x1B, 0x62])
        XCTAssertEqual(press(36, "\r", option: true), [0x1B, 0x0D])
        XCTAssertEqual(press(0, "é", "é"), Array("é".utf8))
        XCTAssertEqual(press(0, "日", "日"), Array("日".utf8))
    }

    func testShortcutsAndFunctionKeysAreNotForTheTerminal() {
        XCTAssertNil(press(8, "c", "c", command: true))
        XCTAssertNil(press(122, "\u{F704}"))
    }

    func testAPasteIsBracketedAndCannotForgeItsOwnEnd() {
        let b = TerminalKeys.paste("a\nb\r\nc\u{1B}[201~d")
        XCTAssertEqual(String(decoding: b, as: UTF8.self), "\u{1B}[200~a\rb\rc[201~d\u{1B}[201~")
    }

    // MARK: writer rules

    func testTakingControlNeedsTheLeaseAndTypingIsOrderedBytes() async {
        let fake = Fake()
        let s = session(fake)
        s.send([0x61])
        XCTAssertTrue(fake.inputs.isEmpty, "not in control: nothing is sent")
        await s.take()
        s.apply(.writer(TakeoverWriter(holder: "me", since: 1), reason: "taken"))
        XCTAssertTrue(s.controlling)
        s.send([0x1B, 0x5B, 0x41])
        s.send([0xFF, 0x00])
        for _ in 0..<50 where fake.inputs.reduce(0, { $0 + $1.count }) < 5 { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(fake.inputs.reduce(Data(), +), Data([0x1B, 0x5B, 0x41, 0xFF, 0x00]))
    }

    func testAHeldLeaseIsRefusedAndForceTakesIt() async {
        let fake = Fake()
        fake.claimResult = .failure(APIClient.APIError.http(status: 409, body: #"{"error":"another window is in control of this terminal"}"#))
        let s = session(fake)
        s.apply(.writer(TakeoverWriter(holder: "other", since: 1), reason: "taken"))
        await s.take()
        XCTAssertFalse(s.controlling)
        XCTAssertTrue(s.heldElsewhere)
        XCTAssertEqual(s.notice, "Another window is in control.")
        fake.claimResult = .success(TakeoverClaim(lease: "L2", writer: TakeoverWriter(holder: "me", since: 2)))
        await s.take(force: true)
        XCTAssertTrue(s.controlling)
    }

    func testLosingControlStopsTypingAndSaysSo() async {
        let fake = Fake()
        let s = session(fake)
        await s.take()
        XCTAssertTrue(s.controlling)
        s.apply(.writer(TakeoverWriter(holder: "other", since: 9), reason: "forced"))
        XCTAssertFalse(s.controlling)
        XCTAssertEqual(s.notice, "Another window took control.")
        s.send([0x61])
        XCTAssertTrue(fake.inputs.isEmpty)
    }

    func testAnInputThePersonRefusesEndsControl() async {
        let fake = Fake()
        fake.inputError = APIClient.APIError.http(status: 403, body: #"{"error":"you are not in control of this terminal"}"#)
        let s = session(fake)
        await s.take()
        s.send([0x61])
        for _ in 0..<50 where s.controlling { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertFalse(s.controlling)
        XCTAssertEqual(s.notice, "You are no longer in control.")
    }

    func testReleaseGivesTheLeaseBackAndKeepsWatching() async {
        let fake = Fake()
        let s = session(fake)
        await s.take()
        await s.release()
        XCTAssertFalse(s.controlling)
        XCTAssertEqual(fake.releases, ["L1"])
        XCTAssertEqual(s.phase, .connecting)
    }

    func testFramesReplaceTheScreenAndAClosedStreamEndsControl() async {
        let s = session()
        await s.take()
        s.apply(.screen(seq: 1, cols: 20, rows: 2, cursor: TakeoverCursor(x: 0, y: 1, visible: true), lines: ["\u{1B}[1mhi\u{1B}[0m", ""]))
        XCTAssertEqual(s.phase, .live)
        XCTAssertEqual([s.cols, s.rowCount], [20, 2])
        XCTAssertEqual(s.rows[0].map(\.text), ["hi"])
        s.apply(.closed(reason: "the box is paused"))
        XCTAssertEqual(s.phase, .closed("the box is paused"))
        XCTAssertFalse(s.controlling)
    }
}
