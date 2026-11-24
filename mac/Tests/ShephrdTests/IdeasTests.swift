import XCTest
@testable import Shephrd

/// The Mac Ideas section (#80): what a sidebar row says about progress, the sidebar order, the New idea sheet's rules
/// and request, the `/api/ideas/:id/files/…` URLs, the estimate line, the Markdown viewer's blocks, and that opening an
/// idea, the Overview or a Workspace move between each other. Uses `IdeaFixtures` and `IdeaDecodingTests.sample`.
@MainActor
final class IdeasTests: XCTestCase {
    private func sample() throws -> Idea {
        try JSONDecoder().decode(Idea.self, from: Data(IdeaDecodingTests.sample.utf8))
    }

    // MARK: Progress

    func testProgressLabelAndFraction() throws {
        let idea = try sample()
        XCTAssertEqual(IdeaProgressSummary.label(idea), "1/4")
        XCTAssertEqual(IdeaProgressSummary.fraction(idea), 0.25, accuracy: 0.0001)
        var all = idea
        all.done = 4
        XCTAssertEqual(IdeaProgressSummary.label(all), "4/4")
        XCTAssertEqual(IdeaProgressSummary.fraction(all), 1)
        all.done = 9
        XCTAssertEqual(IdeaProgressSummary.fraction(all), 1, "never past full")
    }

    func testRowStatePrefersReviewOverWorking() throws {
        var idea = try sample() // flows working, screens in review
        XCTAssertEqual(IdeaProgressSummary.rowState(idea), .review)
        idea.items[2].status = .done
        XCTAssertEqual(IdeaProgressSummary.rowState(idea), .working)
        idea.items[1].status = .todo
        XCTAssertEqual(IdeaProgressSummary.rowState(idea), .planning)
    }

    func testItemProgressText() throws {
        let idea = try sample()
        XCTAssertEqual(IdeaProgressSummary.itemProgress(idea.items[1]), "2/5 · Onboarding")
        XCTAssertNil(IdeaProgressSummary.itemProgress(idea.items[0]))
    }

    func testSidebarOrderPutsGraduatedLastAndNewestFirst() {
        let ids = IdeaProgressSummary.sorted(IdeaFixtures.ideas).map(\.id)
        // streamer (updated 11-24 09:30) before tiny-ledger (11-24 08:00); plant-pal graduated, last.
        XCTAssertEqual(ids, [IdeaFixtures.reactionId, "tiny-ledger", "plant-pal"])
    }

    // MARK: New idea sheet

    func testFormNeedsADescription() {
        XCTAssertEqual(NewIdeaForm.problem(name: "", description: "  \n ", attachments: 0), "Describe the idea.")
        XCTAssertNil(NewIdeaForm.problem(name: "", description: "A thing", attachments: 0))
    }

    func testFormRejectsWhatTheServerRejects() {
        XCTAssertNotNil(NewIdeaForm.problem(name: "a/b", description: "x", attachments: 0))
        XCTAssertNotNil(NewIdeaForm.problem(name: "a\\b", description: "x", attachments: 0))
        XCTAssertNotNil(NewIdeaForm.problem(name: "..", description: "x", attachments: 0))
        XCTAssertNotNil(NewIdeaForm.problem(name: String(repeating: "n", count: 121), description: "x", attachments: 0))
        XCTAssertNotNil(NewIdeaForm.problem(name: "", description: String(repeating: "d", count: 20_001), attachments: 0))
        XCTAssertNotNil(NewIdeaForm.problem(name: "", description: "x", attachments: 6))
        XCTAssertNil(NewIdeaForm.problem(name: "Tiny Ledger", description: "x", attachments: 5))
    }

