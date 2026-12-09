import SwiftUI

// "Needs you" as a floating, collapsible bar inside the page (#177): the Workspace agent tab and the Overview. It is
// part of the page, not the window shell, so with the side chat open the window reads content | Needs you | side chat.
// Collapsed state is `LayoutPrefs.needsYouCollapsed` (⌥⌘N), shared by both pages and kept across relaunches.

/// The bar's geometry. Pure, so `NeedsYouDockTests` pins it.
enum NeedsYouDockLayout {
    /// The panel's own width (the cards inside lay out at `width - 24`, above their 300 pt floor).
    /// (400 since the user asked for a wider column; it was 340.)
    static let width: CGFloat = 400
    /// The page keeps at least this much beside the expanded panel; below it the panel floats over the page instead.
    /// (380, down from 400, with the panel at 400: the default 1440 window with the sidebar and side chat open leaves
    /// the page 388, and the three still sit side by side there, `LayoutPrefsTests`.)
    static let minPage: CGFloat = 380

    /// What the panel takes from the page when it sits beside it: its width and the inset gap on its trailing side
    /// (the leading gap is the page's own padding).
    static var slot: CGFloat { width + Theme.panelInset }

    /// Too narrow to put the panel beside the page: expanded, it floats over the page's trailing edge.
    static func floats(total: CGFloat) -> Bool { total - slot < minPage }

    /// How tall a floating panel may be while leaving `bottomClearance` (the chat composer, on the Workspace tab)
    /// uncovered at the page's bottom edge. The panel's own top and bottom insets are the other two gaps.
    static func floatingMaxHeight(totalHeight: CGFloat, bottomClearance: CGFloat) -> CGFloat {
        max(0, totalHeight - bottomClearance - 2 * Theme.panelInset)
    }

    /// The page's width beside the bar (`total` when it is collapsed or floating over the page).
    static func pageWidth(total: CGFloat, collapsed: Bool) -> CGFloat {
        collapsed || floats(total: total) ? total : total - slot
    }
}

/// The page with the Needs-you panel at its trailing edge: expanded, an inset floating panel the page reflows beside
/// (or, in a page too narrow for both, over the page's trailing edge, deeper shadow); collapsed, nothing (the caller
/// puts a `NeedsYouPill` where it fits its header). `total` is the page's width from the caller's `GeometryReader`; no
/// state is written from it, so there is no layout feedback loop.
///
/// The page gets its width as a number (`NeedsYouDockLayout.pageWidth`), not `maxWidth: .infinity`. A flexible page
/// makes the `HStack` probe it at 0 and at infinite width on every layout pass to learn how flexible it is. Those
/// probes reach the Workspace header's `ViewThatFits`, which rebuilt its other candidate (the full row of buttons, with
/// hover, tooltips and popovers) on each pass, and the chat's lazy transcript, which re-measured its rows and asked
/// for another update. On a visible window that kept the main thread at ~100% with nothing changing
/// (`IdleSettlesTests`).
struct NeedsYouDock<Page: View, Panel: View>: View {
    var collapsed: Bool
    var total: CGFloat
    /// The page's height, used only when the panel floats over it.
    var height: CGFloat
    /// Bottom room the floating panel must leave uncovered (the chat composer's measured height; 0 where there is none).
    var bottomClearance: CGFloat = 0
    @ViewBuilder var page: Page
    @ViewBuilder var panel: Panel

    var body: some View {
        let floats = NeedsYouDockLayout.floats(total: total)
        // Top-aligned: in a snapshot the panel drops its scroll view (`renderingSnapshot`) and can grow taller than the
        // page; centred, it pushed the page down and its chat composer off the bottom of the render.
        HStack(alignment: .top, spacing: 0) {
            page
                .frame(width: NeedsYouDockLayout.pageWidth(total: total, collapsed: collapsed), alignment: .topLeading)
                .frame(maxHeight: .infinity, alignment: .topLeading)
            if !collapsed && !floats {
                bar(overPage: false)
                    .motionTransition(Motion.panel(.trailing))
            }
        }
        .overlay(alignment: .topTrailing) {
            if !collapsed && floats {
                bar(overPage: true)
                    .motionTransition(Motion.panel(.trailing))
            }
        }
        .clipped()
    }

    private func bar(overPage: Bool) -> some View {
        panel
            .frame(width: NeedsYouDockLayout.width)
            .frame(maxHeight: overPage ? NeedsYouDockLayout.floatingMaxHeight(totalHeight: height, bottomClearance: bottomClearance) : .infinity,
                   alignment: .top)
            .floatingPanel(overPage: overPage)
            .padding(.vertical, Theme.panelInset)
            .padding(.trailing, Theme.panelInset)
            .padding(.leading, overPage ? Theme.panelInset : 0)
    }
}

/// The panel's title row: "Needs you" and its count, then the collapse button.
struct NeedsYouBarHeader: View {
    var count: Int

