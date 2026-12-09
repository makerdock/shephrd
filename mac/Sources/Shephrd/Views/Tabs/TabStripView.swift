import SwiftUI

/// The top strip: the Workspace agent tab (always first), one tab per Project with its progress, and "Jump to… ⌘K" (Workspaces and Projects).
/// Project and Session tabs have a × (on hover and on the selected tab) that closes them through `AppStore.requestClose`.
///
/// Aqua redesign (the mock's `.tabs` and `.tab`): the strip sits on paper over a hairline; every tab is a 30 pt
/// capsule with a small dot (aqua only when that tab waits on you) and its name; the selected one is ink, and the ink
/// capsule slides from the tab you left to the one you opened (`Motion.standard`). The tabs still scroll, and the
/// selected one scrolls into view; the ones out of sight are listed under "N more" (`TabOverflowMenu`). "Jump to… ⌘K"
/// is an outlined capsule at the trailing end.
struct TabStripView: View {
    @Environment(AppStore.self) private var store
    @Namespace private var selection
    /// Which tabs are scrolled out of sight; read by the "N more" menu only, so scrolling re-evaluates just that.
    @State private var overflow = TabOverflow()

    var body: some View {
        HStack(spacing: 4) {
            if let ws = store.selectedWorkspace {
                let projects = store.projects(in: ws)
                let terminals = (store.terminalOrder[ws.id] ?? []).filter { store.terminalSessions[$0] != nil }
                WorkspaceAgentTab(workspace: ws, selected: store.selectedTab == .workspaceAgent, count: store.attentionCount(ws.id),
                                  working: store.agentState(ws.id).status == .working,
                                  harness: store.agentState(ws.id).harness) { store.select(tab: .workspaceAgent) }
                    .contextMenu { OpenInSideChatMenuItem(paneId: AppStore.agentPane(ws.id)) }
                    .fixedSize()
                // Real Workspaces can have many tabs: they scroll rather than push the window wider.
                ScrollViewReader { proxy in
                    ScrollView(.horizontal) {
                        HStack(spacing: 4) {
                            ForEach(projects) { o in
                                ProjectTab(orchestrator: o, plan: store.plan(for: o), selected: store.selectedTab == .project(o.id),
                                           onClose: { store.requestClose(o.id) }) {
                                    store.select(tab: .project(o.id))
                                }
                                .contextMenu {
                                    OpenInSideChatMenuItem(paneId: o.leadPaneId)
                                    SessionMigrationMenu(orchestrator: o)
                                    Divider()
                                    Button("Close Tab") { store.requestClose(o.id) }
                                }
                                .modifier(TabOverflowReport(id: o.id, overflow: overflow))
                                .id(o.id)
                                .motionTransition(Motion.item)
                            }
                            ForEach(store.terminalOrder[ws.id] ?? [], id: \.self) { tabId in
                                if let session = store.terminalSessions[tabId] {
                                    TerminalTab(title: store.terminalTitle(tabId, in: ws.id), session: session, selected: store.selectedTab == .terminal(tabId),
                                                onClose: { store.closeTerminal(tabId) }) { store.select(tab: .terminal(tabId)) }
                                        .contextMenu { Button("Close Tab") { store.closeTerminal(tabId) } }
                                        .modifier(TabOverflowReport(id: tabId, overflow: overflow))
                                        .id(tabId)
                                        .motionTransition(Motion.item)
                                }
                            }
                            NewTabMenu(workspace: ws)
                            WindowDragArea().frame(minWidth: 8, maxWidth: .infinity, maxHeight: .infinity)
                        }
                        .frame(maxHeight: .infinity)
                        // Tabs opening and closing: the others slide to their new places.
                        .motion(value: projects.map(\.id) + terminals)
                    }
                    .scrollIndicators(.never)
                    .coordinateSpace(name: TabOverflow.space)
                    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { overflow.width = $0 }
                    // A tab selected from anywhere (the "N more" menu, ⌘K, a redirect) comes into view.
                    .onChange(of: store.selectedTab) { _, tab in
                        guard let key = Self.key(tab) else { return }
                        withAnimation(Motion.standard) { proxy.scrollTo(key) }
                    }
                }
                .task(id: ws.id) { await store.loadTerminals(in: ws) }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                .background(WindowDragArea())
                TabOverflowMenu(overflow: overflow, items: projects.map { o in
                    TabOverflowMenu.Item(id: o.id, title: store.plan(for: o)?.title ?? o.displayName, tab: .project(o.id))
                } + terminals.map { TabOverflowMenu.Item(id: $0, title: store.terminalTitle($0, in: ws.id), tab: .terminal($0)) })
            } else {
                WindowDragArea().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            JumpToButton { store.showPalette = true }
        }
        .padding(.leading, 12)
        .padding(.trailing, 8)
        .frame(height: Theme.tabStripHeight)
        .background(Theme.surface)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
        .environment(\.tabSelectionNamespace, selection)
        // The ink capsule slides to the tab that was just selected.
        .motion(Motion.standard, value: store.selectedTab)
        // The close confirmation for an active tab (× or ⌘W; `TabClose.swift`).
        .sheet(item: Binding(get: { store.tabClose }, set: { if $0 == nil { store.cancelClose() } })) { req in
            CloseTabSheet(request: req).environment(store).appAppearance()
        }
    }

    /// A scrolling tab's id in the strip (the Workspace agent tab doesn't scroll; a closed Session has no tab).
    private static func key(_ tab: TabSelection) -> String? {
        switch tab {
        case .project(let id), .terminal(let id): return id
        case .workspaceAgent, .closed: return nil
        }
    }
}

private struct TabShape: Shape {
    func path(in rect: CGRect) -> Path {
        Path(roundedRect: rect, cornerRadii: RectangleCornerRadii(topLeading: Theme.radiusMd, topTrailing: Theme.radiusMd))
    }
}

// MARK: - The Aqua tab capsule

private struct TabSelectionNamespaceKey: EnvironmentKey { static let defaultValue: Namespace.ID? = nil }

extension EnvironmentValues {
    /// The namespace the strip's selected-tab capsule is matched in; nil for a tab drawn on its own (a snapshot).
    var tabSelectionNamespace: Namespace.ID? {
        get { self[TabSelectionNamespaceKey.self] }
        set { self[TabSelectionNamespaceKey.self] = newValue }
    }
}

/// The capsule behind a tab's label: ink when selected (one matched shape across the strip, so it slides), a tint
/// under the pointer otherwise. The label inside draws for an ink ground while selected (`onInk`).
private struct TabCapsule: ViewModifier {
    @Environment(\.tabSelectionNamespace) private var namespace
    var selected: Bool
    var hovering: Bool

