import XCTest
@testable import Shephrd

/// The Workspace right column's exclusive accordion: the default open section and the per-Workspace stored choice.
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

    func testDefaultIsNeedsYouOnlyWhileSomethingWaits() {
        XCTAssertEqual(WorkspaceAccordionSection.defaultOpen(waiting: true), .needsYou)
        XCTAssertEqual(WorkspaceAccordionSection.defaultOpen(waiting: false), .prs)
    }

    func testNothingStoredIsNil() {
        XCTAssertNil(WorkspaceAccordionSection.stored("wA", defaults: defaults))
    }

    func testStoredChoiceIsPerWorkspace() {
        WorkspaceAccordionSection.store(.artifacts, for: "wA", defaults: defaults)
        WorkspaceAccordionSection.store(.needsYou, for: "wB", defaults: defaults)
        XCTAssertEqual(WorkspaceAccordionSection.stored("wA", defaults: defaults), .some(.artifacts))
        XCTAssertEqual(WorkspaceAccordionSection.stored("wB", defaults: defaults), .some(.needsYou))
    }

    func testAllClosedIsStoredAsAChoice() {
        WorkspaceAccordionSection.store(nil, for: "wA", defaults: defaults)
        XCTAssertEqual(WorkspaceAccordionSection.stored("wA", defaults: defaults), .some(nil))
    }

    func testNeedsFoldAnimatesItsFold() {
        var fold = NeedsFold(fold: 0, blurs: true)
        fold.animatableData = 0.5
        XCTAssertEqual(fold.fold, 0.5)
        XCTAssertEqual(NeedsFold.radius, 7)
    }
}
