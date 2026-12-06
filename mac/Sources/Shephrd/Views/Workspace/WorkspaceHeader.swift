import SwiftUI

/// "lumen-app  Workspace agent   [3 scheduled · Prod watch off]" and "N sessions · M working · K need you · <agent status>".
///
/// Two lines, the same pattern as the Session/Project header (`ProjectHeader`, #155):
/// 1. The logo and the Workspace's name in full (`ProjectHeaderTitleLine`), the actions on the right
///    (`WorkspaceHeaderActions`). The actions fold to icons before the name is squeezed.
/// 2. One metadata line (`WorkspaceHeaderMeta`): the "Workspace agent" badge, the Agent tools chip (one line, never
///    wrapped), then the counts and the agent's status.
///
/// Regression: everything sat on one row with nothing fixed, so the badge truncated ("Workspace a…"), the chip wrapped
/// onto three lines and, in a narrow window, every button label wrapped letter by letter.
struct WorkspaceHeader: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    var inVoice: Bool
    /// The right column's show/hide toggle (nil: no toggle, e.g. off-screen renders).
    var detail: DetailColumn? = nil
    var total: CGFloat = 0
    /// The side drawer is open (owned by `WorkspaceAgentView`, which draws it); off-screen renders have none.
    @Binding var drawerOpen: Bool
    var prodWatch: ProdWatchModel? = nil

    init(workspace: Workspace, inVoice: Bool, detail: DetailColumn? = nil, total: CGFloat = 0,
         drawerOpen: Binding<Bool> = .constant(false), prodWatch: ProdWatchModel? = nil) {
        self.workspace = workspace
        self.inVoice = inVoice
        self.detail = detail
        self.total = total
        _drawerOpen = drawerOpen
        self.prodWatch = prodWatch
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Full labels while the name keeps its one-line width beside them, else icons.
            ViewThatFits(in: .horizontal) {
                titleLine(titleMinWidth: nil, compact: false)
                titleLine(titleMinWidth: 0, compact: true)
            }
            WorkspaceHeaderMeta(workspace: workspace, inVoice: inVoice)
        }
        .padding(.horizontal, 40)
        .padding(.top, 28)
        .padding(.bottom, 12)
        // The drawer closing (Esc, a click outside, the chip) gives the composer its focus back.
        .onChange(of: drawerOpen) { if !drawerOpen { store.requestComposerFocus(force: true) } }
    }

    private func titleLine(titleMinWidth: CGFloat?, compact: Bool) -> some View {
        ProjectHeaderTitleLine(title: workspace.displayName, help: workspace.root ?? workspace.name, titleMinWidth: titleMinWidth) {
            WorkspaceLogoView(workspace: workspace, size: 28).padding(.top, 2)
        } actions: {
            WorkspaceHeaderActions(workspace: workspace, detail: detail, total: total, compact: compact,
                                   drawerOpen: $drawerOpen, prodWatch: prodWatch)
        }
    }
}
