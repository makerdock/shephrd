import XCTest
@testable import Shephrd

/// A GitHub comment made safe to draw (`PRMarkdown`): HTML comments gone, `<details>` a collapsible block, a table a
/// table, and only an allowlist of tags, link schemes and images.
final class PRMarkdownTests: XCTestCase {
    private func texts(_ blocks: [PRMdBlock]) -> String {
        blocks.map { b -> String in
            switch b {
            case .heading(_, let s), .paragraph(let s), .code(let s): return s
            case .list(let items): return items.map(\.text).joined(separator: "\n")
            case .quote(let inner): return texts(inner)
            case .table(let h, let rows): return (h + rows.flatMap { $0 }).joined(separator: "|")
            case .details(let s, let body): return s + "\n" + texts(body)
            case .image(let alt, let url): return alt + url.absoluteString
            case .rule: return "---"
            }
        }.joined(separator: "\n")
    }

    func testTheHiddenJsonCommentIsDropped() {
        let b = PRMarkdown.parse("<!-- {\"commit_sha\":\"abc\"} -->\nHello\n<!-- unclosed")
        XCTAssertEqual(b, [.paragraph("Hello")])
        XCTAssertFalse(texts(PRMarkdown.parse(PRViewerFixtures.worstCase().body)).contains("commit_sha"))
    }

    func testCodexCommentFixtureHasNoMarkupLeft() {
        let all = texts(PRMarkdown.parse(PRViewerFixtures.codexComment))
        for bad in ["<details", "<summary", "<relative-time", "<br", "<!--", "commit_sha", "|---"] {
            XCTAssertFalse(all.contains(bad), "\(bad) leaked: \(all)")
        }
        XCTAssertTrue(all.contains("About Codex in GitHub"))
    }

    func testDetailsBecomeACollapsibleBlockAndNest() {
        let b = PRMarkdown.parse("<details><summary>Outer</summary>\ntext\n<details><summary>Inner</summary>deep</details>\n</details>")
        guard case .details(let s, let body) = b.first else { return XCTFail("no details: \(b)") }
        XCTAssertEqual(s, "Outer")
        XCTAssertEqual(body.count, 2)
        guard case .details(let s2, let inner) = body[1] else { return XCTFail("no nested details: \(body)") }
        XCTAssertEqual(s2, "Inner")
        XCTAssertEqual(inner, [.paragraph("deep")])
    }

    func testDetailsWithoutSummaryAndUnclosedDetails() {
        guard case .details(let s, _) = PRMarkdown.parse("<details>body").first else { return XCTFail() }
        XCTAssertEqual(s, "Details")
        XCTAssertEqual(PRMarkdown.parse("a</details>b"), [.paragraph("a"), .paragraph("b")], "a stray closing tag goes, its text stays")
    }

    func testNestingIsCapped() {
        let deep = String(repeating: "<details><summary>x</summary>", count: 30) + "end" + String(repeating: "</details>", count: 30)
        func depth(_ blocks: [PRMdBlock]) -> Int {
            for b in blocks { if case .details(_, let inner) = b { return 1 + depth(inner) } }
            return 0
        }
        XCTAssertLessThanOrEqual(depth(PRMarkdown.parse(deep)), PRMarkdown.maxDepth + 1)
    }

