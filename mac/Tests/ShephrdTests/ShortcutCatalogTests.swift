import XCTest
import SwiftUI
@testable import Shephrd

final class ShortcutCatalogTests: XCTestCase {
    func testEveryActionHasOneEntry() {
        for a in ShortcutAction.allCases {
            XCTAssertEqual(ShortcutCatalog.all.filter { $0.action == a }.count, 1, "\(a)")
        }
    }

    func testNoTwoActionsShareKeys() {
        // Search (⌘F) and Find in Page are the same keys in different views, so they are the one allowed pair.
        let allowed: Set<Set<ShortcutAction>> = [[.search, .find]]
        for (i, a) in ShortcutCatalog.all.enumerated() {
            for b in ShortcutCatalog.all[(i + 1)...] where a.key == b.key && a.modifiers == b.modifiers {
                XCTAssertTrue(allowed.contains([a.action, b.action]), "\(a.action) and \(b.action) share \(a.label)")
            }
        }
    }

    func testReturnRule() {
        XCTAssertTrue(ShortcutCatalog.returnSends([]))
        XCTAssertTrue(ShortcutCatalog.returnSends(.command))
        XCTAssertFalse(ShortcutCatalog.returnSends(.shift))
        XCTAssertFalse(ShortcutCatalog.returnSends(.option))
    }

    func testLabels() {
        XCTAssertEqual(ShortcutCatalog.for(.nextWorkspaceTyping).label, "⌥⌘↓")
        XCTAssertEqual(ShortcutCatalog.for(.jumpTo).label, "⌘K")
    }
}
