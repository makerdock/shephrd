import XCTest
@testable import Shephrd

/// The iPhone composer's send rules (`ComposerSend`, compiled into the iPhone app): clear on send, Return sends, and a
/// failed send's words come back without losing anything typed since.
final class ComposerSendTests: XCTestCase {
    // MARK: Clear on send

    func testSubmitTakesTheTypedText() {
        XCTAssertEqual(ComposerSend.take("Ship it"), "Ship it")
    }

    func testBlankFieldSendsNothing() {
        XCTAssertNil(ComposerSend.take(""))
        XCTAssertNil(ComposerSend.take("  \n "))
    }

    func testImagesAloneCanBeSent() {
        XCTAssertEqual(ComposerSend.take("", hasAttachments: true), "")
    }

    // MARK: Return

    func testReturnAtTheEndSends() {
        // The bug: Return typed a newline, so the message sat in the field with the keyboard up.
        XCTAssertTrue(ComposerSend.returnSends(old: "Ship it", new: "Ship it\n"))
    }

    func testNewlineMidTextStays() {
        XCTAssertFalse(ComposerSend.returnSends(old: "Ship it", new: "Ship\n it"))
    }

    func testPastedOrDictatedTextStays() {
        XCTAssertFalse(ComposerSend.returnSends(old: "Ship", new: "Ship it\n"))
        XCTAssertFalse(ComposerSend.returnSends(old: "", new: "one\ntwo\n"))
    }

    func testOtherEditsAreNotSends() {
        XCTAssertFalse(ComposerSend.returnSends(old: "Ship i", new: "Ship it"))
        XCTAssertFalse(ComposerSend.returnSends(old: "Ship it\n", new: "Ship it"))
    }

    // MARK: Restore on failure

    func testFailedSendRestoresTheWords() {
        XCTAssertEqual(ComposerSend.restored("Ship it", into: ""), "Ship it")
    }

    func testFailedSendKeepsWhatWasTypedSince() {
        XCTAssertEqual(ComposerSend.restored("Ship it", into: "and tag it"), "Ship it\nand tag it")
    }

    func testFailedSendIsNotRestoredTwice() {
        XCTAssertEqual(ComposerSend.restored("Ship it", into: "Ship it"), "Ship it")
    }

    func testSendThenFailRoundTrip() {
        // Submit clears the field; the failure puts the same words back.
        var draft = "Ship it"
        let sent = ComposerSend.take(draft)
        draft = ""
        XCTAssertEqual(draft, "")
        draft = ComposerSend.restored(sent!, into: draft)
        XCTAssertEqual(draft, "Ship it")
    }
}