    func testTablesParseWithBreaksInCells() {
        let b = PRMarkdown.parse("| A | B |\n|---|:-:|\n| 1<br/>2 | `x\\|y` |\n| 3 |")
        guard case .table(let h, let rows) = b.first else { return XCTFail("no table: \(b)") }
        XCTAssertEqual(h, ["A", "B"])
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows[0][0], "1\n2")
        XCTAssertEqual(rows[1], ["3", ""], "a short row is padded")
    }

    func testPipesWithoutASeparatorAreText() {
        XCTAssertEqual(PRMarkdown.parse("a | b | c"), [.paragraph("a | b | c")])
    }

    func testScriptsStylesAndFramesGoWithTheirContent() {
        let b = PRMarkdown.parse("Hi <script>alert(1)</script> there <style>*{display:none}</style><iframe src=\"https://evil\"></iframe>\n<svg onload=x><circle/></svg>ok")
        let all = texts(b)
        XCTAssertFalse(all.contains("alert"))
        XCTAssertFalse(all.contains("display"))
        XCTAssertFalse(all.contains("evil"))
        XCTAssertTrue(all.contains("Hi") && all.contains("there") && all.contains("ok"))
    }

    func testUnknownTagsAreDroppedAndTheirTextKept() {
        XCTAssertEqual(PRMarkdown.parse("<blink onclick=\"x()\">hello</blink> <foo-bar>world</foo-bar>"), [.paragraph("hello world")])
    }

    func testLinksKeepOnlySafeSchemes() {
        let b = PRMarkdown.parse("[ok](https://example.com/a) [bad](javascript:alert(1)) [data](data:text/html;base64,AAA) [rel](/x) <a href=\"JaVaScRiPt:1\">h</a> <a href=\"https://a.b/c\">h2</a> <a href=\"mailto:a@b.c\">m</a> [file](file:///etc/passwd)")
        guard case .paragraph(let s) = b.first else { return XCTFail() }
        XCTAssertTrue(s.contains("[ok](https://example.com/a)"))
        XCTAssertTrue(s.contains("[h2](https://a.b/c)"))
        XCTAssertTrue(s.contains("(mailto:a@b.c)"))
        for bad in ["javascript", "data:", "file:", "(/x)", "JaVaScRiPt"] { XCTAssertFalse(s.lowercased().contains(bad.lowercased()), "\(bad) in \(s)") }
        XCTAssertTrue(s.contains("bad") && s.contains("rel"), "the text of a refused link stays")
    }

    func testAttributedTextNeverCarriesAnUnsafeLink() {
        for s in ["[x](javascript:alert(1))", "[x](data:text/html,hi)", "<javascript:alert(1)>", "[x](https://ok.example)"] {
            let a = PRMarkdown.attributed(PRMarkdown.inline(s))
            for run in a.runs { if let l = run.link { XCTAssertNotNil(PRMarkdown.safeLink(l.absoluteString), s) } }
        }
        let a = PRMarkdown.attributed("[x](javascript:alert(1))")
        XCTAssertTrue(a.runs.allSatisfy { $0.link == nil }, "even straight to the renderer")
    }

    func testImagesAreHttpsBlocksOnly() {
        XCTAssertEqual(PRMarkdown.parse("![badge](https://img.shields.io/x.svg)"), [.image(alt: "badge", url: URL(string: "https://img.shields.io/x.svg")!)])
        XCTAssertEqual(PRMarkdown.parse("<img src=\"https://a.b/c.png\" alt=\"shot\">"), [.image(alt: "shot", url: URL(string: "https://a.b/c.png")!)])
        for src in ["http://a.b/c.png", "data:image/png;base64,AAAA", "javascript:alert(1)", "file:///x.png", "//a.b/c.png"] {
            let b = PRMarkdown.parse("![alt](\(src))")
            XCTAssertFalse(b.contains { if case .image = $0 { return true }; return false }, src)
            XCTAssertFalse(texts(b).contains("javascript:"), src)
        }
        XCTAssertFalse(texts(PRMarkdown.parse("<img src=\"data:image/svg+xml,<svg onload=x>\" onerror=\"x()\">")).contains("onerror"))
    }

    func testRelativeTimeAndBreaksBecomeText() {
        XCTAssertEqual(PRMarkdown.parse("on <relative-time datetime=\"2026-12-16T10:00:00Z\">Dec 16</relative-time><br/>next"), [.paragraph("on Dec 16\nnext")])
        XCTAssertEqual(PRMarkdown.parse("<relative-time datetime=\"2026-12-16T10:00:00Z\"></relative-time>"), [.paragraph("2026-12-16T10:00:00Z")])
    }

    func testEntitiesDecodeAfterTheTagsAreGone() {
        XCTAssertEqual(PRMarkdown.parse("&lt;script&gt;alert(1)&lt;/script&gt; &amp; more"), [.paragraph("<script>alert(1)</script> & more")],
                       "escaped markup is text, it is never read as a tag")
    }

    func testBlocksHeadingsListsQuotesCode() {
        let b = PRMarkdown.parse("## Title\n\n- a\n- [x] b\n  - nested\n1. one\n\n> quoted\n> more\n\n```swift\n<script>x</script>\n```\n\n---")
        XCTAssertEqual(b[0], .heading(2, "Title"))
        guard case .list(let items) = b[1] else { return XCTFail() }
        XCTAssertEqual(items.map(\.text), ["a", "b", "nested", "one"])
        XCTAssertEqual(items.map(\.marker), ["•", "☑", "•", "1."])
        XCTAssertEqual(items[2].level, 1)
        XCTAssertEqual(b[2], .quote([.paragraph("quoted\nmore")]))
        XCTAssertEqual(b[3], .code("<script>x</script>"), "a code fence is literal")
        XCTAssertEqual(b[4], .rule)
    }

    func testWorstCaseIsBoundedAndStillParses() {
        let huge = String(repeating: "word ", count: 500_000)
        let b = PRMarkdown.parse(huge)
        XCTAssertLessThanOrEqual(texts(b).count, PRMarkdown.maxChars)
        XCTAssertFalse(PRMarkdown.parse(String(repeating: "|a|b|\n|-|-|\n", count: 1)).isEmpty)
        let rows = "| a |\n|---|\n" + String(repeating: "| x |\n", count: 1000)
        guard case .table(_, let r) = PRMarkdown.parse(rows).first else { return XCTFail() }
        XCTAssertEqual(r.count, PRMarkdown.maxTableRows)
        XCTAssertFalse(PRMarkdown.parse(PRViewerFixtures.codexComment).isEmpty)
        XCTAssertEqual(PRMarkdown.parse(""), [])
        XCTAssertEqual(PRMarkdown.parse("<!-- only a comment -->"), [])
    }
}
