import XCTest
@testable import Shephrd

final class SentAttachmentsTests: XCTestCase {
    func testUploadPathsLeaveTheWordsAndBecomeAttachments() {
        let text = "see these\n\n/root/.shephrd/uploads/w1/727f10ef17df8c6c.png\n~/.shephrd/uploads/w1/0123456789abcdef.pdf\n/srv/d/uploads/w1/fedcba9876543210.txt"
        let s = SentAttachments.split(text)
        XCTAssertEqual(s.text, "see these")
        XCTAssertEqual(s.items.map(\.path), ["/root/.shephrd/uploads/w1/727f10ef17df8c6c.png", "~/.shephrd/uploads/w1/0123456789abcdef.pdf",
                                             "/srv/d/uploads/w1/fedcba9876543210.txt"])
        XCTAssertEqual(s.items.map(\.isImage), [true, false, false])
        XCTAssertEqual(s.items.map(\.title), ["Image", "PDF document", "Text file"])
    }

    func testOnlyPathsAloneAndRepeatsOnce() {
        let p = "/root/.shephrd/uploads/w1/727f10ef17df8c6c.png"
        XCTAssertEqual(SentAttachments.split("\(p)").text, "")
        XCTAssertEqual(SentAttachments.split("\(p)\n\(p)").items.count, 1)
        XCTAssertEqual(SentAttachments.split("look at \(p), then reply").text, "look at , then reply")
    }

    func testOtherPathsAndUrlsStay() {
        for t in ["no files /uploads/ here", "/Users/me/Desktop/shot.png", "/root/.shephrd/uploads/w1/notahexid.png",
                  "https://example.com/uploads/w1/727f10ef17df8c6c.png", "/root/uploads/w1/727f10ef17df8c6c.png.bak"] {
            let s = SentAttachments.split(t)
            XCTAssertEqual(s.text, t, t)
            XCTAssertTrue(s.items.isEmpty, t)
        }
    }

    func testImageMediaIsTheServerRoute() {
        let a = SentAttachments.split("~/.shephrd/uploads/w1/727f10ef17df8c6c.png").items[0]
        XCTAssertEqual(a.media.kind, .image)
        XCTAssertEqual(a.media.attention?.url.hasPrefix("/api/media?path="), true)
    }
}
