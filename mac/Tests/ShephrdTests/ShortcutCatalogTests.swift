import XCTest
import SwiftUI
@testable import Shephrd

final class ShortcutCatalogTests: XCTestCase {
    func testEveryActionHasOneEntry() {
        for a in ShortcutAction.allCases {
            XCTAssertEqual(ShortcutCatalog.all.filter { $0.action == a }.count, 1, "\(a)")
        }
    }

    /// Two actions that can be on the same platform never share keys, except the pairs that live in different views.
    func testNoTwoActionsShareKeys() {
        for (i, a) in ShortcutCatalog.all.enumerated() {
            for b in ShortcutCatalog.all[(i + 1)...]
            where a.key == b.key && a.modifiers == b.modifiers && a.platform.includes(b.platform) {
                XCTAssertTrue(ShortcutCatalog.sharedKeys.contains([a.action, b.action]), "\(a.action) and \(b.action) share \(a.label)")
            }
        }
    }

    /// The Mac's menu reads every key from the catalog: no `.keyboardShortcut(` literal left in `ShephrdCommands`.
    func testMacMenuHasNoLiteralKeys() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/Shephrd/App/ShephrdApp.swift")
        let text = try String(contentsOf: source, encoding: .utf8)
        let start = try XCTUnwrap(text.range(of: "struct ShephrdCommands"))
        let end = text.range(of: "struct SettingsView", range: start.upperBound..<text.endIndex)?.lowerBound ?? text.endIndex
        let commands = text[start.lowerBound..<end]
        XCTAssertFalse(commands.contains(".keyboardShortcut("), "ShephrdCommands binds a key outside ShortcutCatalog")
        XCTAssertTrue(commands.contains(".shortcut(.jumpTo)"))
    }

    /// Nothing the phone binds is one of the keys iOS keeps for itself.
    func testPhoneAvoidsSystemKeys() {
        let system: [(KeyEquivalent, EventModifiers)] = [("h", .command), (" ", .command), ("\t", .command),
                                                        ("3", [.command, .shift]), ("4", [.command, .shift]),
                                                        ("h", [.command, .shift]), ("d", [.command, .option])]
        for s in ShortcutCatalog.on(.phone) {
            XCTAssertFalse(system.contains { $0.0 == s.key && $0.1 == s.modifiers }, "\(s.action) uses a system key \(s.label)")
        }
    }

    func testPlatforms() {
        let phone = Set(ShortcutCatalog.on(.phone).map(\.action))
        let mac = Set(ShortcutCatalog.on(.mac).map(\.action))
        XCTAssertTrue(phone.contains(.jumpTo) && mac.contains(.jumpTo))
        // Off the phone's LAN allowlist, so never bound there.
        XCTAssertFalse(phone.contains(.closeTab))
        XCTAssertFalse(phone.contains(.playbook))
        XCTAssertFalse(phone.contains(.bookTime))
        XCTAssertFalse(mac.contains(.find))
    }

    /// ⌃⌘S stays the left sidebar's, ⌘\\ the side chat's; the screenshot key is not one macOS keeps (⇧⌘3/4/5, ⌘Space...).
    func testSidebarKeysAndTheScreenshotKey() {
        XCTAssertEqual(ShortcutCatalog.for(.toggleSidebar).label, "⌃⌘S")
        XCTAssertEqual(ShortcutCatalog.for(.toggleSideChat).label, "⌘\\")
        XCTAssertEqual(ShortcutCatalog.for(.attachScreenshot).label, "⇧⌘2")
        XCTAssertEqual(ShortcutCatalog.for(.showShortcuts).label, "⌘/")
        let system: [(KeyEquivalent, EventModifiers)] = [("3", [.command, .shift]), ("4", [.command, .shift]), ("5", [.command, .shift]),
                                                        ("6", [.command, .shift]), (" ", .command), ("\t", .command), ("q", .command)]
        for s in ShortcutCatalog.on(.mac) {
            XCTAssertFalse(system.contains { $0.0 == s.key && $0.1 == s.modifiers }, "\(s.action) uses a system key \(s.label)")
        }
        XCTAssertFalse(ShortcutCatalog.on(.phone).contains { $0.action == .attachScreenshot || $0.action == .showShortcuts })
    }

    /// The help sheet lists every Mac shortcut, once.
    func testHelpListsEveryMacShortcutOnce() {
        let listed = ShortcutsHelp.sections.flatMap(\.actions)
        XCTAssertEqual(listed.count, Set(listed).count, "an action is in two groups")
        XCTAssertEqual(Set(listed), Set(ShortcutCatalog.on(.mac).map(\.action)))
    }

    /// The toolbar buttons' tooltips read the catalog; none spells a glyph out.
    func testTooltipsReadTheCatalog() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/Shephrd/Views/Shell/ShellChrome.swift")
        let text = try String(contentsOf: source, encoding: .utf8)
        XCTAssertFalse(text.contains("(⌃⌘S)") || text.contains("(⌘\\)"), "a tooltip hard-codes a shortcut")
    }

    func testReturnRule() {
        XCTAssertTrue(ShortcutCatalog.returnSends([]))
        XCTAssertTrue(ShortcutCatalog.returnSends(.command))
        XCTAssertFalse(ShortcutCatalog.returnSends(.shift))
        XCTAssertFalse(ShortcutCatalog.returnSends(.option))
        XCTAssertEqual(Composer.returnAction(.shift), .newline)
    }

    func testAdjacent() {
        let pages = ["overview", "a", "b"]
        XCTAssertEqual(ShortcutCatalog.adjacent(pages, from: "a", by: 1), "b")
        XCTAssertEqual(ShortcutCatalog.adjacent(pages, from: "a", by: -1), "overview")
        XCTAssertNil(ShortcutCatalog.adjacent(pages, from: "b", by: 1))
        XCTAssertNil(ShortcutCatalog.adjacent(pages, from: "overview", by: -1))
        XCTAssertEqual(ShortcutCatalog.adjacent(pages, from: "gone", by: 1), "a")
        XCTAssertNil(ShortcutCatalog.adjacent([String](), from: nil, by: 1))
    }

    func testLabels() {
        XCTAssertEqual(ShortcutCatalog.for(.nextWorkspaceTyping).label, "⌥⌘↓")
        XCTAssertEqual(ShortcutCatalog.for(.jumpTo).label, "⌘K")
        XCTAssertEqual(ShortcutCatalog.for(.bookTime).label, "⇧⌘B")
        XCTAssertEqual(ShortcutCatalog.for(.dismiss).label, "esc")
    }
}
