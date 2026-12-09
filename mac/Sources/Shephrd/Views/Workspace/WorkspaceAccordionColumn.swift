import SwiftUI

/// The Workspace agent tab's right column as an accordion: "Needs you", "PRs" and "Artifacts", each a sticky header over
/// a content area that scrolls inside its own bounded region. The column fills its height and the open sections share it
/// equally; a closed one is just its header. Needs you opens by default while anything waits (and again when something
/// new arrives after it was empty). Looks are unchanged: the aqua field only while something waits, paper elsewhere.
enum WorkspaceAccordionSection: String, CaseIterable {
    case needsYou, prs, artifacts

    var title: String {
        switch self {
        case .needsYou: return "Needs you"
        case .prs: return "PRs"
        case .artifacts: return "Artifacts"
        }
    }

    /// The sections open when the column first appears: Needs you only while anything waits.
    static func initiallyOpen(waiting: Bool) -> Set<WorkspaceAccordionSection> {
        waiting ? Set(allCases) : [.prs, .artifacts]
    }
}

struct WorkspaceAccordionColumn: View {
    @Environment(AppStore.self) private var store
    @Environment(LayoutPrefs.self) private var layout: LayoutPrefs?
    var workspace: Workspace
    @State private var open: Set<WorkspaceAccordionSection>

    init(workspace: Workspace, open: Set<WorkspaceAccordionSection>? = nil) {
        self.workspace = workspace
        // Nothing is known of the queue before the environment exists: `onAppear` settles the default.
        _open = State(initialValue: open ?? [.prs, .artifacts])
    }

    private var count: Int { store.attentionItems(workspace.id).count + store.systemCards.count }

    var body: some View {
        let waiting = count > 0
        VStack(spacing: 0) {
            section(.needsYou, onField: waiting, count: count) {
                ScrollViewReader { proxy in
                    ScrollView {
                        WorkspaceNeedsField(workspace: workspace, count: count, showsCollapse: false)
                    }
                    .scrollIndicators(.never)
                    .onChange(of: store.needsYouFocus?.token, initial: true) {
                        guard store.needsYouFocus?.workspaceId == workspace.id else { return }
                        withAnimation(Motion.standard) { _ = open.insert(.needsYou) }
                        withAnimation(Motion.standard) { proxy.scrollTo("needs-you", anchor: .top) }
                    }
                    .onChange(of: store.focusNeedsYou) {
                        withAnimation(Motion.standard) { _ = open.insert(.needsYou); proxy.scrollTo("needs-you", anchor: .top) }
                    }
                }
            }
            section(.prs, count: store.workspacePrs[workspace.id]?.count) {
                ScrollView {
                    WorkspacePullRequestsSection(workspaceId: workspace.id, showsHead: false).padding(.horizontal, 20).padding(.bottom, 16)
                }
                .scrollIndicators(.never)
            }
            section(.artifacts, count: store.artifacts[workspace.id]?.count) {
                ScrollView {
                    WorkspaceArtifactsSection(workspace: workspace, showsHead: false).padding(.horizontal, 20).padding(.bottom, 16)
                }
                .scrollIndicators(.never)
            }
        }
        // On the column, not the section: the section draws nothing (so runs no task) until the first read is in.
        .loadsWorkspacePullRequests(workspace.id)
        .onAppear { if waiting { open.insert(.needsYou) } }
        // Something arrived after an empty queue: open Needs you so it is seen.
        .onChange(of: waiting) { _, now in
            if now { withAnimation(Motion.standard) { _ = open.insert(.needsYou) } }
        }
    }

    @ViewBuilder
    private func section<Content: View>(_ kind: WorkspaceAccordionSection, onField: Bool = false, count: Int?, @ViewBuilder content: () -> Content) -> some View {
        let isOpen = open.contains(kind)
        let ink = NeedsInk(onField: onField)
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Button {
                    withAnimation(Motion.standard) {
                        if isOpen { open.remove(kind) } else { open.insert(kind) }
                    }
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold))
                            .rotationEffect(.degrees(isOpen ? 90 : 0)).frame(width: 12)
                            .foregroundStyle(ink.muted)
                        Text(kind.title).font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(ink.strong)
                        if let count, count > 0 {
                            Text("\(count)").font(Theme.font(13, .medium)).foregroundStyle(ink.muted).monospacedDigit()
                                .contentTransition(.numericText())
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(kind.title)
                .accessibilityValue(isOpen ? "expanded" : "collapsed")
                .accessibilityAddTraits(.isHeader)
                if kind == .needsYou {
                    // The whole column's collapse (⌥⌘N / the layout toggle) stays on the first header.
                    Button { layout?.toggleNeedsYou() } label: {
                        Image(systemName: "sidebar.right").font(.system(size: 12)).frame(width: 28, height: 24)
                            .foregroundStyle(ink.muted).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).focusEffectDisabled()
                    .help("Collapse Needs you (⌥⌘N)")
                    .accessibilityLabel("Collapse Needs you")
                }
            }
            .padding(.horizontal, 20).padding(.vertical, 12)
            if isOpen {
                content().frame(maxHeight: .infinity)
                    .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: isOpen ? .infinity : nil, alignment: .top)
        .environment(\.onNeedsField, onField)
        .background((onField ? Theme.field : Color.clear))
        .overlay(alignment: .bottom) { if !onField { Rectangle().fill(Theme.line).frame(height: 1) } }
        .clipped()
        .motion(Motion.standard, value: onField)
    }
}