    var body: some View {
        HStack(spacing: 8) {
            Text("Needs you").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
            if count > 0 { AttentionBadge(count: count).motionTransition(Motion.overlay) }
            Spacer()
            NeedsYouCollapseButton()
        }
        .frame(height: 22)
    }
}

/// Collapses the expanded panel into its pill.
struct NeedsYouCollapseButton: View {
    @Environment(LayoutPrefs.self) private var layout: LayoutPrefs?

    var body: some View {
        Button { layout?.toggleNeedsYou() } label: {
            Image(systemName: "sidebar.right").font(.system(size: 12))
        }
        .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.text, horizontal: 7, vertical: 4))
        .focusEffectDisabled()
        .help("Collapse Needs you (⌥⌘N)")
        .accessibilityLabel("Collapse Needs you")
    }
}

/// The collapsed bar: a small floating pill, "Needs you" with its count (amber while anything waits). Click expands.
/// The count is read here, in the pill's own body, so a new card re-evaluates the pill and not the page.
struct NeedsYouPill: View {
    @Environment(LayoutPrefs.self) private var layout: LayoutPrefs?
    var count: Int
    @State private var hovering = false

    var body: some View {
        // Aqua redesign: while anything waits it is the aqua capsule (`field`, `onField` text): the one control on the
        // page that leads to what needs you. With nothing waiting it is a quiet outlined capsule on paper. No shadow.
        Button { layout?.showNeedsYou() } label: {
            HStack(spacing: 7) {
                Text("Needs you").font(Theme.font(13, count > 0 ? .semibold : .medium))
                    .foregroundStyle(count > 0 ? Theme.onField : Theme.text)
                if count > 0 {
                    Text("\(count)").font(Theme.font(12, .bold)).monospacedDigit().foregroundStyle(Theme.onField)
                        .contentTransition(.numericText())
                }
            }
            .padding(.horizontal, 13)
            .frame(height: 30)
            .background(Capsule().fill(count > 0 ? Theme.field : Theme.page))
            .overlay(Capsule().strokeBorder(count > 0 ? Color.clear : (hovering ? Theme.ink : Theme.line)))
            .contentShape(Capsule())
            .offset(y: hovering ? -1 : 0)
        }
        .buttonStyle(.plain)
        .focusEffectDisabled()
        .onHover { hovering = $0 }
        .motion(Motion.quick, value: hovering)
        .motion(Motion.quick, value: count)
        .help("Show Needs you (⌥⌘N)")
        .accessibilityLabel(count > 0 ? "Show Needs you, \(count) waiting" : "Show Needs you")
    }
}

/// The Workspace agent tab's pill: its Workspace's count.
struct WorkspaceNeedsYouPill: View {
    @Environment(AppStore.self) private var store
    var workspaceId: String

    // The load guard's system cards (#181) count too: the bar shows them above this Workspace's.
    var body: some View { NeedsYouPill(count: store.attentionItems(workspaceId).count + store.systemCards.count) }
}

/// The Supervisor's own Needs-you cards (`ask_decision` from its chat, T9) as one group in the Overview's Needs-you bar:
/// a "Supervisor" heading over one paged card, like a Workspace's. They belong to no Workspace. Nothing when none are open.
struct SupervisorNeedsYouGroup: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let count = store.supervisorCards.count
        if count > 0 {
            VStack(alignment: .leading, spacing: 8) {
                NeedsYouGroupHead(title: "Supervisor", count: count)
                NeedsYouView(scope: Supervisor.id)
            }
            .motionTransition(Motion.item)
        }
    }
}

/// A group's heading in the Needs-you bar (the mock's `.fld .grp`): its name, bold and tight, and "N waiting". It
/// draws in the field's inks when the bar is the aqua field (`\.onNeedsField`), else in the page's. No glyph, no tint.
private struct NeedsYouGroupHead: View {
    @Environment(\.onNeedsField) private var onField
    var title: String
    var count: Int

    var body: some View {
        let ink = NeedsInk(onField: onField)
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title).font(Theme.font(18, .bold)).tracking(-0.5).foregroundStyle(ink.strong)
            Text("\(count) waiting").font(Theme.font(12)).foregroundStyle(ink.muted)
                .contentTransition(.numericText())
            Spacer(minLength: 0)
        }
        .motion(Motion.quick, value: count)
    }
}

/// The load guard's system cards (#181: disk, simulators, an overloaded Mac) as one group in the floating Needs-you bar,
/// on the Overview and on every Workspace agent tab: they belong to this Mac, not to a Workspace. Report-only cards
/// (`AttentionItem.isSystemCard`: Dismiss is their one action), drawn by the same `NeedsYouView`. Nothing when none are open.
struct SystemNeedsYouGroup: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let count = store.systemCards.count
        if count > 0 {
            VStack(alignment: .leading, spacing: 8) {
                NeedsYouGroupHead(title: "This Mac", count: count)
                NeedsYouView(scope: SystemCards.scope)
            }
            .motionTransition(Motion.item)
        }
    }
}
