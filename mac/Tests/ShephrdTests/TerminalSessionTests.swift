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
        /// Each stream asked for: the shell and the `since` it was asked from.
        var streamed: [String] = []
        /// Set to hold `create` open until `finishCreate()`: a slow server.
        var holdCreate = false
        private var held: [CheckedContinuation<Void, Never>] = []
        func finishCreate() { held.forEach { $0.resume() }; held = [] }
        var failCreate: Error?
        func create(workspaceId: String?) async throws -> TerminalInfo {
            created += 1
            createdFor.append(workspaceId)
            let n = created
            if holdCreate { await withCheckedContinuation { held.append($0) } }
            if let failCreate { throw failCreate }
            return Fake.info("new\(n)")
        }
        func run(id: String, command: String) async throws { if let failRun { throw failRun }; ran.append(command) }
        func interrupt(id: String) async throws { interrupts += 1 }
        func close(id: String) async throws { closed.append(id) }
        func stream(id: String, since: Int) -> AsyncThrowingStream<TerminalEvent, Error> {
            streamed.append("\(id)@\(since)")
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
        await s.open(attaching: Fake.info("a"))
        for _ in 0..<50 where s.phase != .ready { try? await Task.sleep(for: .milliseconds(10)) }
        return (s, fake)
    }

    /// Lets the session's stream task run until `fake` has been asked for `count` streams.
    private func streams(_ fake: Fake, _ count: Int) async {
        for _ in 0..<100 where fake.streamed.count < count { try? await Task.sleep(for: .milliseconds(10)) }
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

    func testWhichShellAnOpenGoesTo() {
        let other = Fake.info("s2", created: 5)
        func action(own: String? = nil, attaching: TerminalInfo? = nil, startNew: Bool = false, streaming: Bool = false, closed: Bool = false, ended: Bool = false) -> TerminalSession.OpenAction {
            TerminalSession.openAction(own: own, attaching: attaching, startNew: startNew, streaming: streaming, closed: closed, ended: ended)
        }
        XCTAssertEqual(action(own: "s1"), .reconnect("s1"), "the page shown again: this tab's own shell, whatever else the Workspace has")
        XCTAssertEqual(action(own: "s1", streaming: true), .none, "already listening")
        XCTAssertEqual(action(own: "s1", closed: true), .none, "a shell that is gone stays gone until New shell")
        XCTAssertEqual(action(), .none, "no shell yet: the page never looks for one or makes one")
        XCTAssertEqual(action(startNew: true), .create)
        XCTAssertEqual(action(own: "s1", startNew: true, closed: true), .create, "New shell")
        XCTAssertEqual(action(attaching: other), .attach(other))
        XCTAssertEqual(action(own: "s2", attaching: other, streaming: true), .none)
        XCTAssertEqual(action(own: "s2", attaching: other), .attach(other))
        XCTAssertEqual(action(own: "s1", ended: true), .none)
        XCTAssertEqual(action(startNew: true, ended: true), .none)
        XCTAssertEqual(action(attaching: other, ended: true), .none)
    }

    func testATabShownAgainReconnectsToItsOwnShellNotTheNewestOne() async {
        // Two Terminal tabs of one Workspace on one server: tab 1 = s1 (older), tab 2 = s2 (newer).
        let fake = Fake()
        let s1 = Fake.info("s1", created: 1), s2 = Fake.info("s2", created: 5)
        fake.existing = [s1, s2]
        let tab1 = TerminalSession(transport: fake, workspaceId: "w1")
        let tab2 = TerminalSession(transport: fake, workspaceId: "w1")
        await tab1.open(attaching: s1)
        await tab2.open(attaching: s2)
        await streams(fake, 2)
        tab1.apply(.hello(s1, truncated: false))
        tab1.apply(.output(seq: 1, text: "one\n"))
        tab1.apply(.output(seq: 2, text: "two\n"))

        // Tab 2 is shown (tab 1's page goes away), then tab 1 again.
        tab1.stop()
        await tab1.open()
        await streams(fake, 3)
        XCTAssertEqual(tab1.shellId, "s1")
        XCTAssertEqual(fake.streamed.sorted(), ["s1@0", "s1@2", "s2@0"], "its own shell, from the last chunk it saw")
        XCTAssertEqual(tab1.output, "one\ntwo\n", "the scrollback is kept")
        XCTAssertTrue(fake.listed.isEmpty, "it never asks which shells the Workspace has")
        XCTAssertEqual(fake.created, 0)

        // Shown while already listening (the page's task and the store's open at once): nothing new.
        await tab1.open()
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(fake.streamed.count, 3)

        // Closing tab 1 ends s1, not tab 2's shell.
        await tab1.end()
        XCTAssertEqual(fake.closed, ["s1"])
        XCTAssertEqual(tab2.shellId, "s2")
    }

    func testAPageShownBeforeItsShellExistsDoesNotMakeOrTakeOne() async {
        // + → Terminal: the page's task can run before the store's `open(startNew:)`, and while the create is in flight.
        let fake = Fake()
        fake.existing = [Fake.info("other", created: 9)]
        fake.holdCreate = true
        let s = TerminalSession(transport: fake, workspaceId: "w1")
        await s.open()
        XCTAssertNil(s.shellId)
        let creating = Task { await s.open(startNew: true) }
        for _ in 0..<100 where fake.created == 0 { try? await Task.sleep(for: .milliseconds(10)) }
        await s.open()
        XCTAssertNil(s.shellId, "not another tab's shell")
        fake.finishCreate()
        await creating.value
        XCTAssertEqual(s.shellId, "new1")
        XCTAssertEqual(fake.created, 1, "one shell, not two")
        XCTAssertEqual(fake.createdFor, ["w1"])
        XCTAssertTrue(fake.listed.isEmpty)
    }

    func testAttachingToAnotherShellStartsItsOutputFromTheBeginning() async {
        let fake = Fake()
        let s = TerminalSession(transport: fake, workspaceId: "w1")
        await s.open(attaching: Fake.info("s1"))
        s.apply(.output(seq: 7, text: "old shell\n"))
        s.stop()
        await s.open(attaching: Fake.info("s2", created: 5))
        await streams(fake, 2)
        XCTAssertEqual(fake.streamed.last, "s2@0")
        XCTAssertEqual(s.output, "", "the other shell's scrollback is not this one's")
        s.apply(.output(seq: 1, text: "new shell\n"))
        XCTAssertEqual(s.output, "new shell\n", "its first chunks are not dropped as already seen")
    }

    func testClosingATabWhileItsShellIsBeingMadeEndsThatShell() async {
        let fake = Fake()
        fake.holdCreate = true
        let s = TerminalSession(transport: fake, workspaceId: "w1")
        let creating = Task { await s.open(startNew: true) }
        for _ in 0..<100 where fake.created == 0 { try? await Task.sleep(for: .milliseconds(10)) }
        await s.end()
        XCTAssertTrue(fake.closed.isEmpty, "no shell yet")
        fake.finishCreate()
        await creating.value
        XCTAssertEqual(fake.closed, ["new1"], "the shell that arrived after the close is ended, not left on the server")
        XCTAssertNil(s.shellId)
        XCTAssertTrue(fake.streamed.isEmpty)
    }

    func testTryAgainStartsTheShellThatNeverStartedElseReconnects() async {
        let fake = Fake()
        fake.failCreate = APIClient.APIError.http(status: 429, body: #"{"error":"too many terminals"}"#)
        let s = TerminalSession(transport: fake, workspaceId: "w1")
        await s.open(startNew: true)
        XCTAssertEqual(s.phase, .failed("Too many terminals"))
        fake.failCreate = nil
        await s.retry()
        XCTAssertEqual(s.shellId, "new2")
        await streams(fake, 1)
        await s.retry()
        await streams(fake, 2)
        XCTAssertEqual(fake.created, 2, "with a shell, Try again reconnects to it")
        XCTAssertEqual(fake.streamed, ["new2@0", "new2@0"])
    }

    func testADemoTerminalTabNeverReachesAServer() async throws {
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        let ws = try XCTUnwrap(store.selectedWorkspace)
        store.openTerminal(in: ws)
        let session = try XCTUnwrap(store.terminalSessions.values.first)
        await session.open()
        XCTAssertEqual(session.phase, .ready, "a fixture session: no transport behind it")
        XCTAssertNil(session.shellId)
    }

    func testATabForAWorkspaceStartsItsShellInThatWorkspace() async {
        let fake = Fake()
        fake.events = [.hello(Fake.info("new1"), truncated: false)]
        let s = TerminalSession(transport: fake, workspaceId: "w1")
        await s.open(startNew: true)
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
        fake.failCreate = APIClient.APIError.http(status: 401, body: "")
        let s = TerminalSession(transport: fake)
        await s.open(startNew: true)
        XCTAssertEqual(s.phase, .failed("This server didn't accept the app's token. Pair this Mac with it again."))

        fake.failCreate = APIClient.APIError.http(status: 403, body: #"{"error":"missing X-Shephrd header"}"#)
        await s.retry()
        XCTAssertEqual(s.phase, .failed("Missing X-Shephrd header"))

        fake.failCreate = APIClient.APIError.http(status: 404, body: #"{"error":"not available over Wi-Fi"}"#)
        await s.retry()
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
