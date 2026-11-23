import Foundation
import XCTest
@testable import Shephrd

final class ChatRefsTests: XCTestCase {
    /// The fleet the tests resolve against: one Session `wH:tCC` named "Watcher Guru hourly feed source", and PRs
    /// #123, #2532 and #2508 known.
    let context = ChatRefContext(
        isSession: { $0 == "wH:tCC" },
        sessionNames: ["Watcher Guru hourly feed source", "Feed"],
        isPR: { n, explicit in [123, 2532, 2508].contains(n) || (explicit && n == 32) },
        isArtifact: { $0 == "art-1a2b3c4d" }
    )

    /// Parses like `MarkdownText` does (inline markdown), then finds references outside code and links.
    func refs(_ markdown: String) -> [(ChatRef, String)] {
        let opts = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        let attr = (try? AttributedString(markdown: markdown, options: opts)) ?? AttributedString(markdown)
        let plain = String(attr.characters)
        let skip = ChatRefs.codeRanges(in: attr) + ChatRefs.linkRanges(in: attr)
        return ChatRefs.find(in: plain, skipping: skip, context: context).map { ($0.ref, (plain as NSString).substring(with: $0.range)) }
    }

    func assertRefs(_ markdown: String, _ expected: [(ChatRef, String)], file: StaticString = #filePath, line: UInt = #line) {
        let got = refs(markdown)
        XCTAssertEqual(got.map(\.0), expected.map(\.0), "refs in \(markdown)", file: file, line: line)
        XCTAssertEqual(got.map(\.1), expected.map(\.1), "ranges in \(markdown)", file: file, line: line)
    }

    // MARK: Plan artifacts

    func testArtifactIdBecomesAChip() {
        assertRefs("Here's the plan: art-1a2b3c4d.", [(.artifact(id: "art-1a2b3c4d"), "art-1a2b3c4d")])
        assertRefs("the plan (art-1a2b3c4d) is ready", [(.artifact(id: "art-1a2b3c4d"), "(art-1a2b3c4d)")])
    }

    func testUnknownOrMalformedArtifactIdsStayText() {
        assertRefs("art-deadbeef is not ours", [])
        assertRefs("part-1a2b3c4d and art-1a2b3c4d9", [])
        assertRefs("`art-1a2b3c4d` in code", [])
    }

    // MARK: Sessions

    func testUnbracketedSessionId() {
        assertRefs("Sent it to wH:tCC just now", [(.session(id: "wH:tCC"), "wH:tCC")])
    }

    func testParenthesisedSessionIdAbsorbsBrackets() {
        assertRefs("the Watcher Guru session (wH:tCC):", [(.session(id: "wH:tCC"), "(wH:tCC)")])
    }

    func testSquareBracketedSessionId() {
        assertRefs("see [wH:tCC] for details", [(.session(id: "wH:tCC"), "[wH:tCC]")])
    }

    func testMismatchedBracketsStayOutside() {
        assertRefs("(wH:tCC]", [(.session(id: "wH:tCC"), "wH:tCC")])
    }

    func testUnknownSessionIdStaysText() {
        assertRefs("pane wZ:p9 is gone", [])
    }

    func testSessionIdInsideAPathIsNotAChip() {
        assertRefs("~/x/wH:tCC/y", [])
    }

    func testBracketedSessionName() {
        assertRefs("I sent those changes to the Watcher Guru session (Watcher Guru hourly feed source):",
                   [(.sessionName("Watcher Guru hourly feed source"), "(Watcher Guru hourly feed source)")])
    }

    func testUnbracketedMultiWordSessionName() {
        assertRefs("Watcher Guru hourly feed source finished", [(.sessionName("Watcher Guru hourly feed source"), "Watcher Guru hourly feed source")])
    }

    func testOneWordNameOnlyWhenBracketed() {
        assertRefs("The feed is slow", [])
        assertRefs("Restarted (Feed).", [(.sessionName("Feed"), "(Feed)")])
    }

    func testSessionInBoldAndLists() {
        assertRefs("- **Sent to (wH:tCC)** and done", [(.session(id: "wH:tCC"), "(wH:tCC)")])
    }

    func testSessionIdInCodeSpanStaysCode() {
        assertRefs("run `herdr focus wH:tCC` to see it", [])
    }

    // MARK: PRs

    func testBareHashtag() {
        assertRefs("Opened #123 for review", [(.pr(number: 123, explicit: false), "#123")])
    }

    func testPRPrefixIsPartOfTheChip() {
        assertRefs("See PR #2532.", [(.pr(number: 2532, explicit: true), "PR #2532")])
        assertRefs("pr#123 merged", [(.pr(number: 123, explicit: true), "pr#123")])
        assertRefs("pull request #123", [(.pr(number: 123, explicit: true), "pull request #123")])
    }

    func testThousandsSeparator() {
        assertRefs("PR #2,508 landed", [(.pr(number: 2508, explicit: true), "PR #2,508")])
        assertRefs("#2,508, then #123", [(.pr(number: 2508, explicit: false), "#2,508"), (.pr(number: 123, explicit: false), "#123")])
    }

    func testExplicitPRResolvesFromRepoContext() {
        assertRefs("PR #32 is up", [(.pr(number: 32, explicit: true), "PR #32")])
        // The same number without "PR" is not known, so it stays text.
        assertRefs("step #32", [])
    }

    func testParenthesisedPRAbsorbsBrackets() {
        assertRefs("merged it (PR #123).", [(.pr(number: 123, explicit: true), "(PR #123)")])
        assertRefs("merged it (#2532)", [(.pr(number: 2532, explicit: false), "(#2532)")])
    }

    func testUnknownNumberStaysText() {
        assertRefs("issue #999 is unrelated", [])
    }

    func testHexColorsAreNotPRs() {
        assertRefs("color #fff and #12ab3c", [])
        assertRefs("background #123abc", [])
        assertRefs("black is #000000", [])
    }

    func testMarkdownHeadingIsNotAPR() {
        assertRefs("# heading", [])
        assertRefs("## 123 things", [])
        assertRefs("##123", [])
    }

    func testIssueHashInCodeSpanStaysCode() {
        assertRefs("run `gh pr view #123` or `issue #2532`", [])
    }

    func testAnchorsAndEntitiesAreNotPRs() {
        assertRefs("https://example.com/docs/#123 and &#123;", [])
    }

    func testMarkdownLinksAreLeftAlone() {
        assertRefs("[#123](https://github.com/a/b/pull/123)", [])
    }

    // MARK: Mixed

    func testSessionAndPRInOneMessage() {
        assertRefs("I sent those changes to the Watcher Guru session (wH:tCC): it opened PR #2532.",
                   [(.session(id: "wH:tCC"), "(wH:tCC)"), (.pr(number: 2532, explicit: true), "PR #2532")])
    }

    func testFormattedNumber() {
        XCTAssertEqual(ChatRefs.formatted(2508), "2,508")
        XCTAssertEqual(ChatRefs.formatted(32), "32")
    }
}
