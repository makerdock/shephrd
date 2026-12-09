import SwiftUI

/// The top strip: the Workspace agent tab (always first), one tab per Project with its progress, and "Jump to… ⌘K" (Workspaces and Projects).
/// Project and Session tabs have a × (on hover and on the selected tab) that closes them through `AppStore.requestClose`.
struct TabStripView: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        HStack(alignment: .bottom, spacing: 2) {
            if let ws = store.selectedWorkspace {
                WorkspaceAgentTab(workspace: ws, selected: store.selectedTab == .workspaceAgent, count: store.attentionCount(ws.id),
                                  working: store.agentState(ws.id).status == .working,
                                  harness: store.agentState(ws.id).harness) { store.select(tab: .workspaceAgent) }
                    .contextMenu { OpenInSideChatMenuItem(paneId: AppStore.agentPane(ws.id)) }
                Rectangle().fill(Theme.line).frame(width: 1, height: 18).padding(.bottom, 9).padding(.horizontal, 4)
                // Real Workspaces can have many tabs: they scroll rather than push the window wider.
                ScrollView(.horizontal) {
                    HStack(alignment: .bottom, spacing: 2) {
                        ForEach(store.projects(in: ws)) { o in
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
                        }
                        ForEach(store.terminalOrder[ws.id] ?? [], id: \.self) { tabId in
                            if let session = store.terminalSessions[tabId] {
                                TerminalTab(title: store.terminalTitle(tabId, in: ws.id), session: session, selected: store.selectedTab == .terminal(tabId),
                                            onClose: { store.closeTerminal(tabId) }) { store.select(tab: .terminal(tabId)) }
                                    .contextMenu { Button("Close Tab") { store.closeTerminal(tabId) } }
                            }
                        }
                        NewTabMenu(workspace: ws)
                        WindowDragArea().frame(minWidth: 8, maxWidth: .infinity, maxHeight: .infinity)
                    }
                    .frame(maxHeight: .infinity, alignment: .bottom)
                }
                .scrollIndicators(.never)
                .task(id: ws.id) { await store.loadTerminals(in: ws) }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
                .background(WindowDragArea())
            } else {
                WindowDragArea().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            Button { store.showPalette = true } label: {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass").font(.system(size: 11)).foregroundStyle(Theme.icon)
                    Text("Jump to…").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                    Text("⌘K").font(Theme.font(10.5, .medium)).foregroundStyle(Theme.textFaint)
                        .padding(.horizontal, 4).padding(.vertical, 1)
                        .background(RoundedRectangle(cornerRadius: 4).fill(Theme.ink3))
                }
                .padding(.horizontal, 9).padding(.vertical, 5)
                .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink2))
            }
            .buttonStyle(.plain)
            .focusEffectDisabled()
            .fixedSize()
            .padding(.bottom, 7)
        }
        .padding(.leading, 8)
        .padding(.trailing, 12)
        .frame(height: Theme.tabStripHeight)
        .background(Theme.canvas)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
        // The close confirmation for an active tab (× or ⌘W; `TabClose.swift`).
        .sheet(item: Binding(get: { store.tabClose }, set: { if $0 == nil { store.cancelClose() } })) { req in
            CloseTabSheet(request: req).environment(store).preferredColorScheme(.dark)
        }
    }
}

