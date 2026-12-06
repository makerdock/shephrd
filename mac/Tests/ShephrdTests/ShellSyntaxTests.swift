import Foundation
import XCTest
@testable import Shephrd

final class ShellSyntaxTests: XCTestCase {
    /// The commands from the step list screenshot: `\|` inside double quotes, `;` and `|` at the top level.
    let screenshot = "git fetch -q origin && git ls-tree -r --name-only origin/main:server/src | head -80; git grep -n -i -E \"guard\\|bypass\\|permission\" origin/main -- server/src/http 2>/dev/null | head -40"

    func rows(_ s: String) -> [String] { ShellCommand.parse(s).rows.map { ($0.op.map { $0.text + " " } ?? "") + $0.tokens.map(\.text).joined() } }
    func kinds(_ s: String) -> [(ShellTokenKind, String)] {
        ShellCommand.parse(s).rows.flatMap(\.tokens).filter { $0.kind != .space }.map { ($0.kind, $0.text) }
    }
    func strip(_ s: String) -> String { s.filter { !$0.isWhitespace } }
    func assertLossless(_ s: String, file: StaticString = #filePath, line: UInt = #line) {
        let p = ShellCommand.parse(s)
        if p.isPlain { return }
        XCTAssertEqual(strip(p.flattened), strip(s), "characters kept, in order", file: file, line: line)
    }

    // MARK: Splitting

    func testScreenshotSplitsAtTopLevelOperators() {
        XCTAssertEqual(rows(screenshot), [
            "git fetch -q origin",
            "&& git ls-tree -r --name-only origin/main:server/src",
            "| head -80",
            "; git grep -n -i -E \"guard\\|bypass\\|permission\" origin/main -- server/src/http 2>/dev/null",
            "| head -40",
        ])
        assertLossless(screenshot)
    }

    func testOrAndNewlineAndTrailingOperator() {
        XCTAssertEqual(rows("a || b && c"), ["a", "|| b", "&& c"])
        XCTAssertEqual(rows("a\nb"), ["a", "b"])
        XCTAssertEqual(rows("a &&\n b"), ["a", "&& b"])
        XCTAssertEqual(rows("a;"), ["a", "; "])
        XCTAssertEqual(rows("a |& b"), ["a", "|& b"])
    }

    func testFirstRowIsNotAContinuation() {
        let r = ShellCommand.parse("a && b").rows
        XCTAssertFalse(r[0].continuation)
        XCTAssertTrue(r[1].continuation)
        XCTAssertEqual(r[1].op?.text, "&&")
    }

    func testNeverSplitsInsideQuotesSubstitutionsOrBackticks() {
        XCTAssertEqual(rows("echo 'a && b | c; d'").count, 1)
        XCTAssertEqual(rows("echo \"a && b | c; d\"").count, 1)
        XCTAssertEqual(rows("echo $(a && b | c; d) && e").count, 2)
        XCTAssertEqual(rows("echo `a | b; c` | d").count, 2)
        XCTAssertEqual(rows("echo ${a:-b|c}; x").count, 2)
        XCTAssertEqual(rows("(a && b) && c").count, 2)
        XCTAssertEqual(rows("find . -name x -exec rm {} \\; && y").count, 2)
        XCTAssertEqual(rows("echo a\\|b | c").count, 2)
    }

    func testNestedSubstitutionsWithQuotesAndParens() {
        let s = "echo \"$(echo \"$(date +%s) )\" | tr a b)\" && echo $(printf '%s)' $(echo x))"
        XCTAssertEqual(rows(s).count, 2)
        XCTAssertFalse(ShellCommand.parse(s).isPlain)
        assertLossless(s)
    }

    func testHeredocBodyIsOneStringAndDoesNotSplit() {
        let s = "cat <<'EOF' > /tmp/a.md\n# not a comment | not a pipe && no\nEOF\ngit add -A && git commit -m x"
        let p = ShellCommand.parse(s)
        XCTAssertFalse(p.isPlain)
        XCTAssertEqual(p.rows.count, 4)
        XCTAssertEqual(p.rows[1].tokens.map(\.kind), [.string])
        XCTAssertTrue(p.rows[1].tokens[0].text.hasSuffix("EOF"))
        XCTAssertEqual(p.rows[3].op?.text, "&&")
        assertLossless(s)
    }