    static let height: CGFloat = 30

    func body(content: Content) -> some View {
        content
            .onInk(selected)
            .padding(.horizontal, 12)
            .frame(height: Self.height)
            .background {
                ZStack {
                    Capsule().fill(hovering && !selected ? Theme.chrome : .clear)
                    if selected {
                        if let namespace {
                            Capsule().fill(Theme.ink).matchedGeometryEffect(id: "tab", in: namespace)
                        } else {
                            Capsule().fill(Theme.ink)
                        }
                    }
                }
            }
            .contentShape(Capsule())
            .motion(Motion.quick, value: hovering)
    }
}

/// A tab's dot (the mock's `.tab i`): aqua when the tab waits on you, a spinner while it works, dashed when it is
/// cut off from its cloud box, green with an open PR, otherwise dim.
private struct TabDot: View {
    enum Kind: Equatable { case idle, working, needsYou, off, review }
    var kind: Kind

    var body: some View {
        Group {
            switch kind {
            case .needsYou: NeedsDot(size: 7, ring: .clear)
            case .working: Spinner(size: 9)
            case .off: Circle().strokeBorder(Theme.text, style: StrokeStyle(lineWidth: 1.5, dash: [2, 2]))
            case .review: Circle().fill(Theme.ok)
            case .idle: Circle().fill(Theme.iconFaint)
            }
        }
        .frame(width: kind == .working ? 9 : 7, height: kind == .working ? 9 : 7)
        .frame(width: 9, height: 9)
        .motion(Motion.quick, value: kind)
    }
}

/// "Jump to… ⌘K" at the strip's trailing end (the mock's `.jump`): an outlined capsule that goes ink under the pointer.
private struct JumpToButton: View {
    var action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 18) {
                Text("Jump to…").font(Theme.font(13))
                Text("⌘K").font(Theme.mono(11))
            }
            .foregroundStyle(hovering ? Theme.textStrong : Theme.text)
            .padding(.horizontal, 12)
            .frame(height: TabCapsule.height)
            .overlay(Capsule().strokeBorder(hovering ? Theme.ink : Theme.line, lineWidth: 1))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .focusEffectDisabled()
        .fixedSize()
        .onHover { hovering = $0 }
        .motion(Motion.quick, value: hovering)
        .help("Jump to a Workspace, project or idea (⌘K)")
        .accessibilityLabel("Jump to")
    }
}