private struct TabShape: Shape {
    func path(in rect: CGRect) -> Path {
        Path(roundedRect: rect, cornerRadii: RectangleCornerRadii(topLeading: Theme.radiusMd, topTrailing: Theme.radiusMd))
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

    var body: some View {
        Button(action: action) {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    if let workspace {
                        WorkspaceLogoView(workspace: workspace, size: 14)
                    } else {
                        BotIcon(size: 14, color: selected ? Theme.textStrong : Theme.text)
                    }
                    Text("Workspace agent").font(Theme.font(12, .medium))
                        .foregroundStyle(selected ? Theme.textStrong : Theme.text).lineLimit(1)
                    if let harness { HarnessMark(harness: harness, size: 12) }
                    Spacer(minLength: 0)
                    if working { Spinner(size: 10) }
                    if count > 0 { AttentionBadge(count: count) }
                }
                .padding(.horizontal, 12)
                .frame(maxHeight: .infinity)
                Color.clear.frame(height: 2)
            }
            .frame(width: (count > 0 || working ? 176 : 150) + (harness == nil ? 0 : 20), height: 36)
            .background(TabShape().fill(selected ? Theme.surface : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusEffectDisabled()
        .offset(y: selected ? 1 : 0)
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

    var body: some View {
        Button(action: action) {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    ProjectMarkIcon(mark: .of(orchestrator, plan: plan))
                    Text(plan?.title ?? orchestrator.displayName).font(Theme.font(12, .medium))
                        .foregroundStyle(selected ? Theme.textStrong : Theme.text)
                        .lineLimit(1).truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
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
                    Text(progressText).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize()
                    // Room for the × overlaid on top, so the title doesn't jump when it appears.
                    if onClose != nil { Color.clear.frame(width: 16, height: 16) }
                }
                .padding(.horizontal, 12)
                .frame(maxHeight: .infinity)
                GeometryReader { geo in
                    if let progress {
                        ZStack(alignment: .leading) {
                            Rectangle().fill(Theme.ink2)
                            Rectangle().fill(Theme.text).frame(width: geo.size.width * progress)
                        }
                    }
                }
                .frame(height: 2)
            }
            .frame(width: orchestrator.session != nil ? 216 : 168)
            .frame(height: 36)
            .background(TabShape().fill(selected ? Theme.surface : .clear))
            .clipShape(TabShape())
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusEffectDisabled()
        // Outside the tab's own Button, so clicking × doesn't select the tab first.
        .overlay(alignment: .trailing) {
            if showsClose, let onClose {
                TabCloseButton(action: onClose).padding(.trailing, 10).padding(.bottom, 2)
            }
        }
        .onHover { hovering = $0 }
        .layoutPriority(1)
        .help(orchestrator.name)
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
struct AttentionBadge: View {
    var count: Int
    var body: some View {
        HStack(spacing: 4) {
            Circle().fill(Theme.warning).frame(width: 6, height: 6)
            Text("\(count)").font(Theme.font(11, .semibold)).foregroundStyle(Theme.warning).monospacedDigit()
        }
        .fixedSize()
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
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Image(systemName: "terminal").font(.system(size: 11.5, weight: .medium)).foregroundStyle(selected ? Theme.textStrong : Theme.icon)
                    Text(title).font(Theme.font(12, .medium)).foregroundStyle(selected ? Theme.textStrong : Theme.text).lineLimit(1)
                    Spacer(minLength: 0)
                    if session.running { Spinner(size: 10) }
                    if onClose != nil { Color.clear.frame(width: 16, height: 16) }
                }
                .padding(.horizontal, 12)
                .frame(maxHeight: .infinity)
                Color.clear.frame(height: 2)
            }
            .frame(width: 164, height: 36)
            .background(TabShape().fill(selected ? Theme.surface : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusEffectDisabled()
        .overlay(alignment: .trailing) {
            if showsClose, let onClose { TabCloseButton(action: onClose).padding(.trailing, 10).padding(.bottom, 2) }
        }
        .onHover { hovering = $0 }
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
                .frame(width: 26, height: 26).contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .padding(.bottom, 5)
        .help("New tab: a Terminal on the server's machine, an Instabox Session, or a local Project")
        .sheet(item: $agent) { kind in NewProjectSheet(workspace: workspace, kind: kind).environment(store).preferredColorScheme(.dark) }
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
                .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink2))
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("Start") {
                    let text = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
                    switch kind {
                    case .local(let k): store.startProject(in: workspace, prompt: text, kind: k)
                    case .instabox: store.startProject(in: workspace, prompt: text, cloud: true)
                    }
                    dismiss()
                }
                .keyboardShortcut(.defaultAction)
                .disabled(prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(18).frame(width: 420)
    }
}
