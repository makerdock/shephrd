import SwiftUI

/// The Session/Project tab's header, two lines:
/// 1. The title (wraps to a second line when long) and, on the right, the actions (`ProjectHeaderActions`).
/// 2. One metadata line (`ProjectHeaderMeta`): status pill, PR, branch, agents running, started, PRs merged.
///
/// The actions fold to icons before the title is squeezed below `titleMinWidth`; the title only truncates after
/// two lines at that width.
///
/// Aqua redesign (mock `app-session.html`, `.head`): three parts now. The quiet line on top (`ProjectHeaderMeta`:
/// "Session", the branch in mono, harness and runner), the title large (`titleSize`, smaller than a Workspace title)
/// with the actions as outlined capsules, and the status sentence (`ProjectHeaderSentence`). The wave bars
/// (`WaveProgress`) follow, drawn by `ProjectView`.
struct ProjectHeader: View {
    @Environment(AppStore.self) private var store
    var orchestrator: Orchestrator
    var plan: ProjectPlan?
    /// The detail column's show/hide toggle (nil: no toggle).
    var detail: DetailColumn? = nil
    var total: CGFloat = 0

    /// Below this the title would wrap after a word or two: fold the actions to icons first.
    static let titleMinWidth: CGFloat = 360
    /// The Session title's size (the mock's `h1.s` is 46 px; a Workspace title is larger).
    static let titleSize: CGFloat = 44
    /// The header's side margin, shared with the chat under it (the mock's 40 px).
    static let margin: CGFloat = 40

    var body: some View {
        let facts = ProjectHeaderFacts(orchestrator: orchestrator, plan: plan, reviewPR: store.reviewPR(for: orchestrator),
                                       running: store.runningAgents(in: orchestrator))
        VStack(alignment: .leading, spacing: 12) {
            ProjectHeaderMeta(facts: facts, sessionPath: orchestrator.session?.path)
            // Full labels when the title keeps at least `titleMinWidth` beside them, else icons.
            ViewThatFits(in: .horizontal) {
                ProjectHeaderTitleLine(title: plan?.title ?? orchestrator.displayName, help: orchestrator.name,
                                       titleMinWidth: Self.titleMinWidth, titleSize: Self.titleSize) {
                    ProjectHeaderActions(orchestrator: orchestrator, detail: detail, total: total, compact: false)
                }
                ProjectHeaderTitleLine(title: plan?.title ?? orchestrator.displayName, help: orchestrator.name, titleMinWidth: 0,
                                       titleSize: Self.titleSize) {
                    ProjectHeaderActions(orchestrator: orchestrator, detail: detail, total: total, compact: true)
                }
            }
            ProjectHeaderSentence(facts: facts)
        }
        .padding(.horizontal, Self.margin)
        .padding(.top, 30)
    }
}
