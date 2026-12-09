import Foundation
import XCTest
@testable import Shephrd

final class ReplyCommandsTests: XCTestCase {
    func commands(_ s: String) -> [String] { ReplyCommands.split(s).compactMap { if case .command(let c) = $0 { c } else { nil } } }
    func texts(_ s: String) -> [String] { ReplyCommands.split(s).compactMap { if case .text(let t) = $0 { t } else { nil } } }

    // MARK: Fences

    func testBashFenceIsOneCommandWithoutFenceOrTag() {
        let reply = "Run:\n\n```bash\ncd app && swift build\n```\n\nDone."
        XCTAssertEqual(ReplyCommands.split(reply), [.text("Run:\n"), .command("cd app && swift build"), .text("\nDone.")])
    }

    func testEveryShellLanguageTag() {
        for tag in ["bash", "sh", "zsh", "shell", "console", "BASH", "Sh"] {
            XCTAssertEqual(commands("```\(tag)\n$ git pull\n```"), ["git pull"], tag)
        }
    }

    func testShTagOnTheFenceLineIsNotPartOfTheCommand() {
        let screenshot = "```sh cd ~/formpilot && git pull && cd app && swift build && swift test```"
        XCTAssertEqual(commands("On your Mac, run:\n\(screenshot)"), ["cd ~/formpilot && git pull && cd app && swift build && swift test"])
        XCTAssertEqual(commands("```sh cd x && y\n```"), ["cd x && y"])
        // The tag typed twice inside the block.
        XCTAssertEqual(commands("```sh\nsh cd x && y\n```"), ["cd x && y"])
        // A real script run through sh keeps its `sh`.
        XCTAssertEqual(commands("```bash\nsh scripts/build.sh\n```"), ["sh scripts/build.sh"])
    }

    func testMultiLineScriptIsOneCommandUnchanged() {
        let script = "set -e\nfor f in *.png; do\n  echo \"$f\"\ndone\ncat <<'EOF'\n```\nEOF"
        XCTAssertEqual(commands("```bash\n\(script)\n```").count, 1)
        let plain = "```bash\nset -e\nfor f in *.png; do\n  echo \"$f\"\ndone\n```"
        XCTAssertEqual(commands(plain), ["set -e\nfor f in *.png; do\n  echo \"$f\"\ndone"])
    }

    func testPromptsAreStrippedOnlyWhenEveryLineHasOne() {
        XCTAssertEqual(commands("```bash\n$ git status\n$ git pull\n```"), ["git status\ngit pull"])
        XCTAssertEqual(commands("```bash\n$ git status\n\n$ git pull\n```"), ["git status\n\ngit pull"])
        XCTAssertEqual(commands("```bash\ngit status\n$ git pull\n```"), ["git status\n$ git pull"])
    }

    func testConsoleSessionWithOutputStaysText() {
        let session = "```console\n$ git status\nOn branch main\n```"
        XCTAssertEqual(commands(session), [])
        XCTAssertEqual(ReplyCommands.split(session), [.text(session)])
    }

    func testOtherFencesAndUntaggedFencesStayText() {
        for reply in ["```swift\nlet x = a && b\n```", "```\ngit pull && git push\n```", "```json\n{\"a\": 1}\n```", "~~~python\nprint(1)\n~~~"] {
            XCTAssertEqual(commands(reply), [], reply)
            XCTAssertEqual(ReplyCommands.split(reply), [.text(reply)], reply)
        }
    }

    func testFencedBlockInsideAnotherFenceIsNotSplitOut() {
        let reply = "````markdown\n```bash\nls\n```\n````"
        XCTAssertEqual(commands(reply), [])
    }

    func testStillStreamingFenceIsACommand() {
        XCTAssertEqual(commands("Try:\n```bash\nswift test --filter Reply"), ["swift test --filter Reply"])
    }

    func testEmptyFenceStaysText() {
        XCTAssertEqual(commands("```bash\n\n```"), [])
    }

    func testBlankLinesAroundTheBodyAreDropped() {
        XCTAssertEqual(commands("```bash\n\ngit pull\n\n```"), ["git pull"])
    }

    func testIndentedFenceInAListItemLosesItsIndentAndPrompt() {
        XCTAssertEqual(commands("1. Run:\n   ```bash\n   $ git pull\n   ```"), ["git pull"])
        XCTAssertEqual(commands("- Then:\n  ```sh\n  for f in *; do\n    echo $f\n  done\n  ```"), ["for f in *; do\n  echo $f\ndone"])
        XCTAssertEqual(commands("\t```bash\n\tnpm ci\n\t```"), ["npm ci"])
        // Only the fence's own indentation goes; a body less indented than the fence is kept as written.
        XCTAssertEqual(commands("   ```bash\n git pull\n   ```"), ["git pull"])
        // An unindented fence keeps its body's indentation.
        XCTAssertEqual(commands("```bash\nif x; then\n  y\nfi\n```"), ["if x; then\n  y\nfi"])
        // A fence that is not a command stays text exactly as written.
        let other = "1. See:\n   ```swift\n   let x = 1\n   ```"
        XCTAssertEqual(ReplyCommands.split(other), [.text(other)])
    }