    func testIndentedHeredocAndTwoHeredocs() {
        XCTAssertFalse(ShellCommand.parse("cat <<-EOF\n\tbody\n\tEOF").isPlain)
        XCTAssertFalse(ShellCommand.parse("cat <<A; cat <<B\na\nA\nb\nB").isPlain)
    }

    // MARK: Colours

    func testKindsOfTheScreenshot() {
        let k = kinds("git fetch -q origin && git grep -n -E \"a\\|b\" origin/main:p/x 2>/dev/null | head -4")
        XCTAssertEqual(k.first { $0.1 == "git" }?.0, .command)
        XCTAssertEqual(k.first { $0.1 == "fetch" }?.0, .subcommand)
        XCTAssertEqual(k.first { $0.1 == "-q" }?.0, .flag)
        XCTAssertEqual(k.first { $0.1 == "\"a\\|b\"" }?.0, .string)
        XCTAssertEqual(k.first { $0.1 == "origin/main:p/x" }?.0, .path)
        XCTAssertEqual(k.first { $0.1 == "2>" }?.0, .op)
        XCTAssertEqual(k.first { $0.1 == "/dev/null" }?.0, .op)
        XCTAssertEqual(k.first { $0.1 == "head" }?.0, .command)
    }

    func testVariablesCommentsAndAssignments() {
        let k = kinds("FOO=1 npm run build $HOME \"$X\" $(date) `id` ${A:-b} # trailing | comment")
        XCTAssertEqual(k.first { $0.1 == "FOO=" }?.0, .variable)
        XCTAssertEqual(k.first { $0.1 == "npm" }?.0, .command)
        XCTAssertEqual(k.first { $0.1 == "run" }?.0, .subcommand)
        XCTAssertEqual(k.first { $0.1 == "$HOME" }?.0, .variable)
        XCTAssertEqual(k.first { $0.1 == "\"$X\"" }?.0, .string)
        XCTAssertEqual(k.first { $0.1 == "$(date)" }?.0, .variable)
        XCTAssertEqual(k.first { $0.1 == "`id`" }?.0, .variable)
        XCTAssertEqual(k.first { $0.1 == "${A:-b}" }?.0, .variable)
        XCTAssertEqual(k.last?.0, .comment)
        XCTAssertEqual(k.last?.1, "# trailing | comment")
    }

    func testFlagWithEqualsAndStringIsTwoPieces() {
        let k = kinds("git log --grep=\"fix: x\" --format=%H")
        XCTAssertEqual(k.map(\.1), ["git", "log", "--grep=", "\"fix: x\"", "--format=%H"])
        XCTAssertEqual(k.map(\.0), [.command, .subcommand, .flag, .string, .flag])
    }

    func testRedirects() {
        XCTAssertEqual(kinds("a > out.txt 2>&1").map(\.1), ["a", ">", "out.txt", "2>&1"])
        XCTAssertEqual(kinds("a >out.txt").map(\.0), [.command, .op, .op])
        XCTAssertEqual(kinds("a > out.txt").map(\.0), [.command, .op, .path])
        XCTAssertEqual(rows("a &> /dev/null | b").count, 2)
        XCTAssertEqual(rows("diff <(a | b) <(c)").count, 1)
    }

    // MARK: Fallback

    func testFallsBackToPlainForWhatItCannotClose() {
        for s in ["echo \"open", "echo 'open", "echo $(open", "echo `open", "echo ${open", "cat <<EOF\nno end", "a )", "(a", "cat <<EOF"] {
            let p = ShellCommand.parse(s)
            XCTAssertTrue(p.isPlain, s)
            XCTAssertEqual(p.original, s)
            XCTAssertTrue(p.rows.isEmpty)
        }
    }

