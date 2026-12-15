import SwiftUI

/// "lumen-app  Workspace agent   [3 automations · Prod watch off]" and "N sessions · M working · K need you · <agent status>".
///
/// Two lines, the same pattern as the Session/Project header (`ProjectHeader`, #155):
/// 1. The logo and the Workspace's name in full (`ProjectHeaderTitleLine`), the actions on the right
///    (`WorkspaceHeaderActions`). The actions fold to icons before the name is squeezed.
/// 2. One metadata line (`WorkspaceHeaderMeta`): the "Workspace agent" badge, the Agent tools chip (one line, never
///    wrapped), then the counts and the agent's status.
///
/// Regression: everything sat on one row with nothing fixed, so the badge truncated ("Workspace a…"), the chip wrapped
/// onto three lines and, in a narrow window, every button label wrapped letter by letter.
///
/// Aqua redesign: line 1 is the Workspace's name as the page title, very large and tight (the mock's `h1`), with the
/// drawer chip as an outlined capsule on the right; the logo is no longer drawn here (the sidebar row carries it).
/// Line 2 is the status sentence ("3 sessions, 1 working. 2 need you. Workspace agent idle"), then the chips. The
/// title is one line: it shrinks before it truncates, after the actions have folded to icons.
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
    @AppStorage(DrawerSection.storageKey) private var drawerOpenRaw = DrawerSection.defaultOpen
    /// The ⋯ menu's viewer (Rules and instructions, Skills); the Agent tools chip opens it on Skills.
    @State private var infoPage: AgentInfoPage?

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
        VStack(alignment: .leading, spacing: 12) {
            // Full labels while the name keeps its one-line width beside them, else icons.
            ViewThatFits(in: .horizontal) {
                titleLine(titleMinWidth: nil, compact: false)
                titleLine(titleMinWidth: 0, compact: true)
            }
            WorkspaceHeaderMeta(workspace: workspace, inVoice: inVoice, openSkills: { infoPage = .skills })
        }
        .padding(.horizontal, 40)
        .padding(.top, 30)
        .padding(.bottom, 16)
        .sheet(item: $infoPage) { page in AgentInfoSheet(workspace: workspace, page: page) }
        // The drawer closing (Esc, a click outside, the chip) gives the composer its focus back.
        .onChange(of: drawerOpen) { if !drawerOpen { store.requestComposerFocus(force: true) } }
    }

    private func titleLine(titleMinWidth: CGFloat?, compact: Bool) -> some View {
        // Was `ProjectHeaderTitleLine` (23 pt title, the logo before it); the Session/Project header still uses that.
        // `titleMinWidth` nil: the title at its full one-line size (so `ViewThatFits` folds the actions first); 0: it
        // may shrink to fit beside the icons.
        HStack(alignment: .top, spacing: 16) {
            Text(workspace.displayName)
                .font(Theme.font(Self.titleSize, .bold)).tracking(-Self.titleSize * 0.055)
                .foregroundStyle(Theme.textStrong)
                .lineLimit(1).truncationMode(.tail)
                .minimumScaleFactor(titleMinWidth == nil ? 1 : 0.4)
                .help(workspace.root ?? workspace.name)
                .accessibilityAddTraits(.isHeader)
                // The glyphs' own side bearing: pull the title to the column's edge, as the mock does.
                .padding(.leading, -3)
                .frame(maxWidth: .infinity, alignment: .leading)
            WorkspaceHeaderActions(workspace: workspace, detail: detail, total: total, compact: compact,
                                   drawerOpen: $drawerOpen, prodWatch: prodWatch,
                                   openPage: { infoPage = $0 }, openAutomations: openAutomations)
                .padding(.top, 10)
        }
    }

    /// ⋯ → Automations: the drawer on its Automations card, the view the "N automations" chip opens.
    private func openAutomations() {
        var open = DrawerSection.parse(drawerOpenRaw)
        open.insert(DrawerSection.scheduled.rawValue)
        drawerOpenRaw = DrawerSection.raw(open)
        withAnimation(DrawerMotion.slide) { drawerOpen = true }
    }

    /// The page title's size (the mock's `h1` is 72 px in a wider column).
    static let titleSize: CGFloat = 60
}
