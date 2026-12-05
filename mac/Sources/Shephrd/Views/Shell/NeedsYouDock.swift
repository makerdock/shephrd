import SwiftUI

// "Needs you" as a floating, collapsible bar inside the page (#177): the Workspace agent tab and the Overview. It is
// part of the page, not the window shell, so with the side chat open the window reads content | Needs you | side chat.
// Collapsed state is `LayoutPrefs.needsYouCollapsed` (⌥⌘N), shared by both pages and kept across relaunches.

/// The bar's geometry. Pure, so `NeedsYouDockTests` pins it.
enum NeedsYouDockLayout {
    /// The panel's own width (the cards inside lay out at `width - 24`, above their 300 pt floor).
    static let width: CGFloat = 340
    /// The page keeps at least this much beside the expanded panel; below it the panel floats over the page instead.
    static let minPage: CGFloat = 400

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
                    .transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .overlay(alignment: .topTrailing) {
            if !collapsed && floats {
                bar(overPage: true)
                    .transition(.move(edge: .trailing).combined(with: .opacity))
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
            Text("Needs you").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
            if count > 0 { AttentionBadge(count: count) }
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

    var body: some View {
        Button { layout?.showNeedsYou() } label: {
            HStack(spacing: 6) {
                Image(systemName: "tray").font(.system(size: 11.5)).foregroundStyle(count > 0 ? Theme.warning : Theme.icon)
                Text("Needs you").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong)
                if count > 0 {
                    Text("\(count)").font(Theme.font(11, .bold)).monospacedDigit().foregroundStyle(Theme.page)
                        .padding(.horizontal, 5).frame(minWidth: 17, minHeight: 17)
                        .background(Capsule().fill(Theme.warning))
                }
            }
            .padding(.leading, 10).padding(.trailing, count > 0 ? 5 : 10).padding(.vertical, 5)
            .background(Capsule().fill(count > 0 ? Theme.warning.opacity(0.14) : Theme.chrome))
            .background(Capsule().fill(Theme.chrome))
            .overlay(Capsule().strokeBorder(count > 0 ? Theme.warning.opacity(0.35) : Theme.edge))
            .shadow(color: .black.opacity(0.28), radius: 8, y: 2)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .focusEffectDisabled()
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
                HStack(spacing: 8) {
                    Image(systemName: "sparkles").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.warning)
                        .frame(width: 18, height: 18)
                        .background(RoundedRectangle(cornerRadius: 5).fill(Theme.warning.opacity(0.14)))
                    Text("Supervisor").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                    Text("\(count) waiting").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                    Spacer(minLength: 0)
                }
                NeedsYouView(scope: Supervisor.id)
            }
        }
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
                HStack(spacing: 8) {
                    Image(systemName: "desktopcomputer").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.warning)
                        .frame(width: 18, height: 18)
                        .background(RoundedRectangle(cornerRadius: 5).fill(Theme.warning.opacity(0.14)))
                    Text("This Mac").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                    Text("\(count) waiting").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                    Spacer(minLength: 0)
                }
                NeedsYouView(scope: SystemCards.scope)
            }
        }
    }
}
