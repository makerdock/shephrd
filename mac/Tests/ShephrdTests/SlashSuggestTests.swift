import XCTest
@testable import Shephrd

/// The composer's `/` autocomplete rules (`SlashSuggest`, compiled into the iPhone app): when the list opens, how it ranks
/// and limits, what picking inserts, and that the server's JSON decodes.
final class SlashSuggestTests: XCTestCase {
    private let list = ComposerSkills(skills: [
        ComposerSkill(name: "release-notes", description: "Draft release notes", source: .taught),
        ComposerSkill(name: "fleet-task", description: "One ticket", source: .user),
        ComposerSkill(name: "plugin:review", description: "", source: .plugin),
        ComposerSkill(name: "deploy-check", description: "Health check", source: .project),
    ], commands: [ComposerCommand(name: "clear", description: "Fresh start")], version: "v1")

    // MARK: When it opens

    func testOpensForASlashAtTheStartOrAfterWhitespace() {
        XCTAssertEqual(SlashSuggest.query(in: "/"), "")
        XCTAssertEqual(SlashSuggest.query(in: "/rel"), "rel")
        XCTAssertEqual(SlashSuggest.query(in: "please /rel"), "rel")
        XCTAssertEqual(SlashSuggest.query(in: "line one\n/rel"), "rel")
    }

    func testStaysClosedInTheMiddleOfAWordAPathOrAfterTheName() {
        XCTAssertNil(SlashSuggest.query(in: "and/or"))
        XCTAssertNil(SlashSuggest.query(in: "look at /usr/bin"))
        XCTAssertNil(SlashSuggest.query(in: "/release-notes now"))
        XCTAssertNil(SlashSuggest.query(in: "/release-notes "))
        XCTAssertNil(SlashSuggest.query(in: ""))
    }

    // MARK: Filtering

    func testPrefixBeatsWordBeatsInsideBeatsLetters() {
        XCTAssertEqual(SlashSuggest.rank("release-notes", query: "rel"), 0)
        XCTAssertEqual(SlashSuggest.rank("fleet-task", query: "task"), 1)
        XCTAssertEqual(SlashSuggest.rank("plugin:review", query: "rev"), 1)
        XCTAssertEqual(SlashSuggest.rank("deploy-check", query: "loy"), 2)
        XCTAssertEqual(SlashSuggest.rank("fleet-task", query: "ftk"), 3)
        XCTAssertNil(SlashSuggest.rank("fleet-task", query: "xyz"))
        XCTAssertEqual(SlashSuggest.rank("Fleet-Task", query: "FLE"), 0)
    }

    func testEmptyQueryListsEverythingByName() {
        let r = SlashSuggest.results(for: "", in: list)
        XCTAssertEqual(r.commands.map(\.name), ["clear"])
        XCTAssertEqual(r.skills.map(\.name), ["deploy-check", "fleet-task", "plugin:review", "release-notes"])
        XCTAssertEqual(r.hidden, 0)
    }

    func testFiltersAsYouTypeAndCommandsStayInTheirOwnGroup() {
        XCTAssertEqual(SlashSuggest.results(for: "re", in: list).skills.map(\.name), ["release-notes", "plugin:review"])
        XCTAssertEqual(SlashSuggest.results(for: "c", in: list).commands.map(\.name), ["clear"])
        XCTAssertTrue(SlashSuggest.results(for: "zzz", in: list).isEmpty)
    }

    func testTwoHundredSkillsShowTheLimitAndCountTheRest() {
        let many = ComposerSkills(skills: (0..<200).map { ComposerSkill(name: "skill-\($0)", description: "", source: .user) }, commands: [], version: "x")
        let r = SlashSuggest.results(for: "", in: many)
        XCTAssertEqual(r.items.count, SlashSuggest.limit)
        XCTAssertEqual(r.hidden, 200 - SlashSuggest.limit)
    }

    // MARK: Inserting

    func testPickingInsertsTheNameAndASpace() {
        XCTAssertEqual(SlashSuggest.insert("release-notes", into: "/rel"), "/release-notes ")
        XCTAssertEqual(SlashSuggest.insert("release-notes", into: "run /re"), "run /release-notes ")
        XCTAssertEqual(SlashSuggest.insert("standup", into: "first line\n/"), "first line\n/standup ")
    }

    // MARK: Return

    func testReturnSendsPathsAndCommandsThatOnlyMatchLoosely() {
        let installed = ComposerSkills(skills: [
            ComposerSkill(name: "apify-ultimate-scraper", description: "", source: .user),
            ComposerSkill(name: "asc-ad-hoc-distribution", description: "", source: .user),
            ComposerSkill(name: "domain-model", description: "", source: .user),
        ], commands: [], version: "v")
        for query in ["tmp", "cost", "model", ""] {
            let r = SlashSuggest.results(for: query, in: installed)
            XCTAssertFalse(r.isEmpty, "/\(query) lists something")
            XCTAssertNil(SlashSuggest.returnPick(r, query: query, highlighted: 0, moved: false), "/\(query) sends as typed")
            XCTAssertEqual(SlashSuggest.returnPick(r, query: query, highlighted: 0, moved: true), r.items[0])
        }
    }

    func testReturnSendsANamePrefixAsTypedUntilTheHighlightMoves() {
        let installed = ComposerSkills(skills: [
            ComposerSkill(name: "apify-ultimate-scraper", description: "", source: .user),
            ComposerSkill(name: "plan-eng-review", description: "", source: .user),
            ComposerSkill(name: "plan-lens", description: "", source: .user),
        ], commands: [], version: "v")
        for (text, first) in [("the route is under /api", "apify-ultimate-scraper"), ("/plan", "plan-eng-review")] {
            let query = SlashSuggest.query(in: text) ?? ""
            let r = SlashSuggest.results(for: query, in: installed)
            XCTAssertEqual(r.items.first?.name, first, "\(text) lists a prefix match")
            XCTAssertNil(SlashSuggest.returnPick(r, query: query, highlighted: 0, moved: false), "\(text) sends as typed")
            XCTAssertEqual(SlashSuggest.returnPick(r, query: query, highlighted: 0, moved: true)?.name, first)
        }
    }

    func testReturnSendsAFullName() {
        let full = SlashSuggest.results(for: "release-notes", in: list)
        XCTAssertNil(SlashSuggest.returnPick(full, query: "release-notes", highlighted: 0, moved: true))
        XCTAssertNil(SlashSuggest.returnPick(SlashResult(commands: [], skills: [], hidden: 0), query: "zzz", highlighted: 0, moved: true))
    }

    // MARK: Wire

    func testDecodesTheServersPayload() throws {
        let json = #"{"skills":[{"name":"a","description":"One","source":"project"},{"name":"b","description":"","source":"taught"}],"commands":[],"version":"1k"}"#
        let decoded = try JSONDecoder().decode(ComposerSkills.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.skills.map(\.source), [.project, .taught])
        XCTAssertEqual(decoded.version, "1k")
    }
}
