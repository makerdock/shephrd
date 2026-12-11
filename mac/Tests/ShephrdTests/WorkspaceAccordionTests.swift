import XCTest
@testable import Shephrd

/// The Workspace right column's exclusive accordion: the one-always-open rule and the per-Workspace stored choice.
final class WorkspaceAccordionTests: XCTestCase {
    private var suite = ""
    private var defaults: UserDefaults!

    override func setUp() {
        suite = "dev.shephrd.tests.accordion.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suite)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suite)
    }

    func testNothingStoredOpensNeedsYou() {
        XCTAssertEqual(WorkspaceAccordionSection.stored("wA", defaults: defaults), .needsYou)
    }

    func testStoredChoiceIsPerWorkspace() {
        WorkspaceAccordionSection.store(.artifacts, for: "wA", defaults: defaults)
        WorkspaceAccordionSection.store(.prs, for: "wB", defaults: defaults)
        XCTAssertEqual(WorkspaceAccordionSection.stored("wA", defaults: defaults), .artifacts)
        XCTAssertEqual(WorkspaceAccordionSection.stored("wB", defaults: defaults), .prs)
    }

    func testStoredAllClosedMigratesToNeedsYou() {
        defaults.set("", forKey: WorkspaceAccordionSection.storageKey("wA"))
        XCTAssertEqual(WorkspaceAccordionSection.stored("wA", defaults: defaults), .needsYou)
        XCTAssertEqual(defaults.string(forKey: WorkspaceAccordionSection.storageKey("wA")), "needsYou")
    }

    func testStoredGarbageOpensNeedsYou() {
        defaults.set("none", forKey: WorkspaceAccordionSection.storageKey("wA"))
        XCTAssertEqual(WorkspaceAccordionSection.stored("wA", defaults: defaults), .needsYou)
    }

    func testTogglingOffPrsOpensNeedsYou() {
        XCTAssertEqual(WorkspaceAccordionSection.afterTapping(.prs, open: .prs), .needsYou)
    }

    func testTogglingOffArtifactsOpensNeedsYou() {
        XCTAssertEqual(WorkspaceAccordionSection.afterTapping(.artifacts, open: .artifacts), .needsYou)
    }

    func testTappingOpenNeedsYouKeepsItOpen() {
        XCTAssertEqual(WorkspaceAccordionSection.afterTapping(.needsYou, open: .needsYou), .needsYou)
    }

    func testTappingAClosedSectionOpensIt() {
        XCTAssertEqual(WorkspaceAccordionSection.afterTapping(.prs, open: .needsYou), .prs)
        XCTAssertEqual(WorkspaceAccordionSection.afterTapping(.artifacts, open: .prs), .artifacts)
        XCTAssertEqual(WorkspaceAccordionSection.afterTapping(.needsYou, open: .artifacts), .needsYou)
    }

    func testNeedsFoldAnimatesItsFold() {
        var fold = NeedsFold(fold: 0, blurs: true)
        fold.animatableData = 0.5
        XCTAssertEqual(fold.fold, 0.5)
        XCTAssertEqual(NeedsFold.radius, 7)
    }
}
