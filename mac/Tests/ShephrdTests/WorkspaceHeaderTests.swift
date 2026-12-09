import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// The Workspace agent tab header (WorkspaceHeader.swift) and the Agent tools chip. Regression: the header put the
/// name, the "Workspace agent" badge, the chip and four buttons on one row with nothing fixed, so the badge truncated
/// ("Workspace a…"), the chip's "22 MCPs · 306 skills · ⚠ 10" wrapped onto three lines and, in a narrow window, every
/// button label wrapped letter by letter. The idea page's title row had the same problem with Graduate.
@MainActor
final class WorkspaceHeaderTests: XCTestCase {
    private let summary = AgentToolsSummary(WorkspaceHeaderSnapshot.capabilities())

    private func fitting<V: View>(_ view: V, store: AppStore? = nil) -> CGSize {
        NSHostingView(rootView: view.environment(store ?? AppStore(demo: true))).fittingSize
    }

    /// The header's content width in a chat column `total` wide (40 pt each side).
    private func content(_ total: CGFloat) -> CGFloat { total - 80 }

    private func store() -> AppStore {
        let s = AppStore(demo: true)
        DemoData.load(into: s)
        s.agentCapabilities[AgentToolsChip.workspaceAgentPane(WorkspaceHeaderSnapshot.workspaceId)] = WorkspaceHeaderSnapshot.capabilities()
        return s
    }

    private func line(_ ws: Workspace, compact: Bool) -> some View {
        ProjectHeaderTitleLine(title: "Shephrd", help: "", titleMinWidth: compact ? 0 : nil) {
            WorkspaceLogoView(workspace: ws, size: 28)
        } actions: {
            WorkspaceHeaderActions(workspace: ws, detail: nil, total: 0, compact: compact,
                                   drawerOpen: .constant(false))
        }
    }

    // MARK: The chip

    func testChipTextShortensInsteadOfWrapping() {
        XCTAssertEqual(summary.text, "22 MCPs · 306 skills · ⚠ 10")
        XCTAssertEqual(summary.shortText, "22 MCPs · 306 skills")
        let oneLine = fitting(AgentToolsChipText(summary: summary).font(Theme.font(12))).height
        let squeezed = NSHostingView(rootView: AgentToolsChipText(summary: summary).font(Theme.font(12)).frame(width: 140))
        XCTAssertEqual(squeezed.fittingSize.height, oneLine, accuracy: 0.5, "the chip stays on one line when space is short")
        let tight = NSHostingView(rootView: AgentToolsChipText(summary: summary).font(Theme.font(12)).frame(width: 60))
        XCTAssertEqual(tight.fittingSize.height, oneLine, accuracy: 0.5, "it truncates rather than wrap, even when too narrow")
    }

    // MARK: Line 1

    func testNameAndLabelledActionsFitAtANormalWidth() throws {
        let s = store()
        let ws = try XCTUnwrap(s.workspaces.first)
        XCTAssertLessThanOrEqual(fitting(line(ws, compact: false), store: s).width, content(840),
                                 "the chat column of a normal window keeps the labelled buttons and the whole name")
    }

    func testActionsFoldToIconsBeforeTheNameIsSqueezed() throws {
        let s = store()
        let ws = try XCTUnwrap(s.workspaces.first)
        XCTAssertGreaterThan(fitting(line(ws, compact: false), store: s).width, content(320), "320 pt can't keep the chip's text")
        let compact = fitting(WorkspaceHeaderActions(workspace: ws, detail: nil, total: 0, compact: true,
                                                     drawerOpen: .constant(false)), store: s).width
        let name = fitting(Text("Shephrd").font(Theme.font(23, .semibold))).width
        XCTAssertLessThanOrEqual(28 + 12 + name + 16 + compact, content(420), "with icons, the name shows in full")
    }

    func testTheBadgeAndChipAreOnTheMetadataLineNotTheFirst() throws {
        // Line 1 holds only the logo, the name and the buttons: its height is one title line, not a wrapped chip.
        let s = store()
        let ws = try XCTUnwrap(s.workspaces.first)
        let full = NSHostingView(rootView: line(ws, compact: false).environment(s).frame(width: content(840)))
        XCTAssertLessThan(full.fittingSize.height, 40, "one line: nothing in it wraps")
    }

    // MARK: Ideas

    func testIdeaGraduateFoldsToAnIconBeforeTheNameBreaksMidWord() {
        let s = AppStore(demo: true)
        IdeaFixtures.load(into: s)
        guard let idea = s.ideas.first(where: { !$0.isNote && $0.graduatedTo == nil }) else { return XCTFail("no idea fixture") }
        let full = fitting(IdeaGraduateSlot(idea: idea), store: s).width
        let compact = fitting(IdeaGraduateSlot(idea: idea, compact: true), store: s).width
        XCTAssertLessThan(compact, full / 2, "compact Graduate is the icon alone")
        let block = NSHostingView(rootView: IdeaTitleBlock(idea: idea).environment(s).frame(width: 260))
        let name = fitting(Text(idea.name).font(Theme.font(23, .semibold))).height
        // This narrow, Rename · Suggest a name · Archive take a line of their own under the folder (one line, never
        // a word per line).
        let actions = fitting(Text("Rename").font(Theme.font(12, .medium))).height + 6
        // Aqua redesign: the block also holds the status sentence (wrapping to a few lines this narrow) and the pitch
        // paragraph, so their heights are allowed for; a letter-per-line Graduate would still add far more than this.
        let sentence = fitting(Text("0 of 6 ready.").font(Theme.font(15, .semibold))).height * 3 + 14
        let pitchHost = NSHostingView(rootView: Text(idea.pitch).font(Theme.font(16)).lineSpacing(5)
            .fixedSize(horizontal: false, vertical: true).frame(width: 260))
        let pitch = idea.pitch.isEmpty ? 0 : pitchHost.fittingSize.height + 20
        XCTAssertLessThan(block.fittingSize.height, name * 6 + actions + sentence + pitch, "the title row doesn't grow a letter-per-line Graduate button")
    }
}
