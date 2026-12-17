import SwiftUI

/// The Workspace agent tab's right column as an exclusive accordion: "Needs you" (the aqua field), "PRs" and
/// "Artifacts". Exactly one section is open at any time, never none: opening one closes the others, and clicking the
/// open PRs / Artifacts header opens Needs you instead (clicking Needs you while it is open does nothing). Each section
/// is a sticky header over a content area that scrolls inside its own bounded region; the open one takes the column's
/// remaining height, a closed one is a compact header strip (Needs you stays an aqua strip with its count while
/// anything waits). The open section is remembered per Workspace; with no usable stored choice it is Needs you. A card
/// arriving after an empty queue, or a notification / `focusNeedsYou`, opens Needs you without changing the stored
/// choice.
enum WorkspaceAccordionSection: String, CaseIterable {
    case needsYou, sessions, prs, artifacts

    var title: String {
        switch self {
        case .needsYou: return "Inbox"
        case .sessions: return "Sessions"
        case .prs: return "PRs"
        case .artifacts: return "Artifacts"
        }
    }

    /// The section open when nothing usable is stored for the Workspace.
    static let defaultOpen = WorkspaceAccordionSection.needsYou

    /// The section a header click leaves open: the tapped one, or Needs you when it was the open one already.
    static func afterTapping(_ tapped: WorkspaceAccordionSection, open: WorkspaceAccordionSection) -> WorkspaceAccordionSection {
        tapped == open ? .needsYou : tapped
    }

    /// UserDefaults key of the open section for one Workspace; the value is a raw value.
    static func storageKey(_ workspaceId: String) -> String { "layout.workspace.accordion.\(workspaceId)" }

    /// The section to open for a Workspace. A missing or unreadable value (including the old "" for all closed) is Needs
    /// you, and an unreadable one is rewritten as such.
    static func stored(_ workspaceId: String, defaults: UserDefaults = .standard) -> WorkspaceAccordionSection {
        guard let raw = defaults.string(forKey: storageKey(workspaceId)) else { return defaultOpen }
        if let section = WorkspaceAccordionSection(rawValue: raw) { return section }
        store(defaultOpen, for: workspaceId, defaults: defaults)
        return defaultOpen
    }

    static func store(_ section: WorkspaceAccordionSection, for workspaceId: String, defaults: UserDefaults = .standard) {
        defaults.set(section.rawValue, forKey: storageKey(workspaceId))
    }
}

struct WorkspaceAccordionColumn: View {
    @Environment(AppStore.self) private var store
    @Environment(LayoutPrefs.self) private var layout: LayoutPrefs?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var workspace: Workspace
    /// Fixed by the off-screen renders: no default is applied and nothing is stored.
    private let pinned: Bool
    @State private var open: WorkspaceAccordionSection
    /// Off-screen renders only: draws Needs you part-way through its fold (0 open, 1 closed) at a fixed height.
    private let foldPreview: Double?
    private static let foldPreviewHeight: CGFloat = 300

    init(workspace: Workspace, open: WorkspaceAccordionSection? = nil, foldPreview: Double? = nil) {
        self.workspace = workspace
        self.foldPreview = foldPreview
        pinned = open != nil
        _open = State(initialValue: open ?? WorkspaceAccordionSection.stored(workspace.id))
    }

    private var count: Int { store.attentionItems(workspace.id).count + store.systemCards.count }
    /// Height and content between states: the shared ease-out, or a short fade with Reduce Motion on.
    private var curve: Animation { reduceMotion ? Motion.reduced : Motion.standard }

