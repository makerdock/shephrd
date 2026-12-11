import SwiftUI

/// The Workspace header's buttons, right of the name: the drawer chip ("3 scheduled · Prod watch off", Scheduled, Prod
/// watch, Standup, Requests and the Playbook live in that side drawer, WorkspaceDrawer.swift), and the right column
/// toggle where there is one, then the ⋯ menu (Rules and instructions, Schedules, Skills) at the right edge. `compact` draws the chip as its icon alone (the summary stays the tooltip and VoiceOver
/// label), for a window too narrow for the name and the full chip side by side.
struct WorkspaceHeaderActions: View {
    var workspace: Workspace
    var detail: DetailColumn?
    var total: CGFloat
    var compact: Bool
    @Binding var drawerOpen: Bool
    /// The page's Prod watch read, shared with the drawer: the chip says whether it is off.
    var prodWatch: ProdWatchModel? = nil
    /// The ⋯ menu's pages and Schedules (the header owns the sheet and the drawer).
    var openPage: (AgentInfoPage) -> Void = { _ in }
    var openSchedules: () -> Void = {}

    var body: some View {
        // `IdleSettlesTests`: a layout pass must not rebuild these (the header's `ViewThatFits` did, on every pass).
        let _ = RenderProbe.hit(compact ? "workspaceHeaderActions.compact" : "workspaceHeaderActions.full")
        HStack(spacing: 8) {
            WorkspaceDrawerChip(workspace: workspace, open: $drawerOpen, compact: compact, prodWatch: prodWatch)
            WorkspaceHeaderMenu(openPage: openPage, openSchedules: openSchedules)
            if let detail { DetailToggleButton(column: detail, total: total) }
        }
        .fixedSize()
    }
}
