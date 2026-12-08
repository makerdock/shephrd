import XCTest
@testable import Shephrd

/// The Terminal window's model (TerminalSession.swift): reconnecting to a shell, running and stopping commands, the
/// prompt, in-memory history and the limits on what the scrollback keeps. No server: a fake transport.
@MainActor
final class TerminalSessionTests: XCTestCase {
    final class Fake: TerminalTransport {
        var existing: [TerminalInfo] = []
        var created = 0
        var ran: [String] = []
        var interrupts = 0
        var closed: [String] = []
        var failRun: Error?
        var failList: Error?
        var events: [TerminalEvent] = []

        var listed: [String?] = []
        var createdFor: [String?] = []
        func list(workspaceId: String?) async throws -> [TerminalInfo] { listed.append(workspaceId); if let failList { throw failList }; return existing }
        func create(workspaceId: String?) async throws -> TerminalInfo { created += 1; createdFor.append(workspaceId); return Fake.info("new\(created)") }
        func run(id: String, command: String) async throws { if let failRun { throw failRun }; ran.append(command) }
        func interrupt(id: String) async throws { interrupts += 1 }
        func close(id: String) async throws { closed.append(id) }
        func stream(id: String, since: Int) -> AsyncThrowingStream<TerminalEvent, Error> {
            let events = self.events
            return AsyncThrowingStream { c in
                for e in events { c.yield(e) }
                // A real stream stays open until the shell closes; keep it open.
            }
        }

        static func info(_ id: String, created: Double = 1, cwd: String = "/Users/dev/work/shephrd") -> TerminalInfo {
            TerminalInfo(id: id, cwd: cwd, shell: "/bin/bash", home: "/Users/dev", running: false, exit: nil, createdAt: created, seq: 0, workspaceId: "w1")
        }
    }

    private func ready(_ fake: Fake = Fake()) async -> (TerminalSession, Fake) {
        fake.existing = [Fake.info("a")]
        fake.events = [.hello(Fake.info("a"), truncated: false)]
        let s = TerminalSession(transport: fake)
        await s.open()
        for _ in 0..<50 where s.phase != .ready { try? await Task.sleep(for: .milliseconds(10)) }
        return (s, fake)
    }

