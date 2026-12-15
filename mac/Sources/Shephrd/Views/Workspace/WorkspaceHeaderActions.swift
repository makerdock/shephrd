import SwiftUI

/// The Workspace header's buttons, right of the name: the drawer chip ("3 automations · Prod watch off", Automations, Prod
/// watch, Standup, Requests and the Playbook live in that side drawer, WorkspaceDrawer.swift), the ⋯ menu (Rules and
/// instructions, Automations, Skills), and the right column toggle where there is one. `compact` draws
/// the chip as its icon alone (the summary stays the tooltip and VoiceOver label), for a window too narrow for the name and the full chip side by side.
struct WorkspaceHeaderActions: View {
    var workspace: Workspace
    var detail: DetailColumn?
    var total: CGFloat
    var compact: Bool
    @Binding var drawerOpen: Bool
    /// The page's Prod watch read, shared with the drawer: the chip says whether it is off.
    var prodWatch: ProdWatchModel? = nil
    /// The ⋯ menu's page (the header owns the sheet). A binding, not a closure: SwiftUI can't compare closures, so one
    /// here made every layout pass rebuild these buttons (`IdleSettlesTests`).
    var infoPage: Binding<AgentInfoPage?> = .constant(nil)

    var body: some View {
        // `IdleSettlesTests`: a layout pass must not rebuild these (the header's `ViewThatFits` did, on every pass).
        let _ = RenderProbe.hit(compact ? "workspaceHeaderActions.compact" : "workspaceHeaderActions.full")
        HStack(spacing: 8) {
            WorkspaceDrawerChip(workspace: workspace, open: $drawerOpen, compact: compact, prodWatch: prodWatch)
            WorkspaceHeaderMenu(page: infoPage, drawerOpen: $drawerOpen)
            if let detail { DetailToggleButton(column: detail, total: total) }
        }
        .fixedSize()
    }
}