// MARK: - "N more"

/// Where each scrolling tab is in the strip's viewport, and so which ones are out of sight. Only `hidden` is observed:
/// a scroll tick that hides or shows nothing changes nothing anyone reads.
@Observable @MainActor
final class TabOverflow {
    static let space = "tab-strip"

    /// Ids of the tabs more than half outside the viewport.
    private(set) var hidden: Set<String> = []
    @ObservationIgnored private var frames: [String: ClosedRange<CGFloat>] = [:]
    @ObservationIgnored var width: CGFloat = 0 { didSet { if width != oldValue { recompute() } } }

    func report(_ id: String, _ frame: ClosedRange<CGFloat>) {
        frames[id] = frame
        recompute()
    }

    func forget(_ id: String) {
        frames[id] = nil
        recompute()
    }

    private func recompute() {
        let now = Set(frames.filter { _, f in
            let mid = (f.lowerBound + f.upperBound) / 2
            return width > 0 && (mid < 0 || mid > width)
        }.keys)
        if now != hidden { hidden = now }
    }
}

/// Reports a tab's place in the strip's viewport to `TabOverflow`.
private struct TabOverflowReport: ViewModifier {
    var id: String
    var overflow: TabOverflow

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: ClosedRange<CGFloat>.self) { geo in
                let f = geo.frame(in: .named(TabOverflow.space))
                return f.minX...max(f.minX, f.maxX)
            } action: { overflow.report(id, $0) }
            .onDisappear { overflow.forget(id) }
    }
}

/// "7 more": the tabs scrolled out of sight, as a menu. Picking one selects it (and the strip scrolls to it).
/// Nothing when every tab is in view.
private struct TabOverflowMenu: View {
    struct Item: Identifiable {
        var id: String
        var title: String
        var tab: TabSelection
    }

    @Environment(AppStore.self) private var store
    var overflow: TabOverflow
    var items: [Item]

    var body: some View {
        let more = items.filter { overflow.hidden.contains($0.id) }
        Group {
            if !more.isEmpty {
                Menu {
                    ForEach(more) { item in
                        Button(item.title) { store.select(tab: item.tab) }
                    }
                } label: {
                    Text("\(more.count) more").font(Theme.font(13, .medium)).foregroundStyle(Theme.text)
                        .contentTransition(.numericText())
                        .padding(.horizontal, 12)
                        .frame(height: TabCapsule.height)
                        .contentShape(Capsule())
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .help("Tabs out of sight")
                .accessibilityLabel("\(more.count) more tabs")
                .motionTransition(Motion.overlay)
            }
        }
        .motion(Motion.quick, value: more.count)
    }
}

struct WorkspaceAgentTab: View {
    /// Shows its logo in place of the bot glyph; nil keeps the glyph.
    var workspace: Workspace? = nil
    var selected: Bool
    /// Needs-you items: an orange dot and the number.
    var count: Int = 0
    var working = false
    /// The harness it runs on (`WorkspaceAgentState.harness`): its mark beside the name. Nil (an older server): none.
    var harness: String? = nil
    var action: () -> Void
    @State private var hovering = false