    func testEmptyAndWhitespaceInput() {
        XCTAssertTrue(ShellCommand.parse("").isPlain)
        XCTAssertTrue(ShellCommand.parse("   ").isPlain)
        XCTAssertTrue(ShellCommand.parse("\n").isPlain)
        XCTAssertTrue(ShellCommand.parse("a\r\nb").isPlain)
    }

    func testOriginalIsKeptExactly() {
        for s in [screenshot, "  a   &&   b  ", "a\\\nb", "echo 'x'  \"y\"\t$z", "x # c\ny"] {
            XCTAssertEqual(ShellCommand.parse(s).original, s)
            XCTAssertEqual(ShellCommandCache.parse(s).original, s)
            assertLossless(s)
        }
    }

    // MARK: Worst cases

    func testVeryLongCommandKeepsEveryCharacter() {
        let long = "echo " + String(repeating: "lorem ipsum dolor sit amet ", count: 74) + "| wc -c"
        XCTAssertGreaterThan(long.count, 2000)
        let p = ShellCommand.parse(long)
        XCTAssertFalse(p.isPlain)
        XCTAssertEqual(p.rows.count, 2)
        assertLossless(long)
    }

    func testOneHugeTokenAndPastTheCap() {
        let token = "curl " + String(repeating: "x", count: 5000) + " | jq ."
        XCTAssertEqual(ShellCommand.parse(token).rows.count, 2)
        assertLossless(token)
        let blob = "echo " + String(repeating: "a", count: ShellCommand.maxBytes)
        XCTAssertTrue(ShellCommand.parse(blob).isPlain)
        XCTAssertEqual(ShellCommandCache.parse(blob).original, blob)
    }

    func testUnicode() {
        let s = "echo \"héllo — 日本語 🚀\" | tr 'a' 'b' && ls ~/日本語/résumé.pdf 🚀"
        let p = ShellCommand.parse(s)
        XCTAssertFalse(p.isPlain)
        XCTAssertEqual(p.rows.count, 3)
        assertLossless(s)
    }

    func testManySegmentsStaysFast() {
        let s = (0..<500).map { "echo \($0)" }.joined(separator: " && ")
        let start = Date()
        let p = ShellCommand.parse(s)
        XCTAssertEqual(p.rows.count, 500)
        XCTAssertLessThan(Date().timeIntervalSince(start), 1.0)
    }

    func testCacheReturnsTheSameTokenization() {
        XCTAssertEqual(ShellCommandCache.parse(screenshot), ShellCommandCache.parse(screenshot))
        XCTAssertEqual(ShellCommandCache.parse(screenshot), ShellCommand.parse(screenshot))
    }

    // MARK: Palette

    func luminance(_ hex: UInt32) -> Double {
        func ch(_ v: UInt32) -> Double { let c = Double(v) / 255; return c <= 0.03928 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4) }
        return 0.2126 * ch((hex >> 16) & 0xFF) + 0.7152 * ch((hex >> 8) & 0xFF) + 0.0722 * ch(hex & 0xFF)
    }
    func contrast(_ a: UInt32, _ b: UInt32) -> Double {
        let (x, y) = (luminance(a), luminance(b))
        return (max(x, y) + 0.05) / (min(x, y) + 0.05)
    }

    func testPaletteContrastInDarkAndLight() {
        let kinds: [ShellTokenKind] = [.plain, .command, .subcommand, .flag, .string, .op, .path, .variable]
        for (dark, page) in [(true, UInt32(0x09090B)), (false, UInt32(0xF6F6F8))] {
            for k in kinds { XCTAssertGreaterThanOrEqual(contrast(ShellPalette.hex(k, dark: dark), page), 4.5, "\(k) dark=\(dark)") }
            // The dimmed ones (comment, prompt) stay readable without competing.
            XCTAssertGreaterThanOrEqual(contrast(ShellPalette.hex(.comment, dark: dark), page), 3.0)
            XCTAssertGreaterThanOrEqual(contrast(ShellPalette.promptHex(dark: dark), page), 3.0)
            XCTAssertEqual(Set(kinds.map { ShellPalette.hex($0, dark: dark) }).count, kinds.count, "distinct colours")
        }
    }
}
