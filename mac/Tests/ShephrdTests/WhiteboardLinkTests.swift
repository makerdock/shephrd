import XCTest
@testable import Shephrd

final class WhiteboardLinkTests: XCTestCase {
    private func link(_ repo: String?, _ n: Int?) -> String? { WhiteboardLink.board(repo: repo, number: n)?.absoluteString }

    func testPlainRepo() {
        XCTAssertEqual(link("makerdock/shephrd", 975), "https://app.whiteboard.build/makerdock/shephrd/pull/975")
    }

    func testDotsDashesUnderscoresAndCaseStay() {
        XCTAssertEqual(link("vercel/next.js", 1), "https://app.whiteboard.build/vercel/next.js/pull/1")
        XCTAssertEqual(link("my-org/my-repo_v2", 7), "https://app.whiteboard.build/my-org/my-repo_v2/pull/7")
        XCTAssertEqual(link("MakerDock/Totalis-Client", 12), "https://app.whiteboard.build/MakerDock/Totalis-Client/pull/12")
    }

    func testBigNumberAndLongNames() {
        XCTAssertEqual(link("a/b", 99999), "https://app.whiteboard.build/a/b/pull/99999")
        let long = String(repeating: "x", count: 100)
        XCTAssertEqual(link("\(long)/\(long)", 5), "https://app.whiteboard.build/\(long)/\(long)/pull/5")
    }

    func testMissingOrBadPartsGiveNil() {
        XCTAssertNil(link(nil, 1))
        XCTAssertNil(link("a/b", nil))
        XCTAssertNil(link("a/b", 0))
        XCTAssertNil(link("a/b", -3))
        XCTAssertNil(link("owner", 1))
        XCTAssertNil(link("a/b/c", 1))
        XCTAssertNil(link("/b", 1))
        XCTAssertNil(link("a/", 1))
        XCTAssertNil(link("../b", 1))
        XCTAssertNil(link("a/..", 1))
        XCTAssertNil(link("a b/c", 1))
        XCTAssertNil(link("a/b?x=1", 1))
        XCTAssertNil(link("a/b#frag", 1))
        XCTAssertNil(link("é/b", 1))
    }

    func testCloneSuffixAndTrailingDotAreNotPartOfTheName() {
        XCTAssertEqual(link("a/b.git", 3), "https://app.whiteboard.build/a/b/pull/3")
        XCTAssertEqual(link("a/b.GIT", 3), "https://app.whiteboard.build/a/b/pull/3")
        XCTAssertEqual(link("a/b.", 3), "https://app.whiteboard.build/a/b/pull/3")
        XCTAssertEqual(link("a/b.git.", 3), "https://app.whiteboard.build/a/b/pull/3")
        XCTAssertEqual(link("a/b.js.git", 3), "https://app.whiteboard.build/a/b.js/pull/3")
        XCTAssertEqual(link("a/gitter", 3), "https://app.whiteboard.build/a/gitter/pull/3")
        XCTAssertEqual(link("a/my.github", 3), "https://app.whiteboard.build/a/my.github/pull/3")
        XCTAssertNil(link("a/.git", 3))
        XCTAssertNil(link("a/..", 3))
        XCTAssertEqual(WhiteboardLink.board(prURL: "https://github.com/a/b.git/pull/3")?.absoluteString, "https://app.whiteboard.build/a/b/pull/3")
    }

    func testFromPRURL() {
        XCTAssertEqual(WhiteboardLink.board(prURL: "https://github.com/acme/app.io/pull/412/files")?.absoluteString,
                       "https://app.whiteboard.build/acme/app.io/pull/412")
        XCTAssertNil(WhiteboardLink.board(prURL: "https://example.com/acme/app/pull/1"))
        XCTAssertNil(WhiteboardLink.board(prURL: "not a url"))
    }

    func testRepoAndNumberWinOverURL() {
        XCTAssertEqual(WhiteboardLink.board(repo: "a/b", number: 2, prURL: "https://github.com/x/y/pull/9")?.absoluteString,
                       "https://app.whiteboard.build/a/b/pull/2")
        XCTAssertEqual(WhiteboardLink.board(repo: nil, number: nil, prURL: "https://github.com/x/y/pull/9")?.absoluteString,
                       "https://app.whiteboard.build/x/y/pull/9")
    }
}