    func testEventsDecodeFromTheServersJSON() throws {
        func event(_ json: String) throws -> TerminalEvent { try JSONDecoder().decode(TerminalEvent.self, from: Data(json.utf8)) }
        XCTAssertEqual(try event(#"{"type":"output","seq":4,"text":"hi\n"}"#), .output(seq: 4, text: "hi\n"))
        XCTAssertEqual(try event(#"{"type":"state","running":false,"cwd":"/tmp","exit":null}"#), .state(running: false, cwd: "/tmp", exit: nil, command: nil))
        XCTAssertEqual(try event(#"{"type":"state","running":true,"cwd":"/tmp","exit":130,"command":"sleep 100"}"#), .state(running: true, cwd: "/tmp", exit: 130, command: "sleep 100"))
        XCTAssertEqual(try event(#"{"type":"closed","reason":"shell exited (code 0)"}"#), .closed(reason: "shell exited (code 0)"))
        let hello = try event(#"{"type":"hello","truncated":true,"info":{"id":"a","cwd":"/","shell":"/bin/bash","home":"/root","running":false,"exit":null,"createdAt":1,"seq":2}}"#)
        guard case .hello(let info, let truncated) = hello else { return XCTFail("not hello") }
        XCTAssertEqual(info.home, "/root")
        XCTAssertTrue(truncated)
        XCTAssertThrowsError(try event(#"{"type":"nope"}"#))
    }

    func testOpeningReconnectsToTheNewestShellElseStartsOne() async {
        let fake = Fake()
        fake.existing = [Fake.info("old", created: 1), Fake.info("newer", created: 5)]
        fake.events = [.hello(Fake.info("newer", created: 5), truncated: false)]
        let s = TerminalSession(transport: fake)
        await s.open()
        XCTAssertEqual(s.cwd, "/Users/dev/work/shephrd")
        XCTAssertEqual(fake.created, 0)

        let empty = Fake()
        empty.events = [.hello(Fake.info("new1"), truncated: false)]
        let fresh = TerminalSession(transport: empty)
        await fresh.open()
        XCTAssertEqual(empty.created, 1)
    }

    func testATabForAWorkspaceAsksForThatWorkspacesShells() async {
        let fake = Fake()
        fake.events = [.hello(Fake.info("new1"), truncated: false)]
        let s = TerminalSession(transport: fake, workspaceId: "w1")
        await s.open()
        XCTAssertEqual(fake.listed, ["w1"])
        XCTAssertEqual(fake.createdFor, ["w1"])
    }

    func testAPlusAlwaysStartsANewShellAndAFoundTabAttachesWithoutCreating() async {
        let fake = Fake()
        fake.existing = [Fake.info("a")]
        fake.events = [.hello(Fake.info("new1"), truncated: false)]
        let fresh = TerminalSession(transport: fake, workspaceId: "w1")
        await fresh.open(startNew: true)
        XCTAssertEqual(fake.created, 1, "the + opens another shell even though one exists")
        XCTAssertEqual(fresh.shellId, "new1")

        let found = TerminalSession(transport: fake, workspaceId: "w1")
        await found.open(attaching: Fake.info("a"))
        XCTAssertEqual(fake.created, 1)
        XCTAssertEqual(found.shellId, "a")
    }

    func testEndingATabClosesItsShellOnTheServer() async {
        let (s, fake) = await ready()
        await s.end()
        XCTAssertEqual(fake.closed, ["a"])
    }

    func testAMissingOrRefusedTokenSaysSoPlainly() async {
        let fake = Fake()
        fake.failList = APIClient.APIError.http(status: 401, body: "")
        let s = TerminalSession(transport: fake)
        await s.open()
        XCTAssertEqual(s.phase, .failed("This server didn't accept the app's token. Pair this Mac with it again."))

        fake.failList = APIClient.APIError.http(status: 403, body: #"{"error":"missing X-Shephrd header"}"#)
        await s.open()
        XCTAssertEqual(s.phase, .failed("Missing X-Shephrd header"))

        fake.failList = APIClient.APIError.http(status: 404, body: #"{"error":"not available over Wi-Fi"}"#)
        await s.open()
        XCTAssertEqual(s.phase, .failed("Not available over Wi-Fi"))
    }

    func testSubmitEchoesThePromptLineAndRunsTheCommand() async {
        let (s, fake) = await ready()
        s.input = "git status"
        await s.submit()
        XCTAssertEqual(fake.ran, ["git status"])
        XCTAssertEqual(s.input, "")
        XCTAssertTrue(s.running)
        XCTAssertEqual(s.output, "~/work/shephrd $ git status\n")

        // One command at a time: Return while one runs does nothing.
        s.input = "ls"
        await s.submit()
        XCTAssertEqual(fake.ran, ["git status"])

        s.apply(.output(seq: 1, text: "On branch main\n"))
        s.apply(.state(running: false, cwd: "/Users/dev", exit: 0, command: nil))
        XCTAssertFalse(s.running)
        XCTAssertEqual(s.prompt, "~")
        XCTAssertEqual(s.lastExit, 0)
        XCTAssertTrue(s.output.hasSuffix("On branch main\n"))
    }

    func testAFailedRunIsShownInTheScrollbackAndFreesTheInput() async {
        let (s, fake) = await ready()
        fake.failRun = APIClient.APIError.http(status: 409, body: #"{"error":"a command is still running; stop it first (Ctrl-C)"}"#)
        s.input = "pwd"
        await s.submit()
        XCTAssertFalse(s.running)
        XCTAssertTrue(s.output.contains("[A command is still running; stop it first (Ctrl-C)]"))
    }

    func testClearIsLocalAndNeverReachesTheShell() async {
        let (s, fake) = await ready()
        s.apply(.output(seq: 1, text: "noise\n"))
        s.input = "clear"
        await s.submit()
        XCTAssertEqual(s.output, "")
        XCTAssertTrue(fake.ran.isEmpty)
    }

    func testCtrlCStopsARunningCommandAndOtherwiseDropsTheTypedLine() async {
        let (s, fake) = await ready()
        s.input = "sleep 100"
        await s.submit()
        await s.interrupt()
        XCTAssertEqual(fake.interrupts, 1)
        s.apply(.state(running: false, cwd: s.cwd, exit: 130, command: nil))
        s.input = "half typed"
        await s.interrupt()
        XCTAssertEqual(fake.interrupts, 1, "nothing running: no request")
        XCTAssertEqual(s.input, "")
    }

    func testHistoryWalksUpAndDownKeepsTheDraftAndSkipsSecrets() async {
        let (s, _) = await ready()
        for c in ["pwd", "ls", " export TOKEN=abc123", "ls", "git status"] {
            s.input = c
            await s.submit()
            s.apply(.state(running: false, cwd: s.cwd, exit: 0, command: nil))
        }
        XCTAssertEqual(s.history, ["pwd", "ls", "git status"], "a leading space is not remembered, and a repeat of the last is dropped")
        s.input = "gi"
        s.previousCommand(); XCTAssertEqual(s.input, "git status")
        s.previousCommand(); XCTAssertEqual(s.input, "ls")
        s.previousCommand(); XCTAssertEqual(s.input, "pwd")
        s.previousCommand(); XCTAssertEqual(s.input, "pwd", "stops at the oldest")
        s.nextCommand(); XCTAssertEqual(s.input, "ls")
        s.nextCommand(); s.nextCommand(); XCTAssertEqual(s.input, "gi", "down past the newest brings the draft back")
        s.nextCommand(); XCTAssertEqual(s.input, "gi")
    }

    func testHistoryIsBoundedAndNeverWrittenToDisk() async {
        let (s, _) = await ready()
        for i in 0..<(TerminalSession.maxHistory + 20) {
            s.input = "echo \(i)"
            await s.submit()
            s.apply(.state(running: false, cwd: s.cwd, exit: 0, command: nil))
        }
        XCTAssertEqual(s.history.count, TerminalSession.maxHistory)
        XCTAssertEqual(s.history.last, "echo \(TerminalSession.maxHistory + 19)")
        let source = try? String(contentsOfFile: #filePath.replacingOccurrences(of: "Tests/ShephrdTests/TerminalSessionTests.swift", with: "Sources/Shephrd/Store/TerminalSession.swift"), encoding: .utf8)
        XCTAssertNotNil(source)
        for banned in ["UserDefaults", "AppStorage", ".write(", "FileManager"] { XCTAssertFalse(source?.contains(banned) ?? true, banned) }
    }

    func testOutputAlreadySeenIsSkippedOnAReconnect() async {
        let (s, _) = await ready()
        s.apply(.output(seq: 1, text: "a\n"))
        s.apply(.output(seq: 2, text: "b\n"))
        s.apply(.output(seq: 2, text: "b\n"))
        s.apply(.output(seq: 1, text: "a\n"))
        XCTAssertEqual(s.output, "a\nb\n")
    }

    func testAClosedShellEndsTheSessionWithItsReason() async {
        let (s, _) = await ready()
        s.apply(.closed(reason: "shell exited (code 0)"))
        XCTAssertEqual(s.phase, .closed("Shell exited (code 0)"))
        s.input = "pwd"
        await s.submit()
        XCTAssertEqual(s.output, "")
    }

    func testAbbreviatingTheFolderForThePrompt() {
        XCTAssertEqual(TerminalSession.abbreviate("/Users/dev", home: "/Users/dev"), "~")
        XCTAssertEqual(TerminalSession.abbreviate("/Users/dev/work", home: "/Users/dev"), "~/work")
        XCTAssertEqual(TerminalSession.abbreviate("/Users/dev/a/b/c/d/e", home: "/Users/dev"), "…/c/d/e")
        XCTAssertEqual(TerminalSession.abbreviate("/var/log", home: "/Users/dev"), "/var/log")
        XCTAssertEqual(TerminalSession.abbreviate("/", home: "/Users/dev"), "/")
        XCTAssertEqual(TerminalSession.abbreviate("/Users/devious/x", home: "/Users/dev"), "/Users/devious/x", "a sibling of home is not under it")
    }

    func testAMegabyteLineIsCutAndAFloodKeepsTheScrollbackBounded() {
        let s = TerminalSession(preview: .ready, cwd: "/", home: "/", output: "")
        s.append(String(repeating: "x", count: 500_000) + "\nnext\n")
        XCTAssertLessThan(s.output.count, TerminalSession.maxLine + 100)
        XCTAssertTrue(s.output.contains("… [line cut]\nnext\n"))
        // The same line arriving in chunks is cut once.
        let t = TerminalSession(preview: .ready, cwd: "/", home: "/", output: "")
        for _ in 0..<100 { t.append(String(repeating: "y", count: 1000)) }
        t.append("\nok\n")
        XCTAssertEqual(t.output.components(separatedBy: "[line cut]").count, 2)
        XCTAssertTrue(t.output.hasSuffix("\nok\n"))
        // 200,000 short lines: the scrollback stays under its cap and starts on a line boundary.
        let u = TerminalSession(preview: .ready, cwd: "/", home: "/", output: "")
        for chunk in 0..<200 { u.append((0..<1000).map { "line \(chunk * 1000 + $0)\n" }.joined()) }
        XCTAssertLessThanOrEqual(u.output.utf8.count, TerminalSession.maxChars)
        XCTAssertTrue(u.output.hasPrefix("[earlier output dropped]\nline "))
        XCTAssertTrue(u.output.hasSuffix("line 199999\n"))
    }

    // MARK: The tab strip

    func testTerminalsAreTabsOfTheirWorkspaceInOrderAndClosingMovesOn() throws {
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        let ws = try XCTUnwrap(store.selectedWorkspace)
        store.openTerminal(in: ws)
        store.openTerminal(in: ws)
        let ids = try XCTUnwrap(store.terminalOrder[ws.id])
        XCTAssertEqual(ids.count, 2)
        XCTAssertEqual(store.selectedTab, .terminal(ids[1]), "a new terminal opens selected")
        XCTAssertEqual(store.terminalTitle(ids[0], in: ws.id), "Terminal")
        XCTAssertEqual(store.terminalTitle(ids[1], in: ws.id), "Terminal 2")
        XCTAssertEqual(store.navigableTabs.suffix(2), [.terminal(ids[0]), .terminal(ids[1])])
        XCTAssertNil(store.selectedTabOrchestratorId)
        XCTAssertNil(store.closableSelectedTab, "⌘W on a terminal goes through closeTerminal, not an orchestrator close")

        store.closeTerminal(ids[1])
        XCTAssertEqual(store.terminalOrder[ws.id], [ids[0]])
        XCTAssertEqual(store.selectedTab, .terminal(ids[0]))
        store.closeTerminal(ids[0])
        XCTAssertEqual(store.selectedTab, .workspaceAgent)
        XCTAssertTrue(store.terminalSessions.isEmpty)
    }

    func testTheTextViewIsToldAboutEachChange() {
        let s = TerminalSession(preview: .ready, cwd: "/", home: "/", output: "")
        var changes: [TerminalSession.Change] = []
        s.onChange = { changes.append($0) }
        s.append("one\n")
        s.clear()
        XCTAssertEqual(changes, [.append("one\n"), .reset("")])
    }
}
