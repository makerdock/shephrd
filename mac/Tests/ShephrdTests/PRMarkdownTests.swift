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
            case .linkedImage(let alt, let url, let href): return alt + url.absoluteString + href.absoluteString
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

    // MARK: Inline images and links

    private func firstTable(_ b: [PRMdBlock], file: StaticString = #filePath, line: UInt = #line) -> (header: [String], rows: [[String]])? {
        for x in b { if case .table(let h, let r) = x { return (h, r) } }
        XCTFail("no table in \(b)", file: file, line: line)
        return nil
    }

    func testVercelCommentRendersIconsAndLinksInsteadOfRawSyntax() {
        let b = PRMarkdown.parse(PRMarkdownFixtures.vercelComment)
        guard let t = firstTable(b) else { return }
        XCTAssertEqual(t.header, ["Project", "Deployment", "Actions", "Updated (UTC)"])
        XCTAssertEqual(t.rows.count, 1)
        let project = PRMarkdown.spans(t.rows[0][0])
        guard case .image(let icon) = project.first else { return XCTFail("no icon in \(project)") }
        XCTAssertEqual(icon.url.absoluteString, "https://vercel.com/api/rerun-web.png")
        XCTAssertEqual(icon.href?.absoluteString, "https://vercel.com/makerdock/rerun-web")
        XCTAssertEqual(icon.width, 14)
        XCTAssertEqual(icon.height, 14)
        XCTAssertEqual(PRMarkdown.plainText(project).trimmingCharacters(in: .whitespaces), "rerun-web", "no [image] and no raw brackets")

        let deployment = PRMarkdown.spans(t.rows[0][1])
        guard case .image(let status) = deployment.first else { return XCTFail("no status icon in \(deployment)") }
        XCTAssertEqual(status.alt, "Ready")
        XCTAssertTrue(status.altRepeated, "the link text after the icon already says Ready")
        let said = PRMarkdown.plainText(deployment)
        XCTAssertEqual(said.components(separatedBy: "Ready").count - 1, 1, "Ready once, not twice: \(said)")
        for bad in ["<a", "<img", "<picture"] { XCTAssertFalse(t.rows[0].joined().contains(bad), "\(bad) left in \(t.rows[0])") }
    }

    func testRequestReviewLinkIsALinkNotText() {
        let b = PRMarkdown.parse(PRMarkdownFixtures.vercelComment)
        guard case .paragraph(let s)? = b.last else { return XCTFail("last block: \(String(describing: b.last))") }
        XCTAssertEqual(s, "[Request Review](https://vercel.com/vercel-agent/request-review?owner=makerdock&repo=waykit&pr=2)")
        let links = PRMarkdown.attributed(s).runs.compactMap(\.link)
        XCTAssertEqual(links.count, 1)
        XCTAssertEqual(links.first?.absoluteString, "https://vercel.com/vercel-agent/request-review?owner=makerdock&repo=waykit&pr=2")
    }

    func testLinkedImageAloneIsABlockAndSizedOneIsInline() {
        XCTAssertEqual(PRMarkdown.parse("[![shot](https://a.b/i.png)](https://a.b/page)"),
                       [.linkedImage(alt: "shot", url: URL(string: "https://a.b/i.png")!, href: URL(string: "https://a.b/page")!)])
        let sized = PRMarkdown.parse("<a href=\"https://a.b/page\"><img src=\"https://a.b/i.png\" alt=\"badge\" width=\"80\" height=\"20\"></a>")
        guard case .paragraph(let s)? = sized.first else { return XCTFail("\(sized)") }
        let sp = PRMarkdown.spans(s)
        guard case .image(let im)? = sp.first else { return XCTFail("\(sp)") }
        XCTAssertEqual(im.width, 80)
        XCTAssertEqual(im.height, 20)
        XCTAssertEqual(im.href?.absoluteString, "https://a.b/page")
    }

    func testALinkedImageWithNoTextBesideItGetsItsAltAsALink() {
        let sp = PRMarkdown.spans(PRMarkdown.inline("<a href=\"https://a.b/page\"><img src=\"https://a.b/i.png\" alt=\"Build\" width=\"80\"></a>"))
        XCTAssertEqual(sp.count, 2)
        guard case .text(let t) = sp[1] else { return XCTFail("\(sp)") }
        XCTAssertTrue(t.contains("[Build](https://a.b/page)"), t)
        let beside = PRMarkdown.spans(PRMarkdown.inline("<a href=\"https://a.b/page\"><img src=\"https://a.b/i.png\" alt=\"Build\" width=\"80\"></a> see the run"))
        XCTAssertEqual(beside.count, 2, "text beside it: no extra link")
    }

    func testPictureKeepsTheImgAndDropsTheSources() {
        let b = PRMarkdown.parse(PRMarkdownFixtures.pictureBadge)
        guard case .paragraph(let s)? = b.first else { return XCTFail("\(b)") }
        let sp = PRMarkdown.spans(s)
        guard case .image(let im)? = sp.first else { return XCTFail("\(sp)") }
        XCTAssertEqual(im.url.absoluteString, "https://x.io/light.png")
        XCTAssertEqual(im.alt, "Build passing")
        XCTAssertFalse(s.contains("dark.png"))
        XCTAssertTrue(PRMarkdown.plainText(sp).contains("Reviewed by Bot"), "sub and a keep their text")
        XCTAssertFalse(s.contains("<"))
    }

    func testAnImageThatIsNotHttpsFallsBackToItsAltAsALink() {
        for src in ["http://a.b/i.png", "data:image/png;base64,AAA", "javascript:alert(1)", "file:///i.png"] {
            let s = PRMarkdown.inline("[![alt text](\(src))](https://a.b/page)")
            XCTAssertEqual(s, "[alt text](https://a.b/page)", src)
            XCTAssertFalse(PRMarkdown.spans(s).contains { if case .image = $0 { return true }; return false }, src)
        }
        XCTAssertEqual(PRMarkdown.inline("![alt text](http://a.b/i.png)"), "alt text")
    }

    func testUnsafeLinkAroundAnImageKeepsTheImageOnly() {
        let sp = PRMarkdown.spans(PRMarkdown.inline("[![alt](https://a.b/i.png)](javascript:alert(1))"))
        guard case .image(let im)? = sp.first else { return XCTFail("\(sp)") }
        XCTAssertNil(im.href)
        XCTAssertEqual(sp.count, 1)
    }

    func testParenthesesAndEntitiesInUrls() {
        XCTAssertEqual(PRMarkdown.inline("[w](https://en.wikipedia.org/wiki/Foo_(bar))"), "[w](https://en.wikipedia.org/wiki/Foo_%28bar%29)")
        XCTAssertEqual(PRMarkdown.inline("<a href=\"https://a.b/?x=1&amp;y=2\">q</a>"), "[q](https://a.b/?x=1&y=2)")
        let sp = PRMarkdown.spans(PRMarkdown.inline("![a](https://a.b/x_(1).png)"))
        guard case .image(let im)? = sp.first else { return XCTFail("\(sp)") }
        XCTAssertEqual(im.url.absoluteString, "https://a.b/x_%281%29.png")
    }

    func testBareUrlsBecomeLinksExceptInCode() {
        XCTAssertEqual(PRMarkdown.inline("see https://a.b/c, ok"), "see [https://a.b/c](https://a.b/c), ok")
        XCTAssertEqual(PRMarkdown.inline("(https://a.b/c)"), "([https://a.b/c](https://a.b/c))")
        XCTAssertEqual(PRMarkdown.inline("`https://a.b/c`"), "`https://a.b/c`")
        XCTAssertEqual(PRMarkdown.inline("<https://a.b/c>"), "[https://a.b/c](https://a.b/c)")
        XCTAssertEqual(PRMarkdown.inline("[t](https://a.b/c) xhttps://a.b"), "[t](https://a.b/c) xhttps://a.b", "not inside a link, not after a letter")
    }

    func testImageSizeFollowsTheLineUnlessTheAuthorSetOne() {
        let url = URL(string: "https://a.b/i.png")!
        let plain = PRMdImage(alt: "", url: url)
        XCTAssertEqual(PRMarkdown.imageSize(plain, natural: nil, line: 16), CGSize(width: 16, height: 16))
        XCTAssertEqual(PRMarkdown.imageSize(plain, natural: CGSize(width: 200, height: 20), line: 16).height, 16)
        XCTAssertEqual(PRMarkdown.imageSize(plain, natural: CGSize(width: 200, height: 20), line: 16).width, 160, accuracy: 0.01)
        let big = PRMdImage(alt: "", url: url, width: 4000, height: 4000)
        XCTAssertEqual(PRMarkdown.imageSize(big, natural: nil, line: 16).height, CGFloat(PRMarkdown.maxImageHeight))
        XCTAssertLessThanOrEqual(PRMarkdown.imageSize(big, natural: nil, line: 16).width, 320)
        let tiny = PRMdImage(alt: "", url: url, width: 1, height: 1)
        XCTAssertGreaterThanOrEqual(PRMarkdown.imageSize(tiny, natural: nil, line: 16).height, 10)
    }

    func testCodexSummaryFixtureKeepsItsDetailsAndLink() {
        let b = PRMarkdown.parse(PRMarkdownFixtures.codexSummary)
        XCTAssertEqual(b.first, .heading(3, "Codex Review: Didn't find any major issues. :tada:"))
        guard case .details(let summary, let body)? = b.dropFirst().first else { return XCTFail("\(b)") }
        XCTAssertEqual(summary, "ℹ️ About Codex in GitHub")
        XCTAssertTrue(texts(body).contains("[Your team has set up Codex to review pull requests in this repo](https://developers.openai.com/codex/integrations/github)"))
        XCTAssertFalse(texts(b).contains("<"))
    }

    // MARK: Worst cases

    func testWorstCaseHugeTableOfLinkedImages() {
        let cell = "<a href=\"https://a.b/x\"><img src=\"https://a.b/i.png\"></a>"
        var md = "| " + (0..<12).map { "H\($0)" }.joined(separator: " | ") + " |\n|" + String(repeating: "---|", count: 12) + "\n"
        md += String(repeating: "| " + Array(repeating: cell, count: 12).joined(separator: " | ") + " |\n", count: 400)
        guard let t = firstTable(PRMarkdown.parse(md)) else { return }
        XCTAssertEqual(t.rows.count, PRMarkdown.maxTableRows)
        XCTAssertEqual(t.rows[0].count, 12)
        XCTAssertFalse(t.rows[199][11].contains("<"))
    }

    func testWorstCaseLongUrlsAndTokens() {
        let url = "https://a.b/" + String(repeating: "x", count: 4000)
        let s = PRMarkdown.inline("[l](\(url)) ![i](\(url).png) \(url) " + String(repeating: "w", count: 6000))
        let sp = PRMarkdown.spans(s)
        XCTAssertTrue(sp.contains { if case .image = $0 { return true }; return false })
        XCTAssertFalse(PRMarkdown.plainText(sp).isEmpty)
    }

    func testWorstCaseNestedAndBrokenSyntaxTerminates() {
        let nested = String(repeating: "[", count: 200) + "![a](https://a.b/i.png)" + String(repeating: "](https://a.b)", count: 200)
        XCTAssertNoThrow(PRMarkdown.spans(PRMarkdown.inline(nested)))
        for broken in ["[", "](", "![", "![a](", "![a](https://a.b/i.png", "[a](<https://a.b", "<img", "<a href=\"https://a.b\">", "[![a](https://a.b/i.png)](", "``` ![a](https://a.b/i.png)", "`![a](https://a.b/i.png)"] {
            XCTAssertNoThrow(PRMarkdown.spans(PRMarkdown.inline(broken)), broken)
            XCTAssertFalse(PRMarkdown.plainText(PRMarkdown.spans(PRMarkdown.inline(broken))).contains("javascript"), broken)
        }
    }

    func testWorstCaseManyImagesAreCappedAndTheRestKeepTheirAlt() {
        let md = (0..<500).map { "![n\($0)](https://a.b/\($0).png)" }.joined(separator: " ")
        let sp = PRMarkdown.spans(PRMarkdown.inline(md))
        let images = sp.filter { if case .image = $0 { return true }; return false }.count
        XCTAssertEqual(images, PRMarkdown.maxInlineImages)
        XCTAssertTrue(PRMarkdown.plainText(sp).contains("n499"), "past the cap an image is its alt text")
    }

    func testMissingAndEmptyPieces() {
        XCTAssertEqual(PRMarkdown.inline("<img alt=\"only alt\">"), "only alt")
        XCTAssertEqual(PRMarkdown.inline("<img>"), "")
        XCTAssertEqual(PRMarkdown.inline("[](https://a.b/c)"), "[https://a.b/c](https://a.b/c)", "an empty label shows the address")
        XCTAssertEqual(PRMarkdown.inline("`[x](javascript:1)`"), "`[x](javascript:1)`", "code is literal")
        let jp = PRMarkdown.inline("日本語 [リンク](https://a.b/c) 🎉")
        XCTAssertEqual(jp, "日本語 [リンク](https://a.b/c) 🎉")
    }
}