    func testRequestTrimsAndDropsEmptyFields() throws {
        let r = NewIdeaForm.request(name: "  ", description: "  An idea \n", attachments: [])
        XCTAssertEqual(r.description, "An idea")
        XCTAssertNil(r.name)
        XCTAssertNil(r.attachments)
        let json = String(decoding: try JSONEncoder().encode(r), as: UTF8.self)
        XCTAssertFalse(json.contains("name"), "an empty name is left out, so the server takes it from the description")
        let full = NewIdeaForm.request(name: " Tiny Ledger ", description: "x", attachments: ["/u/1.png"])
        XCTAssertEqual(full.name, "Tiny Ledger")
        XCTAssertEqual(full.attachments, ["/u/1.png"])
    }

    // MARK: Files, estimate, Markdown

    func testIdeaFilePathEncodesLikeTheServer() {
        XCTAssertEqual(APIClient.ideaFilePath(ideaId: "streamer-reaction-extension", file: "design/brand/option-1/logo.png"),
                       "/api/ideas/streamer-reaction-extension/files/design/brand/option-1/logo.png")
        XCTAssertEqual(APIClient.ideaFilePath(ideaId: "a b", file: "docs/my plan#1.md"), "/api/ideas/a%20b/files/docs/my%20plan%231.md")
    }

    func testEstimateSummary() {
        let plan = IdeaEstimate(logos: 3, screens: 8, images: 11, secondsPerImage: 43, usdPerImageApi: 0.04, billing: "chatgpt-plan")
        XCTAssertEqual(IdeaEstimateView.summary(plan), "3 logos · 8 screens · 11 images · about 8 min · included in your ChatGPT plan")
        var api = plan
        api.billing = "api-key"
        XCTAssertTrue(IdeaEstimateView.summary(api).hasSuffix("about $0.44 on your API key"))
    }

    func testMarkdownBlocks() {
        let blocks = IdeaMarkdownDoc.blocks("""
        # Plan

        The pitch, **bold**.
        Second line.

        ## Scope
        - one
        - two

        ```
        code # not a heading
        ```
        """)
        XCTAssertEqual(blocks, [
            .heading(1, "Plan"), .paragraph("The pitch, **bold**.\nSecond line."), .heading(2, "Scope"),
            .paragraph("- one\n- two"), .code("code # not a heading"),
        ])
    }

    func testBrandColour() {
        XCTAssertNotNil(IdeaBrandCard.color("#3B82F6"))
        XCTAssertNotNil(IdeaBrandCard.color("abc"))
        XCTAssertNil(IdeaBrandCard.color("blue"))
    }

    // MARK: Store

    func testOpeningAnIdeaAndLeavingIt() {
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        XCTAssertEqual(store.ideas.count, 3, "demo mode shows the fixture ideas")
        store.openOverview()
        store.openIdea(IdeaFixtures.reactionId)
        XCTAssertEqual(store.selectedIdea?.id, IdeaFixtures.reactionId)
        XCTAssertFalse(store.showOverview, "the idea page replaces the Overview")
        store.openOverview()
        XCTAssertNil(store.selectedIdeaId, "the Overview leaves the idea page")
        store.openIdea("tiny-ledger")
        store.select(workspace: "wA")
        XCTAssertNil(store.selectedIdeaId, "a Workspace leaves the idea page")
    }

    func testIdeasEventReplacesTheList() throws {
        let store = AppStore(demo: true)
        let json = #"{"type": "ideas", "ideas": [\#(IdeaDecodingTests.sample)]}"#
        store.receive(Data(json.utf8))
        XCTAssertEqual(store.ideas.map(\.id), ["streamer-reaction-extension"])
        store.receive(Data(#"{"type": "ideas", "ideas": []}"#.utf8))
        XCTAssertEqual(store.ideas, [])
    }

    func testUpsertAddsAJustMadeIdea() throws {
        let store = AppStore(demo: true)
        var idea = try sample()
        store.upsertIdea(idea)
        idea.name = "Renamed"
        store.upsertIdea(idea)
        XCTAssertEqual(store.ideas.map(\.name), ["Renamed"])
    }
}