    func testFenceAttributesAreNotPartOfTheCommand() {
        XCTAssertEqual(commands("```bash title=\"install\"\nnpm ci\n```"), ["npm ci"])
        XCTAssertEqual(commands("```sh {1,3}\nnpm ci\nnpm test\n```"), ["npm ci\nnpm test"])
        // A command on the fence line is still the command, an env assignment included.
        XCTAssertEqual(commands("```sh cd x && y\n```"), ["cd x && y"])
        XCTAssertEqual(commands("```sh ./build.sh\nnpm ci\n```"), ["./build.sh\nnpm ci"])
        XCTAssertEqual(commands("```sh FOO=1 npm test```"), ["FOO=1 npm test"])
        XCTAssertEqual(commands("```sh FOO=1 npm test\n```"), ["FOO=1 npm test"])
    }

    // MARK: Collapsing

    func collapses(_ c: String) -> Bool { ReplyCommands.collapses(c, parsed: ShellCommand.parse(c)) }

    func testShortCommandsAreNeverCollapsed() {
        // A block that does not collapse is drawn whole, so these have no toggle and no clipping.
        XCTAssertFalse(collapses("git pull"))
        XCTAssertFalse(collapses("a && b && c && d && e && f && g && h"))  // 8 rows
        // The review's cases: one long row (wraps past 3 lines on a phone) and a short unparseable script.
        let curl = "curl -sS -X POST https://example.com/api/v1/things -H 'Authorization: Bearer abc' -H 'Content-Type: application/json' -d '{\"name\": \"a long enough body\"}'"
        XCTAssertGreaterThan(curl.count, 140)
        XCTAssertFalse(collapses(curl))
        let broken = "echo \"one\ntwo\nthree\nfour\nfive\nsix"
        XCTAssertTrue(ShellCommand.parse(broken).isPlain)
        XCTAssertFalse(collapses(broken))
        XCTAssertFalse(collapses(String(repeating: "x", count: ReplyCommands.collapsedBytes)))
    }

    func testLongCommandsCollapseAndSoGetTheToggle() {
        XCTAssertTrue(collapses("a && b && c && d && e && f && g && h && i"))  // 9 rows
        XCTAssertTrue(collapses("echo " + String(repeating: "x", count: ReplyCommands.collapsedBytes)))
        // The plain fallback counts its lines.
        let broken = "echo \"" + Array(repeating: "line", count: 9).joined(separator: "\n")
        XCTAssertTrue(ShellCommand.parse(broken).isPlain)
        XCTAssertTrue(collapses(broken))
        // Forced plain (the Mac's `shellHighlighting` off) with few lines and few bytes: drawn whole.
        XCTAssertFalse(ReplyCommands.collapses("a\nb", parsed: .plain("a\nb")))
    }

    // MARK: Inline

    func testInlineSpanOnItsOwnLine() {
        XCTAssertEqual(commands("Run:\n`git pull && swift build`\nthen look."), ["git pull && swift build"])
        XCTAssertEqual(commands("`$ whoami`"), ["whoami"])
        XCTAssertEqual(commands("  `npm run lint`  "), ["npm run lint"])
        XCTAssertEqual(commands("`sh cd ~/x && git pull`"), ["cd ~/x && git pull"])
        XCTAssertEqual(texts("Run:\n`git pull && swift build`\nthen look."), ["Run:", "then look."])
    }

    func testInlineSpansInProseStayInline() {
        for line in [
            "Run `git pull && swift build` then look.",
            "- `git pull && swift build`",
            "The `$ ` prompt is stripped.",
            "Use `git status` to see.",
            "`git` is the tool, `npm` another.",
        ] {
            XCTAssertEqual(commands(line), [], line)
        }
    }

    func testInlineCodeThatIsNotACommandStaysInline() {
        for line in ["`foo && bar`", "`a | b`", "`ReplyCommands.split`", "`git`", "`server/src/http/guard.ts`", "`{ \"a\": 1 }`",
                     "`x = 1; y = 2`", "``", "`a`b`", "`open`"] {
            XCTAssertEqual(commands(line), [], line)
        }
    }

    func testInlineShWithAScriptKeepsTheWord() {
        XCTAssertEqual(commands("`sh script.sh && echo ok`"), ["sh script.sh && echo ok"])
    }

    // MARK: Whole replies

    func testReplyWithoutBackticksIsOneText() {
        XCTAssertEqual(ReplyCommands.split("Plain reply && more | text"), [.text("Plain reply && more | text")])
        XCTAssertEqual(ReplyCommands.split(""), [.text("")])
    }

    func testTextAroundCommandsKeepsOrderAndNothingIsLost() {
        let reply = "A\n```bash\nls\n```\nB\n`cd x && ls`\nC\n```swift\nlet y = 1\n```\nD"
        XCTAssertEqual(ReplyCommands.split(reply), [
            .text("A"), .command("ls"), .text("B"), .command("cd x && ls"), .text("C\n```swift\nlet y = 1\n```\nD"),
        ])
    }

    func testHugeCommandStillSplits() {
        let long = "echo " + String(repeating: "x", count: 30_000) + " | wc -c"
        XCTAssertEqual(commands("```bash\n\(long)\n```"), [long])
    }

    func testCopyTextIsTheCommandVerbatim() {
        let cmd = "grep -rn \"a  b\" 'c\\'d' src | head -5  # two  spaces kept"
        XCTAssertEqual(commands("```zsh\n\(cmd)\n```"), [cmd])
    }
}