    var body: some View {
        let waiting = count > 0
        VStack(spacing: 0) {
            section(.needsYou, onField: waiting, count: count) {
                ScrollViewReader { proxy in
                    ScrollView {
                        WorkspaceNeedsField(workspace: workspace, count: count, showsCollapse: false, revealed: open == .needsYou,
                                            reveal: { withAnimation(curve) { open = .needsYou } })
                    }
                    .scrollIndicators(.never)
                    .onAppear { if store.needsYouFocus?.workspaceId == workspace.id { proxy.scrollTo("needs-you", anchor: .top) } }
                    .onChange(of: store.needsYouFocus?.token) {
                        guard store.needsYouFocus?.workspaceId == workspace.id else { return }
                        withAnimation(curve) { proxy.scrollTo("needs-you", anchor: .top) }
                    }
                    .onChange(of: store.focusNeedsYou) { withAnimation(curve) { proxy.scrollTo("needs-you", anchor: .top) } }
                }
            }
            section(.sessions, count: workspace.agentSessions.count) {
                ScrollView {
                    WorkspaceSessionsSection(workspace: workspace, showsHead: false).padding(.horizontal, 20).padding(.bottom, 16)
                }
                .scrollIndicators(.never)
            }
            section(.prs, count: store.workspacePrs[workspace.id]?.count) {
                ScrollView {
                    WorkspacePullRequestsSection(workspaceId: workspace.id, showsHead: false).padding(.horizontal, 20).padding(.bottom, 16)
                }
                .scrollIndicators(.never)
            }
            section(.artifacts, count: store.artifacts[workspace.id]?.count) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 22) {
                        WorkspaceArtifactsSection(workspace: workspace, showsHead: false)
                        WorkspaceCanvasesSection(workspace: workspace, headSize: 15)
                    }
                    .padding(.horizontal, 20).padding(.bottom, 16)
                }
                .scrollIndicators(.never)
            }
        }
        // On the column, not the section: the section draws nothing (so runs no task) until the first read is in.
        .loadsWorkspacePullRequests(workspace.id)
        // Something arrived after an empty queue: open Needs you so it is seen.
        .onChange(of: waiting) { _, now in
            if now && !pinned { withAnimation(curve) { open = .needsYou } }
        }
        // A notification or the menu asked for Needs you.
        .onChange(of: store.needsYouFocus?.token, initial: true) {
            guard !pinned, store.needsYouFocus?.workspaceId == workspace.id else { return }
            withAnimation(curve) { open = .needsYou }
        }
        .onChange(of: store.focusNeedsYou) { if !pinned { withAnimation(curve) { open = .needsYou } } }
    }

    private func toggle(_ kind: WorkspaceAccordionSection) {
        let next = WorkspaceAccordionSection.afterTapping(kind, open: open)
        withAnimation(curve) { open = next }
        if !pinned { WorkspaceAccordionSection.store(next, for: workspace.id) }
    }

    @ViewBuilder
    private func section<Content: View>(_ kind: WorkspaceAccordionSection, onField: Bool = false, count: Int?, @ViewBuilder content: () -> Content) -> some View {
        let isOpen = open == kind
        let ink = NeedsInk(onField: onField)
        let pages = kind == .needsYou && store.attentionItems(workspace.id).count > 1
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Button { toggle(kind) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold))
                            .rotationEffect(.degrees(isOpen ? 90 : 0)).frame(width: 12)
                            .foregroundStyle(ink.muted)
                        Text(kind.title).font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(ink.strong)
                            .lineLimit(1).minimumScaleFactor(0.85)
                        // The pager's "7 / 8" and the numeral below already say how many: no second count beside it.
                        if let count, count > 0, !(kind == .needsYou && isOpen && pages) {
                            Text("\(count)").font(Theme.font(13, .medium)).foregroundStyle(ink.muted).monospacedDigit()
                                .contentTransition(.numericText()).lineLimit(1).fixedSize()
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(kind.title)
                .accessibilityValue(isOpen ? "expanded" : "collapsed")
                .accessibilityAddTraits(.isHeader)
                // Re-read the PRs and run the PR-ready check now, open or folded: right-aligned in its header.
                if kind == .prs { PrsRefreshButton(workspaceId: workspace.id, tint: ink.muted) }
                if kind == .needsYou {
                    // "‹ 7 / 8 ›" while the section is open (a folded strip keeps only its count), left of the toggle.
                    if isOpen { NeedsYouPager(workspaceId: workspace.id, ink: ink) }
                    // The whole column's collapse (⌥⌘N / the layout toggle) stays on the first header.
                    Button { layout?.toggleNeedsYou() } label: {
                        Image(systemName: "sidebar.right").font(.system(size: 12)).frame(width: 28, height: 24)
                            .foregroundStyle(ink.muted).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).focusEffectDisabled()
                    .help("Collapse Inbox (⌥⌘N)")
                    .accessibilityLabel("Collapse Inbox")
                }
            }
            // Closed, the header is a compact strip.
            .padding(.horizontal, 20).padding(.vertical, isOpen ? 12 : 8)
            if kind == .needsYou {
                // Needs you stays mounted and folds as state (height, blur, opacity), not as a transition, so a quick
                // re-toggle retargets mid-flight instead of restarting. The header (and its count) never blurs.
                let fold = foldPreview ?? (isOpen ? 0 : 1)
                content()
                    .frame(maxHeight: foldPreview != nil ? Self.foldPreviewHeight : (isOpen ? .infinity : 0))
                    .modifier(NeedsFold(fold: fold, blurs: !reduceMotion))
                    .allowsHitTesting(isOpen)
                    .accessibilityHidden(!isOpen)
            } else if isOpen {
                // Opacity only: the clipped frame growing from the header carries the motion.
                content().frame(maxHeight: .infinity)
                    .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: isOpen && foldPreview == nil ? .infinity : nil, alignment: .top)
        .environment(\.onNeedsField, onField)
        .background(onField ? Theme.field : (kind == .needsYou && isOpen ? Theme.page : Color.clear))
        .overlay(alignment: .bottom) { if !onField { Rectangle().fill(Theme.line).frame(height: 1) } }
        .clipped()
        .motion(Motion.standard, value: onField)
    }
}

/// The Needs-you cards folding into the aqua strip: at `fold` 1 they are blurred by `NeedsFold.radius` and transparent,
/// at 0 sharp and opaque. Animatable, so a toggle mid-fold reverses from where it is. With `blurs` false (Reduce Motion)
/// it is opacity only.
struct NeedsFold: ViewModifier, Animatable {
    /// Small on purpose: enough to read as "going away", not a smear.
    static let radius: CGFloat = 7
    var fold: Double
    var blurs: Bool

    var animatableData: Double {
        get { fold }
        set { fold = newValue }
    }

    func body(content: Content) -> some View {
        content
            .blur(radius: blurs ? Self.radius * fold : 0)
            .opacity(1 - fold)
    }
}