    // Aqua redesign: a capsule with the dot and the name, as in the mock. The logo and the bot glyph are gone from
    // the tab (the Workspace is named in the sidebar and the page title); the count is the dot turning aqua, and is
    // still read out by VoiceOver.
    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                TabDot(kind: count > 0 ? .needsYou : working ? .working : .idle)
                Text("Workspace agent").font(Theme.font(13, .medium))
                    .foregroundStyle(selected ? Theme.textStrong : Theme.text).lineLimit(1)
                if let harness { HarnessMark(harness: harness, size: 12) }
            }
            .modifier(TabCapsule(selected: selected, hovering: hovering))
        }
        .buttonStyle(.plain)
        .focusEffectDisabled()
        .onHover { hovering = $0 }
        .accessibilityLabel(count > 0 ? "Workspace agent, \(count) need you" : working ? "Workspace agent, working" : "Workspace agent")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct ProjectTab: View {
    var orchestrator: Orchestrator
    var plan: ProjectPlan?
    var selected: Bool
    /// The × (on hover, and always on the selected tab); nil hides it.
    var onClose: (() -> Void)? = nil
    /// Off-screen renders show the hover state.
    var forceHover = false
    var action: () -> Void
    @State private var hovering = false

    private var showsClose: Bool { onClose != nil && (selected || hovering || forceHover) }

    private var progressText: String {
        guard let plan else { return "" }
        if plan.status == .draft || plan.totalCount == 0 { return "Draft" }
        return "\(plan.doneCount)/\(plan.totalCount)"
    }

    private var progress: Double? {
        guard let plan, plan.totalCount > 0 else { return nil }
        return Double(plan.doneCount) / Double(plan.totalCount)
    }

    /// The tab's dot, from the Project's mark and its cloud link.
    private var dot: TabDot.Kind {
        switch ProjectMark.of(orchestrator, plan: plan) {
        case .needsYou: return .needsYou
        case .running: return .working
        case .review: return .review
        case .done, .draft, .idle, .handedOff:
            return orchestrator.session?.cloud?.link?.state == "detached" ? .off : .idle
        }
    }

    // Aqua redesign: a capsule (see `TabStripView`). The 2 pt progress track under the old tab is gone; the fraction
    // beside the name ("3/7", in mono) says the same.
    var body: some View {
        Button(action: action) {
            VStack(spacing: 0) {
                HStack(spacing: 7) {
                    TabDot(kind: dot)
                    Text(plan?.title ?? orchestrator.displayName).font(Theme.font(13, .medium))
                        .foregroundStyle(selected ? Theme.textStrong : Theme.text)
                        .lineLimit(1).truncationMode(.tail)
                        .frame(maxWidth: 190, alignment: .leading)
                    HarnessMark(harness: orchestrator.harnessId, size: 12)
                    ExecutionMark(execution: orchestrator.execution, size: 10)
                    if let box = orchestrator.session?.cloud?.box {
                        // A tab that lost its connection to the box says so beside the ☁︎ (`CloudLink`), with the why on hover.
                        if let link = orchestrator.session?.cloud?.link {
                            Image(systemName: link.state == "reconnecting" ? "arrow.triangle.2.circlepath" : "icloud.slash").font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(link.state == "detached" ? Theme.warning : Theme.textFaint).fixedSize()
                                .help(link.detail).accessibilityLabel(CloudLinkNotice.title(link))
                        } else {
                            Text("☁︎").font(Theme.font(11)).foregroundStyle(Theme.text).help("Runs in cloud box \(box)")
                        }
                    }
                    if let branch = orchestrator.session?.branch {
                        BranchBadge(branch: branch, size: 10).frame(maxWidth: 84, alignment: .trailing).help(branch)
                    }
                    if !progressText.isEmpty {
                        Text(progressText).font(Theme.mono(11)).foregroundStyle(Theme.text).fixedSize()
                            .contentTransition(.numericText())
                    }
                    // Room for the × overlaid on top, so the title doesn't jump when it appears.
                    // Aqua redesign: only while it shows, so a capsule at rest is as short as its name.
                    if showsClose { Color.clear.frame(width: 14, height: 16) }
                }
                .modifier(TabCapsule(selected: selected, hovering: hovering || forceHover))
            }
        }
        .buttonStyle(.plain)
        .focusEffectDisabled()
        // Outside the tab's own Button, so clicking × doesn't select the tab first.
        .overlay(alignment: .trailing) {
            if showsClose, let onClose {
                TabCloseButton(action: onClose).padding(.trailing, 8).onInk(selected)
                    .motionTransition(Motion.overlay)
            }
        }
        .onHover { hovering = $0 }
        .motion(Motion.quick, value: showsClose)
        .layoutPriority(1)
        .help(orchestrator.name)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// The × on a tab: a quiet glyph that gets a round highlight under the pointer, like a browser tab's.
struct TabCloseButton: View {
    var action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark").font(.system(size: 8.5, weight: .bold))
                .foregroundStyle(hovering ? Theme.textStrong : Theme.icon)
                .frame(width: 16, height: 16)
                .background(Circle().fill(hovering ? Theme.ink4 : .clear))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .focusEffectDisabled()
        .onHover { hovering = $0 }
        .help("Close tab (⌘W)")
        .accessibilityLabel("Close tab")
    }
}

/// Orange dot + number: Needs-you items.
/// Aqua redesign (the mock's `.pill`): the count on an aqua capsule, `onField` text, 20 pt tall and at least 22 wide.
/// It is the same aqua on a selected (ink) row. The number rolls when it changes.
struct AttentionBadge: View {
    var count: Int
    var body: some View {
        Text("\(count)").font(Theme.font(11, .semibold)).foregroundStyle(Theme.onField).monospacedDigit()
            .contentTransition(.numericText())
            .padding(.horizontal, 6)
            .frame(minWidth: 22, minHeight: 20)
            .background(Capsule().fill(Theme.field))
            .fixedSize()
            .motion(Motion.quick, value: count)
            .accessibilityLabel("\(count) need you")
    }
}

/// A Terminal tab: a shell on the server's machine, next to the Workspace's Projects and Sessions.
struct TerminalTab: View {
    var title: String
    var session: TerminalSession
    var selected: Bool
    var onClose: (() -> Void)? = nil
    var forceHover = false
    var action: () -> Void
    @State private var hovering = false

    private var showsClose: Bool { onClose != nil && (selected || hovering || forceHover) }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                Image(systemName: "terminal").font(.system(size: 11, weight: .medium)).foregroundStyle(selected ? Theme.textStrong : Theme.icon)
                Text(title).font(Theme.font(13, .medium)).foregroundStyle(selected ? Theme.textStrong : Theme.text).lineLimit(1)
                    .frame(maxWidth: 190, alignment: .leading)
                if session.running { Spinner(size: 9) }
                if showsClose { Color.clear.frame(width: 14, height: 16) }
            }
            .modifier(TabCapsule(selected: selected, hovering: hovering || forceHover))
        }
        .buttonStyle(.plain)
        .focusEffectDisabled()
        .overlay(alignment: .trailing) {
            if showsClose, let onClose {
                TabCloseButton(action: onClose).padding(.trailing, 8).onInk(selected)
                    .motionTransition(Motion.overlay)
            }
        }
        .onHover { hovering = $0 }
        .motion(Motion.quick, value: showsClose)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .help("A shell on the machine running the Shephrd server\(session.cwd.isEmpty ? "" : ": " + session.cwd)")
    }
}

/// The + after the last tab: a Terminal (a shell in this Workspace's root), or a new Project on a harness, which asks for
/// its first Message (`POST /workspaces/:id/tabs`, the same flow as a PRD's "Start project").
struct NewTabMenu: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    @State private var agent: NewProjectKind?

    var body: some View {
        Menu {
            Button { store.openTerminal(in: workspace) } label: { Label("Terminal", systemImage: "terminal") }
            Divider()
            Button { agent = .instabox } label: { Label("Instabox Session…", systemImage: "cloud") }
            ForEach(TabAgentKind.allCases, id: \.self) { kind in
                Button("\(kind.displayName) project…") { agent = .local(kind) }
            }
        } label: {
            Image(systemName: "plus").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.icon)
                .frame(width: 30, height: 30).contentShape(Circle())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .accessibilityLabel("New tab")
        .help("New tab: a Terminal on the server's machine, an Instabox Session, or a local Project")
        .sheet(item: $agent) { kind in NewProjectSheet(workspace: workspace, kind: kind).environment(store).appAppearance() }
    }
}

/// What the + menu's agent entries start.
enum NewProjectKind: Identifiable {
    case local(TabAgentKind)
    /// A cloud Session: Claude Code in its own Instabox box, on its own branch, ending in a PR.
    case instabox

    var id: String { switch self { case .local(let k): k.rawValue; case .instabox: "instabox" } }
    var title: String { switch self { case .local(let k): "New \(k.displayName) project"; case .instabox: "New Instabox Session" } }
    var detail: String {
        switch self {
        case .local: "It starts as a tab on this machine with this as its first message."
        case .instabox: "Claude Code in its own Instabox box, on its own branch, ending in a PR. Needs Instabox on in Settings."
        }
    }
}

struct NewProjectSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var workspace: Workspace
    var kind: NewProjectKind
    @State private var prompt = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(kind.title).font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
            Text("In \(workspace.displayName). \(kind.detail)").font(Theme.font(12)).foregroundStyle(Theme.text)
            TextEditor(text: $prompt)
                .font(Theme.font(13)).scrollContentBackground(.hidden)
                .padding(8).frame(height: 120)
                .background(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).strokeBorder(Theme.line))
            HStack(spacing: 6) {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(QuietButtonStyle())
                Button("Start") {
                    let text = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
                    switch kind {
                    case .local(let k): store.startProject(in: workspace, prompt: text, kind: k)
                    case .instabox: store.startProject(in: workspace, prompt: text, cloud: true)
                    }
                    dismiss()
                }
                .keyboardShortcut(.defaultAction)
                .buttonStyle(PrimaryButtonStyle())
                .disabled(prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(22).frame(width: 440)
        .background(Theme.sheet)
    }
}
